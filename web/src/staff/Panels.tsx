import { useEffect, useState, useCallback } from 'react';
import { api, fmtTime, STAGE_LABEL, type Locker, type Command, type Session, type VerifyRequest } from '../lib/api';
import { toast, Spinner, Badge } from '../components/kit';

// ---------------- 柜格总览 ----------------
export function OverviewPanel({ lockers }: { lockers: Locker[] }) {
  const [selected, setSelected] = useState<Locker | null>(null);
  const [detail, setDetail] = useState<any>(null);

  useEffect(() => {
    if (!selected?.currentSessionId) { setDetail(null); return; }
    api.get(`/touch/sessions/${selected.currentSessionId}`).then(setDetail).catch(() => setDetail(null));
  }, [selected]);

  return (
    <div>
      <div className="staff-card">
        <h3>柜格实时总览 <Badge tone="green">{lockers.filter((l) => l.status === 'free').length} 空闲</Badge>
          <Badge tone="amber">{lockers.filter((l) => l.status === 'occupied').length} 占用</Badge></h3>
        <div className="staff-locker-grid" data-testid="staff-locker-grid">
          {lockers.map((l) => (
            <button
              key={l.id}
              className="staff-locker-cell"
              data-testid="staff-locker-cell"
              data-locker-id={l.id}
              data-status={l.status}
              data-selected={selected?.id === l.id}
              onClick={() => setSelected(l)}
            >
              <span className="mono">{l.id}</span>
              <span>{l.size} 号</span>
              <span>{l.status === 'free' ? '空闲' : l.status === 'occupied' ? '占用' : '维护'}</span>
            </button>
          ))}
        </div>
      </div>

      {selected && (
        <div className="staff-card" data-testid="staff-locker-detail">
          <h3>柜格 {selected.id} 详情</h3>
          <div className="kv-grid">
            <span className="k">状态</span><span className="v">{selected.status}</span>
            <span className="k">柜门 / 锁</span><span className="v">{selected.doorState} / {selected.lockState}</span>
            <span className="k">在格物品数</span><span className="v">{selected.itemCount}</span>
            <span className="k">关联办理单</span><span className="v mono">{selected.currentSessionId ?? '—'}</span>
          </div>
          {detail && (
            <>
              <h3 style={{ marginTop: 16 }}>当前办理与物品</h3>
              <div className="kv-grid">
                <span className="k">办理状态</span><span className="v">{detail.session.status}</span>
                <span className="k">原回执码</span><span className="v mono" data-testid="detail-receipt">{detail.session.receiptCode ?? '无（待核）'}</span>
                <span className="k">恢复次数</span><span className="v">{detail.session.resumeCount}</span>
                <span className="k">格内物品</span><span className="v">{detail.items.map((i: any) => `${i.name}×${i.qty}`).join('、') || '空'}</span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------- 待设备确认队列 ----------------
export function PendingPanel({ token, pending, onChanged }: { token: string; pending: Command[]; onChanged: () => void }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [allBusy, setAllBusy] = useState(false);

  const confirmOne = async (id: string) => {
    setBusyId(id);
    try {
      const r = await api.post<any>(`/staff/device/commands/${id}/confirm`, {}, token);
      if (r.applied) toast(`设备确认完成：${STAGE_LABEL[r.command?.stage] ?? r.command?.stage}`, 'ok');
      else toast(`该指令无需重复确认（${r.outcome}）`, 'info');
      onChanged();
    } catch (e: any) {
      toast(e?.message || '确认失败', 'error');
    } finally { setBusyId(null); }
  };

  const confirmAll = async () => {
    setAllBusy(true);
    try {
      const r = await api.post<any>('/staff/device/confirm-all', {}, token);
      toast(`已通过设备通道确认 ${r.confirmed}/${r.total} 条待办`, 'ok', 3600);
      onChanged();
    } catch (e: any) {
      toast(e?.message || '批量确认失败', 'error');
    } finally { setAllBusy(false); }
  };

  return (
    <div className="staff-card">
      <h3>待设备确认事项
        <Badge tone={pending.length ? 'amber' : 'green'} data-testid="pending-count-badge">{pending.length} 笔</Badge>
        <button className="btn btn-primary btn-sm" data-testid="confirm-all" style={{ marginLeft: 'auto' }} disabled={allBusy || pending.length === 0} onClick={confirmAll}>
          {allBusy ? <Spinner /> : '⚡ 全部确认'}
        </button>
      </h3>
      {pending.length === 0 ? (
        <div className="empty-state" data-testid="pending-empty">✅ 当前没有待设备确认的事项，设备通道空闲</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>指令</th><th>办理单</th><th>柜格</th><th>动作</th><th>下发时间</th><th>操作</th></tr></thead>
            <tbody>
              {pending.map((c: any) => (
                <tr key={c.id} data-testid="pending-row" data-command-id={c.id}>
                  <td><Badge tone="blue">{STAGE_LABEL[c.stage] ?? c.stage}</Badge><div className="mono muted" style={{ fontSize: 11 }}>{c.kind} · {c.id.slice(0, 18)}…</div></td>
                  <td className="mono">{c.sessionId}</td>
                  <td className="mono">{c.lockerCode ?? c.lockerId}</td>
                  <td>{c.kind}</td>
                  <td>{fmtTime(c.createdAt)}</td>
                  <td>
                    <button
                      className="btn btn-green btn-sm"
                      data-testid="confirm-command"
                      data-command-id={c.id}
                      disabled={busyId === c.id}
                      onClick={() => confirmOne(c.id)}
                    >
                      {busyId === c.id ? <Spinner /> : '确认设备执行'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted" style={{ fontSize: 13, marginBottom: 0, marginTop: 10 }}>
        确认动作经同一设备事件通道写入并广播；晚到/重复回执按原指令归属，不会改动下一位顾客的柜格。
      </p>
    </div>
  );
}

// ---------------- 找回待核审批 ----------------
export function VerifyPanel({ token, onChanged }: { token: string; onChanged: () => void }) {
  const [rows, setRows] = useState<VerifyRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get<{ requests: VerifyRequest[] }>('/staff/verifications', token);
      setRows(r.requests);
    } catch (e: any) { toast(e?.message || '待核列表加载失败', 'error'); }
    finally { setLoading(false); }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  const resolve = async (id: string, approve: boolean) => {
    setBusyId(id);
    try {
      await api.post(`/staff/verifications/${id}/${approve ? 'approve' : 'reject'}`, {
        note: approve ? '站员依据本地办理/物品流水核验通过；资料查询不可用时同样放行' : '核验不通过',
      }, token);
      toast(approve ? '已核验通过，顾客屏将自动进入续办' : '已驳回该待核', approve ? 'ok' : 'info', 3600);
      await load();
      onChanged();
    } catch (e: any) { toast(e?.message || '处理失败', 'error'); }
    finally { setBusyId(null); }
  };

  return (
    <div className="staff-card">
      <h3>无回执找回 · 待核审批
        <button className="btn btn-ghost btn-sm" data-testid="verify-refresh" style={{ marginLeft: 'auto' }} onClick={load}>{loading ? <Spinner /> : '刷新'}</button>
      </h3>
      {rows.length === 0 && <div className="empty-state">暂无待核事项</div>}
      <div className="table-scroll">
        <table className="data-table">
          <thead><tr><th>待核编号</th><th>办理单</th><th>柜格</th><th>顾客提示</th><th>状态</th><th>处理人</th><th>操作</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} data-testid="verify-row" data-request-id={r.id}>
                <td className="mono">{r.id}</td>
                <td className="mono">{r.sessionId}</td>
                <td className="mono">{r.lockerId}</td>
                <td style={{ maxWidth: 260 }}>{r.hint || '—'}</td>
                <td>
                  <Badge tone={r.status === 'pending' ? 'amber' : r.status === 'approved' ? 'green' : 'red'} data-testid="verify-row-status">{r.status === 'pending' ? '待核验' : r.status === 'approved' ? '已通过' : '已驳回'}</Badge>
                </td>
                <td>{r.handledBy ?? '—'}</td>
                <td>
                  {r.status === 'pending' ? (
                    <span className="row-actions">
                      <button className="btn btn-green btn-sm" data-testid="approve-verify" data-request-id={r.id} disabled={busyId === r.id} onClick={() => resolve(r.id, true)}>
                        {busyId === r.id ? <Spinner /> : '核验通过'}
                      </button>
                      <button className="btn btn-danger btn-sm" data-testid="reject-verify" data-request-id={r.id} disabled={busyId === r.id} onClick={() => resolve(r.id, false)}>驳回</button>
                    </span>
                  ) : <span className="muted" style={{ fontSize: 13 }}>{r.handledNote}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------- 两类办理记录之一：办理单记录 ----------------
export function SessionsRecordsPanel({ token }: { token: string }) {
  const [rows, setRows] = useState<(Session & { zone: string; size: string })[]>([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api.get<{ sessions: any[] }>('/staff/sessions?limit=2000', token)
      .then((r) => setRows(r.sessions))
      .catch((e) => toast(e?.message || '办理记录加载失败', 'error'))
      .finally(() => setLoading(false));
  }, [token]);

  const filtered = rows.filter((s) => {
    const k = q.trim().toLowerCase();
    if (!k) return true;
    return s.id.toLowerCase().includes(k) || s.lockerId.toLowerCase().includes(k) || (s.receiptCode ?? '').includes(k);
  });

  return (
    <div className="staff-card">
      <h3>办理记录（业务办理单：初存 / 中途取放 / 找回续办 / 最终释放）
        <input
          data-testid="session-search"
          placeholder="搜索单号 / 柜格 / 回执码"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ marginLeft: 'auto', border: '2px solid var(--line)', borderRadius: 10, padding: '8px 12px', fontSize: 15, width: 260 }}
        />
      </h3>
      {loading ? <div className="empty-state"><Spinner /> 加载中…</div> : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>办理单号</th><th>柜格</th><th>原回执码</th><th>状态</th><th>物品数</th><th>恢复</th><th>来访</th><th>终端</th><th>创建</th><th>完成</th></tr></thead>
            <tbody>
              {filtered.map((s) => (
                <tr key={s.id} data-testid="session-row" data-session-id={s.id} data-status={s.status}>
                  <td className="mono">{s.id}</td>
                  <td className="mono">{s.lockerId} <span className="muted">{s.size}</span></td>
                  <td className="mono" data-testid="row-receipt">{s.receiptCode ?? <Badge tone="red">无回执·待核</Badge>}</td>
                  <td><Badge tone={s.status === 'completed' ? 'green' : 'amber'}>{s.status === 'completed' ? '已结束释放' : '办理中'}</Badge></td>
                  <td>{s.itemCount}</td>
                  <td>{s.resumeCount}</td>
                  <td>{s.visitCount}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{s.touchId}</td>
                  <td>{fmtTime(s.createdAt)}</td>
                  <td>{fmtTime(s.completedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted" style={{ fontSize: 13, marginBottom: 0, marginTop: 10 }}>共 {filtered.length} 条（全量 {rows.length} 条）。已结束办理的柜格与前台工位资源均已释放。</p>
    </div>
  );
}

// ---------------- 两类办理记录之二：设备指令 / 回执 / 事件审计 ----------------
export function DeviceRecordsPanel({ token }: { token: string }) {
  const [data, setData] = useState<{ commands: Command[]; receipts: any[]; eventLog: any[]; ledger: any[] } | null>(null);
  useEffect(() => {
    api.get<any>('/staff/records/device', token).then(setData).catch((e) => toast(e?.message || '设备记录加载失败', 'error'));
  }, [token]);

  return (
    <>
      <div className="staff-card">
        <h3>设备指令与回执记录（含晚到事件归属审计）</h3>
        {!data ? <div className="empty-state"><Spinner /> 加载中…</div> : (
          <div className="table-scroll" style={{ maxHeight: '34vh' }}>
            <table className="data-table">
              <thead><tr><th>指令</th><th>阶段</th><th>办理单</th><th>柜格</th><th>状态</th><th>确认时间</th></tr></thead>
              <tbody>
                {data.commands.map((c) => (
                  <tr key={c.id} data-testid="device-command-row" data-command-id={c.id}>
                    <td className="mono" style={{ fontSize: 12 }}>{c.id}</td>
                    <td><Badge tone="blue">{STAGE_LABEL[c.stage] ?? c.stage}</Badge></td>
                    <td className="mono">{c.sessionId}</td>
                    <td className="mono">{c.lockerId}</td>
                    <td><Badge tone={c.status === 'confirmed' ? 'green' : c.status === 'rejected' ? 'red' : 'amber'} data-testid="command-status">{c.status}</Badge></td>
                    <td>{fmtTime(c.confirmedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="staff-card">
        <h3>回执记录（原码唯一，晚到仍归原指令）</h3>
        {data && (
          <div className="table-scroll" style={{ maxHeight: '26vh' }}>
            <table className="data-table">
              <thead><tr><th>回执码</th><th>办理单</th><th>归属指令</th><th>签发时间</th></tr></thead>
              <tbody>
                {data.receipts.map((r) => (
                  <tr key={r.id} data-testid="receipt-row" data-receipt-code={r.code}>
                    <td className="mono" style={{ fontSize: 18, letterSpacing: 3 }}>{r.code}</td>
                    <td className="mono">{r.sessionId}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{r.commandId}</td>
                    <td>{fmtTime(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="staff-card">
        <h3>设备事件审计（晚到 / 重复 / 拦截）</h3>
        {data && (
          <div className="table-scroll" style={{ maxHeight: '30vh' }}>
            <table className="data-table">
              <thead><tr><th>时间</th><th>事件</th><th>指令</th><th>结果</th><th>说明</th></tr></thead>
              <tbody>
                {data.eventLog.map((e) => (
                  <tr key={e.id} data-testid="event-log-row" data-outcome={e.outcome}>
                    <td>{fmtTime(e.created_at)}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{e.event_id}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{e.command_id ?? '—'}</td>
                    <td><Badge tone={e.outcome === 'applied' ? 'green' : e.outcome === 'rejected_items_remain' ? 'red' : 'amber'} data-testid="event-outcome">{e.outcome}</Badge></td>
                    <td>{e.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="staff-card">
        <h3>物品流转流水（取放明细）</h3>
        {data && (
          <div className="table-scroll" style={{ maxHeight: '30vh' }}>
            <table className="data-table">
              <thead><tr><th>办理单</th><th>动作</th><th>物品</th><th>数量</th><th>动作后总数</th><th>操作人</th><th>时间</th></tr></thead>
              <tbody>
                {data.ledger.map((l) => (
                  <tr key={l.id} data-testid="ledger-row">
                    <td className="mono">{l.sessionId}</td>
                    <td><Badge tone={l.action === 'deposit' ? 'blue' : l.action === 'retrieve_all' ? 'green' : 'amber'}>{l.action}</Badge></td>
                    <td>{l.itemName}</td><td>{l.qty}</td><td>{l.qtyAfter}</td>
                    <td>{l.operator}</td><td>{fmtTime(l.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

// ---------------- 站员资料查询（可被断开 / 可降级） ----------------
export function ProfilePanel({ token }: { token: string }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const query = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await api.get<any>('/staff/profile', token);
      setData(r);
    } catch (e: any) {
      setData(null);
      setError(e?.message || '站员资料查询不可用');
    } finally { setLoading(false); }
  }, [token]);

  useEffect(() => { void query(); }, [query]);

  return (
    <div className="staff-card">
      <h3>站员资料查询
        <button className="btn btn-primary btn-sm" data-testid="profile-refresh" style={{ marginLeft: 'auto' }} disabled={loading} onClick={query}>
          {loading ? <Spinner /> : '重新查询资料'}
        </button>
      </h3>
      {error && (
        <div className="profile-error" data-testid="profile-error">
          <span style={{ fontSize: 22 }}>📵</span>
          <span>站员资料查询不可用：{error}。已切换为本地办理记录核验，待核审批与设备通道不受影响。</span>
        </div>
      )}
      {data && (
        <div className="profile-box" data-testid="staff-profile">
          <div className="avatar" data-testid="staff-profile-avatar">{data.staff.name.slice(0, 1)}</div>
          <div>
            <div style={{ fontSize: 24, fontWeight: 900, color: 'var(--navy)' }} data-testid="staff-profile-name">{data.staff.name}</div>
            <div className="muted" style={{ fontSize: 15 }}>工号 <span className="mono">{data.staff.badge}</span> · {data.staff.role} · {data.staff.shift} 班</div>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>资料来源：{data.source} · 查询时间 {fmtTime(new Date(data.queriedAt).toISOString())}</div>
          </div>
          <Badge tone="green" data-testid="profile-ok">资料查询正常</Badge>
        </div>
      )}
    </div>
  );
}

// ---------------- 柜机模拟控制台 ----------------
export function SimulatorPanel({ token }: { token: string }) {
  const [mode, setMode] = useState<'auto' | 'manual'>('auto');
  const [openDelay, setOpenDelay] = useState(70);
  const [lockDelay, setLockDelay] = useState(110);
  const [lateCmd, setLateCmd] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<any>('/health').then((h) => {
      setMode(h.deviceMode);
    }).catch(() => undefined);
  }, []);

  const applyPolicy = async () => {
    setBusy(true);
    try {
      const r = await api.post<any>('/staff/device/policy', { mode, openDelayMs: openDelay, confirmDelayMs: lockDelay }, token);
      toast(`模拟策略已生效：${r.policy.mode}（开门 ${r.policy.openDelayMs}ms / 落锁 ${r.policy.confirmDelayMs}ms）`, 'ok', 3200);
    } catch (e: any) { toast(e?.message || '策略设置失败', 'error'); }
    finally { setBusy(false); }
  };

  const injectLate = async () => {
    if (!lateCmd.trim()) { toast('请输入指令 ID', 'error'); return; }
    setBusy(true);
    try {
      const r = await api.post<any>(`/staff/device/inject-late/${encodeURIComponent(lateCmd.trim())}`, {}, token);
      toast(`晚到事件已入通道：${r.outcome}（不改变当前柜格归属）`, r.outcome === 'applied' ? 'ok' : 'info', 4200);
    } catch (e: any) { toast(e?.message || '注入失败', 'error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="staff-card">
      <h3>本地柜机模拟控制台</h3>
      <p className="muted" style={{ marginTop: 0, fontSize: 15 }}>
        模拟实体柜机的指令确认通道：自动模式按延迟回送开门/落锁确认；手动模式下指令保持「待设备确认」，可在「设备待确认」中逐条或批量确认。
      </p>
      <div className="sim-controls">
        <div className="sim-field">
          确认模式
          <div className="mode-seg" role="group" aria-label="设备模式">
            <button className={mode === 'auto' ? 'on' : ''} data-testid="sim-mode-auto" onClick={() => setMode('auto')}>自动确认</button>
            <button className={mode === 'manual' ? 'on' : ''} data-testid="sim-mode-manual" onClick={() => setMode('manual')}>手动待确认</button>
          </div>
        </div>
        <label className="sim-field">开门延迟 ms
          <input type="number" min={0} max={60000} data-testid="sim-open-delay" value={openDelay} onChange={(e) => setOpenDelay(Number(e.target.value))} />
        </label>
        <label className="sim-field">落锁/回执延迟 ms
          <input type="number" min={0} max={60000} data-testid="sim-lock-delay" value={lockDelay} onChange={(e) => setLockDelay(Number(e.target.value))} />
        </label>
        <button className="btn btn-primary" data-testid="sim-apply-policy" disabled={busy} onClick={applyPolicy}>{busy ? <Spinner /> : '应用策略'}</button>
      </div>

      <hr style={{ border: 'none', borderTop: '1px solid var(--line)', margin: '20px 0' }} />
      <div className="sim-controls">
        <label className="sim-field" style={{ flex: 1, minWidth: 280 }}>
          注入晚到/重复设备事件（指令 ID）
          <input data-testid="late-command-id" placeholder="cmd_…" value={lateCmd} onChange={(e) => setLateCmd(e.target.value)} />
        </label>
        <button className="btn btn-amber" data-testid="sim-inject-late" disabled={busy} onClick={injectLate}>发送晚到回执事件</button>
      </div>
    </div>
  );
}
