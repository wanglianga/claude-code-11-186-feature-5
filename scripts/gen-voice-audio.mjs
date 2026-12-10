#!/usr/bin/env node
// 语音指引音频样本生成器（零依赖，纯 Node 合成 16-bit PCM WAV）。
//
// 题目要求四类“可生成、可凭实际录音分辨”的播报样本：
//   pending_confirmation  仍待确认（等待句，严禁播成成功）
//   opened_items_remain  门已开但格内留物
//   locked               已落锁
//   next_step            正常下一步
//
// 每个样本 = 唯一 ID 动机（音高序列+音色）+ 节奏型 + 收尾音，
// 因此即使只录到开头片段、或经浏览器 WebAudio 重采样，也能用
// tests/lib/audio-match.mjs 与本脚本产物做波形/指纹比对来分类。
// 音频本身只含提示音（不含任何人名、回执码、PIN）；完整中文文案见
// web/public/voice/manifest.json 与 server/voice-catalog（屏幕文案/可选 TTS 使用）。
//
// 用法：node scripts/gen-voice-audio.mjs [--check]
//   默认写入 web/public/voice/ 与 verification/audio-samples/（同字节副本 + manifest）。
//   --check 仅校验现有产物与清单是否与重新生成的一致（CI/验收用）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Web 运行时 URL 前缀为 /voice/audio/（见 web/src/lib/voice-audio.ts AUDIO_BASE）
const OUT_WEB = path.join(ROOT, 'web', 'public', 'voice', 'audio');
// 验收证据目录保留一份同字节副本 + 清单（离线取证/声学比对用）
const OUT_VER = path.join(ROOT, 'verification', 'audio-samples');
const CHECK = process.argv.includes('--check');

const SR = 22050; // 采样率：语音提示足够，文件小（约 44 KB/秒），6 Mbps 弱网下秒达

// ---------------- WAV 读写 ----------------
function writeWav(file, samples, sampleRate = SR) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    let v = Math.tanh(samples[i] * 1.1); // 软限幅，避免削波
    v = Math.max(-1, Math.min(1, v));
    buf.writeInt16LE(Math.round(v * 32760), 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return buf;
}

export function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`not a wav: ${file}`);
  }
  const sr = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const dataSize = buf.readUInt32LE(40);
  const n = Math.floor(dataSize / 2);
  const out = new Float32Array(n);
  if (bits === 16) {
    for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(44 + i * 2) / 32768;
  } else {
    throw new Error(`unsupported bits ${bits}`);
  }
  return { sampleRate: sr, samples: out };
}

// ---------------- 合成原语 ----------------
const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);

// 在 master 上叠加一个带包络的乐音
function tone(master, opts) {
  const {
    t0, dur, freq, type = 'sine', gain = 0.2, attack = 0.012, release = 0.06,
    harmonic = 0, detune = 0,
  } = opts;
  const start = Math.max(0, Math.floor(t0 * SR));
  const len = Math.floor(dur * SR);
  const aN = Math.max(1, Math.floor(attack * SR));
  const rN = Math.max(1, Math.floor(release * SR));
  const f = typeof freq === 'number' ? freq : midi(freq);
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= master.length) break;
    const t = i / SR;
    let env = 1;
    if (i < aN) env = i / aN;
    const relStart = len - rN;
    if (i > relStart) env *= Math.max(0, (len - i) / rN);
    env *= 0.85 + 0.15 * Math.exp(-t * 6); // 轻微指数衰减，更像真实提示音
    const ph = 2 * Math.PI * f * t;
    let s;
    switch (type) {
      case 'tri':
        s = (2 / Math.PI) * Math.asin(Math.sin(ph));
        break;
      case 'square':
        s = Math.sign(Math.sin(ph)) * 0.6;
        break;
      case 'saw':
        s = 2 * ((f * t + detune) % 1) - 1;
        break;
      default:
        s = Math.sin(ph) + harmonic * Math.sin(ph * 2);
    }
    master[idx] += s * env * gain;
  }
}

