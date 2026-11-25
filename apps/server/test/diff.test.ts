import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { TaskDiffSummary, TaskFileDiff } from '@pixel-net-cafe/shared';
import { git } from '../src/worktree/index.js';
import { setup } from './helpers.js';
import { project } from './wave2-fixtures.js';

it('isolates concurrent task trees and serves tracked, staged, renamed, untracked and bounded patches', async () => {
  const config = project(), s = await setup({ config });
  const [createdA, createdB] = await Promise.all([s.create('first'),s.create('second')]);
  await expect.poll(() => s.manager.store.get(createdA.id).status).toBe('running');
  await expect.poll(() => s.manager.store.get(createdB.id).status).toBe('running');
  const a = s.manager.store.get(createdA.id), b = s.manager.store.get(createdB.id);
  const root = a.worktreePath!;
  expect(root).toBe(join(config.dataDir, 'worktrees', a.id));
  expect(a.branchName).toBe(git(root,['branch','--show-current']).trim());
  expect(b.worktreePath).not.toBe(root);
  writeFileSync(join(root,'change.txt'),'new\nextra\n');
  renameSync(join(root,'remove.txt'),join(config.dataDir,'removed-test-file'));
  git(root,['mv','rename me.txt','改名.txt']);
  writeFileSync(join(root,'new 汉.txt'),'hello\nworld');
  writeFileSync(join(b.worktreePath!,'change.txt'),'other worker\n');
  const api = '/tasks/' + a.id + '/diff';
  const summary = await s.ok<TaskDiffSummary>('GET',api + '/summary');
  expect(summary).toMatchObject({ baseRef: git(root,['rev-parse','HEAD']).trim(), totalAdditions: 4, totalDeletions: 3 });
  expect(summary.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'new 汉.txt', status: 'added', additions: 2 }),
    expect.objectContaining({ path: 'change.txt', status: 'modified', additions: 2, deletions: 1 }),
    expect.objectContaining({ path: 'remove.txt', status: 'deleted', deletions: 2 }),
    expect.objectContaining({ path: '改名.txt', status: 'renamed', oldPath: 'rename me.txt' }),
  ]));
  const patch = (name: string) => s.ok<TaskFileDiff>('GET',api + '/file?path=' + encodeURIComponent(name));
  for (const [file, content] of [
    ['new 汉.txt', '+hello'], ['change.txt', '-original'], ['remove.txt', '+++ /dev/null'], ['改名.txt', 'rename from'],
  ]) {
    const detail = await patch(file);
    expect(detail).toMatchObject(summary.files.find(f => f.path === file)!);
    expect(detail.patch).toContain(content);
  }
  expect((await patch('rename me.txt')).patch).toBe('');
  expect(readFileSync(join(config.defaultWorkspace,'change.txt'),'utf8')).toBe('original\n');
  expect(readFileSync(join(b.worktreePath!,'change.txt'),'utf8')).toBe('other worker\n');
  writeFileSync(join(root,'big.txt'),'LONG'.repeat(50000));
  expect(await patch('big.txt')).toMatchObject({ truncated: true, additions: 1 });
  git(root,['add','change.txt']);
  git(root,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','worker commit']);
  s.runner.controls.get(a.id)!.complete();
  await Promise.resolve();
  expect((await patch('change.txt')).patch).toContain('+extra');
  expect(existsSync(root)).toBe(true);
  symlinkSync(config.defaultWorkspace,join(root,'escape'),'junction');
  for (const path of ['../outside','dir/../change.txt','C:\\Windows\\file','/outside','escape/change.txt','.git/config'])
    expect((await s.call('GET',api + '/file?path=' + encodeURIComponent(path))).statusCode).toBe(403);
}, 20000);

it('isolates a Git repository before its first commit', async () => {
  const config = project();
  const unborn = join(config.dataDir, 'unborn');
  mkdirSync(unborn);
  git(unborn, ['init','-b','main']);
  const s = await setup({ config: { ...config, defaultWorkspace: unborn } });
  const created = await s.create('first commit');
  await expect.poll(() => s.manager.store.get(created.id).status).toBe('running');
  const t = s.manager.store.get(created.id);
  expect(t.status).toBe('running');
  writeFileSync(join(t.worktreePath!, 'first.txt'), 'first\n');
  expect(await s.ok('GET','/tasks/' + t.id + '/diff/summary')).toMatchObject({
    totalAdditions: 1, files: [{ status:'added', path:'first.txt' }] });
});

it('scopes fallback Git reads to the authorized project subdirectory', async () => {
  const config = project(), sub = join(config.defaultWorkspace,'sub');
  mkdirSync(sub);
  const s = await setup({ config });
  await s.ok('PUT','/settings/runtime',{ worktreeIsolationEnabled: false });
  const task = await s.create('subdir',{ workspacePath: sub });
  writeFileSync(join(sub,'here.txt'),'inside\n');
  writeFileSync(join(config.defaultWorkspace,'outside.txt'),'outside\n');
  expect(await s.ok('GET','/tasks/' + task.id + '/diff/summary')).toMatchObject({
    worktreePath: null, totalAdditions: 1, files: [{ path: 'here.txt' }] });
});
