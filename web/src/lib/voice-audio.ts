// 语音播放引擎（页面级单例）：用 WebAudio 播放与状态一一对应的“可生成样本”WAV。
//
// 内存/生命周期纪律（顾客触屏整班 120 次办理会反复挂载语音面板）：
//  - 整个页面共用一个 AudioContext 与全局 AudioBuffer 缓存：同一 utterance 只解码一次，
//    面板卸载/重挂不新建上下文、不重复解码，window 手势监听只绑定一次；
//  - 同一页面同一时刻只有一个片段在播：新片段（状态切换/重听/接手）先立即 stop 旧源；
//  - 移交/作废/被新结果取代时 stop() 同步调用 AudioBufferSourceNode.stop()，实际停声在数量子内；
//  - 缓存 + 在途请求去重：重听零传输，连续移交只取当前办理所需样本；
//  - 可选 PCM 录音分支（window.__VOICE_TAP__，验收脚本经 addInitScript 开启）：
//    每片段独立 ScriptProcessor 透传并录音，导出的 WAV 是浏览器实际渲染的声音。

export interface AudioFetchTiming {
  url: string;
  startPerf: number;
  endPerf: number;
  ms: number;
  bytes: number;
  cached: boolean;
}

export interface SegmentHandle {
  id: string;
  utteranceId: string;
  file: string;
  reason: string;
  startedPerf: number;      // source.start() 调用后的 performance.now()
  startCtxTime: number;    // AudioContext.currentTime
  sampleRate: number;       // 录音/上下文采样率
  obtainedPerf: number | null; // “取得当前结果”的页面时钟（500ms 门禁起点）
  fetch: AudioFetchTiming | null;
  stoppedPerf: number | null;
  stopReason: string | null;
  stopTriggerPerf: number | null;
  finished: Promise<void>;
  /** 片段录音（16-bit WAV base64），中断后也包含已播部分与收尾 */
  wavBase64: () => string | null;
}

interface ActiveSegment extends SegmentHandle {
  source: AudioBufferSourceNode | null;
  gain: GainNode | null;
  recorder: ScriptProcessorNode | null;
  chunks: Float32Array[];
  resolveFinished: () => void;
  finalized: boolean;
  wavCache: string | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  stop: (reason: string, triggerPerf?: number) => void;
}

const AUDIO_BASE = '/voice/audio';

export function tapEnabled(): boolean {
  return typeof window !== 'undefined' && (window as any).__VOICE_TAP__ === true;
}

// 把 Float32 PCM 编码为 16-bit 单声道 WAV 的 base64（页面内完成，避免大数组过 CDP）
export function encodeWavBase64(samples: Float32Array, sampleRate: number): string {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + n * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(v * 32760), true);
  }
  let binary = '';
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// ---------------- 页面级共享播放状态 ----------------
let sharedCtx: AudioContext | null = null;
let sharedMaster: GainNode | null = null;
const sharedBuffers = new Map<string, AudioBuffer>();
const sharedLoading = new Map<string, Promise<{ buffer: AudioBuffer; timing: AudioFetchTiming }>>();
let sharedCurrent: ActiveSegment | null = null;
let gesturesBound = false;
let engineSeq = 0;

function ensureContext(): AudioContext {
  if (sharedCtx) return sharedCtx;
  const Ctor: typeof AudioContext =
    (window as any).AudioContext || (window as any).webkitAudioContext;
  const ctx = new Ctor();
  sharedCtx = ctx;
  sharedMaster = ctx.createGain();
  sharedMaster.gain.value = 0.95;
  sharedMaster.connect(ctx.destination);
  if (!gesturesBound && typeof window !== 'undefined') {
    gesturesBound = true;
    const resume = () => { if (sharedCtx && sharedCtx.state === 'suspended') sharedCtx.resume().catch(() => undefined); };
    window.addEventListener('pointerdown', resume, { passive: true });
    window.addEventListener('keydown', resume, { passive: true });
  }
  return ctx;
}

