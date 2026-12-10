import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { api, uuid, TOUCH_ID, STAGE_LABEL, type SessionDetail, type Command } from '../lib/api';
import { metrics } from '../lib/metrics';
import { realtime } from '../lib/realtime';
import { navigate } from '../lib/router';
import { toast, Spinner } from '../components/kit';

interface DoorTask { kind: 'mid' | 'release'; openCmdId: string }

export default function Workspace({ sessionId, recover }: { sessionId: string; recover: string }) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [doorTask, setDoorTask] = useState<DoorTask | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [addName, setAddName] = useState('背包');
  const [addQty, setAddQty] = useState(1);
  const guard = useRef(false);
  const readyMarked = useRef(false);

  const refresh = useCallback(async (id: string) => {
    if (guard.current) return;
    guard.current = true;
    try {
      const d = await api.get<SessionDetail>(`/touch/sessions/${id}`);
      setDetail(d);
      setLoadError('');
    } catch (e: any) {
      setLoadError(e?.message || '办理单加载失败');
    } finally {
      guard.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh(sessionId);
    if (recover) {
      api.post(`/touch/sessions/${sessionId}/recover`, {}).catch(() => undefined);
      api.post('/touch/desk/acquire', { touchId: TOUCH_ID, sessionId }).catch(() => undefined);
    }
  }, [sessionId, recover, refresh]);

  // 实时事件 + 轮询兜底
  useEffect(() => {
    const unsub = realtime.subscribe((e: any) => {
      if (e.session?.id === sessionId || e.command?.sessionId === sessionId || e.receipt?.sessionId === sessionId) {
        void refresh(sessionId);
      }
    });
    const timer = setInterval(() => void refresh(sessionId), 500);
    return () => { unsub(); clearInterval(timer); };
  }, [sessionId, refresh]);

  // 首次可操作：结算“找回请求 → 可继续操作”等待
  useLayoutEffect(() => {
    if (detail && !readyMarked.current) {
      readyMarked.current = true;
      metrics.consumeRecovery(!!detail.session.receiptCode);
    }
  }, [detail]);

  const session = detail?.session ?? null;
  const pending = detail?.pendingCommand ?? null;
  const completed = session?.status === 'completed';

  const action = async (fn: () => Promise<any>, okText?: string) => {
    setBusy(true);
    try {
      await fn();
      if (okText) toast(okText, 'ok', 1800);
    } catch (e: any) {
      toast(e?.message || '操作失败', 'error', 4200);
    } finally {
      setBusy(false);
    }
  };

  const onRetrieveOne = (name: string) =>
    action(async () => {
      metrics.click('retrieve-one');
      const res = await api.post<{ command: Command }>(`/touch/sessions/${sessionId}/retrieve-one`, {
        requestId: uuid(), itemName: name, qty: 1,
      });
      await refresh(sessionId);
      setDoorTask({ kind: 'mid', openCmdId: res.command.id });
    });

  const onAddItems = () =>
    action(async () => {
      metrics.click('add-items');
      const res = await api.post<{ command: Command }>(`/touch/sessions/${sessionId}/add-items`, {
        requestId: uuid(), items: [{ name: addName.trim() || '物品', qty: addQty }],
      });
      await refresh(sessionId);
      setShowAdd(false);
      setDoorTask({ kind: 'mid', openCmdId: res.command.id });
    });

  const onMidClose = () =>
    action(async () => {
      metrics.click('mid-close');
      await api.post(`/touch/sessions/${sessionId}/mid-close`, { requestId: uuid() });
      setDoorTask(null);
      await refresh(sessionId);
      toast('已关门落锁，剩余物品继续寄存，原回执不变', 'ok', 2600);
    });

  const onReleaseStart = () =>
    action(async () => {
      metrics.click('release-start');
      const res = await api.post<{ command: Command }>(`/touch/sessions/${sessionId}/release-start`, { requestId: uuid() });
      await refresh(sessionId);
      setDoorTask({ kind: 'release', openCmdId: res.command.id });
    });

  const onReleaseFinish = () =>
    action(async () => {
      metrics.click('release-finish');
      await api.post(`/touch/sessions/${sessionId}/release-finish`, { requestId: uuid() });
      setDoorTask(null);
      await refresh(sessionId);
      toast('已确认取空，正在关门并释放柜格…', 'info', 2200);
    });

  const stepAside = async () => {
    try { await api.post('/touch/desk/release', { touchId: TOUCH_ID, reason: 'return_later' }); } catch { /* noop */ }
    navigate('/');
  };

  if (!detail) {
    return (
      <section className="card center" data-testid="workspace-loading" style={{ padding: 60 }}>
        <Spinner size={34} />
        <p className="muted" style={{ marginTop: 14, fontSize: 18 }}>{loadError || '正在恢复办理…'}</p>
      </section>
    );
  }

  // 已最终释放
  if (completed) {
    return (
      <section className="card done-panel" data-testid="session-completed" data-session-id={sessionId}>
        <div className="big-check">✓</div>
        <h2 style={{ color: 'var(--navy)', margin: '0 0 8px', fontSize: 32 }}>办理已结束，柜格已释放</h2>
        <p className="muted" style={{ fontSize: 18 }}>
          单号 <span className="mono">{session?.id}</span> · 格口 {session?.lockerId} · 前台资源已放回待客页
        </p>
        <div className="row" style={{ justifyContent: 'center', marginTop: 26 }}>
          <button className="btn btn-primary btn-lg" data-testid="workspace-home" onClick={() => navigate('/')}>返回待客页</button>
        </div>
      </section>
    );
  }

  const openCmd = doorTask ? detail.commands.find((c) => c.id === doorTask.openCmdId) : null;
  const doorOpenConfirmed = openCmd?.status === 'confirmed';

  return (
    <section data-testid="resume-ready" data-session-id={sessionId} className="ws-grid">
      <div className="card">
        <div className="flow-head">
          <h2>续办办理单</h2>
          <span className="badge badge-blue" data-testid="ws-session-id">{session?.id}</span>
          <span className="badge badge-green" data-testid="ws-locker-id">格口 {session?.lockerId}</span>
        </div>

        {/* 原回执：有码必须准确显示原码；无码显示待核状态 */}
        <div className="ws-receipt" data-testid="receipt-panel">
          {session?.receiptCode ? (
            <div className="receipt-card" data-testid="original-receipt" data-has-receipt="true" style={{ margin: '0 0 14px', padding: '16px' }}>
              <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--muted)' }}>本单原回执码（始终不变）</div>
              <div className="receipt-code small" data-testid="original-receipt-code">{session.receiptCode}</div>
            </div>
          ) : (
            <div className="pending-banner" data-testid="receipt-missing" data-receipt-status="missing" style={{ background: 'var(--red-bg)', color: '#a52828', borderColor: '#f3b6b6', marginBottom: 14 }}>
              ⚠️ 未查询到原回执，本单已走「无回执待核」，核验前不生成任何回执码
            </div>
          )}
        </div>

        {pending && (
          <div className="pending-banner" data-testid="device-pending-banner" data-command-id={pending.id} data-stage={pending.stage} style={{ marginBottom: 14 }}>
            <Spinner className="dark" size={18} />
            <span>
              设备待确认：{STAGE_LABEL[pending.stage] ?? pending.stage}（{pending.kind}）· 指令 {pending.id.slice(0, 14)}…
              {pending.stage.includes('lock') ? '，确认后柜格状态才会落锁/释放' : '，等待柜机开门'}
            </span>
          </div>
        )}
        {!pending && (
          <div className="device-status-line" data-testid="device-status" data-state="confirmed" style={{ marginBottom: 12, color: '#0f7a50' }}>
            ✅ 柜机通道正常 · 当前柜门 {detail.locker.doorState === 'open' ? '开启' : '关闭'} / 锁 {detail.locker.lockState === 'locked' ? '已落锁' : '未锁'}
          </div>
        )}

        <h3 style={{ margin: '6px 0 10px', fontSize: 19 }}>格内物品（{detail.items.reduce((s, i) => s + i.qty, 0)} 件）</h3>
        <div data-testid="workspace-items">
          {detail.items.length === 0 && <div className="empty-state">格内已无物品，可直接最终释放</div>}
          {detail.items.map((it) => (
            <div className="ws-item-row" key={it.name} data-testid="ws-item" data-item={it.name}>
              <span className="ws-item-name">{it.name}</span>
              <span className="ws-item-qty">× {it.qty}</span>
              <span className="spacer" />
              <button
                className="btn btn-ghost btn-sm"
                data-testid="retrieve-one"
                data-item={it.name}
                disabled={busy || !!pending || !!doorTask}
                onClick={() => onRetrieveOne(it.name)}
              >
                取 1 件
              </button>
            </div>
          ))}
        </div>

        {showAdd && (
          <div className="card" style={{ background: '#f8fafd', boxShadow: 'none', margin: '10px 0', padding: 12 }} data-testid="add-form">
            <div className="row">
              <input aria-label="新增物品名称" value={addName} onChange={(e) => setAddName(e.target.value)} style={{ flex: 1, border: '1.5px solid var(--line)', borderRadius: 9, padding: '9px 12px', fontSize: 17 }} />
              <div className="qty-stepper">
                <button className="qty-btn" onClick={() => setAddQty(Math.max(1, addQty - 1))}>−</button>
                <span className="qty-val">{addQty}</span>
                <button className="qty-btn" onClick={() => setAddQty(Math.min(99, addQty + 1))}>＋</button>
              </div>
              <button className="btn btn-primary btn-sm" data-testid="add-item-confirm" disabled={busy} onClick={onAddItems}>确认放入</button>
            </div>
          </div>
        )}
      </div>

      <div className="card action-stack">
        <h3 style={{ margin: 0, fontSize: 19 }}>办理操作</h3>

        {doorTask ? (
          <DoorPanel
            kind={doorTask.kind}
            openConfirmed={!!doorOpenConfirmed}
            busy={busy}
            onMidClose={onMidClose}
            onReleaseFinish={onReleaseFinish}
          />
        ) : (
          <>
            <button className="btn btn-ghost btn-lg" data-testid="add-item-btn" disabled={busy || !!pending} onClick={() => setShowAdd((v) => !v)}>
              ➕ 中途放入物品
            </button>
            <button className="btn btn-green btn-lg" data-testid="release-btn" disabled={busy || !!pending} onClick={onReleaseStart}>
              🏁 全部取回并最终释放
            </button>
            <button className="btn btn-ghost" data-testid="workspace-step-aside" disabled={busy} onClick={stepAside}>
              先让开，稍后回来续办
            </button>
          </>
        )}

        <div className="card" style={{ boxShadow: 'none', background: '#f8fafd', padding: 14 }}>
          <div className="kv-grid">
            <span className="k">恢复次数</span><span className="v" data-testid="resume-count">{session?.resumeCount ?? 0}</span>
            <span className="k">来访次数</span><span className="v">{session?.visitCount ?? 1}</span>
            <span className="k">创建时间</span><span className="v">{new Date(session?.createdAt ?? '').toLocaleString('zh-CN')}</span>
            <span className="k">柜机通道</span><span className="v" style={{ color: '#0f7a50' }}>● 在线</span>
          </div>
        </div>
      </div>
    </section>
  );
}

