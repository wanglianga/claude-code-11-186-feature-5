import { useEffect, useRef, useState } from 'react';
import { TOUCH_ID } from '../lib/api';
import { VoiceSessionClient, useVoiceClient } from '../lib/voice-client';

// 柜端语音指引面板：挂在 DepositFlow「开门放入」步骤。
// 柜端是默认播放租约持有者；可重听、可把当前办理移交顾客手机、可接受手机回移。
// 所有计时/录音经 window.__VOICE__ 暴露给双 Chromium 演练脚本。
export default function VoicePanel({ businessSessionId, items }: { businessSessionId: string; items?: unknown }) {
  const clientRef = useRef<VoiceSessionClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new VoiceSessionClient({ role: 'cabinet', endpointId: `cabinet:${TOUCH_ID}` });
  }
  const client = clientRef.current;
  useVoiceClient(client);

  const [handover, setHandover] = useState<{ token: string; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    let alive = true;
    void client.startCabinet(businessSessionId, itemsRef.current).catch((e) => {
      if (alive) console.error('[voice-panel] start failed', e);
    });
    return () => {
      alive = false;
      // 面板随步骤卸载时释放音频图；会话本身在服务端仍有效（手机可继续）
      client.destroy();
    };
    // 仅按业务办理单挂载一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessSessionId]);

  const state = client.current?.state ?? 'pending_confirmation';
  const owner = client.isOwner();
  const lastSeg = client.segments[client.segments.length - 1];
  const playing = !!lastSeg && !lastSeg.final;

  const onReplay = async () => {
    client.engine.unlock();
    await client.replay();
  };

  const onHandover = async () => {
    client.engine.unlock();
    setBusy(true);
    try {
      const res = await client.requestTransfer('phone');
      const url = `${location.origin}${res.handoverUrl}`;
      setHandover({ token: res.token, url });
    } catch (e) {
      console.error('[voice-panel] handover failed', e);
    } finally {
      setBusy(false);
    }
  };

  const onAcceptBack = async () => {
    client.engine.unlock();
    const ticket = client.pendingTicket?.token;
    if (ticket) await client.acceptTransfer(ticket);
  };

  if (!client.active) {
    return (
      <section className="voice-panel voice-panel-dead" data-testid="voice-panel" data-vs={client.vsId}
        data-state={state} data-active="false" data-owner="no">
        <div className="voice-dead" data-testid="voice-expired">
          上一位顾客的语音指引已结束，旧语音与重听入口已失效。
        </div>
      </section>
    );
  }

  return (
    <section
      className={`voice-panel ${playing ? 'is-playing' : ''}`}
      data-testid="voice-panel"
      data-vs={client.vsId}
      data-state={state}
      data-active="true"
      data-owner={owner ? 'yes' : 'no'}
      data-playing={playing ? 'true' : 'false'}
      data-lease-rev={client.leaseRev}
    >
      <div className="voice-head">
        <span className="voice-title">🔊 语音指引 · 柜端</span>
        <span className={`voice-state-chip voice-state-${state}`} data-testid="voice-state-label">
          {client.current?.label ?? '仍待确认'}
        </span>
        <span className="voice-owner" data-testid="voice-lease-status" data-owner={owner ? 'cabinet' : 'phone'}>
          {owner ? '● 当前由柜端播报' : `○ 已移交手机（${client.ownerRole ?? 'phone'}）`}
        </span>
        <span className="voice-bars" aria-hidden="true"><i /><i /><i /><i /></span>
      </div>

      <p className="voice-sentence" data-testid="voice-sentence" aria-live="polite">
        {client.current?.text ?? '正在获取当前办理结果…'}
      </p>

      <div className="voice-actions">
        <button
          type="button"
          className="btn btn-primary voice-replay-btn"
          data-testid="voice-replay"
          data-enabled={owner ? 'true' : 'false'}
          disabled={!owner}
          onClick={onReplay}
        >
          🔁 重听当前播报
        </button>
        <button
          type="button"
          className="btn btn-green voice-handover-btn"
          data-testid="voice-handover"
          disabled={busy}
          onClick={onHandover}
        >
          {busy ? '正在生成移交链接…' : '📱 移交到我的手机'}
        </button>
      </div>

      {!owner && (
        <p className="voice-hint" data-testid="voice-handover-hint">
          语音播放权已在手机端；柜端重听暂不可用，可由手机端重听或把语音移回柜端。
        </p>
      )}

      {handover && (
        <div className="voice-handover-link-box" data-testid="voice-handover-box">
          <span className="voice-handover-label">顾客手机打开以下链接接力收听（同一办理、最新可证结果）：</span>
          <a
            className="voice-handover-link"
            data-testid="voice-handover-link"
            data-token={handover.token}
            href={handover.url}
            target="_blank"
            rel="noreferrer"
          >
            {handover.url}
          </a>
        </div>
      )}

      {client.pendingTicket?.targetRole === 'cabinet' && (
        <div className="voice-transfer-banner" data-testid="cabinet-transfer-banner">
          <span>手机端请求把语音移回柜端。</span>
          <button type="button" className="btn btn-primary btn-sm" data-testid="cabinet-accept-transfer" onClick={onAcceptBack}>
            接受移回并播报
          </button>
        </div>
      )}
    </section>
  );
}
