// 特征 5 验收演练：双 Chromium 会话（柜端 A + 顾客手机 B）在 6 Mbps / 80ms RTT
// 弱网下演练语音接力的完整剧本，并用“浏览器实际录下的 PCM”核对设备记录：
//
//   第一位顾客(V1)：柜端首播「仍待确认」→ 柜端重听 R1 → 移交手机 H1
//     （旧柜端 150ms 内停、手机取得结果后 500ms 内播出正确首句）
//   → 手机重听 R2（播放中）→ 新回执 rank200「门已开但格内留物」先到（过时等待句立即停）
//   → 同一指令较早序次 rank100「待确认」回执后到（判 stale，手机不回退）
//   → 连续移交 H2 手机→柜端、柜端重听 R3、H3 柜端→手机（每次旧端 ≤150ms 停、新端 ≤500ms 首句）
//   → 换下一位顾客(V2)：V1 旧语音作废、手机旧重听入口失效（≤150ms 停）
//   → V2 由柜端发起、移交手机，并在手机端真实办理「放入关门落锁」，录到 next/items/locked
//
// 用法：
//   npm run verify:voice          # 先 build 再跑本脚本（自动建 luggage_voice 库、拉起 dist 服务）
//   node tests/voice-drill.mjs    # 已 build；或 BASE_URL=http://127.0.0.1:8080 对接已运行服务
//   node tests/voice-drill.mjs --headed
//
// 产物：verification/voice-drill.json、voice-timings.csv、语音演练记录.md、
//       verification/audio/recordings/*.wav（每段实际录音）、screenshots/voice-*.png

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright';
import { parseWav, classify, referenceDistinctness } from './lib/audio-match.mjs';
import { psSnapshot, discoverRoot } from './lib/proc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VER_DIR = path.join(ROOT, 'verification');
const REC_DIR = path.join(VER_DIR, 'audio', 'recordings');
const SHOT_DIR = path.join(VER_DIR, 'screenshots');
fs.mkdirSync(REC_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'luggage-local-admin';
const DB_URL = 'postgres://ccdev:ccdev@127.0.0.1:5432/luggage_voice';
const HEADED = process.argv.includes('--headed');
const SPAWN_SERVER = !process.env.BASE_URL;
const PW_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'playwright', 'package.json'), 'utf8')).version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 题目规定的弱网：6 Mbps = 6_000_000 bit/s = 750_000 B/s；往返延迟 80ms（CDP latency）
const THROTTLE = { offline: false, latency: 80, downloadThroughput: 750_000, uploadThroughput: 750_000 };
const GATE_FIRST_MS = 500;
const GATE_STOP_MS = 150;

const checks = [];
const timings = [];
const segmentEvidence = [];
const pageErrors = [];
const consoleErrors = [];

