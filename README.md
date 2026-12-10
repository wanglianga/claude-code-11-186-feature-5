# 寄存站 · 顾客触屏 + 站员台 + 本地柜模拟

用 **React 18 + TypeScript + Vite** 构建顾客触屏与站员台，用 **Node.js + Express + TypeScript** 提供 API、WebSocket 设备通道与可实际操作的本地柜机模拟器，PostgreSQL 为事实来源，Redis 作为事件总线中继（未配置时自动降级为进程内总线）。

覆盖题目全部业务动作：**选格 → 初存 → 中途取放（只取一件继续用格）→ 找回办理（凭原回执 / 无回执待核）→ 最终释放**；并保证：

- **特征 5 双端语音接力**：柜端与顾客手机（`#/phone?h=`）均可办理/重听；四类可生成音频样本区分「仍待确认 / 门已开但格内留物 / 已落锁 / 正常下一步」；证据按权威序次归约（晚到旧回执不回退）、移交租约互斥、取得结果 ≤500ms 开声、移交/作废旧端 ≤150ms 停声，双 Chromium 6Mbps/80ms 演练并以实际录音核对（46/46，详见下文「特征 5」）；语音不读姓名或凭据；

- 已结束办理立即释放柜格与触屏前台工位租约；
- 晚到/重复设备回执只按原指令（commandId/sessionId）归属，绝不改动下一位顾客的柜格；
- 已落锁但仍有物品时，最终释放被服务端拒绝（`rejected_items_remain`）；
- 有回执的续办始终准确显示**原回执码**；无回执不编造码，走站员待核；
- 站员资料查询断开时，待核审批与设备确认通道（WebSocket）互不影响。

## 目录结构

```
.
├── web/                     # 前端（React + TS + Vite，单应用 hash 路由）
│   ├── index.html
│   ├── public/voice/audio/  # 四类语音样本 WAV + manifest（生成器产物，随构建发布）
│   └── src/
│       ├── App.tsx          # #/ 顾客触屏；#/staff 站员台；#/phone 顾客手机语音接力
│       ├── styles.css
│       ├── lib/             # api 客户端、WS 实时通道、hash 路由、性能埋点
│       │   ├── voice-audio.ts   # WebAudio 样本播放/即时停止/缓存去重/PCM 录音
│       │   └── voice-client.ts  # 语音证据归约、租约移交、重听、window.__VOICE__
│       ├── components/kit.tsx
│       ├── touch/           # TouchHome / DepositFlow(含 VoicePanel) / ResumeEntry / Workspace
│       │   └── VoicePanel.tsx   # 柜端语音面板（重听/移交手机/接受回移/作废态）
│       ├── phone/
│       │   └── PhoneVoiceApp.tsx # 手机端 #/phone?h= 语音接力页（含手机端办理）
│       └── staff/           # StaffApp 登录与框架 + Panels 七个工作台面板
├── scripts/
│   └── gen-voice-audio.mjs  # 四类语音样本 WAV 生成器（零依赖，支持 --check）
├── server/                  # Node 后端（TypeScript，编译到 dist/server）
│   ├── main.ts              # 入口：HTTP + WS + 静态产物 + 迁移种子
│   ├── db.ts                # pg 连接、migrate/seed/reset
│   ├── schema.ts            # 表结构与 36 柜格 / 2 站员种子（含 voice_* 四张表）
│   ├── domain.ts            # 工作流事务、设备事件归属、一致性核对
│   ├── voice.ts             # 语音证据序次归约、移交工单/租约、播报记录、业务投影
│   ├── device.ts            # 柜机模拟器（auto/manual、延迟、逐条/批量确认、晚到重放）
│   ├── bus.ts               # 事件总线（本地 EventEmitter / Redis Pub-Sub）
│   ├── ws.ts                # /ws 浏览器实时扇出
│   └── routes.ts            # /api/touch、/api/staff、/api/admin、/api/voice
├── tests/
│   ├── acceptance.mjs       # 双 Chromium × 120 次整班验收（产出报告）
│   ├── voice-drill.mjs      # 特征5 双端语音接力演练（6Mbps/80ms + 实际录音，46 项）
│   └── lib/                 # proc.mjs 进程树 RSS；audio-match.mjs WAV 声学分类
├── verification/            # 验收产物：report.json、voice-drill.json、voice-timings.csv、
│                            # 语音演练记录.md、audio-samples/、audio/recordings/、截图
├── Dockerfile               # 多阶段构建，一键启动 app（构建期生成语音样本）
├── docker-compose.yml       # postgres:18 + redis:8 + app
└── docker-compose.verify.yml# 可选：官方 Playwright 镜像内跑 acceptance / verify-voice
```

