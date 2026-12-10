// 双端语音指引核心：
//  - VoiceSession 绑定一个业务办理单与“第几位顾客”序称（不含姓名/凭据）；
//  - VoiceEvidence 是“可证结果”的证据流，rank 为设备指令侧权威序次，
//    归约只采纳 rank 更大的最新结果；晚到的较早序次回执记 stale，绝不回退播报；
//  - TransferTicket + lease_rev 实现柜端/手机的移交与“同一办理同一时刻只有一端播放”；
//  - VoicePlayRecord 落库设备侧播报/重听/停止/传输记录，供与实际录音核对；
//  - 业务状态（开门/留物/落锁）由真实办理事实投影为规范语音状态。

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Broker, BrokerEvent } from './bus';
import { currentItems } from './domain';

export type VoiceState =
  | 'pending_confirmation'
  | 'opened_items_remain'
  | 'locked'
  | 'next_step';

export interface VoiceClipMeta {
  state: VoiceState;
  utteranceId: string;
  file: string;
  label: string;
  textTemplate: string;
}

// 与 scripts/gen-voice-audio.mjs 的 CATALOG 一一对应（文件/文案必须一致，验收会交叉校验）
export const VOICE_CATALOG: VoiceClipMeta[] = [
  {
    state: 'pending_confirmation',
    utteranceId: 'voice-pending',
    file: 'voice-pending.wav',
    label: '仍待确认',
    textTemplate: '{customer}，格口 {locker}：寄存指令已发出，设备回执仍待确认，请稍候，可随时点重听。',
  },
  {
    state: 'opened_items_remain',
    utteranceId: 'voice-items-remain',
    file: 'voice-items-remain.wav',
    label: '门已开但格内留物',
    textTemplate: '{customer}，格口 {locker}：柜门已打开，回执显示格内已有物品，请确认物品放好后，点击关门落锁。',
  },
  {
    state: 'locked',
    utteranceId: 'voice-locked',
    file: 'voice-locked.wav',
    label: '已落锁',
    textTemplate: '{customer}，格口 {locker}：柜门已关闭并落锁，本次操作结果已确认，请按屏幕提示进行下一步；语音不会播报回执码。',
  },
  {
    state: 'next_step',
    utteranceId: 'voice-next',
    file: 'voice-next.wav',
    label: '正常下一步',
    textTemplate: '{customer}，格口 {locker}：柜门已打开，请放入登记的物品，然后点击「已放入，关门落锁」。',
  },
];

