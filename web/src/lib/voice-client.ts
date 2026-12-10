// 双端语音会话控制器：连接服务端 voice 会话、处理 WS 事件归约、
// 租约（播放权）协调、重听/移交/作废，并把每段播放的时钟与录音挂到 window.__VOICE__
// 供验收脚本读取（与服务端 voice_play_record 及实际录音三方核对）。

import { useSyncExternalStore } from 'react';
import { api, uuid } from './api';
import { realtime } from './realtime';
import { VoiceAudioEngine, type SegmentHandle } from './voice-audio';

export type VoiceRole = 'cabinet' | 'phone';
export type VoiceStateKey =
  | 'pending_confirmation'
  | 'opened_items_remain'
  | 'locked'
  | 'next_step';

export interface VoiceCurrent {
  state: VoiceStateKey;
  utteranceId: string;
  file: string;
  label: string;
  text: string;
}

export interface VoiceSnapshotDTO {
  voice: {
    id: string;
    businessSessionId: string;
    touchId: string;
    customerOrdinal: number;
    customerLabel: string;
    lockerId: string;
    status: 'active' | 'superseded' | 'closed';
    currentRevision: number;
    latestRank: number;
    current: VoiceCurrent;
    lease: { ownerEndpoint: string | null; ownerRole: VoiceRole | null; leaseRev: number };
    context: { items?: Array<{ name: string; qty: number }>; [k: string]: unknown };
  };
  catalog: Array<{ state: VoiceStateKey; utteranceId: string; file: string; label: string; textTemplate: string }>;
}

export interface SegmentRecord {
  id: string;
  vsId: string;
  endpointId: string;
  role: VoiceRole;
  utteranceId: string;
  file: string;
  state: string | null;
  revision: number | null;
  reason: string;
  startedPerf: number;
  startCtxTime: number;
  sampleRate: number;
  obtainedPerf: number | null;
  fetch: SegmentHandle['fetch'];
  stoppedPerf: number | null;
  stopReason: string | null;
  stopTriggerPerf: number | null;
  wavBase64: string | null;
  final: boolean;
}

export interface Mark {
  name: string;
  perf: number;
  wall: number;
  vsId?: string;
}

interface PendingTicket { token: string; targetRole: VoiceRole; }

class VoiceRegistry {
  clients = new Set<VoiceSessionClient>();
  marks: Mark[] = [];

  mark(name: string, vsId?: string): Mark {
    const m: Mark = { name, perf: performance.now(), wall: Date.now(), vsId };
    this.marks.push(m);
    if (this.marks.length > 300) this.marks.splice(0, this.marks.length - 300);
    return m;
  }

  activeClient(): VoiceSessionClient | null {
    const list = [...this.clients];
    return list.reverse().find((c) => c.vsId && c.active) ?? list[list.length - 1] ?? null;
  }

  allSegments(): SegmentRecord[] {
    return [...this.clients].flatMap((c) => c.segments);
  }

  allMarks(): Mark[] { return this.marks; }

  timeline() {
    return {
      marks: this.marks,
      segments: this.allSegments().map((s) => ({ ...s, wavBase64: s.wavBase64 ? `<wav ${Math.round(s.wavBase64.length * 3 / 4)} bytes b64>` : null })),
    };
  }
}

export const voiceRegistry = new VoiceRegistry();

if (typeof window !== 'undefined') {
  (window as any).__VOICE__ = voiceRegistry;
}

export class VoiceSessionClient {
  readonly endpointId: string;
  readonly role: VoiceRole;
  readonly engine = new VoiceAudioEngine();

  vsId = '';
  businessSessionId = '';
  customerLabel = '';
  lockerId = '';
  active = false;
  version = 0;
  snapshot: VoiceSnapshotDTO | null = null;
  current: VoiceCurrent | null = null;
  revision = 0;
  ownerEndpoint: string | null = null;
  ownerRole: VoiceRole | null = null;
  leaseRev = 0;
  pendingTicket: PendingTicket | null = null;
  segments: SegmentRecord[] = [];
  stateRecvPerf: number | null = null;

  private listeners = new Set<() => void>();
  private unsubWs: (() => void) | null = null;
  private lastPlayedRevision = -1;
  private lastLeaseRev = -1;
  private destroyed = false;