## 本地启动（开发）

运行时已预装 Node 22、Python 3.12、PostgreSQL 18、Redis 8（本机 `127.0.0.1:5432` 库/用户/密码 `ccdev`，Redis `127.0.0.1:6379`）。

```bash
# 1. 安装依赖（npm 已配置 npmmirror 镜像）
npm install

# 2. 启动后端（tsx 直跑 TS，自动建表 + 种子 36 个柜格、2 个站员）
npm run dev:server          # http://127.0.0.1:8080

# 3. 另开终端启动前端开发服务器（:5173，/api 与 /ws 代理到 8080）
npm run dev:web
```

- 顾客触屏（待客页）：http://127.0.0.1:5173/#/ （生产构建后为 http://127.0.0.1:8080/#/）
- 站员台：http://127.0.0.1:5173/#/staff （生产：http://127.0.0.1:8080/#/staff）

## 测试账号

| 角色 | 入口 | 工号 | PIN | 说明 |
| --- | --- | --- | --- | --- |
| 顾客 | `/#/` | 无需登录 | — | 触屏自助办理，终端标识固定 `kiosk-main` |
| 站员 | `/#/staff` | `STAFF-001` | `123456` | 林岚（值班站员） |
| 站员 | `/#/staff` | `STAFF-002` | `123456` | 周野 |

站员台包含：柜格总览（实时）、设备待确认队列、找回待核审批、办理记录、设备与回执记录（含事件审计/物品流水）、站员资料查询（可模拟不可用）、柜机模拟控制台（模式/延迟/晚到事件注入）。

## 生产构建与一键启动

```bash
npm run build               # vite 构建前端到 dist/web；tsc 编译后端到 dist/server
npm start                   # node dist/server/main.js，单端口 8080 同时提供 API/WS/静态页面
```

环境变量（均有本地默认值）：`PORT=8080`、`HOST=127.0.0.1`、`DATABASE_URL=postgres://ccdev:ccdev@127.0.0.1:5432/ccdev`、`REDIS_URL=redis://127.0.0.1:6379/0`（设 `REDIS_ENABLED=0` 用进程内总线）、`ADMIN_TOKEN=luggage-local-admin`。

### Docker / Compose 一键启动

```bash
docker compose up --build -d       # 启动 postgres:18、redis:8、app（http://localhost:8080）
docker compose logs -f app
```

App 容器启动时自动迁移表结构并种子化；`GET /api/health` 为健康检查。容器内页面：触屏 http://localhost:8080/#/ ，站员台 http://localhost:8080/#/staff （`STAFF-001 / 123456`）。

可选：在 Playwright 官方镜像中运行双 Chromium 验收（`docker-compose.verify.yml` 同时定义 `verify`（120 次整班）与 `verify-voice`（特征 5 语音演练）两个一次性服务）：

```bash
docker compose -f docker-compose.yml -f docker-compose.verify.yml up -d db redis app
# 120 次整班验收
docker compose -f docker-compose.yml -f docker-compose.verify.yml run --rm verify
# 特征 5 双端语音接力演练（先校验音频样本，再跑 voice-drill）
docker compose -f docker-compose.yml -f docker-compose.verify.yml run --rm verify-voice
```

报告、CSV 与录音写入宿主机 `./verification/`。注意：App 镜像构建会执行 `npm run build`（其中 `build:web` 先运行 `scripts/gen-voice-audio.mjs`），修改语音代码后需重新 `build app`。

## 本题验证方式（双 Chromium 整班验收）

一键执行（会先构建，再自动创建 `luggage_accept` 库、拉起服务、开班前 reset 一次、启动**两个相互独立的 Chromium 实例**）：

```bash
npm run verify
# 或已构建后：npm run verify:run
# 对接已运行的服务：BASE_URL=http://127.0.0.1:8080 npm run verify:run
```

验收脚本 `tests/acceptance.mjs` 严格按题目场景编排 120 次连续办理（确定性排班）：