function unlockShared(): void {
  const ctx = ensureContext();
  if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
}

function loadClip(utteranceId: string, file: string): Promise<{ buffer: AudioBuffer; timing: AudioFetchTiming }> {
  const cached = sharedBuffers.get(utteranceId);
  if (cached) {
    return Promise.resolve({
      buffer: cached,
      timing: { url: `${AUDIO_BASE}/${file}`, startPerf: 0, endPerf: 0, ms: 0, bytes: 0, cached: true },
    });
  }
  const inflight = sharedLoading.get(utteranceId);
  if (inflight) return inflight;
  const p = (async () => {
    const ctx = ensureContext();
    const url = `${AUDIO_BASE}/${file}`;
    const startPerf = performance.now();
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`audio ${file} HTTP ${res.status}`);
    const ab = await res.arrayBuffer();
    const bytes = ab.byteLength; // decodeAudioData 会 detach ArrayBuffer，须先取长度
    const endPerf = performance.now();
    const buffer = await ctx.decodeAudioData(ab);
    sharedBuffers.set(utteranceId, buffer);
    const timing: AudioFetchTiming = {
      url, startPerf, endPerf, ms: Math.round((endPerf - startPerf) * 100) / 100, bytes, cached: false,
    };
    return { buffer, timing };
  })();
  sharedLoading.set(utteranceId, p);
  p.finally(() => sharedLoading.delete(utteranceId)).catch(() => undefined);
  return p;
}

function stopSegment(seg: ActiveSegment, reason: string, triggerPerf?: number): void {
  if (seg.stoppedPerf != null) return;
  seg.stopReason = reason;
  seg.stopTriggerPerf = triggerPerf ?? performance.now();
  seg.stoppedPerf = performance.now();
  seg.source?.stop();
  if (seg.flushTimer) clearTimeout(seg.flushTimer);
  seg.flushTimer = setTimeout(() => finalizeSegment(seg), 140);
}

function finalizeSegment(seg: ActiveSegment): void {
  if (seg.finalized) return;
  seg.finalized = true;
  try { seg.source?.disconnect(); } catch { /* noop */ }
  try { seg.gain?.disconnect(); } catch { /* noop */ }
  try { seg.recorder?.disconnect(); } catch { /* noop */ }
  if (seg.chunks.length > 0) {
    const len = seg.chunks.reduce((a, c) => a + c.length, 0);
    const merged = new Float32Array(len);
    let off = 0;
    for (const c of seg.chunks) { merged.set(c, off); off += c.length; }
    try { seg.wavCache = encodeWavBase64(merged, seg.sampleRate); } catch { seg.wavCache = null; }
  }
  if (sharedCurrent === seg) sharedCurrent = null;
  seg.resolveFinished();
}

function stopAllShared(reason = 'stop', triggerPerf?: number): void {
  const seg = sharedCurrent;
  if (!seg) return;
  seg.stop(reason, triggerPerf ?? performance.now());
}