  constructor(opts: { role: VoiceRole; endpointId?: string }) {
    this.role = opts.role;
    this.endpointId = opts.endpointId
      ?? (opts.role === 'cabinet' ? 'cabinet:kiosk-main' : `phone:${uuid().replace(/-/g, '').slice(0, 10)}`);
    voiceRegistry.clients.add(this);
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getSnapshot = (): number => this.version;

  private emit() {
    this.version += 1;
    this.listeners.forEach((l) => { try { l(); } catch { /* noop */ } });
  }

  mark(name: string): Mark {
    return voiceRegistry.mark(name, this.vsId || undefined);
  }

  // ---------- 生命周期接入 ----------
  async startCabinet(businessSessionId: string, items?: unknown): Promise<void> {
    realtime.connect();
    this.attachWs();
    const res = await api.post<{ snapshot: VoiceSnapshotDTO; superseded: string[] }>(
      '/voice/sessions',
      { businessSessionId, touchId: 'kiosk-main', endpointId: this.endpointId, items: items ?? [] },
    );
    this.applySnapshot(res.snapshot, 'first');
  }

  async joinPhone(token: string): Promise<void> {
    realtime.connect();
    this.attachWs();
    // 先取工单快照：立即后台预取“当前最新结果”样本，与随后的 accept 往返并行，
    // 使接手后的首播（500ms 门禁）尽量命中已解码缓存；只取当前这一句，不预载全部样本。
    const ticketRes = await api.get<{ ticket: any; snapshot: VoiceSnapshotDTO }>(`/voice/tickets/${encodeURIComponent(token)}`);
    const pre = ticketRes.snapshot?.voice?.current;
    if (pre) void this.engine.preload(pre.utteranceId, pre.file);
    const res = await api.post<{ ticket: any; snapshot: VoiceSnapshotDTO }>(
      `/voice/tickets/${encodeURIComponent(token)}/accept`,
      { endpointId: this.endpointId },
    );
    this.applySnapshot(res.snapshot, 'handover_first');
  }

  async acceptTransfer(token: string): Promise<void> {
    this.mark('accept-transfer-click');
    const res = await api.post<{ ticket: any; snapshot: VoiceSnapshotDTO }>(
      `/voice/tickets/${encodeURIComponent(token)}/accept`,
      { endpointId: this.endpointId },
    );
    this.pendingTicket = null;
    this.applySnapshot(res.snapshot, 'lease_acquire');
  }

  /** 发起移交；发起端立即停声（旧端 150ms 停止门禁的起点），租约在对方接受时易主 */
  async requestTransfer(targetRole: VoiceRole): Promise<{ token: string; handoverUrl: string }> {
    this.mark(`transfer-${targetRole}-click`);
    // 发起方先自行停播，保证移交瞬间两端不重叠
    this.engine.stopAll(`transfer-to-${targetRole}-click`, performance.now());
    const res = await api.post<{ token: string; handoverUrl: string }>(
      `/voice/sessions/${this.vsId}/transfer`,
      { endpointId: this.endpointId, targetRole },
    );
    return res;
  }

  /** 重听当前办理的当前句（仅租约持有端按钮可点；缓存命中零传输） */
  async replay(): Promise<boolean> {
    if (!this.active || !this.current || !this.isOwner()) return false;
    this.mark('replay-click');
    this.reportEvents([{
      kind: 'replay_tap', endpointId: this.endpointId, utteranceId: this.current.utteranceId,
      state: this.current.state, revision: this.revision, reason: 'user_replay',
      clientPerfMs: performance.now(), clientWallAt: new Date().toISOString(),
    }]);
    await this.playCurrent('replay', { force: true });
    return true;
  }

  isOwner(): boolean {
    return this.ownerEndpoint === this.endpointId;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsubWs?.();
    this.unsubWs = null;
    voiceRegistry.clients.delete(this);
    void this.engine.dispose();
  }

  // ---------- 快照与 WS ----------
  private attachWs() {
    if (this.unsubWs) return;
    this.unsubWs = realtime.subscribe((e: any) => this.onWsEvent(e));
  }

  private applySnapshot(snap: VoiceSnapshotDTO, autoplayReason: string | null) {
    this.snapshot = snap;
    const v = snap.voice;
    this.vsId = v.id;
    this.businessSessionId = v.businessSessionId;
    this.customerLabel = v.customerLabel;
    this.lockerId = v.lockerId;
    this.active = v.status === 'active';
    this.current = v.current;
    this.revision = v.currentRevision;
    this.ownerEndpoint = v.lease.ownerEndpoint;
    this.ownerRole = v.lease.ownerRole;
    this.leaseRev = v.lease.leaseRev;
    this.lastLeaseRev = v.lease.leaseRev;
    this.pendingTicket = null;
    this.emit();
    if (autoplayReason && this.active && this.isOwner()) {
      // “接手/移交后必须立刻播出当前最新结果首句”：租约取得类播放不受 revision
      // 去重限制（同一端可能刚播过同一 revision 的状态，如 E5 播过留物句后 H3 再次接手）。
      // 只有 WS 状态回声走 revision 去重（见 onWsEvent），避免重复首播。
      const obtainedPerf = performance.now();
      void this.playCurrent(autoplayReason, { obtainedPerf, force: true });
    }
  }

  private onWsEvent(e: any): void {
    if (!e || typeof e.type !== 'string') return;
    if (e.voiceSessionId && e.voiceSessionId !== this.vsId) return;

    if (e.type === 'voice.state') {
      this.stateRecvPerf = performance.now();
      if (!this.current || e.revision !== this.revision || e.state !== this.current.state) {
        this.current = {
          state: e.state, utteranceId: e.utteranceId, file: e.file, label: e.label, text: e.text,
        };
        this.revision = e.revision;
        if (this.snapshot) {
          this.snapshot.voice.current = this.current;
          this.snapshot.voice.currentRevision = e.revision;
        }
        this.emit();
      }
      voiceRegistry.mark(`ws-state-${e.state}#${e.revision}`, this.vsId);
      // 无论本端是否持有播放权，都后台预取当前结果样本：一旦移交/被点重听即可零传输开声。
      // 只预取当前这一句；loadClip 自带缓存与在途去重，与紧随其后的播放共享同一请求。
      void this.engine.preload(this.current.utteranceId, this.current.file);
      // 手机/柜端只读最新可证结果；只有租约持有端出声，且只在新版本时播
      if (this.active && this.isOwner() && e.revision > this.lastPlayedRevision) {
        void this.playCurrent('state', { obtainedPerf: this.stateRecvPerf });
      }
      return;
    }

    if (e.type === 'voice.lease') {
      const rev = Number(e.leaseRev ?? 0);
      if (rev > this.leaseRev) this.leaseRev = rev;
      this.ownerEndpoint = e.ownerEndpoint;
      this.ownerRole = e.ownerRole ?? this.ownerRole;
      if (this.snapshot) {
        this.snapshot.voice.lease = { ownerEndpoint: e.ownerEndpoint, ownerRole: e.ownerRole, leaseRev: this.leaseRev };
      }
      voiceRegistry.mark(`ws-lease-${e.ownerRole}#${rev}`, this.vsId);
      if (rev > this.lastLeaseRev) {
        this.lastLeaseRev = rev;
        if (!this.isOwner()) {
          // 旧端：移交/易主后立即实际停声（150ms 门禁）
          this.engine.stopAll('lease-lost', performance.now());
          this.reportEvents([{
            kind: 'lease_lost', endpointId: this.endpointId, reason: 'lease transferred',
            clientPerfMs: performance.now(), stopTriggerPerf: performance.now(),
          }]);
        }
        this.emit();
      }
      return;
    }

    if (e.type === 'voice.transfer') {
      const targetRole: VoiceRole = e.targetRole === 'cabinet' ? 'cabinet' : 'phone';
      this.pendingTicket = { token: e.token ?? e.ticketId, targetRole };
      voiceRegistry.mark(`ws-transfer->${targetRole}`, this.vsId);
      this.emit();
      return;
    }

    if (e.type === 'voice.invalidated') {
      this.active = false;
      this.pendingTicket = null;
      voiceRegistry.mark('ws-invalidated', this.vsId);
      this.engine.stopAll('invalidated', performance.now());
      this.reportEvents([{
        kind: 'invalidated', endpointId: this.endpointId, reason: e.reason ?? 'next_customer',
        clientPerfMs: performance.now(), stopTriggerPerf: performance.now(),
      }]);
      this.emit();
      return;
    }

    if (e.type === 'voice.evidence.stale') {
      // 旧序次回执：只留痕，绝不触发播报（手机只读最新可证结果）
      voiceRegistry.mark(`stale-rank${e.rank}<=${e.latestRank}`, this.vsId);
      return;
    }
  }

  // ---------- 播放 ----------
  private async playCurrent(
    reason: string,
    opts: { force?: boolean; obtainedPerf?: number | null } = {},
  ): Promise<void> {
    if (!this.active || !this.current) return;
    if (!opts.force && !this.isOwner()) return;
    const cur = this.current;
    if (reason !== 'replay' && this.revision <= this.lastPlayedRevision && !opts.force) return;
    this.lastPlayedRevision = this.revision;

    const record: SegmentRecord = {
      id: `rec_${this.segments.length + 1}_${Math.round(performance.now())}`,
      vsId: this.vsId, endpointId: this.endpointId, role: this.role,
      utteranceId: cur.utteranceId, file: cur.file, state: cur.state, revision: this.revision,
      reason, startedPerf: 0, startCtxTime: 0, sampleRate: 48000,
      obtainedPerf: opts.obtainedPerf ?? null, fetch: null,
      stoppedPerf: null, stopReason: null, stopTriggerPerf: null,
      wavBase64: null, final: false,
    };
    this.segments.push(record);
    if (this.segments.length > 80) this.segments.splice(0, this.segments.length - 80);
    this.emit();

    let handle: SegmentHandle;
    try {
      handle = await this.engine.play({
        utteranceId: cur.utteranceId, file: cur.file, reason,
        obtainedPerf: record.obtainedPerf,
      });
    } catch (err) {
      record.final = true;
      record.stopReason = `play-error:${(err as Error).message}`;
      this.reportEvents([{
        kind: 'error', endpointId: this.endpointId, utteranceId: cur.utteranceId,
        state: cur.state, revision: this.revision, reason: record.stopReason,
        clientPerfMs: performance.now(),
      }]);
      this.emit();
      return;
    }

    // 用引擎句柄的权威时钟/传输信息回填记录（id 以引擎 segment id 关联）
    record.id = handle.id;
    record.startedPerf = handle.startedPerf;
    record.startCtxTime = handle.startCtxTime;
    record.sampleRate = handle.sampleRate;
    record.fetch = handle.fetch;
    this.reportEvents([{
      kind: 'play_start', endpointId: this.endpointId, segmentId: handle.id,
      utteranceId: cur.utteranceId, state: cur.state, revision: this.revision, reason,
      clientPerfMs: handle.startedPerf, soundStartPerf: handle.startedPerf,
      audioUrl: `/voice/audio/${cur.file}`,
      fetchStartPerf: handle.fetch?.startPerf ?? null,
      fetchEndPerf: handle.fetch?.endPerf ?? null,
      fetchMs: handle.fetch?.ms ?? null,
      bytes: handle.fetch?.bytes ?? null,
      detail: { cached: handle.fetch?.cached ?? false, obtainedPerf: record.obtainedPerf },
    }]);
    if (handle.fetch && !handle.fetch.cached) {
      this.reportEvents([{
        kind: 'fetch', endpointId: this.endpointId, segmentId: handle.id,
        utteranceId: cur.utteranceId, audioUrl: handle.fetch.url,
        fetchStartPerf: handle.fetch.startPerf, fetchEndPerf: handle.fetch.endPerf,
        fetchMs: handle.fetch.ms, bytes: handle.fetch.bytes, clientPerfMs: handle.fetch.endPerf,
      }]);
    }

    void handle.finished.then(() => {
      record.stoppedPerf = handle.stoppedPerf;
      record.stopReason = handle.stopReason;
      record.stopTriggerPerf = handle.stopTriggerPerf;
      record.wavBase64 = handle.wavBase64();
      record.final = true;
      this.reportEvents([{
        kind: handle.stopReason ? 'stop' : 'play_end',
        endpointId: this.endpointId, segmentId: handle.id, utteranceId: cur.utteranceId,
        state: cur.state, revision: this.revision, reason: handle.stopReason ?? reason,
        clientPerfMs: handle.stoppedPerf ?? performance.now(),
        stopPerf: handle.stoppedPerf, stopTriggerPerf: handle.stopTriggerPerf,
      }]);
      this.emit();
    });
    this.emit();
  }

  private reportEvents(events: any[]): void {
    if (!this.vsId || events.length === 0) return;
    void api.post(`/voice/sessions/${this.vsId}/events`, { endpointId: this.endpointId, events })
      .catch(() => undefined); // 记录上报失败不影响播报；验收另有页面录音与本地时间线
  }
}

// React 订阅钩子：版本号变化触发重渲染
export function useVoiceClient(client: VoiceSessionClient): number {
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}
