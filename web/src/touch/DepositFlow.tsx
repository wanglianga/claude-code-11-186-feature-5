import { useEffect, useMemo, useRef, useState } from 'react';
import { api, uuid, TOUCH_ID, type Locker, type SessionDetail } from '../lib/api';
import { metrics } from '../lib/metrics';
import { realtime } from '../lib/realtime';
import { navigate } from '../lib/router';
import { toast, Spinner } from '../components/kit';
import VoicePanel from './VoicePanel';

type Step = 'setup' | 'opening' | 'locking' | 'done';
interface Line { name: string; qty: number }

const ITEM_CHIPS = ['背包', '行李箱', '手提袋', '外套', '电脑包', '购物袋'];

export default function DepositFlow() {
  const [lockers, setLockers] = useState<Locker[]>([]);
  const [sizeFilter, setSizeFilter] = useState<'' | 'S' | 'M' | 'L'>('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [step, setStep] = useState<Step>('setup');
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const refreshGuard = useRef(false);

  const session = detail?.session ?? null;
  const locker = detail?.locker ?? null;
  const commands = detail?.commands ?? [];
  const openCmd = useMemo(() => commands.find((c) => c.stage === 'deposit_open'), [commands]);
  const lockCmd = useMemo(() => commands.find((c) => c.stage === 'deposit_lock'), [commands]);
  const doorReady = openCmd?.status === 'confirmed';
  const receiptCode = session?.receiptCode ?? null;

  useEffect(() => {
    api.get<{ lockers: Locker[] }>('/lockers').then((d) => setLockers(d.lockers)).catch(() => toast('柜格列表加载失败', 'error'));
  }, []);

  const refresh = async (id: string) => {
    if (refreshGuard.current) return;
    refreshGuard.current = true;
    try {
      const d = await api.get<SessionDetail>(`/touch/sessions/${id}`);
      setDetail(d);
    } catch {
      // 轮询/事件刷新失败下一轮再来
    } finally {
      refreshGuard.current = false;
    }
  };

  // 实时事件 + 轻量轮询兜底（等待开门/落锁确认）
  useEffect(() => {
    if (!session) return;
    const id = session.id;
    const unsub = realtime.subscribe((e: any) => {
      if (e.session?.id === id || e.command?.sessionId === id || e.receipt?.sessionId === id) refresh(id);
    });
    const timer = setInterval(() => refresh(id), step === 'setup' ? 1000 : 300);
    return () => { unsub(); clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id, step]);

  useEffect(() => {
    if (step === 'locking' && receiptCode) setStep('done');
  }, [step, receiptCode]);

  const visibleLockers = useMemo(
    () => lockers.filter((l) => !sizeFilter || l.size === sizeFilter),
    [lockers, sizeFilter],
  );

  const addChip = (name: string) => {
    setLines((prev) => {
      const ex = prev.find((l) => l.name === name);
      if (ex) return prev.map((l) => (l.name === name ? { ...l, qty: Math.min(99, l.qty + 1) } : l));
      return [...prev, { name, qty: 1 }];
    });
  };
  const changeQty = (name: string, delta: number) => {
    setLines((prev) => prev.map((l) => (l.name === name ? { ...l, qty: Math.max(1, Math.min(99, l.qty + delta)) } : l)));
  };
  const changeName = (oldName: string, name: string) => {
    setLines((prev) => prev.map((l) => (l.name === oldName ? { ...l, name: name.slice(0, 20) } : l)));
  };
  const removeLine = (name: string) => setLines((prev) => prev.filter((l) => l.name !== name));

  const autoAssign = () => {
    const target = visibleLockers.find((l) => l.status === 'free') ?? lockers.find((l) => l.status === 'free');
    if (!target) { toast('当前没有空闲柜格', 'error'); return; }
    setSelectedId(target.id);
    toast(`已为您选择 ${target.id}（${target.size} 号格）`, 'ok', 1800);
  };

  const submitDeposit = async () => {
    metrics.click('deposit-primary');
    if (lines.length === 0) { toast('请先添加寄存物品', 'error'); return; }
    if (lines.some((l) => !l.name.trim())) { toast('物品名称不能为空', 'error'); return; }
    setBusy(true);
    try {
      const res = await api.post<SessionDetail>(
        '/touch/deposit',
        { touchId: TOUCH_ID, requestId: uuid(), lockerId: selectedId || undefined, size: sizeFilter || undefined, items: lines, channel: 'acceptance' },
      );
      setDetail(res);
      metrics.setLastJourney({ sessionId: res.session.id, lockerId: res.locker.id, touchId: TOUCH_ID });
      setStep('opening');
      toast('寄存指令已受理，柜门正在打开…', 'info');
    } catch (e: any) {
      toast(e?.message || '寄存失败，请重试', 'error', 4200);
    } finally {
      setBusy(false);
    }
  };

  const placeConfirm = async () => {
    if (!session) return;
    metrics.click('place-confirm');
    setBusy(true);
    try {
      await api.post(`/touch/sessions/${session.id}/place`, { requestId: uuid(), items: lines });
      await refresh(session.id);
      setStep('locking');
      toast('物品已登记，正在关门落锁并生成回执…', 'info');
    } catch (e: any) {
      toast(e?.message || '落锁失败，请联系站员', 'error', 4200);
    } finally {
      setBusy(false);
    }
  };

  const stepAside = async () => {
    try { await api.post('/touch/desk/release', { touchId: TOUCH_ID, reason: 'step_aside' }); } catch { /* 离开不阻塞 */ }
    navigate('/');
  };

  const finishHome = async () => {
    try { await api.post('/touch/desk/release', { touchId: TOUCH_ID, reason: 'customer_left' }); } catch { /* noop */ }
    navigate('/');
  };

  // ---------------- 选格 + 登记 ----------------
  if (step === 'setup') {
    return (
      <section className="card" data-testid="deposit-setup">
        <div className="flow-head">
          <h2>① 选择柜格并登记物品</h2>
          <div className="step-dots"><span className="step-dot on" /><span className="step-dot" /><span className="step-dot" /><span className="step-dot" /></div>
        </div>

        <div className="setup-grid">
          <div>
            <div className="size-chips" data-testid="size-filter">
              {(['', 'S', 'M', 'L'] as const).map((s) => (
                <button key={s || 'all'} className={`chip ${sizeFilter === s ? 'on' : ''}`} onClick={() => setSizeFilter(s)} data-testid="size-chip" data-size={s || 'ALL'}>
                  {s ? `${s} 号格` : '全部格口'}
                </button>
              ))}
              <button className="chip" data-testid="auto-assign" onClick={autoAssign} style={{ marginLeft: 'auto', borderColor: '#17a06a', color: '#0f7a50' }}>
                🎲 自动分配
              </button>
            </div>
            <div className="locker-grid" data-testid="locker-grid">
              {visibleLockers.map((l) => (
                <button
                  key={l.id}
                  className="locker-cell"
                  data-testid="locker-cell"
                  data-locker-id={l.id}
                  data-status={l.status}
                  data-selected={selectedId === l.id}
                  disabled={l.status !== 'free'}
                  onClick={() => setSelectedId(l.id)}
                  aria-label={`柜格 ${l.id} ${l.size} ${l.status === 'free' ? '空闲' : '占用'}`}
                >
                  <span className="lc-id">{l.id}</span>
                  <span className="lc-size">{l.size} 号</span>
                  <span className="lc-state">{l.status === 'free' ? (selectedId === l.id ? '已选择' : '空闲') : l.status === 'occupied' ? '占用' : '维护'}</span>
                </button>
              ))}
            </div>
            <p className="muted" style={{ fontSize: 14, marginTop: 10 }}>绿色为空闲格口；也可点击「自动分配」由系统指派。</p>
          </div>

          <div>
            <div className="card" style={{ boxShadow: 'none', background: '#f8fafd', padding: 16 }}>
              <h3 style={{ margin: '0 0 4px', fontSize: 20, color: 'var(--navy)' }}>寄存物品</h3>
              <p className="muted" style={{ margin: '0 0 6px', fontSize: 14 }}>点击常用物品快速添加，可改名称与数量</p>
              <div className="item-chips">
                {ITEM_CHIPS.map((name) => (
                  <button key={name} className="item-chip" data-testid="item-chip" data-name={name} onClick={() => addChip(name)}>＋ {name}</button>
                ))}
              </div>
              <div data-testid="item-lines">
                {lines.length === 0 && <div className="empty-state">尚未添加物品</div>}
                {lines.map((l) => (
                  <div className="item-row" data-testid="item-row" data-name={l.name} key={l.name}>
                    <input aria-label={`物品名称 ${l.name}`} value={l.name} onChange={(e) => changeName(l.name, e.target.value)} />
                    <div className="qty-stepper">
                      <button className="qty-btn" data-testid="qty-minus" onClick={() => changeQty(l.name, -1)} aria-label="减少数量">−</button>
                      <span className="qty-val" data-testid="qty-val">{l.qty}</span>
                      <button className="qty-btn" data-testid="qty-plus" onClick={() => changeQty(l.name, 1)} aria-label="增加数量">＋</button>
                    </div>
                    <button className="icon-btn" data-testid="item-remove" onClick={() => removeLine(l.name)} aria-label="删除物品">✕</button>
                  </div>
                ))}
              </div>
              <button
                className="btn btn-primary btn-lg btn-block"
                data-testid="deposit-submit"
                data-fb-action="deposit-primary"
                disabled={busy || lines.length === 0}
                onClick={submitDeposit}
                style={{ marginTop: 14 }}
              >
                {busy ? <><Spinner /> 正在受理…</> : `确认寄存${selectedId ? `到 ${selectedId}` : '（自动分配格口）'}`}
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  // ---------------- 开门放入 ----------------
  if (step === 'opening') {
    return (
      <section className="card" data-testid="deposit-opening">
        <div className="flow-head">
          <h2>② 柜门已指令打开，请放入物品</h2>
          <div className="step-dots"><span className="step-dot done" /><span className="step-dot on" /><span className="step-dot" /><span className="step-dot" /></div>
        </div>
        <div className="cabinet-stage">
          <CabinetVisual open={doorReady} label={locker?.id ?? selectedId ?? ''} />
          <div className="door-status" data-testid="door-status" data-state={doorReady ? 'confirmed' : 'pending'}>
            {doorReady ? '✅ 柜门已打开，请将以下物品放入' : '⏳ 正在等待柜机开门确认…'}
          </div>
          <div className="card" style={{ minWidth: 320, textAlign: 'left' }}>
            {lines.map((l) => (
              <div key={l.name} className="ws-item-row" style={{ marginBottom: 6 }}>
                <span className="ws-item-name">{l.name}</span><span className="spacer" /><span className="ws-item-qty">× {l.qty}</span>
              </div>
            ))}
          </div>
          <div className="row" style={{ flexWrap: 'wrap', justifyContent: 'center' }}>
            <button className="btn btn-green btn-lg" data-testid="place-confirm" disabled={!doorReady || busy} onClick={placeConfirm}>
              {busy ? <Spinner /> : '📦 已放入，关门落锁'}
            </button>
            <button className="btn btn-ghost" data-testid="touch-step-aside" onClick={stepAside}>先让开，稍后回来办</button>
          </div>

          {/* 双端语音指引：柜端首播等待/结果，可重听、可移交手机 */}
          <VoicePanel businessSessionId={session?.id ?? ''} items={lines} />
        </div>
      </section>
    );
  }

  // ---------------- 落锁等回执 ----------------
  if (step === 'locking') {
    const lockPending = lockCmd?.status !== 'confirmed';
    return (
      <section className="card" data-testid="deposit-locking">
        <div className="flow-head">
          <h2>③ 正在关门落锁、生成回执</h2>
          <div className="step-dots"><span className="step-dot done" /><span className="step-dot done" /><span className="step-dot on" /><span className="step-dot" /></div>
        </div>
        <div className="cabinet-stage">
          <CabinetVisual open={false} label={locker?.id ?? ''} />
          <div className="door-status" data-testid="lock-pending" data-state={lockPending ? 'pending' : 'confirmed'}>
            {lockPending ? <><Spinner className="dark" /> 柜机确认中… 回执稍后送达（晚到也会归属于本单）</> : '🔒 已落锁，正在生成原回执…'}
          </div>
          <div className="row" style={{ flexWrap: 'wrap', justifyContent: 'center' }}>
            <button className="btn btn-ghost" data-testid="touch-step-aside" onClick={stepAside}>没等到回执？先让开，回来用「取回 / 续办」</button>
          </div>
        </div>
      </section>
    );
  }

  // ---------------- 完成，展示原回执 ----------------
  return (
    <section className="card receipt-card" data-testid="deposit-done">
      <div className="flow-head" style={{ justifyContent: 'center' }}>
        <h2>④ 寄存完成，请领取回执</h2>
        <div className="step-dots"><span className="step-dot done" /><span className="step-dot done" /><span className="step-dot done" /><span className="step-dot done" /></div>
      </div>
      <div style={{ fontSize: 19, fontWeight: 700, color: 'var(--muted)' }}>格口 {locker?.id ?? session?.lockerId} · 您的原回执码</div>
      <div className="receipt-code" data-testid="receipt-code">{receiptCode ?? '—'}</div>
      <div className="muted" style={{ fontSize: 16 }}>
        物品：{lines.map((l) => `${l.name}×${l.qty}`).join('、')}　请截图或记住该码，凭码可取件/续办
      </div>
      <div className="row" style={{ justifyContent: 'center', marginTop: 22, flexWrap: 'wrap' }}>
        <button className="btn btn-primary btn-lg" data-testid="goto-workspace" onClick={() => session && navigate(`/workspace/${session.id}`)}>
          🔄 继续取放 / 取回
        </button>
        <button className="btn btn-ghost btn-lg" data-testid="finish-home" onClick={finishHome}>完成，返回待客页</button>
      </div>
    </section>
  );
}

function CabinetVisual({ open, label }: { open: boolean; label: string }) {
  return (
    <div className="cabinet-visual" data-testid="cabinet-visual" data-open={open}>
      <div className="cabinet-body">格口 {label}</div>
      <div className={`cabinet-door ${open ? 'open' : ''}`}>
        <span>{label}</span>
        <span className="cabinet-handle" />
      </div>
    </div>
  );
}