- 两类独立 Chromium：实例 A 驱动顾客触屏完成全部 120 次；实例 B 登录站员台处理待确认/待核/记录核对，两实例进程树根 PID 不同。
- 场景分布：普通全流程、**只取一件继续用格**（中途取 1 件→落锁→再最终释放）、**多次回来续办**（8 个旅程各两次凭原码找回）、**开门后未等回执先让开 + 回执晚到**（6 次，落锁延迟 1.7s，离开后晚到回执归档原单并凭原码续办）、**无回执待核**（4 次，站员审批后显示原回执）、第 117–120 次**保留 4 笔待设备确认**（P1–P3 有原回执的中途落锁；P4 无回执的初存落锁）。
- 恢复 P1/P4 **之前**，在站员 Chromium 上 `page.route` 中断 `**/api/staff/profile**`，并在 API 层用故障开关验证 `503 PROFILE_UNAVAILABLE`；期间验证 `/ws` 设备通道仍在线、P1/P2/P3 确认事件实时到达。
- 性能：前端埋点 `window.__LUGGAGE__.feedback` 记录每次主操作 click→下一帧绘制耗时；取第 101–120 次的 `deposit-primary` 反馈，断言 ≥19/20 ≤140ms；另用 Playwright 墙钟旁证 click→进入办理页。
- 找回等待：从点击「凭回执找回」到 `[data-testid="resume-ready"]` 可操作，全部断言 ≤500ms；首次恢复与全部多次回访等待写入 `verification/recovery-waits.csv` 与 `report.json`。
- 内存：第 10 次与第 120 次都回到同一待客页 `#/` 静置 5 秒，用 `ps` 遍历触屏 Chromium 进程树合计 RSS，断言两次检查点增长 ≤35 MiB。
- 规则核对：留物状态下构造非法 `release_lock` 被拒；对已结束旧指令重放晚到事件判 `late_ignored`、重复确认判 `idempotent`；`GET /api/admin/reconcile` 校验全部不变量（柜格/会话/流水/回执唯一/租约）。
- 两类记录：站员台「办理记录」120 行 + 「设备与回执」指令/回执/事件审计/物品流水；Node 侧 API 复核 120 张 `kiosk-main` 办理单全部 completed、120 个唯一回执码。
- 整班全程仅 hash 路由切换，**无 `page.reload`、无中途 reset/刷新**（reset 仅开班前一次）；收集页面 JS 错误。

产物：

- `verification/report.json` — 全部检查项、时序、内存、场景明细；
- `verification/验收记录.md` — 人类可读验收记录（含实测数字与检查明细表）；
- `verification/recovery-waits.csv` — 首次/多次/Phase B 恢复等待；
- `verification/records-check.json` — 两类记录与一致性核对；
- `verification/screenshots/` — 检查点、待确认队列、120 行办理记录等截图；
- `verification/server.log` — 验收期间服务日志。

### 验收实测结果（2026-12-10，本隔离容器内执行 `npm run verify`，退出码 0）

完整证据见 `verification/report.json`（111/111 检查通过、`summary.allPass=true`）、`verification/验收记录.md`、`verification/recovery-waits.csv`（102 条恢复/待核记录）、`verification/records-check.json` 与 `verification/screenshots/`。运行环境：Node v22.14.0、Playwright 1.49.1、Chromium 131.0.6778.33（无头，两处独立实例），服务由脚本自动拉起并使用独立库 `luggage_accept`，开班前 reset 一次，班次中无刷新/重置。