async function playShared(opts: {
  utteranceId: string; file: string; reason: string; obtainedPerf?: number | null;
}): Promise<SegmentHandle> {
  const ctx = ensureContext();
  unlockShared();
  // 同页互斥：先停旧句（“开始播的过时句要停”）
  if (sharedCurrent) sharedCurrent.stop('superseded-by-new-play', performance.now());

  const segmentId = `seg_${++engineSeq}_${Math.round(performance.now())}`;
  let fetch: AudioFetchTiming | null = null;
  let buffer: AudioBuffer;
  try {
    const loaded = await loadClip(opts.utteranceId, opts.file);
    buffer = loaded.buffer;
    fetch = loaded.timing;
  } catch (err) {
    const seg = makeFailedSegment(segmentId, opts, err as Error);
    sharedCurrent = seg;
    throw err;
  }

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = 0.95;
  source.connect(gain);

  // 每片段独立的透传录音节点（仅验收开关开启时创建）
  let recorder: ScriptProcessorNode | null = null;
  const chunks: Float32Array[] = [];
  if (tapEnabled()) {
    recorder = ctx.createScriptProcessor(1024, 1, 1);
    recorder.onaudioprocess = (ev: AudioProcessingEvent) => {
      const input = ev.inputBuffer.getChannelData(0);
      ev.outputBuffer.getChannelData(0).set(input); // 透传，不改变实际输出
      chunks.push(new Float32Array(input));
    };
    gain.connect(recorder);
    recorder.connect(sharedMaster!);
  } else {
    gain.connect(sharedMaster!);
  }

  // 先声明 resolver，避免在对象字面量的 Promise 执行器里引用尚在 TDZ 的 seg
  let finishSegment: () => void = () => undefined;
  const finishedPromise = new Promise<void>((resolve) => { finishSegment = resolve; });
  const seg: ActiveSegment = {
    id: segmentId,
    utteranceId: opts.utteranceId,
    file: opts.file,
    reason: opts.reason,
    startedPerf: 0,
    startCtxTime: 0,
    sampleRate: ctx.sampleRate,
    obtainedPerf: opts.obtainedPerf ?? null,
    fetch,
    stoppedPerf: null,
    stopReason: null,
    stopTriggerPerf: null,
    finished: finishedPromise,
    source, gain, recorder, chunks,
    resolveFinished: () => finishSegment(),
    finalized: false, wavCache: null, flushTimer: null,
    wavBase64: () => seg.wavCache,
    stop: (reason: string, triggerPerf?: number) => stopSegment(seg, reason, triggerPerf),
  };

  source.onended = () => {
    if (seg.flushTimer) clearTimeout(seg.flushTimer);
    seg.flushTimer = setTimeout(() => finalizeSegment(seg), 140);
  };

  source.start();
  seg.startedPerf = performance.now();
  seg.startCtxTime = ctx.currentTime;
  sharedCurrent = seg;
  return seg;
}

function makeFailedSegment(segmentId: string, opts: { utteranceId: string; file: string; reason: string }, err: Error): ActiveSegment {
  return {
    id: segmentId, utteranceId: opts.utteranceId, file: opts.file, reason: opts.reason,
    startedPerf: performance.now(), startCtxTime: 0, sampleRate: sharedCtx?.sampleRate ?? 48000,
    obtainedPerf: null, fetch: null, stoppedPerf: performance.now(),
    stopReason: `load-failed:${err.message}`, stopTriggerPerf: performance.now(),
    finished: Promise.resolve(), source: null, gain: null, recorder: null, chunks: [],
    resolveFinished: () => undefined, finalized: true, wavCache: null, flushTimer: null,
    wavBase64: () => null, stop: () => undefined,
  };
}

/**
 * 兼容旧调用面的引擎门面：多个 VoiceSessionClient（面板多次挂载）共享同一页面播放状态，
 * 因此这里不再持有独立 AudioContext/缓存，dispose 只停止本页当前播报（不关共享上下文）。
 */
export class VoiceAudioEngine {
  unlock(): void { unlockShared(); }

  async preload(utteranceId: string, file: string): Promise<void> {
    try { await loadClip(utteranceId, file); } catch { /* 播放时重试并上报 */ }
  }

  get currentSegment(): SegmentHandle | null { return sharedCurrent ?? null; }

  stopAll(reason = 'stop', triggerPerf?: number): void { stopAllShared(reason, triggerPerf); }

  play(opts: { utteranceId: string; file: string; reason: string; obtainedPerf?: number | null }): Promise<SegmentHandle> {
    return playShared(opts);
  }

  async dispose(): Promise<void> {
    // 面板卸载：停止该页正在播的句子；共享 AudioContext/缓存留给同页后续面板复用
    stopAllShared('panel-unmount');
    await new Promise((r) => setTimeout(r, 60));
  }
}
