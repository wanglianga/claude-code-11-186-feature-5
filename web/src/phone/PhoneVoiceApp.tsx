import { useCallback, useEffect, useRef, useState } from 'react';
import { useRoute, parseRoute } from '../lib/router';
import { api, uuid, type SessionDetail } from '../lib/api';
import { realtime } from '../lib/realtime';
import { VoiceSessionClient, useVoiceClient } from '../lib/voice-client';
import { toast } from '../components/kit';

// 顾客自己的手机端：通过柜端移交链接 #/phone?h=<ticket> 接入同一次办理。
// 与柜端是两个独立 Chromium 会话；同一语音会话、同一最新可证结果、同一播放租约。
export default function PhoneVoiceApp() {
  const route = useRoute();
  const { query } = parseRoute(route);
  const token = query.h || query.token || '';

  const clientRef = useRef<VoiceSessionClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new VoiceSessionClient({ role: 'phone' });
  }
  const client = clientRef.current;
  useVoiceClient(client);
  const [joinError, setJoinError] = useState('');
  const [joined, setJoined] = useState(false);

  useEffect(() => {
    realtime.connect();
    if (!token) {
      setJoinError('缺少移交令牌：请在柜端点击「移交到我的手机」并打开生成的链接。');
      return;
    }
    let alive = true;
    client.mark('phone-page-load');
    client.joinPhone(token)
      .then(() => { if (alive) setJoined(true); })
      .catch((e: any) => {
        if (alive) setJoinError(e?.message || '接手失败，移交链接可能已失效');
      });
    return () => { alive = false; };
    // 令牌在页面生命周期内不变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => () => client.destroy(), [client]);

  const state = client.current?.state ?? 'pending_confirmation';
  const owner = client.isOwner();
  const lastSeg = client.segments[client.segments.length - 1];
  const playing = !!lastSeg && !lastSeg.final;

  const onReplay = async () => {
    client.engine.unlock();
    await client.replay();
  };

  const onHandoverBack = async () => {
    client.engine.unlock();
    try {
      await client.requestTransfer('cabinet');
      toast('已请求移回柜端，请在柜屏点击「接受移回」', 'info', 2600);
    } catch (e: any) {
      toast(e?.message || '移交失败', 'error');
    }
  };

  const onAcceptTransfer = async () => {
    client.engine.unlock();
    const t = client.pendingTicket?.token;
    if (t) await client.acceptTransfer(t);
  };

  if (joinError && !client.vsId) {
    return (
      <div className="phone-shell" data-testid="phone-voice-app" data-ready="false" data-error={joinError}>
        <div className="phone-card">
          <div className="phone-logo">📱</div>
          <h1>手机语音接力</h1>
          <p className="phone-error" data-testid="phone-join-error">{joinError}</p>
        </div>
      </div>
    );
  }

  if (!client.active) {
    return (
      <div className="phone-shell" data-testid="phone-voice-app" data-ready={joined ? 'true' : 'false'}
        data-vs={client.vsId} data-state={state} data-active="false" data-owner="no">
        <div className="phone-card phone-dead-card">
          <div className="phone-logo">🔇</div>
          <h1>本次语音已结束</h1>
          <div className="phone-expired" data-testid="phone-voice-expired">
            已切换到下一位顾客，上一笔办理的语音与重听入口均已失效。
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="phone-shell" data-testid="phone-voice-app" data-ready={joined ? 'true' : 'false'}
      data-vs={client.vsId} data-business-session={client.businessSessionId}
      data-state={state} data-active="true" data-owner={owner ? 'yes' : 'no'}
      data-playing={playing ? 'true' : 'false'} data-lease-rev={client.leaseRev}>
      <div className="phone-card">
        <header className="phone-top">
          <span className="phone-brand">📱 顾客手机 · 语音接力</span>
          <span className={`phone-ws ${realtime.connected ? 'on' : 'off'}`} data-testid="phone-ws-status"
            data-state={realtime.connected ? 'on' : 'off'} />
        </header>

        <div className={`phone-state-chip voice-state-${state}`} data-testid="phone-voice-state-label">
          {client.current?.label ?? '正在取得结果…'}
        </div>

        <p className="phone-sentence" data-testid="phone-voice-sentence" aria-live="polite">
          {client.current?.text ?? '正在接手柜前办理、获取最新可证结果…'}
        </p>

        <div className="phone-bars" data-playing={playing ? 'true' : 'false'} aria-hidden="true">
          <i /><i /><i /><i /><i />
        </div>

        <div className="phone-actions">
          <button
            type="button"
            className="phone-btn phone-btn-replay"
            data-testid="phone-voice-replay"
            data-enabled={owner ? 'true' : 'false'}
            disabled={!owner}
            onClick={onReplay}
          >
            🔁 重听
          </button>
          <button
            type="button"
            className="phone-btn phone-btn-handover"
            data-testid="phone-handover-back"
            onClick={onHandoverBack}
          >
            🖥️ 移回柜端
          </button>
        </div>

        {!owner && (
          <p className="phone-hint" data-testid="phone-owner-hint">当前播报权在柜端，接受移回后可在手机重听。</p>
        )}

        {client.pendingTicket?.targetRole === 'phone' && (
          <div className="phone-transfer-banner" data-testid="phone-transfer-banner">
            <span>柜端请求把语音移交给本手机。</span>
            <button type="button" className="phone-btn phone-btn-accept" data-testid="phone-accept-transfer"
              onClick={onAcceptTransfer}>
              接受接手并播报
            </button>
          </div>
        )}

        <PhoneHandlePanel client={client} />

        <p className="phone-policy">语音只播报顾客序称与格口的可证结果和下一步，不读姓名、回执码或 PIN。</p>
      </div>
    </div>
  );
}

// 手机端办理区：让“自己的手机”也能完成当前下一步操作（如初存放入后关门落锁）。
function PhoneHandlePanel({ client }: { client: VoiceSessionClient }) {
  const businessSessionId = client.businessSessionId;
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!businessSessionId) return;
    try {
      setDetail(await api.get<SessionDetail>(`/touch/sessions/${businessSessionId}`));
    } catch { /* 轮询下一轮 */ }
  }, [businessSessionId]);

  useEffect(() => {
    if (!businessSessionId) return;
    void refresh();
    const unsub = realtime.subscribe((e: any) => {
      if (e.session?.id === businessSessionId || e.command?.sessionId === businessSessionId || e.receipt?.sessionId === businessSessionId) {
        void refresh();
      }
    });
    const timer = setInterval(() => void refresh(), 600);
    return () => { unsub(); clearInterval(timer); };
  }, [businessSessionId, refresh]);

  if (!businessSessionId) return null;

  const openCmd = detail?.commands.find((c) => c.stage === 'deposit_open');
  const lockCmd = detail?.commands.find((c) => c.stage === 'deposit_lock');
  const doorReady = openCmd?.status === 'confirmed';
  const locked = lockCmd?.status === 'confirmed';
  const items = (client.snapshot?.voice.context?.items as Array<{ name: string; qty: number }> | undefined) ?? [];

  const place = async () => {
    setBusy(true);
    client.engine.unlock();
    try {
      await api.post(`/touch/sessions/${businessSessionId}/place`, {
        requestId: uuid(),
        items: items.length ? items : [{ name: '寄存物品', qty: 1 }],
      });
      await refresh();
      toast('已登记放入并发出关门落锁指令', 'ok', 2200);
    } catch (e: any) {
      toast(e?.message || '操作失败，请在柜端办理', 'error', 3600);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="phone-handle" data-testid="phone-handle" data-stage={
      !detail ? 'loading' : detail.session.status === 'completed' ? 'completed' : locked ? 'locked' : doorReady ? 'open' : 'waiting'
    }>
      <h2>本手机也可办理</h2>
      <div className="phone-kv">
        <span>格口</span><b data-testid="phone-locker-id">{client.lockerId || detail?.locker?.id || '—'}</b>
      </div>
      {!detail ? (
        <p className="phone-muted">正在加载办理状态…</p>
      ) : detail.session.status === 'completed' || locked ? (
        <p className="phone-handle-done" data-testid="phone-handle-locked">🔒 柜格已落锁，结果已确认。回执码请在柜屏/取件凭证上查看，语音不会播报。</p>
      ) : doorReady && !lockCmd ? (
        <>
          <p className="phone-muted">柜门已打开{items.length ? `，待放入：${items.map((i) => `${i.name}×${i.qty}`).join('、')}` : ''}。</p>
          <button type="button" className="phone-btn phone-btn-place" data-testid="phone-place" disabled={busy} onClick={place}>
            {busy ? '正在提交…' : '📦 我已放好物品，关门落锁'}
          </button>
        </>
      ) : (
        <p className="phone-muted" data-testid="phone-handle-waiting">
          ⏳ {lockCmd ? '关门落锁指令已发出，等待设备确认…' : '开门指令仍待设备确认，请听语音提示…'}
        </p>
      )}
    </section>
  );
}
