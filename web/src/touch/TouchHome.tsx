import { useEffect, useState, useCallback } from 'react';
import { navigate } from '../lib/router';
import { api } from '../lib/api';
import { useRealtime } from '../lib/realtime';

interface ShiftStats { today: number; total: number; active: number; completed: number }

export default function TouchHome() {
  const [stats, setStats] = useState<ShiftStats | null>(null);

  const load = useCallback(async () => {
    try {
      setStats(await api.get<ShiftStats>('/touch/shift'));
    } catch {
      // 首页统计失败不阻断接待
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useRealtime(useCallback((e: any) => {
    if (e.type === 'session.completed' || e.type === 'session.updated') load();
  }, [load]));

  return (
    <section className="touch-home" data-testid="touch-home">
      <div className="home-hero">
        <h1>自助寄存站</h1>
        <p>选格寄存 · 中途取放 · 找回续办 · 取空释放，全程触屏办理</p>
      </div>

      <div className="home-stats" data-testid="home-stats">
        <span className="stat-pill">本班已服务<b data-testid="shift-count">{stats?.today ?? 0}</b>单</span>
        <span className="stat-pill">进行中<b data-testid="active-count">{stats?.active ?? 0}</b>单</span>
        <span className="stat-pill">已完成<b>{stats?.completed ?? 0}</b>单</span>
      </div>

      <div className="home-ctas">
        <button className="home-cta deposit" data-testid="cta-deposit" onClick={() => navigate('/deposit')}>
          <span className="cta-icon">📥</span>
          <span>
            <span className="cta-title" style={{ display: 'block' }}>开始寄存</span>
            <span className="cta-desc" style={{ display: 'block' }}>选择空闲柜格，登记物品，开门放入后关门落锁，领取原回执码</span>
          </span>
        </button>
        <button className="home-cta resume" data-testid="cta-resume" onClick={() => navigate('/resume')}>
          <span className="cta-icon">🔑</span>
          <span>
            <span className="cta-title" style={{ display: 'block' }}>取回 / 续办</span>
            <span className="cta-desc" style={{ display: 'block' }}>凭回执码找回未结束办理，可只取一件继续用格；无回执可申请站员待核</span>
          </span>
        </button>
      </div>

      <p className="home-foot">服务时间 07:00–23:00 · 柜机模拟通道实时在线 · 如遇开门后未收到回执，请直接使用「取回 / 续办」</p>
    </section>
  );
}
