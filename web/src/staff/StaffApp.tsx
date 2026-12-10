import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Locker, type Command, type VerifyRequest } from '../lib/api';
import { useWsConnected, realtime } from '../lib/realtime';
import { ToastHost, toast } from '../components/kit';
import {
  OverviewPanel, PendingPanel, VerifyPanel, SessionsRecordsPanel, DeviceRecordsPanel, ProfilePanel, SimulatorPanel,
} from './Panels';

const TOKEN_KEY = 'luggage-staff-token';
const INFO_KEY = 'luggage-staff-info';

interface StaffInfo { badge: string; name: string; role: string; shift: string }
interface Overview {
  lockers: Locker[];
  pendingCommands: Command[];
  pendingVerifications: VerifyRequest[];
  recentSessions: any[];
  wsClients: number;
}

type Tab = 'overview' | 'pending' | 'verify' | 'sessions' | 'device' | 'profile' | 'sim';

const TABS: Array<{ key: Tab; label: string; testid: string }> = [
  { key: 'overview', label: '柜格总览', testid: 'tab-overview' },
  { key: 'pending', label: '设备待确认', testid: 'tab-pending' },
  { key: 'verify', label: '找回待核', testid: 'tab-verify' },
  { key: 'sessions', label: '办理记录', testid: 'tab-sessions' },
  { key: 'device', label: '设备与回执', testid: 'tab-device' },
  { key: 'profile', label: '站员资料', testid: 'tab-profile' },
  { key: 'sim', label: '柜机模拟', testid: 'tab-sim' },
];

export default function StaffApp() {
  const [token, setToken] = useState<string>(() => localStorage.getItem(TOKEN_KEY) || '');
  const [staff, setStaff] = useState<StaffInfo | null>(() => {
    try { return JSON.parse(localStorage.getItem(INFO_KEY) || 'null'); } catch { return null; }
  });

  if (!token) return <StaffLogin onLogin={(t, s) => {
    localStorage.setItem(TOKEN_KEY, t);
    localStorage.setItem(INFO_KEY, JSON.stringify(s));
    setToken(t); setStaff(s);
  }} />;

  return (
    <>
      <StaffConsole token={token} staff={staff} onLogout={() => {
        localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(INFO_KEY); setToken(''); setStaff(null);
      }} />
      <ToastHost />
    </>
  );
}

function StaffLogin({ onLogin }: { onLogin: (token: string, staff: StaffInfo) => void }) {
  const [badge, setBadge] = useState('STAFF-001');
  const [pin, setPin] = useState('123456');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true); setError('');
    try {
      const r = await api.post<{ token: string; staff: StaffInfo }>('/staff/login', { badge: badge.trim(), pin });
      onLogin(r.token, r.staff);
    } catch (e: any) {
      setError(e?.message || '登录失败');
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap" data-testid="staff-login-page">
      <form className="login-card" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <h1>寄存站 · 站员台</h1>
        <p className="sub">柜格监控 · 设备确认 · 找回待核 · 办理记录核对</p>
        {error && <div className="login-error" data-testid="staff-login-error">{error}</div>}
        <div className="login-field">
          <label htmlFor="staff-badge">站员工号</label>
          <input id="staff-badge" data-testid="staff-badge" value={badge} onChange={(e) => setBadge(e.target.value)} autoComplete="username" />
        </div>
        <div className="login-field">
          <label htmlFor="staff-pin">PIN</label>
          <input id="staff-pin" data-testid="staff-pin" type="password" value={pin} onChange={(e) => setPin(e.target.value)} autoComplete="current-password" />
        </div>
        <button className="btn btn-primary btn-lg btn-block" data-testid="staff-login-btn" disabled={busy} type="submit">
          {busy ? '登录中…' : '登录站员台'}
        </button>
        <p className="muted" style={{ fontSize: 13, marginTop: 14, textAlign: 'center' }}>演示账号 STAFF-001 / 123456（林岚）</p>
      </form>
    </div>
  );
}

function StaffConsole({ token, staff, onLogout }: { token: string; staff: StaffInfo | null; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>('overview');
  const [overview, setOverview] = useState<Overview | null>(null);
  const wsOn = useWsConnected();
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await api.get<Overview>('/staff/overview', token);
      setOverview(r);
    } catch (e: any) {
      if (e?.status === 401) onLogout();
    }
  }, [token, onLogout]);

  useEffect(() => { void reload(); }, [reload]);

  // 实时事件驱动刷新（合并高频事件）+ 3s 兜底轮询
  useEffect(() => {
    realtime.connect();
    const unsub = realtime.subscribe(() => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
      reloadTimer.current = setTimeout(() => void reload(), 120);
    });
    const timer = setInterval(() => void reload(), 3000);
    return () => { unsub(); clearInterval(timer); if (reloadTimer.current) clearTimeout(reloadTimer.current); };
  }, [reload]);

  const pendingCount = overview?.pendingCommands.length ?? 0;
  const verifyCount = overview?.pendingVerifications.length ?? 0;

  return (
    <div className="staff-shell" data-testid="staff-console">
      <header className="staff-topbar">
        <span style={{ fontSize: 24 }}>🗄️</span>
        <span className="title">寄存站站员台</span>
        <span className="ws-dot" data-testid="staff-ws-status" data-state={wsOn ? 'on' : 'off'} title="设备确认通道" />
        <span style={{ fontSize: 13, opacity: .8 }}>{wsOn ? '设备通道在线' : '通道重连中'}</span>
        <span className="spacer" />
        <span style={{ fontSize: 16, fontWeight: 700 }} data-testid="staff-name">{staff?.name ?? '站员'}</span>
        <span style={{ fontSize: 13, opacity: .75 }} className="mono">{staff?.badge}</span>
        <button className="kiosk-home-btn" data-testid="staff-logout" onClick={onLogout}>退出登录</button>
      </header>

      <div className="staff-main">
        <nav className="staff-nav" data-testid="staff-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              className={`staff-tab ${tab === t.key ? 'on' : ''}`}
              data-testid={t.testid}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {t.key === 'pending' && pendingCount > 0 && <span className="tab-count" data-testid="pending-tab-count">{pendingCount}</span>}
              {t.key === 'verify' && verifyCount > 0 && <span className="tab-count" data-testid="verify-tab-count">{verifyCount}</span>}
            </button>
          ))}
        </nav>

        <main className="staff-content" data-testid="staff-content">
          {tab === 'overview' && <OverviewPanel lockers={overview?.lockers ?? []} />}
          {tab === 'pending' && <PendingPanel token={token} pending={overview?.pendingCommands ?? []} onChanged={reload} />}
          {tab === 'verify' && <VerifyPanel token={token} onChanged={reload} />}
          {tab === 'sessions' && <SessionsRecordsPanel token={token} />}
          {tab === 'device' && <DeviceRecordsPanel token={token} />}
          {tab === 'profile' && <ProfilePanel token={token} />}
          {tab === 'sim' && <SimulatorPanel token={token} />}
        </main>
      </div>
    </div>
  );
}
