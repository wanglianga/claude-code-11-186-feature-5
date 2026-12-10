import { useEffect, useState, useCallback } from 'react';
import { useRoute, parseRoute, navigate } from '../lib/router';
import { useWsConnected, realtime, useRealtime } from '../lib/realtime';
import { api, TOUCH_ID } from '../lib/api';
import { metrics } from '../lib/metrics';
import { ToastHost as _TH } from '../components/kit';
import TouchHome from './TouchHome';
import DepositFlow from './DepositFlow';
import ResumeEntry from './ResumeEntry';
import Workspace from './Workspace';

export default function TouchApp({ routePath }: { routePath?: string }) {
  const route = useRoute();
  const { path, query } = parseRoute(route);
  const wsOn = useWsConnected();
  const [, setTick] = useState(0);

  useEffect(() => {
    realtime.connect();
  }, []);

  // 触屏顶栏状态随实时事件轻量刷新（计数等）
  const onEvent = useCallback((e: any) => {
    if (['session.completed', 'session.updated', 'locker.updated'].includes(e.type)) setTick((t) => t + 1);
  }, []);
  useRealtime(onEvent);

  const isWorkspace = path.startsWith('/workspace/');
  const sessionId = isWorkspace ? decodeURIComponent(path.slice('/workspace/'.length)) : '';

  return (
    <div className="kiosk" data-testid="touch-app" data-touch-id={TOUCH_ID}>
      <header className="kiosk-topbar">
        <div className="kiosk-brand">
          <span className="logo">🧳</span>
          <span>寄存站 · 顾客触屏</span>
        </div>
        <span className="ws-dot" data-testid="touch-ws-status" data-state={wsOn ? 'on' : 'off'} title="设备确认通道" />
        <div className="spacer" />
        <Clock />
        <button className="kiosk-home-btn" data-testid="touch-nav-home" onClick={() => navigate('/')}>
          🏠 待客页
        </button>
      </header>

      <main className="kiosk-body">
        {path === '/' && <TouchHome />}
        {path === '/deposit' && <DepositFlow />}
        {path === '/resume' && <ResumeEntry />}
        {isWorkspace && <Workspace key={sessionId} sessionId={sessionId} recover={query.recover ?? ''} />}
        {path !== '/' && path !== '/deposit' && path !== '/resume' && !isWorkspace && (
          <div className="card center">
            <p>页面不存在：{path}</p>
            <button className="btn btn-primary" onClick={() => navigate('/')}>返回待客页</button>
          </div>
        )}
      </main>
    </div>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    <span className="kiosk-clock" data-testid="clock">
      {p(now.getHours())}:{p(now.getMinutes())}:{p(now.getSeconds())}
    </span>
  );
}

// 保持 metrics 已初始化（模块导入即挂载 window.__LUGGAGE__）
void metrics;
void _TH;
