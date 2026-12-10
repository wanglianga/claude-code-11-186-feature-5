import { useSyncExternalStore } from 'react';

// 轻量 Toast：同步外部 store，点击处理中可立即弹出反馈，不依赖异步状态批处理。
export interface ToastItem { id: number; text: string; kind: 'info' | 'ok' | 'error' }
let toasts: ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();

function emit() { listeners.forEach((l) => l()); }
function subscribe(l: () => void) { listeners.add(l); return () => listeners.delete(l); }
function getSnapshot() { return toasts; }

export function toast(text: string, kind: ToastItem['kind'] = 'info', ttl = 3200): number {
  const id = ++seq;
  toasts = [...toasts.slice(-4), { id, text, kind }];
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, ttl);
  return id;
}

export function ToastHost() {
  const items = useSyncExternalStore(subscribe, getSnapshot);
  return (
    <div className="toast-host" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} data-testid="toast" data-kind={t.kind} className={`toast toast-${t.kind}`}>{t.text}</div>
      ))}
    </div>
  );
}

export function Spinner({ size = 18, className = '' }: { size?: number; className?: string }) {
  return <span className={`spinner ${className}`.trim()} style={{ width: size, height: size }} aria-hidden="true" />;
}

export function Badge({ children, tone = 'gray' }: { children: React.ReactNode; tone?: 'gray' | 'green' | 'amber' | 'red' | 'blue' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
