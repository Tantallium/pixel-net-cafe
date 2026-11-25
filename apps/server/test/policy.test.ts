import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Approval } from '@pixel-net-cafe/shared';
import { PolicyGuard, filePath, realpathWithin, workspace } from '../src/security/policy.js';
import { setup } from './helpers.js';
import { WorktreeManager } from '../src/worktree/index.js';
import { CodexCliWorkerRunner } from '../src/adapters/codex/runner.js';
import { loadConfig } from '@pixel-net-cafe/config';
import { project } from './wave2-fixtures.js';

it('resolves a rollout under its session root and rejects a junction to a sibling directory', () => {
  const parent = resolve('test-results');
  mkdirSync(parent, { recursive:true });
  const fixture = mkdtempSync(join(parent,'session-root-'));
  const root = join(fixture,'sessions');
  const other = join(fixture,'other');
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(join(root,'rollout.jsonl'),'{}');
  writeFileSync(join(other,'rollout.jsonl'),'{}');
  symlinkSync(other, join(root,'link'), 'junction');
  expect(realpathWithin(root,'rollout.jsonl')).toBe(realpathSync.native(join(root,'rollout.jsonl')));
  for (const path of [join(other,'rollout.jsonl'), join('link','rollout.jsonl')])
    expect(() => realpathWithin(root,path)).toThrow(expect.objectContaining({status:403}));
  expect(() => realpathWithin(join(fixture,'missing'),'file')).toThrow(expect.objectContaining({status:400}));
  expect(() => workspace(root,'rollout.jsonl')).toThrow(expect.objectContaining({status:400}));
});

it('permits scoped operations, requires the four owner decisions, rejects outside paths and junctions', async () => {
  const guard = new PolicyGuard(), config = project();
  for (const op of ['view_status','read_file','write_worktree','project_test'] as const) expect(guard.decision(op)).toBe('allow');
  for (const op of ['delete_file','modify_main_branch','system_command','external_publish'] as const) {
    expect(guard.decision(op)).toBe('approval');
    await expect(guard.authorize(op,async()=>({status:'rejected'} as Approval))).rejects.toThrow();
  }
  expect(()=>guard.decision('outside_workspace')).toThrow();
  if (process.platform === 'win32') expect(workspace(config.defaultWorkspace,config.defaultWorkspace.toUpperCase()).toLowerCase())
    .toBe(config.defaultWorkspace.toLowerCase());
  symlinkSync(config.dataDir, join(config.defaultWorkspace,'outside'),'junction');
  expect(()=>filePath(config.defaultWorkspace,'outside/anything')).toThrow();
  const s = await setup({ config });
  expect((await s.call('POST','/tasks',{title:'outside',description:'outside',workspacePath:resolve(config.dataDir,'new')})).statusCode).toBe(403);
  const t = await s.create('test');
  const input = {taskId:t.id,agentId:t.workerId,category:'outside_workspace',title:'x',summary:'x',reasonCode:'x',commandOrPath:'x'};
  expect((await s.call('POST','/approvals',input)).statusCode).toBe(403);
  expect((await s.call('POST','/approvals',{...input,category:'delete_file',commandOrPath:'../x'})).statusCode).toBe(403);
  expect((await s.snapshot()).pendingApprovals).toHaveLength(0);
});

it('rejects a redirected worktrees parent before creating, reading, starting or cleaning a task tree', async () => {
  const fixture = project();
  const config = { ...fixture, dataDir: join(fixture.dataDir, 'data') };
  mkdirSync(config.dataDir);
  const s = await setup({ config });
  const created = await s.create('controlled tree');
  await expect.poll(() => s.manager.store.get(created.id).status).toBe('running');
  const task = s.manager.store.get(created.id);
  const parent = join(config.dataDir, 'worktrees');
  const external = join(fixture.dataDir, 'relocated-trees');
  renameSync(parent, external);
  symlinkSync(external, parent, 'junction');

  const trees = new WorktreeManager(config.dataDir);
  expect(() => trees.create('new-task', config.defaultWorkspace, config.defaultWorkspace)).toThrow(/授权范围/);
  expect((await s.call('GET', '/tasks/' + task.id + '/diff/summary')).statusCode).toBe(403);
  const runner = new CodexCliWorkerRunner({ ...loadConfig({}), ...config });
  expect(() => runner.start(s.runner.starts[0])).toThrow(/授权范围/);
  expect(() => trees.cleanup(task.id, config.defaultWorkspace)).toThrow(/授权范围/);
  expect(readdirSync(external)).toEqual([task.id]);
});
