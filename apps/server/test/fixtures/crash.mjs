import { fileURLToPath } from 'node:url';
import { loadConfig } from '@pixel-net-cafe/config';
import { createServer } from '../../src/app.ts';

// Leave the DB exactly as a process exit would, without running Fastify's onClose hook.
const config = { ...loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_MODE: 'disabled' }), quotaMode: 'disabled', defaultWorkspace: fileURLToPath(new URL('.', import.meta.url)), dbPath: process.argv[2] };
const { app, events } = await createServer({
  config,
  runner: { start(ctx) {
    ctx.event('message', 'before exit', { raw: true });
    return { done: new Promise(() => {}), interrupt() {}, steer() {} };
  } },
});
async function request(method, url, payload) {
  const res = await app.inject({ method, url, payload, headers: { host: `127.0.0.1:${config.port}` } });
  if (res.statusCode !== 200) throw new Error(res.body);
  return res.json();
}
await request('PUT', '/api/settings/runtime', { maxConcurrency: 1, defaultWorkerModel: 'persisted' });
await request('POST', '/api/commander/goal', { goal: 'restart' });
const running = await request('POST', '/api/tasks', { title: 'live', description: 'live' });
const queued = await request('POST', '/api/tasks', { title: 'next', description: 'next' });
await request('POST', '/api/external-runs/start', { title: 'external without a seat' });
process.send({ running, queued, lastSequence: events.latest() }, () => process.exit(0));
