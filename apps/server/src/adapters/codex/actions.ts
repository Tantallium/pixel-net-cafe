import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { git } from '../../worktree/index.js';
import { filePath, PolicyGuard, type Operation } from '../../security/policy.js';
import type { WorkerContext } from './index.js';

const filename = z.string().min(1);
const offset = z.number().int().nonnegative().safe().default(0);
const pageSize = 16_000;
function page(text: string, start: number) {
  let end = start + pageSize;
  if (end >= text.length) return text.slice(start);
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(start,end) + '\n[内容未完，需要时用同一操作和 offset=' + end + ' 继续读取]';
}
const actionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list'), path: filename, offset }),
  z.object({ op: z.literal('read'), path: filename, offset }),
  z.object({ op: z.literal('write'), path: filename, text: z.string() }),
  z.object({ op: z.literal('delete'), path: filename }),
  z.object({ op: z.literal('test') }),
  z.object({ op: z.literal('command'), argv: z.array(z.string()).nonempty() }),
  z.object({ op: z.literal('publish') }),
]);
export const instructions = '执行文件操作时，请以单一 JSON 对象 {"pncAction":{"op":"list|read|write|delete|test|command|publish",...}} 结束本轮。list/read/write/delete 使用相对 path，write 同时提供完整 text，command 使用 argv 数组。test 运行项目 npm test，publish 推送当前分支到 origin。后端返回实际结果后继续。任务完成时直接回复正常文本。';
export const permissions = ['-c','default_permissions="pnc"', '-c',
  'permissions.pnc={filesystem={":minimal"="read",":workspace_roots"={"."="read"}},network={enabled=false}}'];
type Run = (executable: string, argv: string[]) => Promise<string>;

export async function handleAction(message: string, ctx: WorkerContext, cwd: string, signal: AbortSignal,
  command: Run, sandbox: (argv: string[]) => Promise<string>) {
  let envelope;
  try { envelope = JSON.parse(message.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return null; }
  if (!envelope || typeof envelope !== 'object' || !('pncAction' in envelope)) return null;
  const a = actionSchema.parse(envelope.pncAction);
  if (realpathSync.native(cwd) !== cwd) throw new Error('任务工作目录已变化');
  const path = 'path' in a ? filePath(cwd, a.path) : undefined;
  const inTaskBranch = () => ctx.task.worktreePath && git(cwd,['branch','--show-current']).trimEnd() === ctx.task.branchName;
  const category: Operation = a.op === 'write' ? (inTaskBranch() ? 'write_worktree' : 'modify_main_branch')
    : a.op === 'delete' ? 'delete_file' : a.op === 'command' ? 'system_command' : a.op === 'publish' ? 'external_publish'
    : a.op === 'test' ? 'project_test' : 'read_file';
  if (ctx.options.mode === 'review' && !['read_file','project_test'].includes(category)) throw new Error('只读任务不能执行该操作');
  const target = path ?? (a.op === 'command' ? JSON.stringify(a.argv) : a.op === 'publish' ? 'git push origin HEAD' : 'npm test');
  const guard = new PolicyGuard();
  if (guard.decision(category) === 'approval') {
    const risk = category as 'delete_file' | 'modify_main_branch' | 'external_publish' | 'system_command';
    await guard.authorize(category, () => ctx.approval({ category: risk, reasonCode: risk, title: '批准 ' + a.op,
      commandOrPath: target, summary: '任务 ' + ctx.task.title + ' 请求执行 ' + a.op,
      diffPreview: a.op === 'write' ? a.text.slice(0,20000) : undefined }));
  }
  await ctx.ready();
  signal.throwIfAborted();
  if (realpathSync.native(cwd) !== cwd) throw new Error('任务工作目录已变化');
  if ('path' in a) filePath(cwd, a.path);
  ctx.event('tool_start', { name: a.op, target });
  let result = 'ok';
  switch (a.op) {
    case 'list': result = JSON.stringify(readdirSync(path!).filter(n => n !== '.git')); break;
    case 'read': {
      const file = statSync(path!);
      if (!file.isFile() || file.size > 2 * 1024 * 1024) throw new Error('read 仅支持不超过 2 MiB 的普通文件');
      result = readFileSync(path!, 'utf8');
      break;
    }
    case 'write':
      if (category === 'write_worktree' && !inTaskBranch()) throw new Error('任务分支已变化');
      if (existsSync(path!) && lstatSync(path!).nlink > 1) throw new Error('拒绝写入多重硬链接');
      mkdirSync(dirname(path!), { recursive: true });
      writeFileSync(path!, a.text);
      ctx.event('file_change', { path: a.path, action: 'write' });
      break;
    case 'delete':
      if (process.platform !== 'win32' || !lstatSync(path!).isFile()) throw new Error('当前路径不支持文件回收');
      result = await command('pwsh', ['-NoProfile','-NonInteractive','-CommandWithArgs',
        '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($args[0],"OnlyErrorDialogs","SendToRecycleBin","ThrowException")',path!]);
      ctx.event('file_change', { path: a.path, action: 'delete' });
      break;
    case 'test': {
      const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
      result = await sandbox([process.execPath, npm, 'test']);
      break;
    }
    case 'command': result = await sandbox(a.argv); break;
    case 'publish': result = await command('git', ['-c','core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),'push','origin','HEAD']); break;
  }
  ctx.event('tool_end', a.op === 'read'
    ? { name: a.op, target, length: result.length, truncated: a.offset + pageSize < result.length }
    : { name: a.op, target, ...(a.op === 'test' && {projectTest:'passed'}), result: result.slice(0,32000) });
  if (a.op === 'read' || a.op === 'list') return page(result,a.offset);
  return result.length <= pageSize ? result : '[仅返回末尾 ' + pageSize + ' 个字符]\n' + result.slice(-pageSize);
}
