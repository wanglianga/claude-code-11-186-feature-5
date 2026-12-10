import { useEffect, useState } from 'react';

// 极简 hash 路由：整班运行期间不刷新页面，路由切换只卸载/挂载业务组件。
export function currentRoute(): string {
  return location.hash.replace(/^#/, '') || '/';
}

export function navigate(path: string): void {
  const target = path.startsWith('#') ? path : `#${path}`;
  if (location.hash === target) {
    // 同 hash 无法触发 hashchange；手动派发，保证同路由参数变化也能响应
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = target;
  }
  window.scrollTo({ top: 0 });
}

export function useRoute(): string {
  const [route, setRoute] = useState<string>(currentRoute());
  useEffect(() => {
    const onChange = () => setRoute(currentRoute());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function parseRoute(route: string): { path: string; query: Record<string, string> } {
  const [path, qs] = route.split('?');
  const query: Record<string, string> = {};
  if (qs) {
    for (const [k, v] of new URLSearchParams(qs).entries()) query[k] = v;
  }
  return { path: path || '/', query };
}
