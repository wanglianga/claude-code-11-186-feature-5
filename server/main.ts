import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { pool, migrate, seed, DATABASE_URL } from './db';
import { createBroker } from './bus';
import { WSHub } from './ws';
import { CabinetSimulator } from './device';
import { VoiceManager } from './voice';
import { createApiRouter, type FaultState } from './routes';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'luggage-local-admin';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const REDIS_ENABLED = process.env.REDIS_ENABLED !== '0';

function resolveWebDir(): string | null {
  const candidates = [
    process.env.WEB_DIR,
    path.resolve(__dirname, '../web'),          // 编译后 dist/server -> dist/web
    path.resolve(__dirname, '../../dist/web'),   // tsx 直跑 server -> dist/web
    path.resolve(__dirname, 'dist/web'),
  ].filter(Boolean) as string[];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return null;
}

async function main() {
  console.log(`[boot] DATABASE_URL=${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}`);
  await migrate();
  await seed();

  const broker = createBroker(REDIS_ENABLED ? REDIS_URL : undefined);
  console.log(`[boot] event broker: ${broker.kind}${broker.kind === 'redis' ? ` (${REDIS_URL})` : ' (in-process)'}`);

  const sim = new CabinetSimulator(pool, broker);
  const faults: FaultState = { profileQueryDown: false };
  const hub = new WSHub(broker);
  const voice = new VoiceManager(pool, broker);
  voice.start();

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', createApiRouter({ broker, hub, sim, voice, faults, adminToken: ADMIN_TOKEN }));

  const server = http.createServer(app);
  hub.attach(server);

  const webDir = resolveWebDir();
  if (webDir) {
    console.log(`[boot] serving web assets from ${webDir}`);
    app.use(express.static(webDir, { maxAge: '1h', index: 'index.html' }));
    app.get(/^\/(?!api|ws).*/, (_req, res) => {
      res.sendFile(path.join(webDir, 'index.html'));
    });
  } else {
    console.warn('[boot] 未找到前端构建产物 dist/web；请先运行 npm run build:web（开发可用 vite dev :5173）');
    app.get('/', (_req, res) => res.status(200).send('luggage-station API is running; web build missing. Run `npm run build`.'));
  }

  server.listen(PORT, HOST, () => {
    console.log(`[boot] 寄存站服务已启动: http://${HOST}:${PORT}  (触屏 /#/  站员台 /#/staff)`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[boot] received ${signal}, shutting down...`);
    sim.clearTimers();
    voice.close();
    server.close();
    await broker.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[boot] fatal', err);
  process.exit(1);
});
