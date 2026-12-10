import { Router, type Request, type Response, type NextFunction } from 'express';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pool } from './db';
import { pinSha } from './schema';
import type { Broker } from './bus';
import type { WSHub } from './ws';
import type { CabinetSimulator } from './device';
import type { VoiceManager } from './voice';
import { VOICE_CATALOG } from './voice';
import {
  httpError, normalizeItems, lockerDTO, sessionDTO, commandDTO, receiptDTO, ledgerDTO, verifyDTO,
  createDeposit, placeItems, retrieveOne, addItems, midClose, releaseStart, releaseFinish,
  markRecovered, createVerification, resolveVerification, acquireDesk, releaseDesk,
  currentItems, reconcile,
} from './domain';

export interface FaultState { profileQueryDown: boolean }

export interface RouteDeps {
  broker: Broker;
  hub: WSHub;
  sim: CabinetSimulator;
  voice: VoiceManager;
  faults: FaultState;
  adminToken: string;
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>;
const wrap = (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const TOUCH_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
function touchIdOf(body: any): string {
  const t = String(body?.touchId ?? 'kiosk-default');
  if (!TOUCH_ID_RE.test(t)) throw httpError(400, 'BAD_TOUCH_ID', '终端标识非法');
  return t;
}
function requestIdOf(body: any): string {
  const r = String(body?.requestId ?? '');
  if (r.length < 8 || r.length > 120) throw httpError(400, 'BAD_REQUEST_ID', '缺少幂等请求号');
  return r;
}

async function staffAuth(req: Request): Promise<any> {
  const auth = String(req.headers.authorization ?? '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) throw httpError(401, 'UNAUTHORIZED', '请先登录站员台');
  const r = await pool.query(
    `SELECT s.badge, s.name, s.role, s.shift, s.active, t.expires_at
     FROM staff_token t JOIN staff s ON s.badge = t.badge
     WHERE t.token=$1`,
    [token],
  );
  if (r.rowCount === 0) throw httpError(401, 'TOKEN_INVALID', '登录已失效，请重新登录');
  const row = r.rows[0];
  if (!row.active || new Date(row.expires_at).getTime() < Date.now()) {
    throw httpError(401, 'TOKEN_EXPIRED', '登录已过期，请重新登录');
  }
  return row;
}

function requireAdmin(deps: RouteDeps) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const token = String(req.headers['x-admin-token'] ?? '');
    const a = Buffer.from(token);
    const b = Buffer.from(deps.adminToken);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      next(httpError(401, 'ADMIN_UNAUTHORIZED', '管理令牌无效'));
      return;
    }
    next();
  };
}

