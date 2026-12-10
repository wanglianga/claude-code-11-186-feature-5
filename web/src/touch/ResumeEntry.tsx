import { useEffect, useRef, useState, useCallback } from 'react';
import { api, TOUCH_ID, type Locker, type VerifyRequest } from '../lib/api';
import { metrics } from '../lib/metrics';
import { realtime } from '../lib/realtime';
import { navigate } from '../lib/router';
import { toast, Spinner } from '../components/kit';

export default function ResumeEntry() {
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showVerify, setShowVerify] = useState(false);
  const [lockers, setLockers] = useState<Locker[]>([]);
  const [selectedLocker, setSelectedLocker] = useState<string | null>(null);
  const [hint, setHint] = useState('');
  const [verifyReq, setVerifyReq] = useState<VerifyRequest | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    api.get<{ lockers: Locker[] }>('/lockers').then((d) => setLockers(d.lockers)).catch(() => undefined);
  }, []);

  const occupiedLockers = lockers.filter((l) => l.status === 'occupied');

  // 待核申请提交后：WS + 轮询等待站员处理；通过即带着恢复计时进入工作区
  const waitVerification = useCallback((req: VerifyRequest) => {
    const enterWorkspace = async (approved: boolean) => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (!approved) {
        toast('待核申请未通过，请联系站员', 'error', 5000);
        setVerifyReq(null);
        return;
      }
      try {
        const detail = await api.get<{ session: { receiptCode: string | null } }>(`/touch/sessions/${req.sessionId}`);
        metrics.startRecovery({ kind: 'approval', hasReceipt: !!detail.session.receiptCode });
      } catch {
        metrics.startRecovery({ kind: 'approval', hasReceipt: false });
      }
      navigate(`/workspace/${req.sessionId}?recover=verify`);
    };

    const unsub = realtime.subscribe((e: any) => {
      if (e.type === 'verification.resolved' && e.request?.id === req.id) {
        void enterWorkspace(e.request.status === 'approved');
      }
    });
    const timer = setInterval(async () => {
      try {
        const d = await api.get<{ request: VerifyRequest }>(`/touch/verifications/${req.id}`);
        if (d.request.status !== 'pending') {
          unsub();
          void enterWorkspace(d.request.status === 'approved');
        }
      } catch { /* 轮询容错 */ }
    }, 600);
    timerRef.current = timer;
    return () => { unsub(); if (timerRef.current) clearInterval(timerRef.current); };
  }, []);

  useEffect(() => {
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, []);

  const submitCode = async () => {
    const c = code.trim();
    if (!/^\d{4,8}$/.test(c)) { toast('请输入 4–8 位数字回执码', 'error'); return; }
    metrics.startRecovery({ kind: 'receipt', hasReceipt: true });
    setSubmitting(true);
    try {
      const res = await api.get<{ session: { id: string } }>(`/touch/by-receipt?code=${encodeURIComponent(c)}`);
      toast('回执匹配成功，正在恢复办理…', 'ok', 1600);
      navigate(`/workspace/${res.session.id}?recover=receipt`);
    } catch (e: any) {
      toast(e?.message || '未找到该回执', 'error', 4200);
    } finally {
      setSubmitting(false);
    }
  };

  const submitVerify = async () => {
    if (!selectedLocker) { toast('请选择您寄存的格口编号', 'error'); return; }
    metrics.click('verify-submit');
    setVerifyBusy(true);
    try {
      const res = await api.post<{ request: VerifyRequest }>('/touch/verifications', {
        touchId: TOUCH_ID, lockerId: selectedLocker, hint: hint || '顾客无法提供回执码，申请站员核验',
      });
      setVerifyReq(res.request);
      toast('待核申请已提交，站员台将收到提醒', 'ok', 2600);
      waitVerification(res.request);
    } catch (e: any) {
      toast(e?.message || '待核申请失败', 'error', 4200);
    } finally {
      setVerifyBusy(false);
    }
  };

  return (
    <section className="card resume-wrap" data-testid="resume-entry">
      <div className="flow-head">
        <h2>找回未结束的办理</h2>
        <button className="btn btn-ghost btn-sm" data-testid="resume-back-home" onClick={() => navigate('/')}>返回待客页</button>
      </div>

      {!verifyReq && (
        <div className="card" style={{ boxShadow: 'none', background: '#f8fafd' }}>
          <label style={{ fontWeight: 800, fontSize: 18, color: 'var(--navy)' }} htmlFor="receipt-input">输入寄存时拿到的原回执码（取件码）</label>
          <input
            id="receipt-input"
            className="code-input"
            data-testid="receipt-input"
            inputMode="numeric"
            maxLength={8}
            placeholder="例如 799871"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => { if (e.key === 'Enter') void submitCode(); }}
          />
          <button className="btn btn-primary btn-lg btn-block" data-testid="receipt-submit" disabled={submitting} onClick={submitCode}>
            {submitting ? <><Spinner /> 正在找回…</> : '🔍 凭回执找回办理'}
          </button>
        </div>
      )}

      {!showVerify && !verifyReq && (
        <>
          <div className="divider-or">没有回执 / 忘记取件码</div>
          <button className="btn btn-amber btn-lg btn-block" data-testid="no-receipt-btn" onClick={() => setShowVerify(true)}>
            🧑‍💼 申请站员待核（凭格口号与物品信息）
          </button>
        </>
      )}

      {showVerify && !verifyReq && (
        <div className="verify-form card" style={{ boxShadow: 'none', background: '#fffaf2', borderColor: '#f0d2a4' }} data-testid="verify-form">
          <h3 style={{ marginTop: 0 }}>无回执找回 · 待核登记</h3>
          <p className="muted" style={{ marginTop: 0, fontSize: 15 }}>请选择您使用的格口（占用中的格口），站员将依据本地办理记录核验；资料查询不可用时也可完成核验。</p>
          <div className="verify-locker-grid" data-testid="verify-locker-grid">
            {occupiedLockers.length === 0 && <div className="empty-state" style={{ gridColumn: '1/-1' }}>当前没有占用中的格口</div>}
            {occupiedLockers.map((l) => (
              <button
                key={l.id}
                className="verify-locker-cell"
                data-testid="verify-locker-cell"
                data-locker-id={l.id}
                data-selected={selectedLocker === l.id}
                onClick={() => setSelectedLocker(l.id)}
              >
                {l.id}
              </button>
            ))}
          </div>
          <textarea data-testid="verify-hint" placeholder="补充物品特征 / 寄存时间等，帮助站员核验" value={hint} onChange={(e) => setHint(e.target.value)} />
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn btn-ghost" onClick={() => setShowVerify(false)}>返回</button>
            <button className="btn btn-amber btn-lg" data-testid="verify-submit" disabled={verifyBusy} onClick={submitVerify}>
              {verifyBusy ? <Spinner /> : '提交待核申请'}
            </button>
          </div>
        </div>
      )}

      {verifyReq && (
        <div className="card center" data-testid="verify-submitted" data-request-id={verifyReq.id} style={{ borderColor: '#f0d2a4', background: '#fffaf2' }}>
          <div style={{ fontSize: 44 }}>⏳</div>
          <h3 style={{ margin: '8px 0' }}>待核申请已提交</h3>
          <p className="muted" style={{ fontSize: 17 }}>
            事项编号 <span className="mono" data-testid="verify-request-id">{verifyReq.id}</span><br />
            格口 {verifyReq.lockerId} · 状态：<b data-testid="verify-status">{verifyReq.status === 'pending' ? '等待站员核验' : verifyReq.status}</b>
          </p>
          <p className="muted" style={{ fontSize: 15 }}>核验通过后将自动进入续办页面，请勿关闭本屏。</p>
          <button className="btn btn-ghost" data-testid="verify-cancel-home" onClick={() => navigate('/')}>先返回待客页（申请仍在）</button>
        </div>
      )}
    </section>
  );
}
