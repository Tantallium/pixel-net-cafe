import { afterEach, expect } from 'vitest';
import type { HTTPMethods } from 'fastify';
import type { Task, SystemSnapshot } from '@pixel-net-cafe/shared';
import { SystemSnapshotSchema } from '@pixel-net-cafe/protocol';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { loadConfig, type Config } from '@pixel-net-cafe/config';
import { createServer } from '../src/app.js';
import type { WorkerContext, WorkerRunner } from '../src/adapters/codex/index.js';
import type { QuotaProvider } from '../src/quotas/index.js';

export class TestWorkerRunner implements WorkerRunner {
  readonly starts: WorkerContext[] = [];
  readonly steers: string[] = [];
  readonly interrupts: string[] = [];
  readonly controls = new Map<string, { complete(): void; fail(error: Error): void }>();
  start(context: WorkerContext) {
    this.starts.push(context);
    const done = new Promise<void>((complete, fail) => this.controls.set(context.task.id, { complete, fail }));
    return { done, steer: (s: string) => { this.steers.push(s); },
      interrupt: () => { this.interrupts.push(context.task.id); this.controls.get(context.task.id)!.complete(); } };
  }
}
export async function setup(opts: {
  dbPath?: string; token?: string; production?: boolean; config?: Partial<Config>; worker?: WorkerRunner; quotaProvider?: QuotaProvider;
} = {}) {
  const defaultWorkspace = resolve('test-results', 'empty-workspace');
  mkdirSync(defaultWorkspace, { recursive: true });
  const config = { ...loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_MODE: 'disabled' }), defaultWorkspace, dbPath: opts.dbPath ?? ':memory:', token: opts.token,
    quotaMode: 'disabled' as const, codexEntry: resolve(defaultWorkspace,'missing-codex'),
    geminiEntry: resolve(defaultWorkspace,'missing-gemini'), ...opts.config };
  const runner = new TestWorkerRunner();
  const server = await createServer({ config, runner: opts.worker ?? (opts.production ? undefined : runner), quotaProvider: opts.quotaProvider });
  const { app } = server;
  const host = '127.0.0.1:' + config.port;
  let closed = false;
  async function close() { if (!closed) { closed = true; await app.close(); } }
  cleanup.push(close);
  const call = (method: HTTPMethods, url: string, payload?: object, headers: Record<string,string> = {}) =>
    app.inject({ method, url: '/api' + url, payload, headers: { host, ...headers } });
  async function ok<T>(method: HTTPMethods, url: string, payload?: object): Promise<T> {
    const res = await call(method, url, payload, opts.token ? { authorization: 'Bearer ' + opts.token } : {});
    expect(res.statusCode, res.body).toBe(200);
    return res.json<T>();
  }
  const create = (title: string, extra = {}) => ok<Task>('POST', '/tasks', { title, description: title, ...extra });
  const snapshot = async () => SystemSnapshotSchema.parse(await ok<SystemSnapshot>('GET', '/snapshot'));
  const concurrency = (maxConcurrency: number) => ok('PUT', '/settings/runtime', { maxConcurrency });
  return { ...server, runner, call, ok, create, snapshot, concurrency, close, host };
}
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