// 短促噪声/敲击（锁舌声、传感器滴答）
function click(master, opts) {
  const { t0, dur = 0.05, gain = 0.25, hp = 0.2 } = opts;
  const start = Math.floor(t0 * SR);
  const len = Math.floor(dur * SR);
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= master.length) break;
    const white = rnd();
    const hpv = white - prev * hp; // 简易高通
    prev = white;
    const env = Math.exp(-(i / SR) * 90);
    master[idx] += hpv * env * gain;
  }
  // 同时一个高频“咔”音
  tone(master, { t0, dur: dur * 0.9, freq: 1560, type: 'sine', gain: gain * 0.5, attack: 0.002, release: dur });
}

function silence(sec) { return new Float32Array(Math.floor(sec * SR)); }

function clip(totalSec) {
  const m = new Float32Array(Math.ceil(totalSec * SR) + 256);
  return m;
}

function fadeEdges(m, fadeIn = 0.012, fadeOut = 0.05) {
  const fi = Math.floor(fadeIn * SR), fo = Math.floor(fadeOut * SR);
  for (let i = 0; i < fi && i < m.length; i++) m[i] *= i / fi;
  for (let i = 0; i < fo && i < m.length; i++) m[m.length - 1 - i] *= i / fo;
  return m;
}

function peakNormalize(m, target = 0.82) {
  let peak = 0;
  for (const v of m) { const a = Math.abs(v); if (a > peak) peak = a; }
  if (peak > 0) { const k = target / peak; for (let i = 0; i < m.length; i++) m[i] *= k; }
  return m;
}

// ---------------- 四类样本作曲（动机彼此独立，频谱/节奏可分） ----------------

// 1) 仍待确认：犹豫的双音反复 + 低频等待脉冲 + 未解决的高音收尾
function composePending() {
  const m = clip(1.75);
  const step = 0.15;
  // ID 动机：E5→A5→E5→A5（柔和三角波，像“还在等”）
  const idNotes = [76, 81, 76, 81];
  idNotes.forEach((n, i) => tone(m, { t0: 0.03 + i * step, dur: 0.16, freq: midi(n), type: 'tri', gain: 0.24, release: 0.05 }));
  // 等待脉冲：E4 两下（低频心跳）
  tone(m, { t0: 0.66, dur: 0.30, freq: midi(64), type: 'sine', gain: 0.20 });
  tone(m, { t0: 1.00, dur: 0.30, freq: midi(64), type: 'sine', gain: 0.20 });
  // 节奏型：轻滴答 ×3（待确认心跳节奏，间隔不均）
  [0.62, 0.80, 1.18].forEach((t) => click(m, { t0: t, dur: 0.03, gain: 0.10 }));
  // 未解决收尾：B5 长音（没有回到主音，听感“悬而未决”）
  tone(m, { t0: 1.30, dur: 0.42, freq: midi(83), type: 'tri', gain: 0.20, release: 0.12 });
  return fadeEdges(peakNormalize(m));
}

// 2) 门已开但格内留物：开门上行琶音 + 传感器“检测到物品”双哔 + 低提示音
function composeItemsRemain() {
  const m = clip(1.85);
  // ID 动机：G4→C5→E5 上行（门开），三角波带少量二次谐波
  [67, 72, 76].forEach((n, i) => tone(m, {
    t0: 0.03 + i * 0.13, dur: 0.20, freq: midi(n), type: 'tri', gain: 0.24, harmonic: 0.25,
  }));
  // 锁/门机构轻响
  click(m, { t0: 0.03, dur: 0.06, gain: 0.18 });
  // 物品传感器双哔（高频、断奏，独特节奏）
  tone(m, { t0: 0.50, dur: 0.09, freq: 988, type: 'sine', gain: 0.26, attack: 0.004, release: 0.03 });
  tone(m, { t0: 0.66, dur: 0.09, freq: 988, type: 'sine', gain: 0.26, attack: 0.004, release: 0.03 });
  tone(m, { t0: 0.86, dur: 0.10, freq: 1319, type: 'sine', gain: 0.22, attack: 0.004, release: 0.03 });
  // 格内留物低提示：C4 持续 + 轻微颤音
  tone(m, { t0: 1.02, dur: 0.70, freq: midi(60), type: 'sine', gain: 0.18 });
  tone(m, { t0: 1.02, dur: 0.70, freq: midi(60) * 1.006, type: 'sine', gain: 0.10 });
  return fadeEdges(peakNormalize(m));
}

