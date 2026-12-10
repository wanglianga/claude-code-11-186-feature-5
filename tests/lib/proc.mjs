import { execSync } from 'node:child_process';

// 读取 /proc 风格的 ps 快照，用于统计某个 Chromium 浏览器进程树的常驻内存（RSS 合计）。
export function psSnapshot() {
  const out = execSync("ps -eo pid=,ppid=,rss=,args=", { encoding: 'utf8', maxBuffer: 1 << 22 });
  const map = new Map();
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) map.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), args: m[4] });
  }
  return map;
}

// Playwright 1.49 无头模式默认使用 chromium_headless_shell-<rev>/chrome-linux/headless_shell；
// 有头/新无头则使用 chromium-<rev>/chrome-linux/chrome。两种根进程都匹配该前缀，
// 且根进程命令行不含 --type=（zygote/renderer/gpu/utility 子进程都带 --type）。
const CHROME_MARK = 'ms-playwright/chromium';

export function chromeRoots(snap) {
  return [...snap.values()].filter(
    (p) => p.args.includes(CHROME_MARK) && !p.args.includes('--type='),
  );
}

// 启动某个浏览器前后做差集，定位本次 launch 的根 chrome 进程
export function discoverRoot(beforeSnap) {
  const snap = psSnapshot();
  const roots = chromeRoots(snap).filter((r) => !beforeSnap.has(r.pid));
  return { snap, rootPid: roots.length ? roots[0].pid : null, roots };
}

export function treeRssMb(snap, rootPid) {
  if (!rootPid) return { rssMiB: null, procs: 0 };
  const children = new Map();
  for (const p of snap.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const seen = new Set();
  let rssKb = 0;
  let procs = 0;
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = snap.get(pid);
    if (p) { rssKb += p.rssKb; procs += 1; }
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return { rssMiB: Math.round((rssKb / 1024) * 10) / 10, procs };
}

export function sampleTree(rootPid) {
  return treeRssMb(psSnapshot(), rootPid);
}

// 进程树分进程 RSS 明细（用于定位增长来源）
export function treeBreakdown(rootPid) {
  const snap = psSnapshot();
  const children = new Map();
  for (const p of snap.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const seen = new Set();
  const out = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = snap.get(pid);
    if (p) {
      const role = p.args.includes('--type=renderer') ? 'renderer'
        : p.args.includes('--type=gpu-process') ? 'gpu'
        : p.args.includes('--type=zygote') ? 'zygote'
        : p.args.includes('--type=utility') ? 'utility'
        : 'browser';
      out.push({ pid, role, rssMiB: Math.round((p.rssKb / 1024) * 10) / 10 });
    }
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return out.sort((a, b) => b.rssMiB - a.rssMiB);
}
