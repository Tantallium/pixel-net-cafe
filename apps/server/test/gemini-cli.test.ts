import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { runGemini } from '../src/adapters/gemini/cli.js';
import { fileURLToPath } from 'node:url';
import { AgentSchema } from '@pixel-net-cafe/protocol';
import { expect, it, vi } from 'vitest';
import { setup } from './helpers.js';
import { project } from './wave2-fixtures.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: vi.fn(actual.fork) };
});

it('measures only actual Gemini command receipts, excluding external task announcements', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({config:{geminiEntry}});
  const url = '/sessions/session-commander-gemini/usage';
  expect(await s.ok('GET',url)).toMatchObject({status:'unknown',requests:null});
  const job = await s.ok<{taskId:string}>('POST','/external-runs/start',{title:'external'});
  await s.ok('POST','/external-runs/'+job.taskId+'/finish',{status:'completed'});
  await s.ok('POST','/commander/command',{instruction:'usage'});
  expect(await s.ok('GET',url)).toEqual({status:'complete',requests:2,inputTokens:100,cachedInputTokens:75,
    uncachedInputTokens:25,outputTokens:15,reasoningOutputTokens:5,cacheHitRate:0.75});
});

it('persists a reported Gemini session, dispatches through the scheduler and reports missing runtime fields', async () => {
  const config = { ...project(), geminiEntry:fileURLToPath(new URL('./fixtures/gemini-cli.mjs',import.meta.url)) };
  const s = await setup({ config });
  const first = await s.ok<any>('POST','/commander/command',{instruction:'dispatch'});
  expect(fork).toHaveBeenCalledWith(expect.any(URL), [], expect.objectContaining({ silent: true, windowsHide: true, execArgv: [] }));
  expect(first.result.title).toBe('from commander');
  await expect.poll(() => s.manager.store.get(first.result.id).status).toBe('running');
  expect(first.workers[0].currentTaskId).toBe(first.result.id);
  const next = await s.ok<any>('POST','/commander/command',{instruction:'status'});
  expect(next.sessionId).toBe(first.sessionId);
  expect(s.manager.store.session('session-commander-gemini').externalSessionId).toBe(next.sessionId);
  const missing = await s.call('POST','/commander/command',{instruction:'missing'});
  expect(missing.statusCode).toBe(503);
  expect(missing.json().code).toBe('RUNTIME_UNAVAILABLE');
  expect(s.events.getSessionEvents('session-commander-gemini').items.some(e=>e.source==='gemini' && e.type==='error')).toBe(true);
});

it('persists and emits the complete running and idle commander on success and child process failure', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({ config: { geminiEntry } });
  const states: string[] = [];
  s.events.listeners.add(event => {
    if (event.agentId !== 'commander-gemini' || event.type !== 'status_change') return;
    const payload = event.payload as { agent?: unknown };
    if (!payload.agent) return;
    const agent = AgentSchema.parse(payload.agent);
    const persisted = s.manager.store.db.sqlite.prepare('select status from agents where id = ?').get(agent.id);
    expect(persisted).toMatchObject({ status: agent.status });
    states.push(agent.status);
  });
  const success = await s.call('POST', '/commander/command', { instruction: 'status' });
  expect(success.statusCode).toBe(200);
  const error = await s.call('POST', '/commander/command', { instruction: 'exit' });
  expect(error.statusCode).toBe(503);
  expect(states).toEqual(['running', 'idle', 'running', 'idle']);
  expect((await s.snapshot()).commander.agent.status).toBe('idle');
});

it('redacts the Gemini HTTP reply and tool result while executing the original arguments', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({ config: { geminiEntry } });
  await s.ok('POST','/external-runs/start',{title:'redaction',requestedModel:'sk-fixture-worker'});
  const call = vi.spyOn(s.rooms.scope().tools, 'call');
  const reply = await s.ok<{ response: string; result: { currentGoal: string } }>('POST', '/commander/command', { instruction: 'sensitive goal' });
  expect(call).toHaveBeenCalledWith('report_commander_goal', { goal: 'Bearer synthetic-gemini-marker' });
  expect(reply.result.currentGoal).toBe('Bearer [REDACTED]');
  expect(JSON.stringify(reply)).not.toMatch(/synthetic-gemini-marker|sk-fixture-worker/);
  expect(JSON.stringify((await s.snapshot()).commander.goal)).not.toContain('synthetic-gemini-marker');
  const [message] = s.events.getSessionEvents('session-commander-gemini', { types: ['message'] }).items;
  expect(message.payload).toMatchObject({ text: reply.response });
});

