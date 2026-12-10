import { useEffect, useState } from 'react';
import { metrics } from './metrics';

// 单例 WebSocket：断线自动重连；所有事件进入 metrics 环并分发给订阅组件。
type Listener = (event: any) => void;

class Realtime {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<(connected: boolean) => void>();
  private retry = 0;
  private closed = false;
  connected = false;

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.retry = 0;
      this.statusListeners.forEach((l) => l(true));
    };
    ws.onmessage = (ev) => {
      let e: any;
      try { e = JSON.parse(ev.data); } catch { return; }
      metrics.pushEvent(e);
      this.listeners.forEach((l) => {
        try { l(e); } catch { /* 单个订阅者异常不影响通道 */ }
      });
    };
    ws.onclose = () => {
      this.connected = false;
      this.statusListeners.forEach((l) => l(false));
      if (!this.closed) {
        this.retry += 1;
        const delay = Math.min(400 * this.retry, 2000);
        setTimeout(() => this.connect(), delay);
      }
    };
    ws.onerror = () => {
      try { ws.close(); } catch { /* noop */ }
    };
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  onStatus(l: (connected: boolean) => void): () => void {
    this.statusListeners.add(l);
    l(this.connected);
    return () => this.statusListeners.delete(l);
  }
}

export const realtime = new Realtime();

export function useRealtime(listener: Listener | null): void {
  useEffect(() => {
    realtime.connect();
    if (!listener) return;
    return realtime.subscribe(listener);
    // listener 由调用方用 useCallback 稳定化；这里刻意只在挂载时订阅
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function useWsConnected(): boolean {
  const [on, setOn] = useState(realtime.connected);
  useEffect(() => realtime.onStatus(setOn), []);
  return on;
}