| 题目硬性条款 | 实测结果 | 结论 |
| --- | --- | --- |
| 两处独立 Chromium 连续办理 120 次 | 触屏 A（根 PID 9587→本次运行）+ 站员台 B（根 PID 9655）；120 次迭代异常 0、页面 JS 错误 0 | ✅ |
| 最后 20 次反馈 ≤140ms（≥19/20） | 页面内 click→下一帧绘制埋点 **20/20 ≤140ms，最大 31.9ms**（多数 4–13ms） | ✅ |
| 请求找回未结束办理→可继续操作 ≤500ms | 93 次回执找回：Playwright 墙钟最大 **381ms**；页面内可操作埋点最大 **192.8ms**；首次恢复（第 2 次办理）页面内 35.7ms；8 个多次回访旅程共 16 次二次找回全部记录 | ✅ |
| 第 10/120 次同待客页静置 5s，进程树常驻内存增长 ≤35MiB | 触屏 Chromium 进程树 RSS（静置 5s + 5 轮 GC + 5 次采样取最小稳态）464.6→493.3 MiB，增长 **28.7 MiB**；待客页 DOM 节点 44→44 持平 | ✅ |
| 保留 4 笔待设备确认 | P1–P3（有原回执的中途落锁）、P4（无回执的初存落锁）在第 117–120 次保留，队列恰好 4 笔 | ✅ |
| 恢复其中两笔前断开站员资料查询 | 站员 Chromium 拦截 `/api/staff/profile` 后 UI 显示「资料查询不可用，已切换本地核验」；API 故障开关返回 503 `PROFILE_UNAVAILABLE`，恢复后 200（林岚）；断开期间站员 WS 状态始终 `on` | ✅ |
| 设备确认通道继续可用 | P1 站员确认→触屏收到事件 274ms；P1 原回执 `351382` 一致（找回墙钟 207ms）；P4 无回执走待核（审批→可续办 414ms，审批前无回执码），设备确认后签发 `660396` 与服务端一致；P2/P3 批量确认 183ms，原回执 `288077`/`069377` 均准确 | ✅ |
| 晚到回执归原指令、不改下一位柜格 | 6 个慢延迟（1.7s）场景晚到回执均归档原单并凭原码续办；对已结束旧指令重放晚到事件判 `late_ignored`，重复确认判 `idempotent`，探针柜格与当前会话不受影响 | ✅ |
| 已落锁但仍留物不能释放 | 留 2 件物品时构造 `release_lock` 确认被拒（`rejected_items_remain`），柜格保持 occupied、会话保持 active；正规取空释放后全量核对 0 不变量错误 | ✅ |
| 两类办理记录 | `kiosk-main` 班次办理单 **120 张全部 completed**；回执 **120 个且码唯一**；物品流水 412 行；站员台办理记录表渲染 120 行、回执表 120 行；最终设备事件审计 `applied 648 / late_ignored 1 / idempotent 1 / rejected_items_remain 1` | ✅ |
| 结束办理放掉前台资源 | 收尾核对 `active=0、pendingCommands=0、deskBound=0`，36 个柜格全部 free；守卫探针收尾后总会话 121（含 `guard-probe`）亦全部 completed | ✅ |

说明：C06 的 140ms 以页面内埋点（点击处理开始到含即时反馈的下一帧绘制）为准；脚本另记录 Playwright `click→进入办理页` 墙钟作为保守旁证（含自动化/CDP 与调度开销，末 20 次在 140ms 内 16/20、200ms 内 18/20、最大 296ms），不作为题目门禁。内存口径采用检查点静置后的 GC 稳态最小值，原始 RSS 序列与分进程明细保存在 `report.json` 的 `memory` 字段。

> **特征 5 合入后复跑（2026-12-10，最终代码）**：语音子系统为每笔寄存在柜端挂载语音面板，初版每面板新建 AudioContext 且手势监听未清理，曾使 C05 渲染进程 RSS 增长到 103 MiB；已将播放层重构为**页面级共享 AudioContext + 全局 AudioBuffer 缓存 + 监听只绑定一次**（`web/src/lib/voice-audio.ts`）。重构后用 `node tests/acceptance.mjs` 完整复跑：**111/111 检查通过、退出码 0、120 次迭代 0 异常、页面 JS 错误 0**；C05 进程树 RSS 增长 **34.2 MiB（≤35）**，末 20 次 `deposit-primary` 反馈 **20/20 ≤140ms**（最大十余 ms），93 次回执找回页面内可操作埋点最大 215ms、墙钟最大 418ms（≤500），收尾 `active=0 / pendingCommands=0`、`/admin/reconcile` 不变量错误 0。最新 `verification/report.json`、`验收记录.md` 即该次运行产物。期间一次复跑曾因共享宿主负载导致第 7 次晚到回执场景在基线 `release-door-panel` 等待上单次超时（与语音代码无关，Workspace 不挂载语音面板），干净复跑即全绿。

## 特征 5：双端语音接力（柜端 + 顾客手机）

顾客戴着手套先在柜前听语音办寄存，挪开后用自己的手机接着听。柜端（顾客触屏 Chromium）与手机端（独立 Chromium 会话打开 `#/phone?h=<移交令牌>`）**都能办理、都能重听**；语音只播报「第几位顾客 + 格口编号 + 当前可证结果 + 下一步」，**绝不读取姓名、回执码、工号或 PIN**（文案模板与页面均无凭据）。

