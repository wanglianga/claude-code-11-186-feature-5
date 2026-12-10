// 音频取证库：读取 WAV、重采样、能量起止点检测、与生成样本做 FFT 互相关分类。
// 验收脚本用它把“浏览器实际录下的 PCM”（VoiceAudioEngine 的录音分支导出）
// 与 scripts/gen-voice-audio.mjs 生成的四个样本逐一比对，
// 做到“用实际录下的声音核对设备记录”，而不是只信页面/服务端日志。

import fs from 'node:fs';

export function readWavFile(file) {
  return parseWav(fs.readFileSync(file));
}

export function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE buffer');
  }
  const sampleRate = buf.readUInt32LE(24);
  const channels = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  // 找到 data chunk（兼容 LIST 等额外 chunk）
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') { dataOffset = offset + 8; dataSize = size; break; }
    offset += 8 + size + (size % 2);
  }
  if (dataOffset < 0) throw new Error('no data chunk');
  const frames = Math.floor(dataSize / (bits / 8) / channels);
  const out = new Float32Array(frames);
  if (bits === 16) {
    for (let i = 0; i < frames; i++) {
      let v = buf.readInt16LE(dataOffset + i * 2 * channels);
      out[i] = v / 32768;
    }
  } else if (bits === 8) {
    for (let i = 0; i < frames; i++) out[i] = (buf.readUInt8(dataOffset + i) - 128) / 128;
  } else {
    throw new Error(`unsupported bits ${bits}`);
  }
  return { sampleRate, samples: out };
}

// 线性插值重采样到目标采样率
export function resample(samples, fromSr, toSr) {
  if (fromSr === toSr) return samples;
  const ratio = fromSr / toSr;
  const n = Math.floor(samples.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    const frac = srcPos - i0;
    const a = samples[i0] ?? 0;
    const b = samples[i0 + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function normalizePeak(samples, target = 1) {
  let peak = 0;
  for (const v of samples) { const a = Math.abs(v); if (a > peak) peak = a; }
  if (peak <= 1e-6) return { samples, peak: 0 };
  const k = target / peak;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * k;
  return { samples: out, peak };
}

// 10ms 帧 RMS 能量包络
export function energyEnvelope(samples, sr, frameMs = 10) {
  const frame = Math.max(1, Math.round((sr * frameMs) / 1000));
  const frames = Math.floor(samples.length / frame);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * frame;
    for (let i = 0; i < frame; i++) { const v = samples[base + i] ?? 0; sum += v * v; }
    env[f] = Math.sqrt(sum / frame);
  }
  return { env, frameMs };
}

// 检测实际发声起止（毫秒，相对录音起点）。阈值自适应，避免把底噪当声音。
export function detectSoundSpan(samples, sr) {
  const { env, frameMs } = energyEnvelope(samples, sr, 10);
  let peakRms = 0;
  for (const e of env) if (e > peakRms) peakRms = e;
  const threshold = Math.max(0.012, peakRms * 0.12);
  let first = -1, last = -1;
  for (let i = 0; i < env.length; i++) {
    if (env[i] > threshold) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { onsetMs: null, offsetMs: null, durationMs: 0, peakRms, threshold, sounding: false };
  // 向两端各扩 1 帧，补偿阈值切边
  first = Math.max(0, first - 1);
  last = Math.min(env.length - 1, last + 1);
  return {
    onsetMs: Math.round(first * frameMs),
    offsetMs: Math.round((last + 1) * frameMs),
    durationMs: Math.round((last - first + 1) * frameMs),
    peakRms, threshold, sounding: true,
  };
}

// ---------------- 对齐打分 ----------------
// 验收录音是播放样本经浏览器 WebAudio 重采样后的“前缀”（中断时为截断前缀），
// 起点对齐误差只可能来自 ScriptProcessor 块边界（≤~25ms）。
// 这里在 8kHz 下对小范围偏移做直接余弦比对，取最佳对齐，避免 FFT 滞后约定误差。
const MATCH_SR = 8000;
const SHIFT_SEARCH = 240; // ±30ms @8kHz

export function bestMatch(aRaw, aSr, bRaw, bSr) {
  const a = normalizePeak(resample(aRaw, aSr, MATCH_SR)).samples; // 录音
  const b = normalizePeak(resample(bRaw, bSr, MATCH_SR)).samples; // 参考
  let best = { score: -Infinity, shift: 0, overlap: 0 };
  for (let d = -SHIFT_SEARCH; d <= SHIFT_SEARCH; d += 1) {
    // a[i] 与 b[i+d] 对齐
    const iMin = Math.max(0, -d);
    const iMax = Math.min(a.length, b.length - d);
    const L = iMax - iMin;
    if (L < MATCH_SR * 0.12) continue; // 重叠不足 120ms 不评分
    let dot = 0, na = 0, nb = 0;
    for (let i = iMin; i < iMax; i++) {
      const av = a[i], bv = b[i + d];
      dot += av * bv; na += av * av; nb += bv * bv;
    }
    const score = dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9);
    if (score > best.score) best = { score, shift: d, overlap: L };
  }
  return {
    score: Math.round(best.score * 1000) / 1000,
    lagMs: Math.round((best.shift / MATCH_SR) * 1000),
    overlapSamples: best.overlap,
    targetSr: MATCH_SR,
  };
}

// 把一段录音与全部参考样本分类
export function classify(rec, recSr, refs) {
  const results = refs.map((r) => {
    // rec 通常是片段（可能被截断），参考是完整样本；bestMatch 内部按长度自适应
    const m = bestMatch(rec, recSr, r.samples, r.sampleRate);
    return { state: r.state, utteranceId: r.utteranceId, file: r.file, label: r.label, score: Math.round(m.score * 1000) / 1000, lagMs: m.lagMs };
  });
  results.sort((a, b) => b.score - a.score);
  const best = results[0];
  const second = results[1];
  return {
    matched: best.score >= 0.55 && (!second || best.score - second.score >= 0.12),
    best, runnerUp: second ?? null, results,
    span: detectSoundSpan(rec, recSr),
  };
}

// 四个参考样本两两可分性自检
export function referenceDistinctness(refs) {
  const matrix = {};
  for (const a of refs) {
    matrix[a.state] = {};
    for (const b of refs) {
      const m = bestMatch(a.samples, a.sampleRate, b.samples, b.sampleRate);
      matrix[a.state][b.state] = Math.round(m.score * 1000) / 1000;
    }
  }
  const offDiag = [];
  for (const a of refs) for (const b of refs) if (a.state !== b.state) offDiag.push(matrix[a.state][b.state]);
  return { matrix, maxOffDiagonal: Math.max(...offDiag), minDiagonal: 1, distinguishable: Math.max(...offDiag) < 0.6 };
}
