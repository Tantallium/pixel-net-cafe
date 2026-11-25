import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { ApiError } from '../errors.js';
import { worktreePath, within } from '../security/policy.js';

export const gitFlags = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false'];

export function git(cwd: string, args: string[], accepted = [0]) {
  const proc = spawnSync('git', [...gitFlags, ...args], { cwd, windowsHide: true, encoding: 'utf8',
    input: '', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } });
  if (proc.error) throw proc.error;
  if (!accepted.includes(proc.status ?? -1)) throw new Error(proc.stderr.trim() || 'Git 命令执行失败');
  return proc.stdout;
}
export async function readGit(cwd: string, args: string[], accepted = [0]) {
  try {
    const { stdout } = await promisify(execFile)('git', [...gitFlags,...args], { cwd, encoding: 'utf8',
      windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    return stdout;
  } catch (error) {
    const e = error as { code: number; stdout: string };
    if (accepted.includes(e.code)) return e.stdout;
    throw error;
  }
}
export function repoRoot(cwd: string) {
  try { return realpathSync.native(git(cwd, ['rev-parse', '--show-toplevel']).trimEnd()); }
  catch (error) {
    if (String(error).includes('not a git repository')) return null;
    throw error;
  }
}
// A checkout can be interrupted while Git is writing. Wait for close before reclaiming its path.
function checkoutGit(cwd: string, args: string[], signal?: AbortSignal, accepted = [0]): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...gitFlags, ...args], { cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    const kill = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 },
          err => { if (err && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, 60_000);
    signal?.addEventListener('abort', kill, { once: true });
    let failure: Error | undefined;
    child.on('error', err => { failure = err; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error('Git Worktree 检出超时'));
      else if (failure || !accepted.includes(code ?? -1)) reject(failure ?? new Error(stderr.trim() || 'Git 命令执行失败'));
      else resolve(stdout);
    });
  });
}

export class WorktreeManager {
  constructor(readonly dataDir: string) {}
  path(id: string) { return worktreePath(this.dataDir, id); }
  mayHaveRepository(cwd: string, allowedRoot: string) {
    const root = realpathSync.native(allowedRoot);
    for (let dir = cwd; within(root, dir); dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, '.git')) || process.env.GIT_DIR) return true;
      if (dir === path.dirname(dir)) break;
    }
    return false;
  }
  async createAsync(id: string, cwd: string, allowedRoot: string, signal?: AbortSignal) {
    let repo: string;
    try { repo = realpathSync.native((await checkoutGit(cwd, ['rev-parse', '--show-toplevel'], signal)).trimEnd()); }
    catch (err) { if (String(err).includes('not a git repository')) return null; throw err; }
    if (!within(realpathSync.native(allowedRoot), repo)) return null;
    const head = (await checkoutGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal, [0, 1])).trim();
    const baseRef = head || (await checkoutGit(repo, ['hash-object', '-t', 'tree', '--stdin'], signal)).trim();
    const target = this.path(id);
    if (existsSync(target)) throw new Error('Worktree 路径已存在');
    const branchName = 'pnc/task-' + id.slice(0, 12);
    mkdirSync(path.dirname(target), { recursive: true });
    try {
      await checkoutGit(repo, head ? ['worktree','add','-b',branchName,target,head] : ['worktree','add','--orphan','-b',branchName,target], signal);
      signal?.throwIfAborted();
      this.path(id);
      return { worktreePath: target, branchName, baseRef, subdirectory: path.relative(repo, cwd) };
    } catch (err) {
      const safeTarget = this.path(id);
      if (existsSync(safeTarget)) {
        if (process.platform !== 'win32') throw new Error('清理需要 Windows 回收站', { cause: err });
        await promisify(execFile)('pwsh', ['-NoProfile','-NonInteractive','-CommandWithArgs',
          '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($args[0],"OnlyErrorDialogs","SendToRecycleBin","ThrowException")',safeTarget],
          { windowsHide: true, timeout: 15000 });
      }
      const list = await checkoutGit(repo, ['worktree','list','--porcelain','-z']);
      if (list.split('\0').some(s => s.startsWith('worktree ') && path.resolve(s.slice(9)) === safeTarget))
        await checkoutGit(repo, ['worktree','remove',safeTarget]);
      throw err;
    }
  }
  create(id: string, cwd: string, allowedRoot: string) {
    const repo = repoRoot(cwd);
    if (!repo || !within(realpathSync.native(allowedRoot), repo)) return null;
    const head = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0,1]).trim();
    const baseRef = head || git(repo, ['hash-object','-t','tree','--stdin']).trim();
    const target = this.path(id);
    const branchName = 'pnc/task-' + id.slice(0, 12);
    mkdirSync(path.dirname(target), { recursive: true });
    git(repo, head ? ['worktree', 'add', '-b', branchName, target, head] : ['worktree','add','--orphan','-b',branchName,target]);
    return { worktreePath: target, branchName, baseRef, subdirectory: path.relative(repo, cwd) };
  }
  /** Refuse dirty trees. Git keeps the branch and its commits for review. */
  cleanup(id: string, repo: string) {
    const target = this.path(id);
    const registered = git(repo, ['worktree','list','--porcelain','-z']).split('\0')
      .some(field => field.startsWith('worktree ') && path.resolve(field.slice(9)) === target);
    if (!registered) throw new ApiError(404, 'NOT_FOUND', '没有该任务的 Git Worktree 登记');
    if (existsSync(target)) {
      if (git(target, ['status','--porcelain','--untracked-files=all']))
        throw new ApiError(409, 'CONFLICT', 'Worktree 仍有未提交改动');
      if (process.platform !== 'win32') throw new ApiError(409, 'CONFLICT', '清理需要 Windows 回收站');
      const operation = spawnSync('pwsh', ['-NoProfile','-NonInteractive','-CommandWithArgs',
        '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($args[0],"OnlyErrorDialogs","SendToRecycleBin","ThrowException")',target],
        { windowsHide: true, encoding: 'utf8' });
      if (operation.error || operation.status !== 0 || existsSync(target)) throw new Error('Worktree 未移入回收站');
    }
    git(repo, ['worktree', 'remove', target]);
  }
}