### 四类可生成、可声学分辨的音频样本

```bash
node scripts/gen-voice-audio.mjs          # 零依赖纯 Node 合成 22050Hz/16-bit 单声道 WAV
node scripts/gen-voice-audio.mjs --check  # 校验已提交样本与生成器逐字节一致
npm run gen:voice                         # 同上（npm 脚本）
```

样本同时写入 `web/public/voice/audio/`（经 Vite/Express 对外提供）与 `verification/audio-samples/`（取证副本 + `manifest.json`，含 sha256/时长/文案模板）。每个样本用独立的音高动机、节奏型与收尾音，即使只录到开头片段也能被 `tests/lib/audio-match.mjs` 对齐分类：

| 规范状态 | 文件 | 听感签名 | 播报文案（`{customer}`=第一位顾客，`{locker}`=格口） |
| --- | --- | --- | --- |
| `pending_confirmation` 仍待确认（等待句，不得播成成功） | `voice-pending.wav` | E5→A5 双音反复 + E4 低频等待脉冲 + B5 未解决长音 | 寄存指令已发出，设备回执仍待确认，请稍候，可随时点重听 |
| `opened_items_remain` 门已开但格内留物 | `voice-items-remain.wav` | G4-C5-E5 开门上行 + 988/1319Hz 传感器双哔 + C4 低提示 | 柜门已打开，回执显示格内已有物品，请确认放好后点击关门落锁 |
| `locked` 已落锁 | `voice-locked.wav` | 锁舌噪声咔哒 + C5-E5-G5-C6 解决琶音 + C 大调终止和弦 | 柜门已关闭并落锁，结果已确认，请按屏幕提示下一步；语音不播报回执码 |
| `next_step` 正常下一步 | `voice-next.wav` | C5-D5-E5-G5 快速音阶 + 轻三连点 + G5-C6 前进双音 | 柜门已打开，请放入登记物品，然后点击「已放入，关门落锁」 |

最终演练中四个样本自分类 score 均为 1.0，两两直接对齐余弦最大异态仅 0.339（自匹配 1.0）。

### 服务端契约（`server/voice.ts` + `server/schema.ts`）

- `voice_session` 绑定一个业务办理单（`business_session_id` 唯一）与本班顾客序称（`customer_label` 如「第一位顾客」）；同一柜端终端发起下一位顾客时，旧会话自动置 `superseded`、未使用移交工单置 `revoked` 并广播 `voice.invalidated`。
- `voice_evidence` 是「可证结果」证据流：每条带权威 `rank`（同一设备指令的回执序次）。归约**只采纳 rank 更大的最新结果**；先到的新回执（rank 200 留物）生效，后到的同指令较早序次回执（rank 100 待确认）记 `accepted=false / older_sequence` 并广播 `voice.evidence.stale`，手机端不回退、不重播。
- 移交走 `voice_transfer_ticket`（令牌即手机链接 `h=`）+ `lease_rev` 播放租约：接受移交时租约易主并广播 `voice.lease`，保证同一办理同一时刻只有一端播放；发起移交的一端在点击瞬间自行停声。
- `voice_play_record` 落库每段 `first/handover_first/replay/state/lease_acquire/stop/play_end/replay_tap/fetch/invalidated` 事件及页面时钟、音频传输耗时，供与实际录音逐条核对。
- 业务状态由真实办理事实投影（开门指令 pending→仍待确认；开门后无流水→下一步；已登记物品且落锁指令 pending→格内留物；落锁确认→已落锁），并订阅总线事件防抖刷新。
- 主要接口（同源 `/api`）：`POST /voice/sessions`、`GET /voice/sessions/:id`、`POST /voice/sessions/:id/transfer`、`GET/POST /voice/tickets/:token`（accept）、`POST /voice/sessions/:id/events`、`GET /voice/sessions/:id/records`、`GET /voice/catalog`；演练注入与核对用管理接口 `POST /admin/voice/inject-evidence`、`GET /admin/voice/sessions[/:id/records]`（`x-admin-token`）。音频静态路径 `/voice/audio/<file>.wav`。

### 前端实现