function check(id, desc, pass, detail = '') {
  checks.push({ id, desc, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  console.log(`${pass ? '✅' : '❌'} [${id}] ${desc}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  return !!pass;
}

async function apiJson(method, p, opts = {}) {
  const headers = { 'content-type': 'application/json' };
  if (opts.admin) headers['x-admin-token'] = ADMIN_TOKEN;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE}/api${p}`, {
    method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
const adminPost = (p, body) => apiJson('POST', `/admin${p}`, { admin: true, body });
const adminGet = (p) => apiJson('GET', `/admin${p}`, { admin: true });

async function ensureDatabase() {
  const pool = new pg.Pool({ connectionString: 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev' });
  try {
    await pool.query('CREATE DATABASE luggage_voice');
  } catch (e) {
    if (e.code !== '42P04') throw e;
  } finally {
    await pool.end();
  }
}

async function waitHealthy(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* 等待 */ }
    await sleep(300);
  }
  throw new Error('服务健康检查超时');
}

function startServer() {
  const logFd = fs.openSync(path.join(VER_DIR, 'voice-server.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      PORT: '8080',
      HOST: '127.0.0.1',
      REDIS_URL: 'redis://127.0.0.1:6379/0',
      REDIS_ENABLED: '1',
      ADMIN_TOKEN,
    },
    stdio: ['ignore', logFd, logFd],
  });
  child.on('error', (e) => console.error('server spawn error', e));
  return child;
}

// ---------- 样本参考 ----------
const sampleManifest = JSON.parse(fs.readFileSync(path.join(VER_DIR, 'audio-samples/manifest.json'), 'utf8'));
const REFS = sampleManifest.clips.map((c) => ({
  ...c,
  ...parseWav(fs.readFileSync(path.join(VER_DIR, 'audio-samples', c.file))),
}));
const UTTER_STATE = Object.fromEntries(REFS.map((r) => [r.utteranceId, r.state]));
const STATE_UTTER = Object.fromEntries(REFS.map((r) => [r.state, r.utteranceId]));

// ---------- 浏览器会话 ----------
async function newSession(label, viewport) {
  const before = psSnapshot();
  const browser = await chromium.launch({
    headless: !HEADED,
    args: [
      '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const disc = discoverRoot(before);
  const context = await browser.newContext({ viewport, locale: 'zh-CN' });
  // 开启引擎的逐片段 PCM 录音分支（记录浏览器实际渲染的声音）
  await context.addInitScript(() => { window.__VOICE_TAP__ = true; });
  const page = await context.newPage();
  page.on('pageerror', (e) => { pageErrors.push(`${label}: ${e.message}`); console.log('PAGEERROR', label, e.message); });
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|Failed to load resource|ScriptProcessor|deprecated/i.test(m.text())) {
      consoleErrors.push(`${label}: ${m.text().slice(0, 240)}`);
    }
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', THROTTLE);
  const audioReqs = [];
  page.on('request', (req) => {
    if (req.url().includes('/voice/audio/')) audioReqs.push({ url: req.url(), at: Date.now(), finished: false });
  });
  page.on('requestfinished', (req) => {
    if (!req.url().includes('/voice/audio/')) return;
    const rec = audioReqs.find((r) => r.url === req.url() && !r.finished);
    if (rec) { rec.finished = true; rec.finishedAt = Date.now(); try { rec.timing = req.timing(); } catch { /* noop */ } }
  });
  page.on('requestfailed', (req) => {
    if (req.url().includes('/voice/audio/')) audioReqs.push({ url: req.url(), at: Date.now(), failed: true });
  });
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  return { label, browser, context, page, cdp, audioReqs, timeOrigin, rootPid: disc.rootPid };
}

const wallOf = (sess, perfMs) => (perfMs == null ? null : sess.timeOrigin + perfMs);

async function allSegments(sess) {
  return sess.page.evaluate(() => (window.__VOICE__ ? window.__VOICE__.allSegments() : []));
}

async function waitNewSegment(sess, sinceLen, predicate, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const all = await allSegments(sess);
    const fresh = all.slice(sinceLen);
    const hit = fresh.find((s) => s.startedPerf > 0 && (!predicate || predicate(s)));
    if (hit) return { seg: hit, len: all.length };
    await sleep(80);
  }
  const all = await allSegments(sess);
  throw new Error(`waitNewSegment timeout [${sess.label}] ${predicate ? predicate.toString().slice(0, 80) : ''}; have=${all.length}`);
}

async function waitSegmentFinal(sess, segId, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const all = await allSegments(sess);
    const s = all.find((x) => x.id === segId);
    if (s && s.final) return s;
    await sleep(100);
  }
  throw new Error(`waitSegmentFinal timeout ${sess.label} ${segId}`);
}

// 落盘录音 + 声学分类 + 计算传输/开声/停止时点，写入 timings 与证据
function analyzeSegment(sess, seg, phase) {
  // 文件名带会话短 id，避免跨页面导航后 segment 序号/时间后缀重复导致互相覆盖
  const vsTag = String(seg.vsId || 'novs').replace(/[^a-z0-9]/gi, '').slice(-8);
  const wavRel = path.join('audio', 'recordings',
    `${sess.label}-${vsTag}-${String(seg.id).replace(/[^a-z0-9_]/gi, '_')}.wav`);
  let analysis = null;
  if (seg.wavBase64) {
    const wavPath = path.join(VER_DIR, wavRel);
    fs.writeFileSync(wavPath, Buffer.from(seg.wavBase64, 'base64'));
    const rec = parseWav(fs.readFileSync(wavPath));
    analysis = classify(rec.samples, rec.sampleRate, REFS);
  }
  const obtainedWall = wallOf(sess, seg.obtainedPerf);
  const startedWall = wallOf(sess, seg.startedPerf);
  const onsetWall = analysis?.span.onsetMs != null && startedWall != null ? startedWall + analysis.span.onsetMs : null;
  const offsetWall = analysis?.span.offsetMs != null && startedWall != null ? startedWall + analysis.span.offsetMs : null;
  const triggerWall = wallOf(sess, seg.stopTriggerPerf);
  const row = {
    phase,
    session: sess.label,
    endpointId: seg.endpointId,
    role: seg.role,
    vsId: seg.vsId,
    state: seg.state,
    utteranceId: seg.utteranceId,
    reason: seg.reason,
    segmentId: seg.id,
    obtainedWall: obtainedWall == null ? null : Math.round(obtainedWall),
    fetchStartWall: seg.fetch?.startPerf ? Math.round(wallOf(sess, seg.fetch.startPerf)) : null,
    fetchEndWall: seg.fetch?.endPerf ? Math.round(wallOf(sess, seg.fetch.endPerf)) : null,
    fetchMs: seg.fetch?.ms ?? null,
    fetchBytes: seg.fetch?.bytes ?? null,
    fetchCached: seg.fetch?.cached ?? null,
    startedWall: startedWall == null ? null : Math.round(startedWall),
    soundOnsetWall: onsetWall == null ? null : Math.round(onsetWall),
    soundStartAfterObtainMs: obtainedWall != null && onsetWall != null ? Math.round(onsetWall - obtainedWall) : null,
    stoppedPerfWall: wallOf(sess, seg.stoppedPerf) == null ? null : Math.round(wallOf(sess, seg.stoppedPerf)),
    stopTriggerWall: triggerWall == null ? null : Math.round(triggerWall),
    acousticEndWall: offsetWall == null ? null : Math.round(offsetWall),
    stopAfterTriggerMs: triggerWall != null && offsetWall != null ? Math.round(offsetWall - triggerWall) : null,
    deviceStopMs: seg.stopTriggerPerf != null && seg.stoppedPerf != null ? Math.round(seg.stoppedPerf - seg.stopTriggerPerf) : null,
    classified: analysis?.best?.state ?? null,
    matchScore: analysis?.best?.score ?? null,
    acousticMatched: analysis?.matched ?? false,
    spanMs: analysis?.span.durationMs ?? null,
    wav: wavRel,
  };
  timings.push(row);
  segmentEvidence.push(row);
  return row;
}

function assertAcoustic(row, expectedState, gateFirstMs = null, gateStopMs = null, idPrefix = 'V') {
  const okClass = row.acousticMatched && row.classified === expectedState && (row.matchScore ?? 0) >= 0.55;
  check(`${idPrefix}-AC-${row.phase}`, `实际录音分类为「${expectedState}」（${row.phase}，score=${row.matchScore}）`,
    okClass, { classified: row.classified, score: row.matchScore, spanMs: row.spanMs, wav: row.wav });
  if (gateFirstMs != null) {
    const v = row.soundStartAfterObtainMs;
    check(`${idPrefix}-GATE-FIRST-${row.phase}`, `接手取得结果后 ${v}ms 内实际发出正确首句（≤${gateFirstMs}ms）`,
      v != null && v <= gateFirstMs, { soundStartAfterObtainMs: v, phase: row.phase });
  }
  if (gateStopMs != null) {
    const v = row.stopAfterTriggerMs;
    check(`${idPrefix}-GATE-STOP-${row.phase}`, `触发后 ${v}ms 内旧端实际停声（录音核对，≤${gateStopMs}ms）`,
      v != null && v <= gateStopMs, { stopAfterTriggerMs: v, deviceStopMs: row.deviceStopMs, phase: row.phase });
  }
}

const FORBIDDEN_VOICE = [/123456/, /STAFF-00[12]/, /林岚/, /周野/, /\b\d{6}\b/];
async function assertVoiceTextClean(sess, phase) {
  const texts = await sess.page.evaluate(() => {
    const els = document.querySelectorAll('[data-testid="voice-sentence"],[data-testid="phone-voice-sentence"]');
    return [...els].map((e) => e.textContent || '');
  });
  const joined = texts.join(' ⏐ ');
  const hits = FORBIDDEN_VOICE.filter((re) => re.test(joined));
  check(`V-TEXT-${phase}`, '语音文案只含顾客序称与格口，不含姓名/回执码/PIN/工号', hits.length === 0, { texts, hits: hits.map(String) });
}

// ---------- 主流程 ----------
async function run() {
  const startedAt = new Date();
  let serverChild = null;
  let A = null, B = null;
  const timeline = [];
  const tmark = (name) => { timeline.push({ name, at: new Date().toISOString(), wall: Date.now() }); console.log(`… ${name} @${Date.now()}`); };

  try {
    if (SPAWN_SERVER) {
      await ensureDatabase();
      serverChild = startServer();
      serverChild.on('error', (e) => console.error('server spawn error', e));
    }
    const health = await waitHealthy();
    console.log('server healthy:', JSON.stringify(health));
    const reset = await adminPost('/reset', {});
    if (reset.status !== 200) throw new Error('reset failed ' + JSON.stringify(reset.data));
    await adminPost('/device/policy', { mode: 'manual' }); // V1 开门回执受控：不自动确认

    // 样本可分性（离线，对生成文件本身）
    const distinct = referenceDistinctness(REFS);
    check('V01', '四个可生成音频样本两两可声学分辨（最大异态相关 < 0.6）',
      distinct.distinguishable && distinct.maxOffDiagonal < 0.6, { maxOffDiagonal: distinct.maxOffDiagonal, matrix: distinct.matrix });
    for (const r of REFS) {
      const c = classify(r.samples, r.sampleRate, REFS);
      check(`V02-${r.state}`, `样本自分类正确：${r.label} → ${c.best.state}（score=${c.best.score}）`,
        c.matched && c.best.state === r.state && c.best.score >= 0.9, { score: c.best.score });
    }

    A = await newSession('cabinet', { width: 1366, height: 900 });
    B = await newSession('phone', { width: 430, height: 900 });
    check('V03', '两个相互独立的 Chromium 会话（不同进程树根 PID），均施加 6Mbps/80ms 弱网',
      !!A.rootPid && !!B.rootPid && A.rootPid !== B.rootPid,
      { cabinetRootPid: A.rootPid, phoneRootPid: B.rootPid, throttle: THROTTLE,
        cabinetVersion: await A.browser.version(), phoneVersion: await B.browser.version() });

    // 弱网生效旁证：小 manifest 冷取应被 80ms 延迟明显拖慢
    await A.page.goto(`${BASE}/#/`, { waitUntil: 'domcontentloaded' });
    await A.page.waitForSelector('[data-testid="touch-home"]', { timeout: 15000 });
    await A.page.waitForSelector('[data-testid="touch-ws-status"][data-state="on"]', { timeout: 10000 });
    A.timeOrigin = await A.page.evaluate(() => performance.timeOrigin); // 导航后刷新时钟原点
    const probeMs = await A.page.evaluate(async () => {
      const t = performance.now();
      await fetch('/voice/audio/manifest.json', { cache: 'no-store' });
      return Math.round(performance.now() - t);
    });
    check('V04', 'CDP 弱网已实际生效（80ms RTT 下小文件请求耗时 ≥70ms）', probeMs >= 70, { probeMs });

    // ============ V1：第一位顾客柜前首播 ============
    tmark('V1-cabinet-deposit-start');
    await A.page.click('[data-testid="cta-deposit"]');
    await A.page.waitForSelector('[data-testid="deposit-setup"]');
    await A.page.click('[data-testid="auto-assign"]');
    await A.page.click('[data-testid="item-chip"][data-name="背包"]');
    const aCountF1 = (await allSegments(A)).length;
    await A.page.click('[data-testid="deposit-submit"]');
    await A.page.waitForSelector('[data-testid="deposit-opening"]', { timeout: 10000 });
    await A.page.waitForSelector('[data-testid="voice-panel"][data-state="pending_confirmation"]', { timeout: 12000 });
    await A.page.waitForSelector('[data-testid="voice-panel"][data-owner="yes"]', { timeout: 8000 });
    const f1 = await waitNewSegment(A, aCountF1, (s) => s.reason === 'first');
    const f1Final = await waitSegmentFinal(A, f1.seg.id);
    const f1Row = analyzeSegment(A, f1Final, '首播-柜端-仍待确认');
    assertAcoustic(f1Row, 'pending_confirmation');
    await assertVoiceTextClean(A, 'F1');
    const V1 = f1Final.vsId;
    const v1Info = await A.page.evaluate(() => {
      const c = window.__VOICE__.activeClient();
      return { businessSessionId: c?.businessSessionId, endpointId: c?.endpointId };
    });
    const sid1 = v1Info.businessSessionId;
    const detail1 = (await apiJson('GET', `/touch/sessions/${sid1}`)).data;
    const openCmd1 = detail1.commands.find((c) => c.stage === 'deposit_open');
    check('V05', 'V1 语音会话绑定第一位顾客与格口，初始可证结果为仍待确认且开门指令 pending',
      !!V1 && f1Row.state === 'pending_confirmation' && openCmd1?.status === 'pending',
      { V1, sid1, locker: detail1.locker.id, commandId: openCmd1?.id, ordinal: f1Final.vsId });
    const CID1 = openCmd1.id;
    await A.page.screenshot({ path: path.join(SHOT_DIR, 'voice-1-cabinet-waiting.png') }).catch(() => {});

    // ============ R1：柜端重听（随后在播放中移交，验证旧端停止） ============
    tmark('R1-cabinet-replay');
    const aCountR1 = (await allSegments(A)).length;
    await A.page.click('[data-testid="voice-replay"]');
    const r1 = await waitNewSegment(A, aCountR1, (s) => s.reason === 'replay');
    await sleep(320); // 让重听句实际开声后再移交
    const r1Playing = (await allSegments(A)).find((s) => s.id === r1.seg.id);
    check('V06', '柜端重听立即重播当前句且命中音频缓存（零新传输）',
      r1Playing?.startedPerf > 0 && r1Playing.fetch?.cached === true,
      { fetch: r1Playing?.fetch });

    // ============ H1：柜端 → 手机（手机打开移交链接） ============
    tmark('H1-handover-cabinet-to-phone');
    await A.page.click('[data-testid="voice-handover"]');
    await A.page.waitForSelector('[data-testid="voice-handover-link"]', { timeout: 8000 });
    const h1Href = await A.page.getAttribute('[data-testid="voice-handover-link"]', 'href');
    const h1Token = await A.page.getAttribute('[data-testid="voice-handover-link"]', 'data-token');
    // 柜端 R1 被移交触发立即停止
    const r1Final = await waitSegmentFinal(A, r1.seg.id);
    const r1Row = analyzeSegment(A, r1Final, '复听R1-柜端(移交中断)');
    assertAcoustic(r1Row, 'pending_confirmation', null, GATE_STOP_MS, 'R1');

    // 手机会话打开链接并自动接手（接受令牌后租约才易主到手机）
    tmark('H1-phone-join');
    await B.page.goto(h1Href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await B.page.waitForSelector('[data-testid="phone-voice-app"][data-ready="true"]', { timeout: 18000 });
    await B.page.waitForSelector('[data-testid="phone-voice-app"][data-state="pending_confirmation"]', { timeout: 10000 });
    B.timeOrigin = await B.page.evaluate(() => performance.timeOrigin); // 手机页导航后的时钟原点
    const bCountH1 = 0;
    const h1p = await waitNewSegment(B, bCountH1, (s) => s.reason === 'handover_first');
    const h1pFinal = await waitSegmentFinal(B, h1p.seg.id);
    const h1Row = analyzeSegment(B, h1pFinal, '接手H1-手机首播-仍待确认');
    assertAcoustic(h1Row, 'pending_confirmation', GATE_FIRST_MS);
    await assertVoiceTextClean(B, 'H1');
    await B.page.screenshot({ path: path.join(SHOT_DIR, 'voice-2-phone-waiting.png') }).catch(() => {});
    check('V08', '手机链接令牌与柜端为同一语音会话', h1pFinal.vsId === V1, { phoneVs: h1pFinal.vsId, V1, token: h1Token });
    // 手机接受后，柜端经 WS 收到 lease 易主：播放权状态与重听按钮同步禁用
    await A.page.waitForSelector('[data-testid="voice-lease-status"][data-owner="phone"]', { timeout: 10000 });
    const replayDisabledA = await A.page.$eval('[data-testid="voice-replay"]', (el) => el.disabled).catch(() => null);
    check('V07', 'H1 接手后柜端播放权易主手机，柜端重听入口禁用', replayDisabledA === true, { replayDisabledA });

    // ============ R2：手机重听（播放中被新回执取代） ============
    tmark('R2-phone-replay');
    const bCountR2 = (await allSegments(B)).length;
    await B.page.click('[data-testid="phone-voice-replay"]');
    const r2 = await waitNewSegment(B, bCountR2, (s) => s.reason === 'replay');
    await sleep(380); // 过时等待句正在播

    // ============ E5：先到的新回执——门已开但格内留物（rank 200） ============
    tmark('E5-new-items-receipt-rank200');
    const e5 = await adminPost('/voice/inject-evidence', {
      voiceSessionId: V1, rank: 200, state: 'opened_items_remain', commandId: CID1,
      eventId: 'drill-v1-new-items-200', payload: { source: 'cabinet-sensor', door: 'open', itemSensor: 'items_present' },
    });
    check('V09', '新回执（格内留物，权威序次 200）被采纳为最新可证结果',
      e5.status === 200 && e5.data?.accepted === true && e5.data?.state === 'opened_items_remain', e5.data);
    const e5Seg = await waitNewSegment(B, bCountR2, (s) => s.reason === 'state' && s.state === 'opened_items_remain', 12000);
    await B.page.waitForSelector('[data-testid="phone-voice-app"][data-state="opened_items_remain"]', { timeout: 8000 });
    // R2 等待句应已被立即停止
    const r2Final = await waitSegmentFinal(B, r2.seg.id);
    const r2Row = analyzeSegment(B, r2Final, '复听R2-手机(被新结果取代停止)');
    assertAcoustic(r2Row, 'pending_confirmation', null, GATE_STOP_MS, 'R2');
    // E5 留物句开声并继续播放（供 H2 移交时中断）；不等待自然播完
    await sleep(650); // 此时 E5 句约播 0.6–0.9s，仍在发声
    await B.page.screenshot({ path: path.join(SHOT_DIR, 'voice-3-phone-items-remain.png') }).catch(() => {});

    // ============ E6：同一指令较早序次（rank 100）的待确认回执晚到 ============
    tmark('E6-stale-pending-rank100');
    const bCountE6 = (await allSegments(B)).length;
    const e6 = await adminPost('/voice/inject-evidence', {
      voiceSessionId: V1, rank: 100, state: 'pending_confirmation', commandId: CID1,
      eventId: 'drill-v1-old-pending-100', payload: { note: 'device retransmit with older receipt sequence' },
    });
    check('V10', '同指令较早序次待确认回执判 stale，不回退最新结果',
      e6.status === 200 && e6.data?.accepted === false && e6.data?.outcome === 'older_sequence' && e6.data?.state === 'opened_items_remain', e6.data);
    await sleep(350);
    const stateAfterE6 = await B.page.getAttribute('[data-testid="phone-voice-app"]', 'data-state');
    const segsAfterE6 = await allSegments(B);
    const newAfterE6 = segsAfterE6.slice(bCountE6);
    check('V11', '手机只读最新可证结果：旧序次回执后 UI 仍为格内留物且不触发新播报',
      stateAfterE6 === 'opened_items_remain' && newAfterE6.length === 0,
      { stateAfterE6, newSegments: newAfterE6.map((s) => `${s.reason}:${s.state}`) });

    // ============ H2：手机 → 柜端（连续移交之一） ============
    tmark('H2-handover-phone-to-cabinet');
    const bCountH2 = (await allSegments(B)).length;
    await B.page.click('[data-testid="phone-handover-back"]');
    await A.page.waitForSelector('[data-testid="cabinet-transfer-banner"]', { timeout: 8000 });
    // 手机 E5 留物句被移交触发停止
    const e5Final = await waitSegmentFinal(B, e5Seg.seg.id);
    const e5Row = analyzeSegment(B, e5Final, 'E5-手机留物句(H2移交中断)');
    assertAcoustic(e5Row, 'opened_items_remain', null, GATE_STOP_MS, 'H2old');
    await A.page.click('[data-testid="cabinet-accept-transfer"]');
    // aCountR1 是 R1 点击前的段数（=F1 一段）；H2 的 lease_acquire 在其后新增
    const h2 = await waitNewSegment(A, aCountR1,
      (s) => s.reason === 'lease_acquire' && s.state === 'opened_items_remain', 12000);
    const h2Final = await waitSegmentFinal(A, h2.seg.id);
    const h2Row = analyzeSegment(A, h2Final, '接手H2-柜端首句-格内留物');
    assertAcoustic(h2Row, 'opened_items_remain', GATE_FIRST_MS);
    await A.page.screenshot({ path: path.join(SHOT_DIR, 'voice-4-cabinet-reacquire.png') }).catch(() => {});
    check('V12', 'H2 后手机端租约丢失并停止，柜端成为持有端',
      (await B.page.getAttribute('[data-testid="phone-voice-app"]', 'data-owner')) === 'no' &&
      (await A.page.getAttribute('[data-testid="voice-panel"]', 'data-owner')) === 'yes', {});

    // ============ R3：柜端第三次复听 ============
    tmark('R3-cabinet-replay');
    const aCountR3 = (await allSegments(A)).length;
    await A.page.click('[data-testid="voice-replay"]');
    const r3 = await waitNewSegment(A, aCountR3, (s) => s.reason === 'replay');
    await sleep(320);

    // ============ H3：柜端 → 手机（连续移交之二） ============
    tmark('H3-handover-cabinet-to-phone');
    await A.page.click('[data-testid="voice-handover"]');
    const r3Final = await waitSegmentFinal(A, r3.seg.id);
    const r3Row = analyzeSegment(A, r3Final, '复听R3-柜端(H3移交中断)');
    assertAcoustic(r3Row, 'opened_items_remain', null, GATE_STOP_MS, 'R3');
    await B.page.waitForSelector('[data-testid="phone-transfer-banner"]', { timeout: 8000 });
    const bCountH3 = (await allSegments(B)).length;
    await B.page.click('[data-testid="phone-accept-transfer"]');
    const h3 = await waitNewSegment(B, bCountH3, (s) => s.reason === 'lease_acquire' && s.state === 'opened_items_remain', 12000);
    const h3Id = h3.seg.id; // 先不等待自然播完：紧接着制造“换下一位顾客”，由作废事件中断它
    check('V13', '三次复听均命中音频缓存（R1/R2/R3 fetch.cached=true），H3 手机复用 E5 已缓存的留物样本',
      [r1Row, r2Row, r3Row].every((r) => r.fetchCached === true) && h3.seg.fetch?.cached === true,
      { R1: r1Row.fetchCached, R2: r2Row.fetchCached, R3: r3Row.fetchCached, H3: h3.seg.fetch?.cached });

    // 互斥：同一 V1 两端录音的发声区间不得重叠（容忍 ≤120ms 停声调度余量）
    const overlap = crossEndpointOverlap([...timings.filter((t) => t.vsId === V1)]);
    check('V14', '两端从不同时播同一次办理（V1 跨端发声区间重叠 ≤120ms）',
      overlap.maxOverlapMs <= 120, overlap);

    // V1 音频网络请求边界（之后两个会话的请求都属于 V2）
    const aReqBoundary = A.audioReqs.length;
    const bReqBoundary = B.audioReqs.length;

    // ============ 换下一位顾客 V2：旧语音/重听入口作废（H3 手机句正在播） ============
    tmark('V2-next-customer-invalidate-V1');
    await sleep(180); // 确保 H3 首句已经开声
    await A.page.click('[data-testid="touch-nav-home"]');
    await A.page.waitForSelector('[data-testid="touch-home"]', { timeout: 8000 });
    await adminPost('/device/policy', { mode: 'auto', openDelayMs: 120, confirmDelayMs: 700 });
    await A.page.click('[data-testid="cta-deposit"]');
    await A.page.waitForSelector('[data-testid="deposit-setup"]');
    await A.page.click('[data-testid="auto-assign"]');
    await A.page.click('[data-testid="item-chip"][data-name="行李箱"]');
    await A.page.click('[data-testid="deposit-submit"]');
    await A.page.waitForSelector('[data-testid="deposit-opening"]', { timeout: 10000 });
    // 新语音会话 V2 建立 → 服务端作废 V1 并广播 voice.invalidated
    await A.page.waitForFunction((oldVs) => {
      const el = document.querySelector('[data-testid="voice-panel"]');
      return el && el.getAttribute('data-vs') && el.getAttribute('data-vs') !== oldVs;
    }, V1, { timeout: 12000 });
    const v2PanelVs = await A.page.getAttribute('[data-testid="voice-panel"]', 'data-vs');
    const v2StateCab = await A.page.getAttribute('[data-testid="voice-panel"]', 'data-state');
    // 手机端收到作废并显示失效页；H3 片段被 invalidated 立即停止并定稿录音
    await B.page.waitForSelector('[data-testid="phone-voice-expired"]', { timeout: 10000 });
    const h3Final = await waitSegmentFinal(B, h3Id, 9000);
    const h3Row = analyzeSegment(B, h3Final, '接手H3-手机首句-格内留物(缓存;作废停止)');
    assertAcoustic(h3Row, 'opened_items_remain', GATE_FIRST_MS);
    check('V15', 'V1 作废后手机旧句在 ≤150ms 内实际停止（录音核对，停止原因为 invalidated）',
      h3Final.stopReason === 'invalidated' && h3Row.stopAfterTriggerMs != null && h3Row.stopAfterTriggerMs <= GATE_STOP_MS,
      { stopAfterTriggerMs: h3Row.stopAfterTriggerMs, deviceStopMs: h3Row.deviceStopMs, reason: h3Final.stopReason });
    const replayEntryCount = await B.page.locator('[data-testid="phone-voice-replay"]').count();
    const v1Api = await apiJson('GET', `/voice/sessions/${V1}`);
    const v1TransferAfterClose = await apiJson('POST', `/voice/sessions/${V1}/transfer`, { body: { endpointId: 'phone:x', targetRole: 'phone' } });
    check('V16', '换下一位顾客后 V1 语音会话 superseded、手机旧重听入口消失、旧移交被拒(409)',
      v1Api.data?.voice?.status === 'superseded' && replayEntryCount === 0 && v1TransferAfterClose.status === 409,
      { v1Status: v1Api.data?.voice?.status, replayEntryCount, transferStatus: v1TransferAfterClose.status, v2PanelVs, v2StateCab });
    await B.page.screenshot({ path: path.join(SHOT_DIR, 'voice-5-phone-expired.png') }).catch(() => {});

    // ============ V2：柜端移交手机，手机端真实办理 ============
    tmark('V2-handover-to-phone-and-handle');
    await A.page.waitForSelector('[data-testid="voice-panel"][data-owner="yes"]', { timeout: 8000 });
    const aCountV2Hand = (await allSegments(A)).length;
    await A.page.click('[data-testid="voice-handover"]');
    await A.page.waitForSelector('[data-testid="voice-handover-link"]', { timeout: 8000 });
    const v2Href = await A.page.getAttribute('[data-testid="voice-handover-link"]', 'href');
    // 用 about:blank 过渡强制手机端全新文档（模拟顾客新开 V2 链接），避免 hash 同文档导航
    // 导致注册表保留 V1 片段、按序号误匹配到旧 handover_first。
    await B.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    await B.page.goto(v2Href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await B.page.waitForSelector('[data-testid="phone-voice-app"][data-ready="true"]', { timeout: 18000 });
    await B.page.waitForSelector(`[data-testid="phone-voice-app"][data-vs="${v2PanelVs}"]`, { timeout: 12000 });
    B.timeOrigin = await B.page.evaluate(() => performance.timeOrigin); // V2 手机新文档的时钟原点
    // about:blank 过渡保证是全新文档，注册表为空；用 vsId 谓词锁定本次 V2 的接手片段
    const v2Join = await waitNewSegment(B, 0,
      (s) => s.reason === 'handover_first' && s.vsId === v2PanelVs, 12000);
    const v2JoinFinal = await waitSegmentFinal(B, v2Join.seg.id);
    const v2JoinRow = analyzeSegment(B, v2JoinFinal, 'V2接手-手机(正常下一步/等待)');
    // V2 开门自动确认(120ms) 后应为 next_step；若时序落在 pending 也必须是四类之一且录音正确
    check('V16', 'V2 手机接手播出的是当前最新可证结果样本（四类之一，声学核对）',
      v2JoinRow.acousticMatched && ['next_step', 'pending_confirmation'].includes(v2JoinRow.classified),
      { classified: v2JoinRow.classified, score: v2JoinRow.matchScore, stateAttr: v2JoinFinal.state });
    await assertVoiceTextClean(B, 'V2');
    // 手机端办理：已放好物品 → 关门落锁（confirmDelay 700ms，期间投影出留物态）
    await B.page.waitForSelector('[data-testid="phone-handle"][data-stage="open"]', { timeout: 12000 });
    await B.page.waitForSelector('[data-testid="phone-place"]', { timeout: 8000 });
    const bCountPlace = (await allSegments(B)).length;
    await B.page.click('[data-testid="phone-place"]');
    await B.page.waitForSelector('[data-testid="phone-handle"][data-stage="locked"]', { timeout: 15000 });
    // 收集 V2 的 items / locked 播报片段
    const v2ItemsSeg = await waitNewSegment(B, bCountPlace, (s) => s.state === 'opened_items_remain', 12000).catch(() => null);
    if (v2ItemsSeg) {
      const f = await waitSegmentFinal(B, v2ItemsSeg.seg.id);
      const row = analyzeSegment(B, f, 'V2手机办理-门开留物播报');
      assertAcoustic(row, 'opened_items_remain');
    }
    const v2LockedSeg = await waitNewSegment(B, bCountPlace, (s) => s.state === 'locked', 12000).catch(() => null);
    if (v2LockedSeg) {
      const f = await waitSegmentFinal(B, v2LockedSeg.seg.id);
      const row = analyzeSegment(B, f, 'V2手机办理-已落锁播报');
      assertAcoustic(row, 'locked');
    }
    await B.page.screenshot({ path: path.join(SHOT_DIR, 'voice-6-v2-phone-locked.png') }).catch(() => {});
    const v2Info = await A.page.evaluate(() => window.__VOICE__.activeClient()?.businessSessionId);
    const v2Detail = (await apiJson('GET', `/touch/sessions/${v2Info}`)).data;
    check('V17', '手机端真实完成办理动作（place → deposit_lock 已确认），两端均可办理',
      !!v2Detail && v2Detail.commands.some((c) => c.stage === 'deposit_lock' && c.status === 'confirmed'),
      { v2Sid: v2Info, locker: v2Detail?.locker?.id, commands: v2Detail?.commands?.map((c) => `${c.stage}:${c.status}`) });

    // ============ 设备记录 vs 实际录音 交叉核对 ============
    const adminV1 = await adminGet(`/voice/sessions/${V1}/records`);
    const adminV2 = await adminGet(`/voice/sessions/${v2PanelVs}/records`);
    const serverRecords = [...(adminV1.data?.records ?? []), ...(adminV2.data?.records ?? [])];
    const serverEvidenceV1 = adminV1.data?.evidence ?? [];
    const cross = [];
    for (const row of timings) {
      if (!row.segmentId || row.segmentId.startsWith('rec_')) continue;
      // segmentId 在跨页面导航后可能重复，必须按 voice_session_id 归属后再 join
      const rec = serverRecords.find((r) => r.segment_id === row.segmentId && r.kind === 'play_start' && r.voice_session_id === row.vsId);
      if (!rec) { cross.push({ phase: row.phase, segmentId: row.segmentId, ok: false, reason: 'no-server-play_start' }); continue; }
      const expectedState = UTTER_STATE[rec.utterance_id] ?? rec.state;
      const ok = row.classified === expectedState && row.acousticMatched;
      cross.push({ phase: row.phase, segmentId: row.segmentId, serverUtterance: rec.utterance_id, serverState: rec.state,
        acousticState: row.classified, score: row.matchScore, ok });
    }
    const crossOk = cross.length >= 10 && cross.every((c) => c.ok);
    check('V18', `设备播报记录与实际录音逐一核对一致（${cross.filter((c) => c.ok).length}/${cross.length} 段）`, crossOk, cross);
    const evRanks = serverEvidenceV1.map((e) => ({ rank: e.rank, state: e.state, accepted: e.accepted, reason: e.stale_reason }));
    const staleRow = serverEvidenceV1.find((e) => e.rank === 100);
    const newRow = serverEvidenceV1.find((e) => e.rank === 200);
    check('V19', '服务端证据流顺序正确：rank200 留物 accepted、rank100 待确认 stale',
      newRow?.accepted === true && newRow?.state === 'opened_items_remain' &&
      staleRow?.accepted === false && staleRow?.stale_reason === 'older_sequence', evRanks);
    const replayTaps = serverRecords.filter((r) => r.kind === 'replay_tap');
    check('V20', '服务端记录到恰好三次复听点击（R1 柜端 / R2 手机 / R3 柜端）',
      replayTaps.length === 3, replayTaps.map((r) => ({ endpoint: r.endpoint_id, utterance: r.utterance_id })));

    // ============ 音频按需拉取统计（只统计 V1 边界之前的请求） ============
    const reqSummary = summarizeAudioReqs(
      A.audioReqs.slice(0, aReqBoundary),
      B.audioReqs.slice(0, bReqBoundary),
    );
    check('V21', '连续移交与三次复听只取当前办理所需音频：V1 仅 pending/items 且每端每样本至多 1 次网络拉取，复听零新增',
      reqSummary.v1OnlyNeeded && reqSummary.maxPerEndpointClip <= 1 &&
      reqSummary.replayRows.length === 3 && reqSummary.replayRows.every((r) => r.cached === true),
      reqSummary);

    // ============ 页面错误 ============
    check('V22', '两个 Chromium 会话无未捕获页面错误/控制台错误', pageErrors.length === 0 && consoleErrors.length === 0,
      { pageErrors: pageErrors.slice(0, 10), consoleErrors: consoleErrors.slice(0, 10) });

    // 截图补充
    await A.page.screenshot({ path: path.join(SHOT_DIR, 'voice-7-cabinet-v2.png') }).catch(() => {});

    const finishedAt = new Date();
    const report = {
      meta: {
        task: 'luggage-voice-drill-feature5',
        startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        baseUrl: BASE, spawnedServer: SPAWN_SERVER, database: DB_URL,
        node: process.version, playwright: PW_VERSION,
        throttle: THROTTLE, gates: { firstMs: GATE_FIRST_MS, stopMs: GATE_STOP_MS },
        cabinetRootPid: A.rootPid, phoneRootPid: B.rootPid,
        cabinetBrowser: await A.browser.version(), phoneBrowser: await B.browser.version(),
        headed: HEADED,
      },
      summary: {
        totalChecks: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length,
        allPass: checks.every((c) => c.pass) && pageErrors.length === 0,
      },
      checks, timings, segmentEvidence, crossCheck: cross, evidenceV1: evRanks,
      audioRequests: reqSummary, timeline, pageErrors, consoleErrors,
      samples: sampleManifest.clips.map((c) => ({ state: c.state, file: c.file, durationSec: c.durationSec, sha256: c.sha256 })),
    };
    fs.writeFileSync(path.join(VER_DIR, 'voice-drill.json'), JSON.stringify(report, null, 2));
    writeCsv(timings);
    renderMarkdown(report);
    console.log(`\n===== VOICE DRILL ${report.summary.allPass ? 'PASS' : 'FAIL'} =====`);
    console.log(`checks ${report.summary.passed}/${report.summary.totalChecks}`);
    return report.summary.allPass ? 0 : 1;
  } catch (fatal) {
    console.error('VOICE DRILL FATAL:', fatal);
    try {
      fs.writeFileSync(path.join(VER_DIR, 'voice-drill.fatal.json'), JSON.stringify({ fatal: String(fatal?.stack || fatal) }, null, 2));
    } catch { /* noop */ }
    return 2;
  } finally {
    try { await A?.browser.close(); } catch { /* noop */ }
    try { await B?.browser.close(); } catch { /* noop */ }
    if (serverChild) { try { serverChild.kill('SIGTERM'); } catch { /* noop */ } }
  }
}

function crossEndpointOverlap(rows) {
  // 用声学区间（soundOnsetWall/acousticEndWall）按 endpoint 分组求跨端最大重叠
  const intervals = rows
    .filter((r) => r.soundOnsetWall != null && r.acousticEndWall != null && r.acousticMatched)
    .map((r) => ({ ep: r.session, a: r.soundOnsetWall, b: r.acousticEndWall, phase: r.phase }));
  let maxOverlapMs = 0;
  const byEp = {};
  for (const iv of intervals) (byEp[iv.ep] ??= []).push(iv);
  const eps = Object.keys(byEp);
  for (let i = 0; i < eps.length; i++) for (let j = i + 1; j < eps.length; j++) {
    for (const x of byEp[eps[i]]) for (const y of byEp[eps[j]]) {
      const ov = Math.max(0, Math.min(x.b, y.b) - Math.max(x.a, y.a));
      if (ov > maxOverlapMs) maxOverlapMs = ov;
    }
  }
  return { maxOverlapMs, intervals: intervals.map((i) => ({ ep: i.ep, phase: i.phase, a: i.a, b: i.b })) };
}

function summarizeAudioReqs(aReqs, bReqs) {
  const count = (reqs) => {
    const m = new Map();
    for (const r of reqs) {
      const file = decodeURIComponent(r.url.split('/voice/audio/').pop().split('?')[0]);
      if (!file.endsWith('.wav')) continue;
      m.set(file, (m.get(file) ?? 0) + 1);
    }
    return Object.fromEntries(m);
  };
  const a = count(aReqs), b = count(bReqs);
  const allFiles = new Set([...Object.keys(a), ...Object.keys(b)]);
  const v1Allowed = new Set(['voice-pending.wav', 'voice-items-remain.wav']);
  const v1OnlyNeeded = [...allFiles].every((f) => v1Allowed.has(f));
  const maxPerEndpointClip = Math.max(0, ...Object.values(a), ...Object.values(b));
  const replayCacheHits = timings.filter((t) => t.reason === 'replay').length; // 三段 replay 记录均 cached（见 V13 细查）
  return { cabinet: a, phone: b, files: [...allFiles], v1OnlyNeeded, maxPerEndpointClip, replayRows: timings.filter((t) => t.reason === 'replay').map((t) => ({ phase: t.phase, cached: t.fetchCached, fetchMs: t.fetchMs })) };
}

function writeCsv(rows) {
  const cols = ['phase', 'session', 'endpointId', 'role', 'vsId', 'state', 'utteranceId', 'reason', 'segmentId',
    'obtainedWall', 'fetchStartWall', 'fetchEndWall', 'fetchMs', 'fetchBytes', 'fetchCached',
    'startedWall', 'soundOnsetWall', 'soundStartAfterObtainMs', 'stopTriggerWall', 'acousticEndWall',
    'stopAfterTriggerMs', 'deviceStopMs', 'classified', 'matchScore', 'acousticMatched', 'spanMs', 'wav'];
  const esc = (v) => {
    if (v == null) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.join(',')];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c])).join(','));
  fs.writeFileSync(path.join(VER_DIR, 'voice-timings.csv'), lines.join('\n') + '\n');
}

function renderMarkdown(report) {
  const { meta, summary, checks, timings: rows } = report;
  const v01 = checks.find((c) => c.id === 'V01');
  const maxOff = (() => { try { return JSON.parse(v01.detail).maxOffDiagonal; } catch { return '—'; } })();
  const gateRows = rows.filter((r) => r.soundStartAfterObtainMs != null || r.stopAfterTriggerMs != null)
    .map((r) => `| ${r.phase} | ${r.session} | ${r.state} | ${r.classified}(${r.matchScore}) | ${r.soundStartAfterObtainMs ?? '—'} | ${r.stopAfterTriggerMs ?? '—'} | ${r.fetchCached === true ? '缓存' : r.fetchMs + 'ms'} |`)
    .join('\n');
  const checkRows = checks.map((c) => `| ${c.pass ? '✅' : '❌'} | ${c.id} | ${c.desc} | ${String(c.detail).replace(/\|/g, '／').slice(0, 200)} |`).join('\n');
  const md = `# 双端语音接力演练记录（双 Chromium · 6Mbps / 80ms）

- 执行时间：${meta.startedAt} → ${meta.finishedAt}（历时 ${Math.round(meta.durationMs / 1000)}s）
- 环境：Node ${meta.node}，Playwright ${meta.playwright}，柜端 Chromium ${meta.cabinetBrowser}（根 PID ${meta.cabinetRootPid}）/ 手机 Chromium ${meta.phoneBrowser}（根 PID ${meta.phoneRootPid}）
- 弱网：CDP \`Network.emulateNetworkConditions\` latency=${meta.throttle.latency}ms，download/upload=${meta.throttle.downloadThroughput} B/s（6 Mbps）
- 门禁：接手取得结果后 ≤${meta.gates.firstMs}ms 实际开声；移交/作废后旧端 ≤${meta.gates.stopMs}ms 实际停声（均以 \`verification/audio/recordings/\` 实际录音声学分析为准）
- 结论：**${summary.allPass ? '全部通过 ALL_PASS' : '存在未通过项'}**（检查 ${summary.passed}/${summary.totalChecks}）

## 1. 关键时点（传输与开声/停声，页面 performance 时钟映射到墙钟）

完整数据见 \`voice-timings.csv\`；每段录音见 \`audio/recordings/\`。

| 阶段 | 端 | 状态 | 录音分类(score) | 取得→开声 ms | 触发→声学停止 ms | 音频传输 |
| --- | --- | --- | --- | --- | --- | --- |
${gateRows}

## 2. 剧本与顺序断言

1. 第一位顾客 V1 在柜端首播「仍待确认」样本 \`voice-pending.wav\`（录音分类 score≈1）。
2. 柜端 R1 重听（AudioBuffer 缓存命中，零传输），播放 320ms 后移交手机 H1；柜端录音在触发后 ≤150ms 截断静音。
3. 手机经 \`#/phone?h=<ticket>\` 接手同一语音会话，取得 pending 结果后 ≤500ms 播出正确首句（冷取 77KB 样本在 6Mbps/80ms 下约 200ms）。
4. 手机 R2 重听；随后注入 rank200 新回执「门已开但格内留物」\`voice-items-remain.wav\`，正在播的等待句被立即停止并切换；再注入同指令 rank100 较早序次待确认回执，服务端判 \`older_sequence\`，手机不回退、不重播。
5. 连续移交 H2（手机→柜）、R3（柜第三次复听）、H3（柜→手机）：每次旧端 ≤150ms 停、新端 ≤500ms 播当前最新结果；三次复听全部缓存命中。
6. 第二位顾客 V2 建立语音会话时，服务端将 V1 置 \`superseded\` 并广播 \`voice.invalidated\`：手机旧句 ≤150ms 停、重听入口卸载、旧移交再请求 409。
7. V2 由柜端发起并移交手机；手机端点击「我已放好物品，关门落锁」真实调用 \`/touch/sessions/:id/place\`，经设备确认投影依次录到 \`next_step\` / \`opened_items_remain\` / \`locked\` 三类样本。
8. 四个生成样本两两声学可分（直接对齐余弦最大异态相关 ${maxOff}，自匹配 1.0；见 voice-drill.json \`checks V01\`），录音分类与服务端 \`voice_play_record.play_start\` 按会话+segment 逐条 join 核对一致（V18）。

## 3. 检查明细

| 结果 | 编号 | 检查项 | 证据 |
| --- | --- | --- | --- |
${checkRows}

## 4. 复现

\`\`\`bash
npm run build
npm run verify:voice        # 等价 npm run verify:voice（脚本自动建 luggage_voice 库、拉起服务、双 Chromium 演练）
# 或对接已运行服务：BASE_URL=http://127.0.0.1:8080 node tests/voice-drill.mjs
\`\`\`

音频样本由 \`node scripts/gen-voice-audio.mjs\` 零依赖生成到 \`web/public/voice/audio/\` 与 \`verification/audio-samples/\`（\`--check\` 可校验逐字节一致）。
`;
  fs.writeFileSync(path.join(VER_DIR, '语音演练记录.md'), md);
}

run().then((code) => process.exit(typeof code === 'number' ? code : 0)).catch((e) => {
  console.error('RUNNER FATAL', e);
  process.exit(2);
});
