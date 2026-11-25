import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import type { DiffFileSummary } from '@pixel-net-cafe/shared';
import { ApiError } from '../errors.js';
import { filePath, within, workspace, worktreePath } from '../security/policy.js';
import { TaskStore } from '../tasks/store.js';
import { git, gitFlags, readGit, repoRoot, WorktreeManager } from '../worktree/index.js';

const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--relative'];
export const patchLimit = 128 * 1024;
function patch(cwd: string, args: string[], untracked: boolean) {
  return new Promise<{ patch: string; truncated: boolean }>((resolve, reject) => {
    const child = spawn('git', [...gitFlags, 'diff', ...flags, ...args], { cwd, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    const chunks: Buffer[] = [];
    let length = 0, error = '';
    child.stdout.on('data', (buf: Buffer) => {
      if (length < patchLimit) chunks.push(buf.subarray(0, patchLimit - length));
      length += buf.length;
    });
    child.stderr.on('data', buf => { error = (error + buf).slice(-2000); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0 && !(untracked && code === 1)) return reject(new Error(error || 'Git diff 失败'));
      resolve({ patch: Buffer.concat(chunks).toString(), truncated: length > patchLimit });
    });
  });
}
export class DiffService {
  constructor(private store: TaskStore, private trees: WorktreeManager) {}
  private scope(id: string) {
    const task = this.store.get(id);
    const request = this.store.options(id);
    const root = this.store.settings().defaultWorkspace;
    const tree = task.worktreePath && worktreePath(this.trees.dataDir, id, task.worktreePath);
    if (tree && !existsSync(tree)) throw new ApiError(404, 'NOT_FOUND', '任务 Worktree 已移除');
    const cwd = tree
      ? workspace(tree, request.subdirectory || '.')
      : workspace(root, request.workspacePath);
    const repo = repoRoot(cwd);
    const baseRef = repo && within(realpathSync.native(tree || root), repo)
      ? request.baseRef ?? (git(cwd, ['rev-parse','--verify','HEAD'], [0,128]).trim() || git(cwd, ['hash-object','-t','tree','--stdin']).trim()) : null;
    return { cwd, baseRef, worktreePath: task.worktreePath };
  }
  private async changes(cwd: string, base: string | null, only?: string) {
    const files = new Map<string, DiffFileSummary>();
    const refs = base ? [base] : [];
    const pathspec = only ?? '.';
    const namesFor = (paths: string[]) => readGit(cwd, ['diff', ...flags, '--name-status', '-z', ...refs, '--', ...paths]);
    let paths = [pathspec];
    let nameOutput = await namesFor(paths);
    // A one-sided pathspec hides Git's rename pairing. Consult rename metadata
    // only for ambiguous tracked additions/deletions, then diff the actual pair.
    if (only && /^[AD]\0/.test(nameOutput)) {
      const renames = (await readGit(cwd, ['diff', ...flags, '--raw', '--diff-filter=R', '-z', ...refs, '--', '.'])).split('\0');
      for (let i = 0; renames[i]; i += 3) {
        const old = renames[i + 1], name = renames[i + 2];
        if (old !== only && name !== only) continue;
        filePath(cwd, old);
        filePath(cwd, name);
        paths = [old, name];
        nameOutput = await namesFor(paths);
        break;
      }
    }
    const [statsOutput, statusOutput, prefixOutput] = await Promise.all([
      readGit(cwd, ['diff', ...flags, '--numstat', '-z', ...refs, '--', ...paths]),
      readGit(cwd, ['status','--porcelain=v1','-z','--untracked-files=all','--',pathspec]),
      readGit(cwd, ['rev-parse','--show-prefix']),
    ]);
    const names = nameOutput.split('\0');
    for (let i = 0; names[i];) {
      const code = names[i++][0];
      const old = names[i++], name = code === 'R' ? names[i++] : old;
      if (only && name !== only) continue;
      filePath(cwd, name);
      if (code === 'R') filePath(cwd, old);
      files.set(name, { path: name, status: code === 'R' ? 'renamed' : code === 'D' ? 'deleted' : code === 'A' ? 'added' : 'modified',
        oldPath: code === 'R' ? old : null, additions: 0, deletions: 0 });
    }
    const stats = statsOutput.split('\0');
    for (let i = 0; stats[i];) {
      const row = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(stats[i++])!;
      let name = row[3];
      if (!name) { i++; name = stats[i++]; }
      const file = files.get(name);
      if (file) { file.additions = Number(row[1]) || 0; file.deletions = Number(row[2]) || 0; }
    }
    const status = statusOutput.split('\0');
    const prefix = prefixOutput.trimEnd();
    const added = new Set<string>();
    for (let i = 0; status[i]; i++) {
      const entry = status[i];
      if (/^[RC]|^.[RC]/.test(entry)) i++;
      if (!entry.startsWith('?? ')) continue;
      const name = entry.slice(3 + prefix.length);
      if (only && name !== only) continue;
      filePath(cwd, name);
      const stat = await readGit(cwd, ['diff', ...flags, '--no-index', '--numstat','--','/dev/null',name], [0,1]);
      files.set(name, { path: name, status: 'added', additions: parseInt(stat) || 0, deletions: 0 });
      added.add(name);
    }
    return { files, added };
  }
  async summary(taskId: string) {
    if (this.store.options(taskId).externalSource)
      return { taskId, worktreePath: null, baseRef: null, files: [], totalAdditions: 0, totalDeletions: 0, generatedAt: Date.now() };
    const { cwd, worktreePath, baseRef } = this.scope(taskId);
    const files = baseRef ? [...(await this.changes(cwd, baseRef)).files.values()] : [];
    return { taskId, worktreePath, baseRef, files, totalAdditions: files.reduce((a,f) => a + f.additions, 0),
      totalDeletions: files.reduce((a,f) => a + f.deletions, 0), generatedAt: Date.now() };
  }
  async file(taskId: string, name: string) {
    if (this.store.options(taskId).externalSource)
      throw new ApiError(409, 'CONFLICT', '外部任务由原启动器保存文件改动');
    const { cwd, baseRef } = this.scope(taskId);
    filePath(cwd, name);
    const { files, added } = baseRef ? await this.changes(cwd, baseRef, name) : { files: new Map(), added: new Set() };
    const file: DiffFileSummary | undefined = files.get(name);
    if (!file) return { taskId, path: name, status: 'modified', additions: 0, deletions: 0, patch: '', truncated: false };
    const isNew = added.has(name);
    const args = isNew ? ['--no-index','--','/dev/null',name] : [baseRef!, '--', ...(file.oldPath ? [file.oldPath] : []), name];
    return { taskId, ...file, ...await patch(cwd, args, isNew) };
  }
}
