// 数据库结构与种子数据。所有状态以 PostgreSQL 为事实来源；
// 设备指令/回执/物品流水全部落表，保证晚到回执可按原指令归属、两类办理记录可核对。

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  badge      TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'station_agent',
  pin_sha    TEXT NOT NULL,
  shift      TEXT NOT NULL DEFAULT 'day',
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS locker (
  id                 TEXT PRIMARY KEY,          -- 柜格编号，如 A-01
  zone               TEXT NOT NULL,
  size               TEXT NOT NULL CHECK (size IN ('S','M','L')),
  status             TEXT NOT NULL DEFAULT 'free'
                     CHECK (status IN ('free','occupied','maintenance')),
  door_state         TEXT NOT NULL DEFAULT 'closed' CHECK (door_state IN ('open','closed')),
  lock_state         TEXT NOT NULL DEFAULT 'locked' CHECK (lock_state IN ('locked','unlocked')),
  item_count         INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  current_session_id TEXT,
  version            INTEGER NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_locker_status ON locker(status);

CREATE SEQUENCE IF NOT EXISTS session_seq START 1;

CREATE TABLE IF NOT EXISTS session (
  id                  TEXT PRIMARY KEY,         -- 办理单号 LS-YYYYMMDD-####
  seq                 INTEGER NOT NULL DEFAULT nextval('session_seq'),
  touch_id            TEXT NOT NULL,            -- 发起办理的触屏终端
  channel             TEXT NOT NULL DEFAULT 'touch',
  locker_id           TEXT NOT NULL REFERENCES locker(id),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  receipt_code        TEXT UNIQUE,              -- 原回执码；无回执时为 NULL（走待核）
  receipt_state       TEXT NOT NULL DEFAULT 'none' CHECK (receipt_state IN ('none','issued')),
  item_count          INTEGER NOT NULL DEFAULT 0,
  visit_count         INTEGER NOT NULL DEFAULT 1,
  resume_count        INTEGER NOT NULL DEFAULT 0,
  first_recovered_at  TIMESTAMPTZ,
  client_request_id   TEXT UNIQUE,
  note                TEXT NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_session_status ON session(status);
CREATE INDEX IF NOT EXISTS idx_session_touch  ON session(touch_id);
CREATE INDEX IF NOT EXISTS idx_session_locker ON session(locker_id);

CREATE TABLE IF NOT EXISTS device_command (
  id                TEXT PRIMARY KEY,            -- 指令 id（UUID）
  client_request_id TEXT NOT NULL UNIQUE,       -- 客户端幂等键
  session_id        TEXT NOT NULL REFERENCES session(id),
  locker_id         TEXT NOT NULL REFERENCES locker(id),
  seq               INTEGER NOT NULL,            -- 同一办理单内单调递增
  stage             TEXT NOT NULL,              -- deposit_open/deposit_lock/mid_open/mid_lock/release_open/release_lock
  kind              TEXT NOT NULL CHECK (kind IN ('OPEN','LOCK')),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','confirmed','rejected')),
  result            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cmd_session  ON device_command(session_id);
CREATE INDEX IF NOT EXISTS idx_cmd_pending  ON device_command(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_cmd_locker   ON device_command(locker_id);

CREATE TABLE IF NOT EXISTS receipt (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id),
  command_id TEXT REFERENCES device_command(id),
  code       TEXT NOT NULL UNIQUE,              -- 回执/取件码
  kind       TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_receipt_session ON receipt(session_id);

CREATE TABLE IF NOT EXISTS item_ledger (
  id          BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES session(id),
  seq         INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('deposit','retrieve_one','add','retrieve_all')),
  item_name   TEXT NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  qty_after   INTEGER NOT NULL CHECK (qty_after >= 0),
  operator    TEXT NOT NULL DEFAULT 'customer',
  command_id  TEXT REFERENCES device_command(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON item_ledger(session_id);

CREATE TABLE IF NOT EXISTS verification_request (
  id           TEXT PRIMARY KEY,                -- VR-xxxx
  session_id   TEXT NOT NULL REFERENCES session(id),
  touch_id     TEXT NOT NULL,
  locker_id    TEXT NOT NULL REFERENCES locker(id),
  hint         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','approved','rejected')),
  handled_by   TEXT,
  handled_note TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_verify_status ON verification_request(status);

-- 前台工位资源租约：触屏离开/办理结束即释放，未结束办理仍可被找回
CREATE TABLE IF NOT EXISTS desk_lease (
  touch_id       TEXT PRIMARY KEY,
  session_id     TEXT,
  acquired_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at    TIMESTAMPTZ,
  release_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS desk_event (
  id         BIGSERIAL PRIMARY KEY,
  touch_id   TEXT NOT NULL,
  session_id TEXT,
  event      TEXT NOT NULL CHECK (event IN ('acquire','release')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_token (
  token      TEXT PRIMARY KEY,
  badge      TEXT NOT NULL REFERENCES staff(badge),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '12 hours'
);

-- 设备通道全部入站事件审计：晚到/重复回执的归属判定依据
CREATE TABLE IF NOT EXISTS device_event_log (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL,
  command_id TEXT,
  session_id TEXT,
  locker_id  TEXT,
  stage      TEXT,
  outcome    TEXT NOT NULL,   -- applied | idempotent | late_ignored | unknown_command | rejected_items_remain
  detail     TEXT NOT NULL DEFAULT '',
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventlog_cmd ON device_event_log(command_id);

-- ========== 双端语音指引（柜端 + 顾客手机） ==========
-- 一个业务办理单对应一个语音会话；顾客序称只用于“第几位顾客”，绝不记录姓名/凭据。
CREATE TABLE IF NOT EXISTS voice_session (
  id                   TEXT PRIMARY KEY,              -- vs_xxxx
  business_session_id  TEXT NOT NULL REFERENCES session(id),
  touch_id             TEXT NOT NULL,                 -- 发起的柜端终端（kiosk-main）
  customer_ordinal     INTEGER NOT NULL,              -- 本班第几位顾客（1,2,3…）
  customer_label       TEXT NOT NULL,                 -- 如“第一位顾客”（不含姓名）
  locker_id            TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','superseded','closed')),
  current_state        TEXT NOT NULL DEFAULT 'pending_confirmation'
                       CHECK (current_state IN ('pending_confirmation','opened_items_remain','locked','next_step')),
  current_utterance_id TEXT NOT NULL DEFAULT 'voice-pending',
  current_revision      INTEGER NOT NULL DEFAULT 1,    -- 最新“可证结果”归约版本（接受新证据才递增）
  latest_rank          INTEGER NOT NULL DEFAULT 0,     -- 最新被采纳证据的权威序次（设备回执 seq）
  owner_endpoint       TEXT,                          -- 当前播放租约持有端 endpointId
  owner_role           TEXT CHECK (owner_role IS NULL OR owner_role IN ('cabinet','phone')),
  lease_rev            INTEGER NOT NULL DEFAULT 0,
  context              JSONB NOT NULL DEFAULT '{}'::jsonb, -- 如登记物品（供手机端办理）
  superseded_by        TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_voice_business_active ON voice_session(business_session_id);
CREATE INDEX IF NOT EXISTS idx_voice_touch_status ON voice_session(touch_id, status);

-- 语音证据流：每条都是“可证结果”的来源（设备回执/业务投影/演练注入）。
-- rank 为权威序次（同一指令较早/较新回执）；到达顺序不影响归约，rank 小的晚到证据判 stale。
CREATE TABLE IF NOT EXISTS voice_evidence (
  id               BIGSERIAL PRIMARY KEY,
  voice_session_id TEXT NOT NULL REFERENCES voice_session(id),
  event_id         TEXT UNIQUE,
  revision         INTEGER NOT NULL,                  -- 被采纳时写入的会话 revision；stale 为 0
  rank             INTEGER NOT NULL,
  state            TEXT NOT NULL,
  utterance_id     TEXT NOT NULL,
  command_id       TEXT,
  source           TEXT NOT NULL DEFAULT 'business'
                   CHECK (source IN ('created','business','device_receipt','drill_receipt')),
  accepted         BOOLEAN NOT NULL DEFAULT true,
  stale_reason     TEXT NOT NULL DEFAULT '',
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
  text             TEXT NOT NULL DEFAULT '',
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_voice_evidence_vs ON voice_evidence(voice_session_id, id);

-- 移交工单：柜端↔手机的接手令牌（手机链接 h=<token> 或页内接受）
CREATE TABLE IF NOT EXISTS voice_transfer_ticket (
  token                TEXT PRIMARY KEY,             -- vt_xxxx（即手机链接中的 h）
  voice_session_id     TEXT NOT NULL REFERENCES voice_session(id),
  target_role          TEXT NOT NULL CHECK (target_role IN ('cabinet','phone')),
  status               TEXT NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open','accepted','revoked')),
  created_by_endpoint  TEXT NOT NULL DEFAULT '',
  accepted_by_endpoint TEXT,
  lease_rev            INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_voice_ticket_vs ON voice_transfer_ticket(voice_session_id);

-- 设备侧语音播报记录：播放/重听/停止/移交/音频传输事件，供与实际录音核对
CREATE TABLE IF NOT EXISTS voice_play_record (
  id               BIGSERIAL PRIMARY KEY,
  voice_session_id TEXT NOT NULL REFERENCES voice_session(id),
  endpoint_id      TEXT NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('cabinet','phone')),
  kind             TEXT NOT NULL,                    -- first/handover_first/replay/state/supersede/stop/lease_lost/invalidated/replay_tap/fetch/transfer/accept
  segment_id       TEXT,
  utterance_id     TEXT,
  state            TEXT,
  revision         INTEGER,
  reason           TEXT NOT NULL DEFAULT '',
  client_perf_ms   DOUBLE PRECISION,                 -- 页面 performance.now() 时钟
  client_wall_at   TIMESTAMPTZ,
  audio_url        TEXT,
  fetch_start_perf DOUBLE PRECISION,
  fetch_end_perf   DOUBLE PRECISION,
  fetch_ms         DOUBLE PRECISION,
  bytes            INTEGER,
  sound_start_perf DOUBLE PRECISION,
  stop_perf        DOUBLE PRECISION,
  stop_trigger_perf DOUBLE PRECISION,
  detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_voice_play_vs ON voice_play_record(voice_session_id, id);
CREATE INDEX IF NOT EXISTS idx_voice_play_endpoint ON voice_play_record(endpoint_id, id);
`;

// 36 个柜格：A 区偏小件、B 区中件、C 区混合
const LOCKER_PATTERN: Array<'S' | 'M' | 'L'> = [
  'S', 'S', 'M', 'M', 'S', 'M', 'L', 'M', 'S', 'L', 'M', 'L',
];

export function seedLockers(): Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> {
  const rows: Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> = [];
  for (const zone of ['A', 'B', 'C']) {
    for (let i = 1; i <= 12; i++) {
      rows.push({ id: `${zone}-${String(i).padStart(2, '0')}`, zone, size: LOCKER_PATTERN[i - 1] });
    }
  }
  return rows;
}

// 演示账号：STAFF-001 / 123456（值班站员 林岚），STAFF-002 / 123456（周野）
export const SEED_STAFF = [
  { badge: 'STAFF-001', name: '林岚', role: '值班站员', shift: 'day', pin: '123456' },
  { badge: 'STAFF-002', name: '周野', role: '站员', shift: 'day', pin: '123456' },
];

export const PIN_SALT = 'luggage-station-local-sim-v1';

export function pinSha(pin: string): string {
  // 仅用于本地模拟演示；生产应使用带盐慢哈希
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(`${PIN_SALT}::${pin}`).digest('hex');
}