it('persists explicit Gemini response metadata and clears it when the next command omits it', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({ config: { geminiEntry, defaultCommanderModel: 'Configured Gemini', defaultCommanderReasoningEffort: 'medium' } });
  const initial = (await s.snapshot()).commander.agent.modelMetadata;
  expect(initial.requestedReasoningEffort).toBeNull();
  await s.ok('POST', '/commander/command', { instruction: 'verified' });
  const verified = (await s.snapshot()).commander.agent.modelMetadata;
  expect(verified).toMatchObject({ requestedModel: 'Configured Gemini', requestedReasoningEffort: null,
    actualModel: 'fixture-reported-model', actualReasoningEffort: 'high', verification: 'confirmed' });
  await s.ok('POST', '/external-runs/start', { title: 'model update', commanderModel: 'Delegating Gemini' });
  const updated = (await s.snapshot()).commander.agent.modelMetadata;
  expect(updated).toEqual({ ...verified, requestedModel: 'Delegating Gemini' });
  await s.ok('POST', '/commander/command', { instruction: 'status' });
  const unknown = (await s.snapshot()).commander.agent.modelMetadata;
  expect(unknown).toMatchObject({ requestedModel: 'Configured Gemini', requestedReasoningEffort: null,
    actualModel: null, actualReasoningEffort: null, verification: 'unknown', lastVerifiedAt: null });
  const changes = s.events.getSessionEvents('session-commander-gemini', { types: ['model_change'] }).items;
  expect(changes).toMatchObject([
    { source: 'gemini', payload: { modelMetadata: unknown } },
    { source: 'gemini', payload: { modelMetadata: updated } },
    { source: 'gemini', payload: { previous: initial, modelMetadata: verified } },
  ]);
});

it('keeps the commander running until both the Gemini CLI command and the external run have finished', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({ config: { geminiEntry } });
  const command = s.call('POST', '/commander/command', { instruction: 'held' });
  await expect.poll(async () => (await s.snapshot()).commander.agent.status).toBe('running');
  const external = await s.ok<{ taskId: string }>('POST', '/external-runs/start', { title: 'concurrent' });
  expect((await command).statusCode).toBe(200);
  expect((await s.snapshot()).commander.agent.status).toBe('running');
  await s.ok('POST', '/external-runs/' + external.taskId + '/finish', { status: 'completed' });
  expect((await s.snapshot()).commander.agent.status).toBe('idle');
});

it('passes the selected model to the CLI and leaves its default selection implicit', async () => {
  const config = project();
  const geminiEntry = join(config.dataDir, 'argv.mjs');
  writeFileSync(geminiEntry, "console.log(JSON.stringify({response:JSON.stringify(process.argv.slice(2))}))");
  for (const [configured, requested] of [['gemini-example', 'gemini-example'], ['Gemini 4 Neon', null]]) {
    const s = await setup({ config: { ...config, geminiEntry, defaultCommanderModel: configured! } });
    // Rooms created by earlier versions can still have a saved effort.
    s.rooms.db.sqlite.prepare('update rooms set reasoning_effort=? where id=?').run('legacy-effort', 'room-gemini');
    const reply = await s.ok<{ response: string }>('POST', '/commander/command', { instruction: 'argv' });
    const args = JSON.parse(reply.response) as string[];
    expect(args).not.toContain('legacy-effort');
    if (requested) expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', requested]);
    else expect(args).not.toContain('--model');
    expect((await s.snapshot()).commander.agent.modelMetadata).toMatchObject({
      requestedModel: requested, requestedReasoningEffort: null, actualModel: null,
    });
  }
});

it('reaps a Gemini launcher and helper when its deadline or cancellation signal fires', async () => {
  const { dataDir } = project();
  const file = join(dataDir, 'children.json');
  const controller = new AbortController();
  const entry = fileURLToPath(new URL('./fixtures/codex-cli.mjs', import.meta.url));
  const finished = expect(runGemini(process.execPath, [entry], dataDir, 'hang', controller.signal)).rejects.toThrow('cancelled or timed out');
  try {
    await expect.poll(() => existsSync(file), { timeout: 6000 }).toBe(true);
    const pids: number[] = JSON.parse(readFileSync(file, 'utf8'));
    controller.abort();
    await finished;
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  } finally { controller.abort(); await finished; }
});
