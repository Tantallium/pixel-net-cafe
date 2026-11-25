import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Approval } from '@pixel-net-cafe/shared';
import { ApiError } from '../errors.js';

function denied(): never { throw new ApiError(403, 'FORBIDDEN', '路径或操作超出任务授权范围'); }

export function within(root: string, candidate: string) {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function existingDirectory(target: string) {
  if (target.trim()) {
    try {
      const resolved = realpathSync.native(target);
      if (statSync(resolved).isDirectory()) return resolved;
    } catch { /* Missing or inaccessible directory. */ }
  }
  throw new ApiError(400, 'VALIDATION_ERROR', '工作目录不存在或不可访问');
}

export function directoryKey(target: string) {
  const windows = process.platform === 'win32';
  const strip = (p: string) => windows ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '') : p;
  target = strip(target);
  try { target = strip(realpathSync.native(target)); } catch { /* An observed directory may no longer exist. */ }
  const resolved = path.resolve(target);
  return windows ? resolved.toLowerCase() : resolved;
}

export function sameDirectory(left: string, right: string) {
  return directoryKey(left) === directoryKey(right);
}

export function realpathWithin(root: string, candidate: string) {
  const base = existingDirectory(root);
  const resolved = path.resolve(root, candidate);
  if (!within(path.resolve(root), resolved) && !within(base, resolved)) denied();
  let target: string;
  try { target = realpathSync.native(resolved); }
  catch { throw new ApiError(400, 'VALIDATION_ERROR', '路径不存在或不可访问'); }
  if (!within(base, target)) denied();
  return target;
}

export function workspace(root: string, candidate: string) {
  const target = realpathWithin(root, candidate);
  try { if (statSync(target).isDirectory()) return target; }
  catch { /* Directory removed or made inaccessible since resolution. */ }
  throw new ApiError(400, 'VALIDATION_ERROR', '工作目录不存在或不可访问');
}

/** Check existing ancestors too, including junctions and dangling links. */
export function filePath(root: string, name: string) {
  const components = name.split(/[\\/]/);
  if (!name || path.win32.isAbsolute(name) || /[:\0]/.test(name) ||
      components.some(part => part === '..' || /^\.git(?:[ .]*)$/i.test(part) ||
        (process.platform === 'win32' && part !== '.' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))))) denied();
  const base = realpathSync.native(root);
  let current = base;
  for (const part of components) {
    current = path.join(current, part);
    const exists = lstatSync(current, { throwIfNoEntry: false });
    if (!exists) continue;
    // An alias to .git or a sibling scope has different authorization from its spelling.
    if (exists.isSymbolicLink()) denied();
    if (!within(base, realpathSync.native(current))) denied();
  }
  return current;
}

export function worktreePath(dataDir: string, id: string, recorded?: string) {
  if (!id || id === '.' || /[\\/]/.test(id)) denied();
  const target = filePath(dataDir, 'worktrees/' + id);
  if (recorded && path.relative(target, recorded) !== '' &&
      path.relative(path.resolve(dataDir, 'worktrees', id), recorded) !== '') denied();
  return target;
}

export type Operation = Approval['category'] | 'view_status' | 'read_file' | 'write_worktree' | 'project_test';
export class PolicyGuard {
  decision(operation: Operation): 'allow' | 'approval' {
    switch (operation) {
      case 'view_status': case 'read_file': case 'write_worktree': case 'project_test': return 'allow';
      case 'delete_file': case 'modify_main_branch': case 'system_command': case 'external_publish': case 'other': return 'approval';
      default: return denied();
    }
  }
  async authorize(operation: Operation, request: () => Promise<Approval>) {
    if (this.decision(operation) === 'approval' && (await request()).status !== 'approved')
      throw new ApiError(403, 'FORBIDDEN', '操作没有获得批准');
  }
}