// 3) 已落锁：锁舌“咔哒” + 明亮的 C 大调解决琶音 + 终止和弦
function composeLocked() {
  const m = clip(1.6);
  // 锁舌机械声（独特起音）
  click(m, { t0: 0.02, dur: 0.07, gain: 0.34 });
  tone(m, { t0: 0.02, dur: 0.05, freq: 2100, type: 'square', gain: 0.08, attack: 0.001, release: 0.02 });
  // ID 动机：C5→E5→G5→C6 明亮上行解决
  [72, 76, 79, 84].forEach((n, i) => tone(m, {
    t0: 0.14 + i * 0.11, dur: 0.16, freq: midi(n), type: 'sine', gain: 0.24, harmonic: 0.18,
  }));
  // 终止和弦 C-E-G（同时发声，稳定收束）
  [72, 76, 79].forEach((n) => tone(m, { t0: 0.62, dur: 0.85, freq: midi(n), type: 'tri', gain: 0.13, release: 0.25 }));
  tone(m, { t0: 0.62, dur: 0.85, freq: midi(84), type: 'sine', gain: 0.10, release: 0.25 });
  return fadeEdges(peakNormalize(m));
}

// 4) 正常下一步：轻快 C 大调音阶跑动 + 两声“前进”高音
function composeNext() {
  const m = clip(1.5);
  // ID 动机：C5-D5-E5-G5 快速音阶（与 locked 的琶音节奏/音色不同：正弦、更短）
  [72, 74, 76, 79].forEach((n, i) => tone(m, {
    t0: 0.03 + i * 0.10, dur: 0.11, freq: midi(n), type: 'sine', gain: 0.25, attack: 0.006, release: 0.03,
  }));
  // 节奏型：轻快三连点
  [0.46, 0.56, 0.66].forEach((t) => click(m, { t0: t, dur: 0.025, gain: 0.08 }));
  // “下一步”两连高音 G5→C6（上扬、引导行动）
  tone(m, { t0: 0.78, dur: 0.14, freq: midi(79), type: 'tri', gain: 0.22, release: 0.04 });
  tone(m, { t0: 0.96, dur: 0.34, freq: midi(84), type: 'tri', gain: 0.24, release: 0.10 });
  // 轻柔收尾确认音
  tone(m, { t0: 1.20, dur: 0.22, freq: midi(88), type: 'sine', gain: 0.14, release: 0.08 });
  return fadeEdges(peakNormalize(m));
}