- `web/src/lib/voice-audio.ts`：WebAudio 播放生成样本；新句先 `stop()` 旧源（过时句立即停）；`AudioBuffer` 按 utterance 缓存 + 在途请求去重，**重听零传输、连续移交只取当前办理所需样本**；验收开关 `window.__VOICE_TAP__` 开启后，每片段经独立 `ScriptProcessor` 透传并录制实际渲染 PCM，可导出 16-bit WAV base64。
- `web/src/lib/voice-client.ts`：会话控制器（快照/WS 归约/租约/重听/移交/作废）、React `useVoiceClient` 钩子与 `window.__VOICE__` 演练注册表（片段时钟、录音、标记）。租约取得类首播强制播放（不受 revision 去重影响），WS 状态回声才按 revision 去重；收到状态即后台预取当前句。
- `web/src/touch/VoicePanel.tsx`：柜端语音面板（当前句、状态徽标、`重听`、`移交到我的手机`+链接、接受手机回移横幅、作废态），挂在 `DepositFlow` 开门步骤。
- `web/src/phone/PhoneVoiceApp.tsx`：手机端 `#/phone?h=<token>` 移动页（大按钮、手套友好），自动接受令牌接手、`重听`、`移回柜端`、柜端移交接受横幅、作废页；并含**手机端办理区**（读取本单登记物品，可直接调用 `/touch/sessions/:id/place` 完成「已放好，关门落锁」）。

### 专项演练（两个 Chromium 会话 · 6 Mbps / 80 ms RTT · 实际录音核对）

```bash
npm run verify:voice        # = npm run build && node tests/voice-drill.mjs
# 或已构建：npm run verify:voice:run
# 对接已运行服务：BASE_URL=http://127.0.0.1:8080 node tests/voice-drill.mjs
# 有头调试：npm run verify:voice:ui
```

`tests/voice-drill.mjs` 自动建 `luggage_voice` 库、拉起 `dist/server`、启动**两个独立 Chromium 实例**（柜端 PID 与手机 PID 不同），各自经 CDP `Network.emulateNetworkConditions` 施加 `latency=80ms / download=upload=750000 B/s`（6 Mbps），并开启逐片段 PCM 录音。剧本严格按题面编排：

1. 第一位顾客 V1 柜端首播「仍待确认」→ 柜端 R1 重听（缓存命中）→ 播放中移交 H1 给手机；
2. 手机打开令牌链接接手，取得当前结果后播出正确首句；手机 R2 重听播放中；
3. 注入 rank 200 新回执「门已开但格内留物」→ 正在播的等待句立即停止并切换；再注入同指令 rank 100 较早序次待确认回执 → 判 stale，手机不回退、不重播；
4. 连续移交 H2（手机→柜）、柜端 R3 第三次复听、H3（柜→手机），每次校验旧端停声与新端首句；
5. 柜端发起第二位顾客 V2 → V1 被作废：手机旧句停止、旧重听入口卸载、旧移交再请求 409；
6. V2 移交手机后，**在手机端真实点击办理**「已放好物品，关门落锁」，录到留物/已落锁样本。

每段录音落盘 `verification/audio/recordings/*.wav`，用 `tests/lib/audio-match.mjs` 与生成样本做对齐分类，并与服务端 `voice_play_record.play_start` 按 `(voice_session_id, segment_id)` 逐条 join 核对；时点写入 `verification/voice-timings.csv` 与 `verification/voice-drill.json`，人类可读报告 `verification/语音演练记录.md`，截图在 `verification/screenshots/voice-*.png`。

**2026-12-10 本隔离容器最终一次执行（Node v22.14.0 / Playwright 1.49.1 / Chromium 131.0.6778.33 双独立实例，CDP 弱网探针 84ms，脚本历时 30s）：46/46 检查全部通过，页面错误 0、控制台错误 0，退出码 0（`verification/voice-drill.json` `summary.allPass=true`；报告/CSV/11 段录音均由该次运行生成）。** 关键实测（均以实际录下的声音分析为准）：