export function createApiRouter(deps: RouteDeps): Router {
  const router = Router();
  const { broker, sim, faults, voice } = deps;

  // ---------- 通用 ----------
  router.get('/health', (_req, res) => {
    res.json({ ok: true, ts: Date.now(), deviceMode: sim.policy.mode, broker: broker.kind, wsClients: deps.hub.size });
  });

  router.get('/lockers', wrap(async (_req, res) => {
    const r = await pool.query('SELECT * FROM locker ORDER BY zone, id');
    res.json({ lockers: r.rows.map(lockerDTO) });
  }));

  router.get('/touch/shift', wrap(async (_req, res) => {
    const r = await pool.query(
      `SELECT
         count(*) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')::int AS today,
         count(*)::int AS total,
         count(*) FILTER (WHERE status='active')::int AS active,
         count(*) FILTER (WHERE status='completed')::int AS completed
       FROM session`,
    );
    res.json(r.rows[0]);
  }));

  router.get('/touch/desk', wrap(async (req, res) => {
    const touchId = String(req.query.touchId ?? 'kiosk-default');
    const r = await pool.query('SELECT * FROM desk_lease WHERE touch_id=$1', [touchId]);
    res.json({ touchId, lease: r.rows[0] ? { sessionId: r.rows[0].session_id ?? null } : { sessionId: null } });
  }));

  router.post('/touch/desk/acquire', wrap(async (req, res) => {
    const touchId = touchIdOf(req.body);
    const sessionId = String(req.body?.sessionId ?? '');
    if (!sessionId) throw httpError(400, 'SESSION_REQUIRED', '缺少办理单');
    await acquireDesk(pool, broker, touchId, sessionId);
    res.json({ ok: true });
  }));

  router.post('/touch/desk/release', wrap(async (req, res) => {
    const touchId = touchIdOf(req.body);
    const reason = String(req.body?.reason ?? 'step_aside').slice(0, 40);
    const released = await releaseDesk(pool, broker, touchId, reason);
    res.json({ ok: true, releasedSessionId: released });
  }));

  // ---------- 顾客触屏：初存 ----------
  router.post('/touch/deposit', wrap(async (req, res) => {
    const touchId = touchIdOf(req.body);
    const requestId = requestIdOf(req.body);
    const items = normalizeItems(req.body?.items);
    const lockerId = req.body?.lockerId ? String(req.body.lockerId) : undefined;
    const size = ['S', 'M', 'L'].includes(req.body?.size) ? String(req.body.size) : undefined;
    const result = await createDeposit(pool, broker, {
      touchId, requestId, lockerId, size, items, channel: String(req.body?.channel ?? 'touch').slice(0, 30),
    });
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.status(result.replayed ? 200 : 201).json(result);
  }));

  router.get('/touch/by-receipt', wrap(async (req, res) => {
    const code = String(req.query.code ?? '').trim();
    if (!/^\d{4,8}$/.test(code)) throw httpError(400, 'BAD_CODE', '请输入 4–8 位回执码');
    const r = await pool.query(
      `SELECT s.* FROM receipt r JOIN session s ON s.id = r.session_id WHERE r.code=$1`,
      [code],
    );
    if (r.rowCount === 0) throw httpError(404, 'RECEIPT_NOT_FOUND', '未找到该回执，可申请待核');
    const s = r.rows[0];
    const locker = (await pool.query('SELECT * FROM locker WHERE id=$1', [s.locker_id])).rows[0];
    const commands = (await pool.query('SELECT * FROM device_command WHERE session_id=$1 ORDER BY seq', [s.id])).rows.map(commandDTO);
    const ledger = (await pool.query('SELECT * FROM item_ledger WHERE session_id=$1 ORDER BY id', [s.id])).rows.map(ledgerDTO);
    res.json({
      session: sessionDTO(s), locker: lockerDTO(locker),
      items: await currentItems(pool, s.id), commands, ledger,
      receipt: { code: s.receipt_code },
    });
  }));

  router.get('/touch/sessions/:id', wrap(async (req, res) => {
    const id = req.params.id;
    const sR = await pool.query('SELECT * FROM session WHERE id=$1', [id]);
    if (sR.rowCount === 0) throw httpError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    const s = sR.rows[0];
    const locker = (await pool.query('SELECT * FROM locker WHERE id=$1', [s.locker_id])).rows[0];
    const commands = (await pool.query('SELECT * FROM device_command WHERE session_id=$1 ORDER BY seq', [id])).rows.map(commandDTO);
    const ledger = (await pool.query('SELECT * FROM item_ledger WHERE session_id=$1 ORDER BY id', [id])).rows.map(ledgerDTO);
    const pending = commands.filter((c) => c.status === 'pending');
    res.json({
      session: sessionDTO(s), locker: lockerDTO(locker),
      items: await currentItems(pool, id), commands, ledger,
      pendingCommand: pending[pending.length - 1] ?? null,
    });
  }));

  router.post('/touch/sessions/:id/recover', wrap(async (req, res) => {
    await markRecovered(pool, req.params.id);
    res.json({ ok: true });
  }));

  router.post('/touch/sessions/:id/place', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const items = normalizeItems(req.body?.items);
    const result = await placeItems(pool, broker, req.params.id, { requestId, items });
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/sessions/:id/retrieve-one', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const itemName = String(req.body?.itemName ?? '').trim().slice(0, 20);
    if (!itemName) throw httpError(400, 'ITEM_NAME_REQUIRED', '缺少物品名称');
    const qty = Number(req.body?.qty ?? 1);
    const result = await retrieveOne(pool, broker, req.params.id, { requestId, itemName, qty });
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/sessions/:id/add-items', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const items = normalizeItems(req.body?.items);
    const result = await addItems(pool, broker, req.params.id, { requestId, items });
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/sessions/:id/mid-close', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const result = await midClose(pool, broker, req.params.id, requestId);
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/sessions/:id/release-start', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const result = await releaseStart(pool, broker, req.params.id, requestId);
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/sessions/:id/release-finish', wrap(async (req, res) => {
    const requestId = requestIdOf(req.body);
    const result = await releaseFinish(pool, broker, req.params.id, requestId);
    if (!result.replayed && result.command?.status === 'pending') sim.dispatch(result.command);
    res.json(result);
  }));

  router.post('/touch/verifications', wrap(async (req, res) => {
    const touchId = touchIdOf(req.body);
    const lockerId = String(req.body?.lockerId ?? '');
    if (!/^[A-Za-z0-9-]{1,12}$/.test(lockerId)) throw httpError(400, 'BAD_LOCKER', '请选择格口');
    const hint = String(req.body?.hint ?? '').slice(0, 200);
    const result = await createVerification(pool, broker, { touchId, lockerId, hint });
    res.status(result.replayed ? 200 : 201).json(result);
  }));

  router.get('/touch/verifications/:id', wrap(async (req, res) => {
    const r = await pool.query('SELECT * FROM verification_request WHERE id=$1', [req.params.id]);
    if (r.rowCount === 0) throw httpError(404, 'VERIFY_NOT_FOUND', '待核事项不存在');
    res.json({ request: verifyDTO(r.rows[0]) });
  }));

  // ---------- 站员台：登录与资料查询 ----------
  router.post('/staff/login', wrap(async (req, res) => {
    const badge = String(req.body?.badge ?? '').trim().toUpperCase();
    const pin = String(req.body?.pin ?? '');
    if (!badge || !pin) throw httpError(400, 'BAD_CREDENTIALS', '请输入工号和 PIN');
    const r = await pool.query('SELECT * FROM staff WHERE badge=$1', [badge]);
    if (r.rowCount === 0) throw httpError(401, 'BAD_CREDENTIALS', '工号或 PIN 错误');
    const staff = r.rows[0];
    const expected = pinSha(pin);
    const a = Buffer.from(staff.pin_sha);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b) || !staff.active) {
      throw httpError(401, 'BAD_CREDENTIALS', '工号或 PIN 错误');
    }
    const token = `tok_${randomUUID().replace(/-/g, '')}`;
    await pool.query(
      "INSERT INTO staff_token(token, badge, expires_at) VALUES ($1,$2, now() + interval '12 hours')",
      [token, badge],
    );
    res.json({ token, staff: { badge: staff.badge, name: staff.name, role: staff.role, shift: staff.shift } });
  }));

  router.get('/staff/profile', wrap(async (req, res) => {
    const staff = await staffAuth(req);
    if (faults.profileQueryDown) {
      await new Promise((r) => setTimeout(r, 30));
      throw httpError(503, 'PROFILE_UNAVAILABLE', '站员资料查询服务不可用（本地核验仍可继续）');
    }
    res.json({
      staff: { badge: staff.badge, name: staff.name, role: staff.role, shift: staff.shift },
      queriedAt: new Date().toISOString(),
      source: 'staff-directory',
    });
  }));

  router.get('/staff/overview', wrap(async (req, res) => {
    await staffAuth(req);
    const lockers = (await pool.query('SELECT * FROM locker ORDER BY zone, id')).rows.map(lockerDTO);
    const pending = await sim.pendingList();
    const verifies = (await pool.query("SELECT * FROM verification_request WHERE status='pending' ORDER BY created_at DESC")).rows.map(verifyDTO);
    const sessions = (await pool.query('SELECT * FROM session ORDER BY created_at DESC LIMIT 50')).rows.map(sessionDTO);
    res.json({ lockers, pendingCommands: pending, pendingVerifications: verifies, recentSessions: sessions, wsClients: deps.hub.size });
  }));

  router.get('/staff/commands', wrap(async (req, res) => {
    await staffAuth(req);
    const onlyPending = String(req.query.pending ?? '') === '1';
    const r = onlyPending
      ? await pool.query('SELECT * FROM device_command WHERE status=$1 ORDER BY created_at, seq', ['pending'])
      : await pool.query('SELECT * FROM device_command ORDER BY created_at DESC LIMIT 500');
    res.json({ commands: r.rows.map(commandDTO) });
  }));

  router.post('/staff/device/commands/:id/confirm', wrap(async (req, res) => {
    const staff = await staffAuth(req);
    const result = await sim.confirm(req.params.id, `staff:${staff.badge}`);
    res.json(result);
  }));

  router.post('/staff/device/confirm-all', wrap(async (req, res) => {
    await staffAuth(req);
    const result = await sim.confirmAllPending();
    res.json(result);
  }));

  router.post('/staff/device/policy', wrap(async (req, res) => {
    await staffAuth(req);
    const patch: any = {};
    if (req.body?.mode === 'auto' || req.body?.mode === 'manual') patch.mode = req.body.mode;
    for (const k of ['openDelayMs', 'confirmDelayMs'] as const) {
      const v = Number(req.body?.[k]);
      if (Number.isFinite(v) && v >= 0 && v <= 60_000) patch[k] = v;
    }
    res.json({ ok: true, policy: sim.setPolicy(patch) });
  }));

  router.post('/staff/device/inject-late/:commandId', wrap(async (req, res) => {
    await staffAuth(req);
    res.json(await sim.injectLate(req.params.commandId));
  }));

  router.get('/staff/verifications', wrap(async (req, res) => {
    await staffAuth(req);
    const r = await pool.query('SELECT * FROM verification_request ORDER BY created_at DESC LIMIT 200');
    res.json({ requests: r.rows.map(verifyDTO) });
  }));

  router.post('/staff/verifications/:id/approve', wrap(async (req, res) => {
    const staff = await staffAuth(req);
    const note = String(req.body?.note ?? '资料查询不可用，依据本地办理记录核验通过').slice(0, 200);
    const result = await resolveVerification(pool, broker, req.params.id, true, staff.badge, note);
    res.json({ request: result });
  }));

  router.post('/staff/verifications/:id/reject', wrap(async (req, res) => {
    const staff = await staffAuth(req);
    const note = String(req.body?.note ?? '核验不通过').slice(0, 200);
    const result = await resolveVerification(pool, broker, req.params.id, false, staff.badge, note);
    res.json({ request: result });
  }));

  router.get('/staff/sessions', wrap(async (req, res) => {
    await staffAuth(req);
    const limit = Math.min(Number(req.query.limit ?? 500) || 500, 2000);
    const r = await pool.query(
      `SELECT s.*, l.zone, l.size FROM session s JOIN locker l ON l.id=s.locker_id
       ORDER BY s.created_at DESC, s.seq DESC LIMIT $1`, [limit],
    );
    res.json({ sessions: r.rows.map((x) => ({ ...sessionDTO(x), zone: x.zone, size: x.size })) });
  }));

  router.get('/staff/records/device', wrap(async (req, res) => {
    await staffAuth(req);
    const commands = (await pool.query('SELECT * FROM device_command ORDER BY created_at DESC LIMIT 500')).rows.map(commandDTO);
    const receipts = (await pool.query('SELECT * FROM receipt ORDER BY created_at DESC LIMIT 500')).rows.map(receiptDTO);
    const eventLog = (await pool.query('SELECT * FROM device_event_log ORDER BY id DESC LIMIT 200')).rows;
    const ledger = (await pool.query('SELECT * FROM item_ledger ORDER BY id DESC LIMIT 500')).rows.map(ledgerDTO);
    res.json({ commands, receipts, eventLog, ledger });
  }));

  // ---------- 验收/模拟控制（管理令牌） ----------
  router.post('/admin/reset', requireAdmin(deps), wrap(async (_req, res) => {
    const { resetAll } = await import('./db');
    sim.clearTimers();
    await resetAll();
    res.json({ ok: true, resetAt: new Date().toISOString() });
  }));

  router.get('/admin/overview', requireAdmin(deps), wrap(async (_req, res) => {
    const [reconcileReport, pending, verifies, desks] = await Promise.all([
      reconcile(pool),
      sim.pendingList(),
      pool.query("SELECT * FROM verification_request WHERE status='pending' ORDER BY created_at DESC"),
      pool.query('SELECT * FROM desk_lease'),
    ]);
    res.json({
      now: new Date().toISOString(),
      policy: sim.policy,
      brokerKind: broker.kind,
      wsClients: deps.hub.size,
      reconcile: reconcileReport,
      pendingCommands: pending,
      pendingVerifications: verifies.rows.map(verifyDTO),
      desks: desks.rows,
    });
  }));

  router.get('/admin/reconcile', requireAdmin(deps), wrap(async (_req, res) => {
    res.json(await reconcile(pool));
  }));

  router.post('/admin/device/policy', requireAdmin(deps), wrap(async (req, res) => {
    const patch: any = {};
    if (req.body?.mode === 'auto' || req.body?.mode === 'manual') patch.mode = req.body.mode;
    for (const k of ['openDelayMs', 'confirmDelayMs'] as const) {
      const v = Number(req.body?.[k]);
      if (Number.isFinite(v) && v >= 0 && v <= 60_000) patch[k] = v;
    }
    res.json({ ok: true, policy: sim.setPolicy(patch) });
  }));

  router.post('/admin/faults', requireAdmin(deps), wrap(async (req, res) => {
    if (typeof req.body?.profileQueryDown === 'boolean') faults.profileQueryDown = req.body.profileQueryDown;
    res.json({ ok: true, faults });
  }));

  router.post('/admin/device/raw-command', requireAdmin(deps), wrap(async (req, res) => {
    const sessionId = String(req.body?.sessionId ?? '');
    const stage = String(req.body?.stage ?? 'release_lock');
    const kind = stage.endsWith('_open') ? 'OPEN' : 'LOCK';
    if (!sessionId) throw httpError(400, 'SESSION_REQUIRED', '缺少 sessionId');
    const cmd = await sim.rawCommand(sessionId, stage, kind as 'OPEN' | 'LOCK');
    res.status(201).json({ command: cmd });
  }));

  router.post('/admin/device/confirm/:id', requireAdmin(deps), wrap(async (req, res) => {
    res.json(await sim.confirm(req.params.id, 'admin'));
  }));

  router.post('/admin/device/inject-late/:commandId', requireAdmin(deps), wrap(async (req, res) => {
    res.json(await sim.injectLate(req.params.commandId));
  }));

  // ---------- 双端语音指引（柜端 + 顾客手机） ----------
  router.get('/voice/catalog', wrap(async (_req, res) => {
    res.json({ catalog: VOICE_CATALOG, audioBase: '/voice/audio' });
  }));

  // 柜端在办理页挂载时创建/取回语音会话（幂等绑定业务办理单）
  router.post('/voice/sessions', wrap(async (req, res) => {
    const businessSessionId = String(req.body?.businessSessionId ?? '');
    if (!/^LS-[0-9]{8}-[0-9]{4}$/.test(businessSessionId)) {
      throw httpError(400, 'BAD_SESSION_ID', '缺少有效的办理单 id');
    }
    const touchId = touchIdOf(req.body);
    const endpointId = req.body?.endpointId ? String(req.body.endpointId).slice(0, 80) : `cabinet:${touchId}`;
    const result = await voice.createSession({
      businessSessionId, touchId, endpointId, items: req.body?.items,
    });
    res.status(201).json(result);
  }));

  router.get('/voice/sessions/:id', wrap(async (req, res) => {
    const snap = await voice.getSnapshot(req.params.id);
    if (!snap) throw httpError(404, 'VOICE_SESSION_NOT_FOUND', '语音会话不存在');
    res.json(snap);
  }));

  // 客户端播报/重听/停止/传输记录上报
  router.post('/voice/sessions/:id/events', wrap(async (req, res) => {
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    const endpointId = String(req.body?.endpointId ?? 'unknown');
    const inserted = await voice.recordEvents(req.params.id, events.map((e: any) => ({ ...e, endpointId })));
    res.json({ ok: true, inserted });
  }));

  router.get('/voice/sessions/:id/records', wrap(async (req, res) => {
    res.json({ records: await voice.listRecords(req.params.id), evidence: await voice.listEvidence(req.params.id) });
  }));

  // 发起移交（生成工单与手机链接；租约在对方接受时才易主）
  router.post('/voice/sessions/:id/transfer', wrap(async (req, res) => {
    const endpointId = String(req.body?.endpointId ?? 'unknown').slice(0, 80);
    const targetRole = req.body?.targetRole === 'cabinet' ? 'cabinet' : 'phone';
    res.status(201).json(await voice.createTransfer(req.params.id, { endpointId, targetRole }));
  }));

  // 手机打开链接：查看工单与当前最新可证结果
  router.get('/voice/tickets/:token', wrap(async (req, res) => {
    const t = await voice.getTicket(req.params.token);
    if (!t) throw httpError(404, 'TICKET_NOT_FOUND', '移交令牌不存在或已失效');
    res.json(t);
  }));

  // 接受移交（手机链接自动接受 / 页内横幅按钮）
  router.post('/voice/tickets/:token/accept', wrap(async (req, res) => {
    const endpointId = String(req.body?.endpointId ?? `phone:${randomUUID().replace(/-/g, '').slice(0, 12)}`).slice(0, 80);
    res.json(await voice.acceptTicket(req.params.token, endpointId));
  }));

  // 验收/演练专用：按权威序次注入语音证据（可构造“新回执先到、同指令较早序次待确认回执后到”）
  router.post('/admin/voice/inject-evidence', requireAdmin(deps), wrap(async (req, res) => {
    const vsId = String(req.body?.voiceSessionId ?? '');
    const rank = Number(req.body?.rank);
    const state = String(req.body?.state ?? '');
    if (!vsId) throw httpError(400, 'VOICE_SESSION_REQUIRED', '缺少 voiceSessionId');
    if (!Number.isInteger(rank)) throw httpError(400, 'BAD_RANK', '缺少整数 rank');
    const result = await voice.ingestEvidence(vsId, {
      rank,
      state: state as any,
      commandId: req.body?.commandId ? String(req.body.commandId) : undefined,
      source: 'drill_receipt',
      eventId: req.body?.eventId ? String(req.body.eventId) : `vev_${randomUUID().replace(/-/g, '')}`,
      payload: req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {},
      text: req.body?.text ? String(req.body.text) : undefined,
    });
    res.json(result);
  }));

  router.get('/admin/voice/sessions', requireAdmin(deps), wrap(async (_req, res) => {
    res.json({ sessions: await voice.listSessions() });
  }));

  router.get('/admin/voice/sessions/:id/records', requireAdmin(deps), wrap(async (req, res) => {
    res.json({ records: await voice.listRecords(req.params.id), evidence: await voice.listEvidence(req.params.id) });
  }));

  // 错误处理（放在最后）
  router.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err?.status ?? 500;
    if (status >= 500) console.error('[api error]', err);
    res.status(status).json({ error: { code: err?.code ?? 'INTERNAL', message: err?.message ?? '服务器内部错误' } });
  });

  return router;
}
