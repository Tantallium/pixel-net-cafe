import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../packages/config/src/index.js';
import { fileURLToPath } from 'node:url';
import { setup } from './helpers.js';
import { agents, eq, openDatabase } from '@pixel-net-cafe/database';
import { AgentManager } from '../src/agents/index.js';
import { commanderId, EventEngine } from '../src/events/index.js';

it('resolves defaults from the repository independently of the workspace cwd', () => {
  const c = loadConfig({});
  expect(c).toMatchObject({ host: '127.0.0.1', port: 4320, token: undefined });
  expect(c).toMatchObject({ defaultCommanderModel: 'Gemini 4 Neon', defaultCommanderReasoningEffort: null });
  expect(isAbsolute(c.defaultWorkspace)).toBe(true);
  expect(c.dataDir).toBe(join(c.defaultWorkspace, 'data'));
  expect(c.dbPath).toBe(join(c.dataDir, 'pixel-net-cafe.db'));
  expect(c.allowedOrigins).toContain('http://localhost:5173');
});

it('inherits the current desktop by default and selects a configured launcher on Windows', () => {
  expect(loadConfig({})).toMatchObject({ windowsDesktop: null, desktopLauncher: undefined });
  const launcher = 'Start-OnDesktop.ps1';
  expect(loadConfig({ PIXEL_NET_CAFE_DESKTOP_LAUNCHER: launcher })).toMatchObject({
    desktopLauncher: launcher, windowsDesktop: process.platform === 'win32' ? 'WinSta0\\Default' : null,
  });
  expect(loadConfig({ PIXEL_NET_CAFE_DESKTOP_LAUNCHER: launcher, PIXEL_NET_CAFE_WINDOWS_DESKTOP: 'inherit' }).windowsDesktop).toBeNull();
  expect(loadConfig({ PIXEL_NET_CAFE_DESKTOP_LAUNCHER: launcher, PIXEL_NET_CAFE_WINDOWS_DESKTOP: 'CustomDesktop' }).windowsDesktop).toBe('CustomDesktop');
});

it('applies typed overrides and rejects a public bind, invalid port, and malformed origins', () => {
  const c = loadConfig({ PIXEL_NET_CAFE_DATA_DIR: 'storage', PIXEL_NET_CAFE_DB_PATH: 'other.db',
    PIXEL_NET_CAFE_PORT: '4500', PIXEL_NET_CAFE_ALLOWED_ORIGINS: 'http://localhost:9010',
    PIXEL_NET_CAFE_COMMANDER_MODEL: ' Gemini override ', PIXEL_NET_CAFE_COMMANDER_REASONING_EFFORT: 'medium' });
  expect(c.dbPath).toBe(join(c.dataDir, 'other.db'));
  expect(c.port).toBe(4500);
  expect(c.allowedOrigins).toEqual(['http://localhost:9010']);
  expect(c).toMatchObject({ defaultCommanderModel: 'Gemini override', defaultCommanderReasoningEffort: 'medium' });
  for (const env of [{ PIXEL_NET_CAFE_HOST: '0.0.0.0' }, { PIXEL_NET_CAFE_PORT: '99999' },
    { PIXEL_NET_CAFE_ALLOWED_ORIGINS: 'broken' }]) expect(() => loadConfig(env)).toThrow();
});

it.each([
  [null, null, 'Configured Commander', 'low'],
  [null, 'medium', 'Configured Commander', 'medium'],
  ['Saved Commander', null, 'Saved Commander', 'low'],
  ['Saved Commander', 'medium', 'Saved Commander', 'medium'],
])('initializes the commander and backfills missing request fields (%s, %s)', (model, effort, expectedModel, expectedEffort) => {
  const db = openDatabase(':memory:');
  try {
    const manager = new AgentManager(db, new EventEngine(db));
    manager.initialize();
    expect(manager.get(commanderId).modelMetadata).toMatchObject({
      requestedModel: 'Gemini 4 Neon', requestedReasoningEffort: null, actualModel: null, actualReasoningEffort: null,
    });
    const oldMetadata = { requestedModel: model, requestedReasoningEffort: effort,
      actualModel: 'verified-gemini', actualReasoningEffort: 'high', verification: 'confirmed' as const, lastVerifiedAt: 123 };
    db.orm.update(agents).set({ modelMetadata: oldMetadata }).where(eq(agents.id, commanderId)).run();
    manager.initialize({ defaultCommanderModel: 'Configured Commander', defaultCommanderReasoningEffort: 'low' });
    expect(manager.get(commanderId).modelMetadata).toEqual({
      ...oldMetadata, requestedModel: expectedModel, requestedReasoningEffort: expectedEffort,
    });
  } finally { db.close(); }
});

it('defaults to automatic watching and validates both watcher intervals', () => {
  expect(loadConfig({})).toMatchObject({codexWatchMode:'auto',codexWatchPollMs:2000,codexWatchActiveWindowMs:300000});
  expect(loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_MODE:'disabled', PIXEL_NET_CAFE_CODEX_WATCH_POLL_MS:'500',
    PIXEL_NET_CAFE_CODEX_WATCH_ACTIVE_WINDOW_MS:'15000' })).toMatchObject({codexWatchMode:'disabled',codexWatchPollMs:500,codexWatchActiveWindowMs:15000});
  for (const env of [{PIXEL_NET_CAFE_CODEX_WATCH_MODE:'on'}, {PIXEL_NET_CAFE_CODEX_WATCH_POLL_MS:'99'},
    {PIXEL_NET_CAFE_CODEX_WATCH_ACTIVE_WINDOW_MS:'86400001'}]) expect(() => loadConfig(env)).toThrow();
});

it('defaults to subagent rooms and validates the configured auto-room policy', () => {
  expect(loadConfig({}).codexWatchAutoRoomPolicy).toBe('subagents');
  for (const policy of ['subagents', 'all'])
    expect(loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_AUTO_ROOM_POLICY: policy }).codexWatchAutoRoomPolicy).toBe(policy);
  for (const policy of ['', 'auto'])
    expect(() => loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_AUTO_ROOM_POLICY: policy })).toThrow();
});

it('validates the workspace before persisting any runtime settings', async () => {
  const s = await setup();
  const previous = s.manager.store.settings();
  for (const defaultWorkspace of ['  ', join(previous.defaultWorkspace, 'absent'), fileURLToPath(import.meta.url)]) {
    const res = await s.call('PUT', '/settings/runtime', { defaultWorkspace, maxConcurrency: 2 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(s.manager.store.settings()).toEqual(previous);
  }
  const directory = fileURLToPath(new URL('.', import.meta.url));
  await s.ok('PUT', '/settings/runtime', { defaultWorkspace: directory });
  expect(s.manager.store.settings().defaultWorkspace).toBe(realpathSync.native(directory));
});