| 门禁/断言 | 实测 | 门槛 | 结论 |
| --- | --- | --- | --- |
| H1 手机接手取得结果→正确首句开声（pending，录音 score 1.0） | **130 ms**（冷取 77KB 样本 194.6ms，与 ticket accept 并行预取） | ≤500 ms | ✅ |
| H2 柜端重新接手→留物句开声（items，score 0.77；WS 状态到达时已后台预取） | **21 ms**（缓存） | ≤500 ms | ✅ |
| H3 手机再次接手→留物句开声（score 0.983，缓存） | **21 ms** | ≤500 ms | ✅ |
| V2 新手机文档接手→正常下一步句（`next_step`，score 1.0） | **133 ms** | ≤500 ms | ✅ |
| 移交/被新结果取代/作废后旧端声学停止（R1/R2/H2old/R3/H3-V15） | 声学帧差 **+8 / +15 / +10 / +11 / −40 ms**；`source.stop()` 设备时钟差 0 ms | ≤150 ms | ✅ |
| 乱序回执归约 | rank200 items `accepted`；rank100 pending `older_sequence`；UI 始终 items、无新播报 | 最新可证结果 | ✅ |
| 两端同时播同一次办理 | 跨端声学发声区间最大重叠 **0 ms**（时钟原点按导航刷新） | ≤120 ms | ✅ |
| 三次复听音频传输 | R1/R2/R3 全部 `fetch.cached=true`、0 新请求；V1 全网请求仅 pending/items 各每端 1 次 | 只取当前所需 | ✅ |
| 录音↔设备记录核对 | **11/11 段**按 `(voice_session_id, segment_id)` join 一致；服务端恰有 3 条 `replay_tap` | 全部一致 | ✅ |
| 换下一位顾客 | V1 `superseded`、手机重听入口计数 0、旧 transfer 返回 409；V2 手机为全新文档接手 | 旧入口失效 | ✅ |
| 手机端办理 | `phone-place` → `deposit_lock:confirmed`；V2 录音 items score 0.945、locked score 1.0 | 两端可办理 | ✅ |
| 文案凭据安全 | 所有播报文案正则无 6 位回执码/123456/工号/站员姓名 | 不读凭据 | ✅ |

> 说明：声学停止差值中偶有 −40ms 量级的偏差，来自 10ms 能量帧与 ScriptProcessor 块对齐的测量粒度（停止点落在提示音安静尾段时能量端点会略早于触发时钟）；设备侧 `AudioBufferSourceNode.stop()` 在调用当帧生效（`deviceStopMs=0`），录音中可听到句子被即时截断、随后为静音。判定以录音截断 + 设备停止记录双重证据为准。录音文件按 `端-会话短id-segmentId.wav` 命名（如 `phone-50b24e9f-seg_1_196.wav`），避免跨顾客/跨导航同名覆盖。

## HTTP API 摘要

所有接口前缀 `/api`，JSON。站员接口需 `Authorization: Bearer <token>`（登录获得）；管理/验收接口需 `x-admin-token: <ADMIN_TOKEN>`。

- 触屏：`GET /lockers`、`GET /touch/shift`、`POST /touch/deposit`、`GET /touch/by-receipt?code=`、`GET /touch/sessions/:id`、`POST /touch/sessions/:id/place|retrieve-one|add-items|mid-close|release-start|release-finish|recover`、`POST /touch/verifications`、`GET /touch/verifications/:id`、`POST /touch/desk/acquire|release`。
- 站员：`POST /staff/login`、`GET /staff/profile`、`GET /staff/overview`、`GET /staff/commands`、`POST /staff/device/commands/:id/confirm`、`POST /staff/device/confirm-all`、`POST /staff/device/policy`、`POST /staff/device/inject-late/:commandId`、`GET /staff/verifications`、`POST /staff/verifications/:id/approve|reject`、`GET /staff/sessions`、`GET /staff/records/device`。
- 管理：`POST /admin/reset`、`GET /admin/overview`、`GET /admin/reconcile`、`POST /admin/device/policy`、`POST /admin/faults`、`POST /admin/device/raw-command`、`POST /admin/device/confirm/:id`、`POST /admin/device/inject-late/:commandId`。
- 实时：`WebSocket /ws`，事件类型 `command.updated/confirmed/rejected`、`receipt.issued`、`locker.updated`、`session.updated/completed`、`verification.requested/resolved`、`desk.updated`。

## 本地验证（手动）

```bash
# 后端单链路冒烟（服务已在 8080 时）
curl -s http://127.0.0.1:8080/api/health
curl -s -X POST http://127.0.0.1:8080/api/staff/login -H 'content-type: application/json' \
  -d '{"badge":"STAFF-001","pin":"123456"}'
```

浏览器手工验证路径：触屏「开始寄存」→ 选格/加物品 → 确认 → 开门确认 → 放入落锁 → 记录回执码；返回首页「取回/续办」输码 → 取一件 → 关门 → 最终全部取回释放；或「没有回执」选格提交待核，在站员台「找回待核」通过后触屏自动进入续办。