// ---------------- 目录与清单 ----------------
export const CATALOG = [
  {
    state: 'pending_confirmation',
    utteranceId: 'voice-pending',
    file: 'voice-pending.wav',
    label: '仍待确认',
    aliases: ['waiting', 'pending', 'wait'],
    text: '{customer}，格口 {locker}：寄存指令已发出，设备回执仍待确认，请稍候，可随时点重听。',
    compose: composePending,
    signature: 'E5-A5 双音反复(三角波) + E4 低频等待脉冲 + B5 未解决长音',
  },
  {
    state: 'opened_items_remain',
    utteranceId: 'voice-items-remain',
    file: 'voice-items-remain.wav',
    label: '门已开但格内留物',
    aliases: ['items_remain', 'open_items', 'remain'],
    text: '{customer}，格口 {locker}：柜门已打开，回执显示格内已有物品，请确认物品放好后，点击关门落锁。',
    compose: composeItemsRemain,
    signature: 'G4-C5-E5 开门上行(三角波+谐波) + 988/1319Hz 传感器双哔 + C4 低提示',
  },
  {
    state: 'locked',
    utteranceId: 'voice-locked',
    file: 'voice-locked.wav',
    label: '已落锁',
    aliases: ['locked', 'lock_confirmed'],
    text: '{customer}，格口 {locker}：柜门已关闭并落锁，本次操作结果已确认，请按屏幕提示进行下一步；语音不会播报回执码。',
    compose: composeLocked,
    signature: '锁舌噪声咔哒 + C5-E5-G5-C6 解决琶音 + C 大调终止和弦',
  },
  {
    state: 'next_step',
    utteranceId: 'voice-next',
    file: 'voice-next.wav',
    label: '正常下一步',
    aliases: ['next', 'proceed', 'normal'],
    text: '{customer}，格口 {locker}：柜门已打开，请放入登记的物品，然后点击「已放入，关门落锁」。',
    compose: composeNext,
    signature: 'C5-D5-E5-G5 快速音阶(正弦) + 轻三连点 + G5-C6 前进双音',
  },
];

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function buildAll() {
  const manifest = {
    kind: 'luggage-voice-samples',
    version: 1,
    generator: 'scripts/gen-voice-audio.mjs',
    generatedAt: new Date().toISOString(),
    sampleRate: SR,
    channels: 1,
    bitsPerSample: 16,
    policy: '音频为合成提示音，不含姓名/回执码/PIN；文案模板仅含顾客序称与格口编号',
    clips: [],
  };
  const written = [];
  for (const c of CATALOG) {
    const samples = c.compose();
    const buf = writeWav(path.join(OUT_WEB, c.file), samples);
    // 同字节副本到 verification 证据目录
    fs.mkdirSync(OUT_VER, { recursive: true });
    fs.writeFileSync(path.join(OUT_VER, c.file), buf);
    const rec = {
      state: c.state, utteranceId: c.utteranceId, file: c.file, label: c.label,
      aliases: c.aliases, textTemplate: c.text, signature: c.signature,
      durationSec: Math.round((samples.length / SR) * 1000) / 1000,
      bytes: buf.length, sha256: sha256(buf),
    };
    manifest.clips.push(rec);
    written.push(rec);
    console.log(`  ✓ ${c.file}  ${rec.durationSec}s  ${buf.length}B  ${rec.label}`);
  }
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(OUT_WEB, 'manifest.json'), manifestJson);
  fs.writeFileSync(path.join(OUT_VER, 'manifest.json'), manifestJson);
  return manifest;
}

function verifyAll() {
  let ok = true;
  for (const c of CATALOG) {
    const fresh = c.compose();
    // 重新编码到临时文件并取哈希，与已提交产物逐字节比对
    const tmp = path.join(OUT_VER, `.${c.file}.tmp`);
    const buf = writeWav(tmp, fresh);
    const hash = sha256(buf);
    for (const dir of [OUT_WEB, OUT_VER]) {
      const p = path.join(dir, c.file);
      if (!fs.existsSync(p)) { console.error(`✗ 缺少 ${p}`); ok = false; continue; }
      const cur = fs.readFileSync(p);
      if (sha256(cur) !== hash) { console.error(`✗ ${p} 与生成器输出不一致，请运行 node scripts/gen-voice-audio.mjs`); ok = false; }
    }
    fs.rmSync(tmp, { force: true });
  }
  const mf = JSON.parse(fs.readFileSync(path.join(OUT_WEB, 'manifest.json'), 'utf8'));
  for (const clip of mf.clips) {
    const p = path.join(OUT_WEB, clip.file);
    if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== clip.sha256) { console.error(`✗ manifest 校验失败 ${clip.file}`); ok = false; }
  }
  console.log(ok ? 'AUDIO_SAMPLES_CHECK_OK' : 'AUDIO_SAMPLES_CHECK_FAIL');
  process.exit(ok ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (CHECK) {
    verifyAll();
  } else {
    console.log('生成语音样本 →', OUT_WEB);
    const m = buildAll();
    console.log(`完成：${m.clips.length} 个样本，同时写入 ${OUT_VER}`);
  }
}