function DoorPanel({
  kind, openConfirmed, busy, onMidClose, onReleaseFinish,
}: {
  kind: 'mid' | 'release';
  openConfirmed: boolean;
  busy: boolean;
  onMidClose: () => void;
  onReleaseFinish: () => void;
}) {
  const isRelease = kind === 'release';
  return (
    <div className="door-panel" data-testid={isRelease ? 'release-door-panel' : 'mid-door-panel'}>
      <div className="cabinet-visual" style={{ width: 190, height: 200 }}>
        <div className="cabinet-body" style={{ fontSize: 14 }}>柜门</div>
        <div className={`cabinet-door ${openConfirmed ? 'open' : ''}`} style={{ fontSize: 18 }}><span>OPEN</span></div>
      </div>
      <div className="door-status" data-testid="door-panel-status" data-state={openConfirmed ? 'confirmed' : 'pending'}>
        {openConfirmed
          ? isRelease ? '✅ 柜门已开，请取走全部物品' : '✅ 柜门已开，请取/放物品后关门'
          : '⏳ 等待柜机开门确认…'}
      </div>
      {isRelease ? (
        <button className="btn btn-green btn-lg" data-testid="release-takeall-confirm" disabled={!openConfirmed || busy} onClick={onReleaseFinish}>
          {busy ? <Spinner /> : '已全部取空，关门释放格口'}
        </button>
      ) : (
        <button className="btn btn-primary btn-lg" data-testid="mid-close-confirm" disabled={!openConfirmed || busy} onClick={onMidClose}>
          {busy ? <Spinner /> : '已取/放完毕，关门落锁继续寄存'}
        </button>
      )}
    </div>
  );
}