export const clipOfState = (state: string): VoiceClipMeta =>
  VOICE_CATALOG.find((c) => c.state === state) ?? VOICE_CATALOG[0];

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
export function chineseOrdinal(n: number): string {
  if (n <= 0) return '零';
  if (n < 10) return CN_DIGITS[n];
  if (n === 10) return '十';
  if (n < 20) return `十${CN_DIGITS[n - 10]}`;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${CN_DIGITS[tens]}十${ones ? CN_DIGITS[ones] : ''}`;
}

export function renderVoiceText(state: string, customerLabel: string, lockerId: string): string {
  return clipOfState(state)
    .textTemplate.replaceAll('{customer}', customerLabel)
    .replaceAll('{locker}', lockerId);
}

export interface VoiceEventInput {
  rank: number;
  state: VoiceState;
  commandId?: string;
  source?: 'created' | 'business' | 'device_receipt' | 'drill_receipt';
  eventId?: string;
  payload?: Record<string, unknown>;
  text?: string;
}

export interface ClientPlayEvent {
  kind: string;
  endpointId?: string;
  segmentId?: string;
  utteranceId?: string;
  state?: string;
  revision?: number;
  reason?: string;
  clientPerfMs?: number;
  clientWallAt?: string;
  audioUrl?: string;
  fetchStartPerf?: number;
  fetchEndPerf?: number;
  fetchMs?: number;
  bytes?: number;
  soundStartPerf?: number;
  stopPerf?: number;
  stopTriggerPerf?: number;
  detail?: Record<string, unknown>;
}

interface VoiceRow {
  id: string;
  business_session_id: string;
  touch_id: string;
  customer_ordinal: number;
  customer_label: string;
  locker_id: string;
  status: 'active' | 'superseded' | 'closed';
  current_state: VoiceState;
  current_utterance_id: string;
  current_revision: number;
  latest_rank: number;
  owner_endpoint: string | null;
  owner_role: 'cabinet' | 'phone' | null;
  lease_rev: number;
  context: Record<string, unknown>;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
}

function dto(row: VoiceRow) {
  const clip = clipOfState(row.current_state);
  return {
    id: row.id,
    businessSessionId: row.business_session_id,
    touchId: row.touch_id,
    customerOrdinal: row.customer_ordinal,
    customerLabel: row.customer_label,
    lockerId: row.locker_id,
    status: row.status,
    currentRevision: row.current_revision,
    latestRank: row.latest_rank,
    current: {
      state: row.current_state,
      utteranceId: row.current_utterance_id,
      file: clip.file,
      label: clip.label,
      text: renderVoiceText(row.current_state, row.customer_label, row.locker_id),
    },
    lease: {
      ownerEndpoint: row.owner_endpoint,
      ownerRole: row.owner_role,
      leaseRev: row.lease_rev,
    },
    context: row.context ?? {},
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class VoiceManager {
  private refreshTimers = new Map<string, NodeJS.Timeout>();
  private handler: ((e: BrokerEvent) => void) | null = null;

  constructor(private readonly pool: Pool, private readonly broker: Broker) {}

  start(): void {
    this.handler = (e: BrokerEvent) => this.onBrokerEvent(e);
    this.broker.subscribe(this.handler);
  }

  close(): void {
    // Broker 由 main 在关闭流程中统一 close（本地总线 removeAllListeners / Redis 退出）
    this.handler = null;
    for (const t of this.refreshTimers.values()) clearTimeout(t);
    this.refreshTimers.clear();
  }

  // 业务事件 → 防抖投影（等事务提交与设备状态落库）
  private onBrokerEvent(e: BrokerEvent): void {
    const relevant = [
      'command.updated', 'command.confirmed', 'command.rejected',
      'session.updated', 'session.completed', 'receipt.issued', 'locker.updated',
    ];
    if (!relevant.includes(e.type)) return;
    const sessionId =
      (e.session as any)?.id ??
      (e.command as any)?.sessionId ??
      (e.receipt as any)?.sessionId ??
      null;
    if (!sessionId) return;
    const existing = this.refreshTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.refreshTimers.delete(sessionId);
      this.projectBusiness(sessionId).catch((err) => console.error('[voice] project failed', err.message));
    }, 55);
    t.unref?.();
    this.refreshTimers.set(sessionId, t);
  }

  // 从真实办理事实投影规范语音状态
  async projectBusiness(businessSessionId: string): Promise<void> {
    const vsRes = await this.pool.query(
      "SELECT * FROM voice_session WHERE business_session_id=$1 AND status='active'",
      [businessSessionId],
    );
    const vs = vsRes.rows[0] as VoiceRow | undefined;
    if (!vs) return;
    const state = await this.computeProjectedState(businessSessionId);
    if (!state || state === vs.current_state) return;
    const rankRes = await this.pool.query(
      'SELECT COALESCE(MAX(rank),0)+1 AS n FROM voice_evidence WHERE voice_session_id=$1',
      [vs.id],
    );
    const rank = Number(rankRes.rows[0].n);
    await this.ingestEvidence(vs.id, { rank, state, source: 'business' });
  }

  private async computeProjectedState(sessionId: string): Promise<VoiceState | null> {
    const sRes = await this.pool.query('SELECT * FROM session WHERE id=$1', [sessionId]);
    const session = sRes.rows[0];
    if (!session) return null;
    const cmds = (await this.pool.query(
      'SELECT * FROM device_command WHERE session_id=$1 ORDER BY seq, id', [sessionId],
    )).rows;
    const latest = cmds[cmds.length - 1];
    const items = await currentItems(this.pool, sessionId);
    const itemTotal = items.reduce((a: number, i: { qty: number }) => a + i.qty, 0);
    if (session.status === 'completed') return 'locked';
    if (!latest) return 'pending_confirmation';
    switch (latest.stage) {
      case 'deposit_open':
        if (latest.status === 'pending') return 'pending_confirmation';
        return itemTotal > 0 ? 'opened_items_remain' : 'next_step';
      case 'deposit_lock':
        if (latest.status === 'pending') return itemTotal > 0 ? 'opened_items_remain' : 'pending_confirmation';
        return 'locked';
      case 'mid_open':
      case 'release_open':
        if (latest.status === 'pending') return 'pending_confirmation';
        return itemTotal > 0 ? 'opened_items_remain' : 'next_step';
      case 'mid_lock':
      case 'release_lock':
        if (latest.status === 'pending') return 'pending_confirmation';
        return 'locked';
      default:
        return 'next_step';
    }
  }

  // 柜端发起：幂等创建/取回语音会话，并把同一柜端上一位顾客的旧会话作废
  async createSession(p: {
    businessSessionId: string;
    touchId: string;
    endpointId?: string;
    items?: unknown;
  }): Promise<{ snapshot: any; superseded: string[] }> {
    const endpointId = p.endpointId || `cabinet:${p.touchId}`;
    const existed = await this.pool.query(
      'SELECT * FROM voice_session WHERE business_session_id=$1', [p.businessSessionId],
    );
    if ((existed.rowCount ?? 0) > 0) {
      return { snapshot: await this.snapshotOf(existed.rows[0].id), superseded: [] };
    }

    const sRes = await this.pool.query('SELECT id, locker_id, touch_id FROM session WHERE id=$1', [p.businessSessionId]);
    if (sRes.rowCount === 0) throw voiceError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    const sessionRow = sRes.rows[0];

    const ordRes = await this.pool.query('SELECT COALESCE(MAX(customer_ordinal),0)+1 AS n FROM voice_session');
    const ordinal = Number(ordRes.rows[0].n);
    const customerLabel = `第${chineseOrdinal(ordinal)}位顾客`;
    const id = `vs_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const initialState = await this.computeProjectedState(p.businessSessionId) ?? 'pending_confirmation';
    const clip = clipOfState(initialState);
    const context = { items: Array.isArray(p.items) ? p.items : [], createdAt: new Date().toISOString() };

    const superseded: string[] = [];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO voice_session(id, business_session_id, touch_id, customer_ordinal, customer_label,
           locker_id, status, current_state, current_utterance_id, current_revision, latest_rank,
           owner_endpoint, owner_role, lease_rev, context)
         VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,1,0,$9,'cabinet',1,$10)`,
        [id, p.businessSessionId, p.touchId, ordinal, customerLabel, sessionRow.locker_id,
          initialState, clip.utteranceId, endpointId, JSON.stringify(context)],
      );
      await client.query(
        `INSERT INTO voice_evidence(voice_session_id, revision, rank, state, utterance_id, source, accepted, text, payload)
         VALUES ($1,1,0,$2,$3,'created',true,$4,'{}'::jsonb)`,
        [id, initialState, clip.utteranceId, renderVoiceText(initialState, customerLabel, sessionRow.locker_id)],
      );
      // 换下一人：同一柜端终端上仍 active 的旧语音会话全部作废，旧工单失效
      const old = await client.query(
        "SELECT id FROM voice_session WHERE touch_id=$1 AND status='active' AND id<>$2 FOR UPDATE",
        [p.touchId, id],
      );
      for (const r of old.rows) {
        superseded.push(r.id);
        await client.query(
          "UPDATE voice_session SET status='superseded', superseded_by=$1, updated_at=now() WHERE id=$2",
          [id, r.id],
        );
        await client.query(
          "UPDATE voice_transfer_ticket SET status='revoked' WHERE voice_session_id=$1 AND status='open'",
          [r.id],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    this.broker.publish({
      type: 'voice.state',
      voiceSessionId: id,
      revision: 1,
      rank: 0,
      state: initialState,
      utteranceId: clip.utteranceId,
      file: clip.file,
      label: clip.label,
      text: renderVoiceText(initialState, customerLabel, sessionRow.locker_id),
      customerLabel,
      lockerId: sessionRow.locker_id,
      source: 'created',
    });
    for (const oldId of superseded) {
      this.broker.publish({
        type: 'voice.invalidated',
        voiceSessionId: oldId,
        reason: 'next_customer',
        by: id,
        at: new Date().toISOString(),
      });
    }
    return { snapshot: await this.snapshotOf(id), superseded };
  }

  async snapshotOf(vsId: string): Promise<any> {
    const r = await this.pool.query('SELECT * FROM voice_session WHERE id=$1', [vsId]);
    if (r.rowCount === 0) return null;
    return { voice: dto(r.rows[0] as VoiceRow), catalog: VOICE_CATALOG };
  }

  async getSnapshot(vsId: string): Promise<any> {
    return this.snapshotOf(vsId);
  }

  // 创建移交工单（柜端→手机 或 手机→柜端）
  async createTransfer(vsId: string, p: { endpointId: string; targetRole: 'cabinet' | 'phone' }): Promise<any> {
    const vs = (await this.pool.query('SELECT * FROM voice_session WHERE id=$1', [vsId])).rows[0] as VoiceRow | undefined;
    if (!vs) throw voiceError(404, 'VOICE_SESSION_NOT_FOUND', '语音会话不存在');
    if (vs.status !== 'active') throw voiceError(409, 'VOICE_SESSION_CLOSED', '该顾客的语音指引已结束');
    const token = `vt_${randomUUID().replace(/-/g, '')}`;
    await this.pool.query(
      `INSERT INTO voice_transfer_ticket(token, voice_session_id, target_role, status, created_by_endpoint, lease_rev)
       VALUES ($1,$2,$3,'open',$4,$5)`,
      [token, vsId, p.targetRole, p.endpointId, vs.lease_rev],
    );
    this.broker.publish({
      type: 'voice.transfer',
      voiceSessionId: vsId,
      token,
      ticketId: token,
      targetRole: p.targetRole,
      createdBy: p.endpointId,
      leaseRev: vs.lease_rev,
    });
    return {
      token,
      handoverUrl: `/#/phone?h=${token}`,
      targetRole: p.targetRole,
      snapshot: await this.snapshotOf(vsId),
    };
  }

  async getTicket(token: string): Promise<{ ticket: any; snapshot: any } | null> {
    const t = (await this.pool.query('SELECT * FROM voice_transfer_ticket WHERE token=$1', [token])).rows[0];
    if (!t) return null;
    const snapshot = await this.snapshotOf(t.voice_session_id);
    return { ticket: t, snapshot };
  }

  // 接受移交：租约易主，广播 voice.lease；旧端据此在 150ms 内停止
  async acceptTicket(token: string, endpointId: string): Promise<any> {
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const tRes = await client.query('SELECT * FROM voice_transfer_ticket WHERE token=$1 FOR UPDATE', [token]);
      const ticket = tRes.rows[0];
      if (!ticket) throw voiceError(404, 'TICKET_NOT_FOUND', '移交令牌不存在');
      const vsRes = await client.query('SELECT * FROM voice_session WHERE id=$1 FOR UPDATE', [ticket.voice_session_id]);
      const vs = vsRes.rows[0] as VoiceRow;
      if (!vs) throw voiceError(404, 'VOICE_SESSION_NOT_FOUND', '语音会话不存在');
      if (vs.status !== 'active') {
        await client.query("UPDATE voice_transfer_ticket SET status='revoked' WHERE token=$1", [token]);
        await client.query('COMMIT'); committed = true;
        throw voiceError(409, 'VOICE_SESSION_CLOSED', '该顾客的语音指引已失效，重听入口已关闭');
      }
      if (ticket.status === 'accepted') {
        // 同一令牌重复接受（如脚本重试）：幂等返回当前快照，不重复 bump
        await client.query('COMMIT'); committed = true;
        return { ticket, snapshot: await this.snapshotOf(vs.id), idempotent: true };
      }
      if (ticket.status !== 'open') throw voiceError(409, 'TICKET_STATE_INVALID', `移交令牌状态 ${ticket.status}`);
      const newRev = vs.lease_rev + 1;
      await client.query(
        `UPDATE voice_transfer_ticket SET status='accepted', accepted_by_endpoint=$1,
           lease_rev=$2, accepted_at=now() WHERE token=$3`,
        [endpointId, newRev, token],
      );
      await client.query(
        'UPDATE voice_session SET owner_endpoint=$1, owner_role=$2, lease_rev=$3, updated_at=now() WHERE id=$4',
        [endpointId, ticket.target_role, newRev, vs.id],
      );
      await client.query('COMMIT'); committed = true;

      this.broker.publish({
        type: 'voice.lease',
        voiceSessionId: vs.id,
        ownerEndpoint: endpointId,
        ownerRole: ticket.target_role,
        leaseRev: newRev,
        reason: 'handover',
        token,
      });
      return { ticket: { ...ticket, status: 'accepted', accepted_by_endpoint: endpointId, lease_rev: newRev }, snapshot: await this.snapshotOf(vs.id) };
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  // 证据归约：只采纳 rank 更大的最新可证结果；旧序次晚到回执记 stale 且不改变播报
  async ingestEvidence(vsId: string, input: VoiceEventInput): Promise<{
    accepted: boolean; outcome: string; revision?: number; state?: string; latestRank?: number;
  }> {
    if (!VOICE_CATALOG.some((c) => c.state === input.state)) {
      throw voiceError(400, 'BAD_VOICE_STATE', `未知语音状态 ${input.state}`);
    }
    const clip = clipOfState(input.state);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const vsRes = await client.query('SELECT * FROM voice_session WHERE id=$1 FOR UPDATE', [vsId]);
      const vs = vsRes.rows[0] as VoiceRow | undefined;
      if (!vs) throw voiceError(404, 'VOICE_SESSION_NOT_FOUND', '语音会话不存在');
      if (vs.status !== 'active') {
        await client.query('COMMIT');
        return { accepted: false, outcome: 'session_closed', latestRank: vs.latest_rank };
      }
      if (input.eventId) {
        const dup = await client.query('SELECT 1 FROM voice_evidence WHERE event_id=$1', [input.eventId]);
        if ((dup.rowCount ?? 0) > 0) {
          await client.query('COMMIT');
          return { accepted: false, outcome: 'duplicate', latestRank: vs.latest_rank };
        }
      }
      const text = input.text || renderVoiceText(input.state, vs.customer_label, vs.locker_id);

      if (input.rank <= vs.latest_rank) {
        await client.query(
          `INSERT INTO voice_evidence(voice_session_id, event_id, revision, rank, state, utterance_id,
             command_id, source, accepted, stale_reason, payload, text)
           VALUES ($1,$2,0,$3,$4,$5,$6,$7,false,'older_sequence',$8,$9)`,
          [vsId, input.eventId ?? null, input.rank, input.state, clip.utteranceId,
            input.commandId ?? null, input.source ?? 'drill_receipt', JSON.stringify(input.payload ?? {}), text],
        );
        await client.query('COMMIT');
        this.broker.publish({
          type: 'voice.evidence.stale',
          voiceSessionId: vsId,
          rank: input.rank,
          latestRank: vs.latest_rank,
          state: input.state,
          utteranceId: clip.utteranceId,
          commandId: input.commandId ?? null,
          reason: 'older_sequence',
        });
        return { accepted: false, outcome: 'older_sequence', latestRank: vs.latest_rank, state: vs.current_state };
      }

      const revision = vs.current_revision + 1;
      await client.query(
        `UPDATE voice_session SET current_state=$1, current_utterance_id=$2, current_revision=$3,
           latest_rank=$4, updated_at=now() WHERE id=$5`,
        [input.state, clip.utteranceId, revision, input.rank, vsId],
      );
      await client.query(
        `INSERT INTO voice_evidence(voice_session_id, event_id, revision, rank, state, utterance_id,
           command_id, source, accepted, stale_reason, payload, text)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,'',$9,$10)`,
        [vsId, input.eventId ?? null, revision, input.rank, input.state, clip.utteranceId,
          input.commandId ?? null, input.source ?? 'drill_receipt', JSON.stringify(input.payload ?? {}), text],
      );
      await client.query('COMMIT');

      this.broker.publish({
        type: 'voice.state',
        voiceSessionId: vsId,
        revision,
        rank: input.rank,
        state: input.state,
        utteranceId: clip.utteranceId,
        file: clip.file,
        label: clip.label,
        text,
        customerLabel: vs.customer_label,
        lockerId: vs.locker_id,
        commandId: input.commandId ?? null,
        source: input.source ?? 'drill_receipt',
      });
      return { accepted: true, outcome: 'applied', revision, state: input.state, latestRank: input.rank };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // 客户端设备记录批量上报（播放开始/停止/重听点击/音频传输等）
  async recordEvents(vsId: string, events: ClientPlayEvent[]): Promise<number> {
    const vs = await this.pool.query('SELECT id FROM voice_session WHERE id=$1', [vsId]);
    if (vs.rowCount === 0) throw voiceError(404, 'VOICE_SESSION_NOT_FOUND', '语音会话不存在');
    let n = 0;
    for (const e of events.slice(0, 200)) {
      const endpointId = String(e.endpointId ?? 'unknown').slice(0, 80);
      const role = endpointId.startsWith('phone') ? 'phone' : 'cabinet';
      await this.pool.query(
        `INSERT INTO voice_play_record(voice_session_id, endpoint_id, role, kind, segment_id, utterance_id,
           state, revision, reason, client_perf_ms, client_wall_at, audio_url, fetch_start_perf,
           fetch_end_perf, fetch_ms, bytes, sound_start_perf, stop_perf, stop_trigger_perf, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [vsId, endpointId, role, String(e.kind).slice(0, 40), e.segmentId ?? null, e.utteranceId ?? null,
          e.state ?? null, e.revision ?? null, String(e.reason ?? '').slice(0, 120),
          numOrNull(e.clientPerfMs), e.clientWallAt ? new Date(e.clientWallAt) : null,
          e.audioUrl ?? null, numOrNull(e.fetchStartPerf), numOrNull(e.fetchEndPerf),
          numOrNull(e.fetchMs), Number.isFinite(e.bytes as number) ? Number(e.bytes) : null,
          numOrNull(e.soundStartPerf), numOrNull(e.stopPerf), numOrNull(e.stopTriggerPerf),
          JSON.stringify(e.detail ?? {})],
      );
      n += 1;
    }
    return n;
  }

  async listRecords(vsId: string): Promise<any[]> {
    const r = await this.pool.query(
      'SELECT * FROM voice_play_record WHERE voice_session_id=$1 ORDER BY id', [vsId],
    );
    return r.rows;
  }

  async listSessions(): Promise<any[]> {
    const r = await this.pool.query(
      `SELECT v.*, s.status AS business_status FROM voice_session v
       LEFT JOIN session s ON s.id=v.business_session_id ORDER BY v.customer_ordinal, v.created_at`,
    );
    return r.rows.map((row) => ({ ...dto(row as VoiceRow), businessStatus: row.business_status }));
  }

  async listEvidence(vsId: string): Promise<any[]> {
    const r = await this.pool.query(
      'SELECT * FROM voice_evidence WHERE voice_session_id=$1 ORDER BY id', [vsId],
    );
    return r.rows;
  }
}

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function voiceError(status: number, code: string, message: string): Error & { status: number; code: string } {
  const e = new Error(message) as Error & { status: number; code: string };
  e.status = status;
  e.code = code;
  return e;
}
