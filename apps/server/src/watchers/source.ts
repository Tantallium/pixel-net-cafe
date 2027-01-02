import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { childEnvironment } from '../adapters/codex/process.js';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, open, opendir, readdir, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SQLite } from '@pixel-net-cafe/database';
import { realpathWithin, within } from '../security/policy.js';

export type Thread = {
  id: string; path: string; parent: string | null; closed: boolean; ignored: boolean;
  updated: number; title: string; cwd: string; model?: string; effort?: string; needsRolloutTitle?: boolean;
  metadataSource?: 'sqlite' | 'jsonl';
  archived?: boolean;
  rollbackCwd?: 'matched' | 'unverified';
};

export function sourceInfo(source: unknown, edgeParent?: string | null) {
  let value = source;
  if (typeof source === 'string' && source.startsWith('{')) {
    try { value = JSON.parse(source); } catch { return { ignored: true, parent: null }; }
  }
  const sub = (value as { subagent?: { thread_spawn?: { parent_thread_id?: string } } } | null)?.subagent;
  const parent = sub?.thread_spawn?.parent_thread_id;
  const declared = typeof parent === 'string' && parent ? parent : null;
  const edgeOnly = edgeParent && sub?.thread_spawn && typeof sub.thread_spawn === 'object' && parent == null;
  return { parent: declared, ignored: !!sub && !declared && !edgeOnly };
}

async function version(path: string) {
  try {
    const file = await open(path, 'r');
    try {
      const info = await file.stat({ bigint: true });
      // Windows can defer mtime changes while a writer holds its handle. The database
      // change counter and WAL salts also distinguish checkpoints and WAL reuse.
      const header = await bytes(file, 0, 100);
      return { key: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, header.toString('hex')].join('/'), header };
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const copyScript = fileURLToPath(new URL('../../scripts/copy-rollback-index.py', import.meta.url));
const execFileAsync = promisify(execFile);

async function copyRollback(path: string, copy: string, script: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const win = process.platform === 'win32';
  const child = spawn(win ? 'python' : 'python3', ['-I', '-B', script, path, copy], {
    windowsHide: true, detached: !win, stdio: 'ignore', env: childEnvironment(),
  });
  await new Promise<void>((done, fail) => {
    const abort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (win) {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 2000 },
          err => { if (err && child.exitCode === null) child.kill('SIGKILL'); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    };
    child.once('error', fail);
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) fail(signal.reason);
      else if (code !== 0) fail(new Error('SQLITE_BUSY: 无法取得回滚格式索引的已提交视图'));
      else done();
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class IndexCatalog {
  private cached?: { path: string; version: string; threads: Map<string, Thread> };
  private pending = new Set<string>();
  private legacyDirs = new Set<string>();
  private nextLegacyCheck = 0;

  private recovered = false;
  constructor(private copyTimeoutMs = 4000, private script = copyScript) {}

  private async recover(sourceDir: string) {
    const temp = await realpath(tmpdir());
    const source = await realpath(sourceDir);
    if (within(source, temp)) throw new Error('临时目录位于 Codex 源目录内');
    if (!this.recovered) {
      for (const entry of await readdir(temp, { withFileTypes: true })) {
        const match = /^netcafe-index-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(entry.name);
        if (!entry.isDirectory()) continue;
        const dir = join(temp, entry.name);
        if (within(dir, source)) continue;
        if (!match) {
          if (/^netcafe-index-[a-zA-Z0-9]{6}$/.test(entry.name)) this.legacyDirs.add(dir);
          continue;
        }
        try {
          await stat(join(dir, '.released'));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
          try { process.kill(Number(match[1]), 0); continue; }
          catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
        }
        this.pending.add(dir);
      }
      this.recovered = true;
    }
    return temp;
  }

  private async remove(dir: string) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
      this.pending.delete(dir);
    } catch (err) {
      if (!['EBUSY','EPERM','ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      this.pending.add(dir);
    }
  }
  async cleanup(sourceDir?: string) {
    if (sourceDir) await this.recover(sourceDir);
    if (this.legacyDirs.size && Date.now() >= this.nextLegacyCheck) {
      this.nextLegacyCheck = Date.now() + 60_000;
      for (const dir of this.legacyDirs) {
        try {
          await execFileAsync(process.platform === 'win32' ? 'python' : 'python3',
            ['-I','-B',copyScript,'--retire-legacy',dir], { windowsHide: true, timeout: 2000, env: childEnvironment() });
          this.legacyDirs.delete(dir);
        } catch { /* A recent or occupied snapshot can be checked on a later poll. */ }
      }
    }
    for (const dir of [...this.pending]) await this.remove(dir);
  }
  async close() {
    this.nextLegacyCheck = 0;
    await this.cleanup();
    this.cached = undefined;
    for (const dir of this.pending) await writeFile(join(dir, '.released'), '');
    if (this.pending.size) throw new Error('私有索引副本仍被占用：' + [...this.pending].join(', '));
  }
  async read(path: string, since: number, tracked: string[], signal?: AbortSignal, onSnapshot?: (threads: ReadonlyMap<string,Thread>) => void) {
    signal?.throwIfAborted();
    const temp = await this.recover(dirname(path));
    await this.cleanup();
    const versions = () => Promise.all(['', '-wal', '-journal', '-shm'].map(s => version(path + s)));
    const key = (parts: Awaited<ReturnType<typeof versions>>) => parts.map(v => v?.key ?? '').join('|');
    const before = await versions();
    const signature = key(before);
    if (!this.cached || this.cached.path !== path || this.cached.version !== signature) {
      this.cached = undefined;
      const dir = await mkdtemp(join(temp, 'netcafe-index-' + process.pid + '-'));
      const copy = join(dir, 'index.sqlite');
      try {
        const header = before[0]?.header;
        const journal = before[2]?.header;
        if (journal?.length && !journal.subarray(0,28).equals(Buffer.alloc(28)))
          throw new Error('SQLITE_BUSY: Codex 索引正在写入回滚日志');
        if (header?.[18] === 2 && header[19] === 2) {
          await copyFile(path, copy);
          if (before[1]) await copyFile(path + '-wal', copy + '-wal');
        } else if (header?.[18] === 1 && header[19] === 1) {
          // OFF, MEMORY and DELETE have identical main-file headers once closed.
          // quick_check validates page structure, not whether a row was committed.
          if (!journal || journal.length < 28)
            throw new Error('缺少与主库最后写入匹配的已提交回滚日志');
          const deadline = AbortSignal.timeout(this.copyTimeoutMs);
          await copyRollback(path, copy, this.script, signal ? AbortSignal.any([signal, deadline]) : deadline);
        } else throw new Error('Codex 索引文件头无效');
        if (key(await versions()) !== signature) throw new Error('SQLITE_BUSY: Codex 索引快照发生变化');
        const threads = queryCatalog(copy);
        if (header?.[18] === 1) checkRollbackFields(copy+'.before',threads);
        onSnapshot?.(threads);
        this.cached = { path, version: signature, threads };
      } finally { await this.remove(dir); }
    }
    const all = this.cached.threads, ids = new Set(tracked);
    const selected = new Map<string, Thread>();
    for (const row of all.values()) {
      if (row.updated < since && !ids.has(row.id)) continue;
      let t: Thread | undefined = row;
      while (t && !selected.has(t.id)) {
        selected.set(t.id, { ...t });
        t = !t.ignored && t.parent ? all.get(t.parent) : undefined;
      }
    }
    return selected;
  }
}

const defaultCatalog = new IndexCatalog();
export const catalog = (path: string, since: number, tracked: string[]) => defaultCatalog.read(path, since, tracked);

function titleExpression(field: (name:string)=>string) {
  return `coalesce(nullif(${field('name')},''),nullif(${field('agent_nickname')},''),nullif(${field('title')},''),${field('preview')},'')`;
}

function checkRollbackFields(path:string, threads: Map<string,Thread>) {
  for (const t of threads.values()) {
    t.needsRolloutTitle = t.title !== t.id;
    t.rollbackCwd = 'unverified';
  }
  const db = new SQLite(path,{readonly:true,fileMustExist:true});
  try {
    const columns = new Set((db.pragma('table_info(threads)') as {name:string}[]).map(c=>c.name));
    const title = titleExpression(key=>columns.has(key)?key:'NULL');
    const cwd = columns.has('cwd') ? 'cwd' : 'NULL';
    for (const row of db.prepare(`select id,rollout_path as path,${title} as title,${cwd} as cwd from threads not indexed`).iterate() as Iterable<Pick<Thread,'id'|'path'|'title'|'cwd'>>) {
      const thread = threads.get(row.id);
      if (!thread || thread.path !== row.path) continue;
      if (thread.title?.trim() && thread.title === row.title) thread.needsRolloutTitle = false;
      if (thread.cwd && thread.cwd === row.cwd) thread.rollbackCwd = 'matched';
    }
  } catch (error) {
    // Only pages retained in the journal exist in this private historical view.
    if (!['SQLITE_CORRUPT','SQLITE_ERROR','SQLITE_NOTADB'].includes((error as {code:string}).code)) throw error;
  } finally { db.close(); }
}

function queryCatalog(path: string) {
  // SQLite may rebuild its WAL index here. All SQLite handles point at the private copy.
  const db = new SQLite(path, { fileMustExist: true, timeout: 50 });
  try {
    db.exec('BEGIN');
    const cols = new Set((db.prepare('pragma table_info(threads)').all() as { name: string }[]).map(c => c.name));
    const field = (key: string) => cols.has(key) ? key : 'NULL';
    const updated = `coalesce(nullif(${field('updated_at_ms')},0), ${field('updated_at')}*1000, ${field('created_at')}*1000, 0)`;
    const query = `select id,rollout_path as path,source, ${field('cwd')} as cwd, ${field('model')} as model,
      ${field('reasoning_effort')} as effort, ${field('archived')} as archived, ${updated} as updated,
      ${titleExpression(field)} as title from threads`;
    const hasEdges = db.prepare("select 1 from sqlite_master where type='table' and name='thread_spawn_edges'").get();
    const edge = hasEdges ? db.prepare('select parent_thread_id, status from thread_spawn_edges where child_thread_id=?') : null;
    type Row = Omit<Thread, 'ignored' | 'parent' | 'closed' | 'archived'> & { source: string; archived: number | null };
    const rows = db.prepare(query).all() as Row[];
    const result = new Map<string, Thread>();
    for (const row of rows) {
      if (result.has(row.id)) continue;
      const link = edge?.get(row.id) as { parent_thread_id: string; status: string } | undefined;
      const source = sourceInfo(row.source,link?.parent_thread_id);
      const parent = link?.parent_thread_id ?? source.parent;
      const ignored = !!row.archived || source.ignored || !!(link && source.parent && source.parent !== link.parent_thread_id);
      const {id, path, cwd, model, effort, updated, title} = row;
      result.set(id, { id, path, cwd, model, effort, updated, title, parent, ignored,
        archived: row.archived == null ? undefined : !!row.archived, closed: link?.status === 'closed', metadataSource: 'sqlite' });
    }
    return result;
  } finally { db.close(); }
}

const chunkSize = 256 * 1024;
const maxLine = 1024 * 1024;
export type Cursor = { offset: number; partial: Buffer; skipping: boolean; generation: number;
  signingTail?: Buffer; tailMismatch?: boolean;
  turnStarts?: {end:number; id?:string; ordinal:number}[];
  rewindSearch?: {block:number; before:number};
  backtrackPartial?: string;
  replayTaskIndex?: number; replaySequences?: Record<string,number>; legacyBudget?: boolean;
  legacyReplayEnd?: number; legacyCheckEnd?: number; legacyScanAt?: number; legacyPartial?: Buffer; legacySkipping?: boolean;
  prefix?: string; prefixEnd?: number; blocks?: string[]; signedEnd?: number; reviewAt?: number; reviewLeft?: number; reviewAgain?: boolean; backtrack?: number; backtrackReceipt?: string;
  fileKey?: string; size?: number; modified?: string; anchor?: string; anchorEnd?: number; head?: string; headLength?: number };
export const newCursor = (): Cursor => ({ offset: 0, partial: Buffer.alloc(0), skipping: false, generation: 0 });
export type RecordLine = { type: string; id?: string; event_id?: string; timestamp?: string; payload: Record<string, any> };
type Line = { start: number; end: number; record: RecordLine; commandId?: string; stateOnly?: boolean; handoffLine?: Buffer };
function parseLine(data: Buffer, start: number, end: number): RecordLine | undefined {
  if (end - start > maxLine) return;
  try {
    const record = JSON.parse(data.toString('utf8', start, end));
    if (record?.payload && typeof record.payload === 'object') return record;
  } catch { /* Continue after malformed records. */ }
}

async function bytes(file: FileHandle, offset: number, length: number) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, offset);
  return buf.subarray(0, bytesRead);
}

const blockSize = 64 * 1024;
const digest = (buf:Buffer) => createHash('sha256').update(buf).digest('base64');
type HeaderReview = {reviewCursor:number; cleanBytes:number; sweepVersion:string};
type Header = {fileKey:string; version:string; size:bigint; prefix:string; length:number;
  meta?:RecordLine['payload']; complete:boolean; partial?:Buffer; blocks?:string[]; review?:HeaderReview};
type ReadBudget = {remaining:number; opened?:boolean; header?:Header};
type ReadSpan = {at:number; length:number; hash:string};
export class RolloutProof {
  private spans:ReadSpan[] = [];
  checked = 0;
  add(start:number, data:Buffer) {
    for (let i=0; i<data.length; i+=blockSize) {
      const part = data.subarray(i,i+blockSize);
      this.spans.push({at:start+i,length:part.length,hash:digest(part)});
    }
  }
  addLine(start:number, line:Buffer) {
    // A record also depends on the newline separating it from the preceding record.
    this.add(start ? start-1 : 0,start ? Buffer.concat([Buffer.from('\n'),line]) : line);
  }
  // When a prefix check spans several appends, recheck everything that will be
  // published (and the partial line that the durable cursor will carry) in one version.
  forPublication(lines:Line[], cursor:Cursor, behindReceipt:boolean) {
    const required = new RolloutProof();
    if (behindReceipt) required.spans = this.spans;
    else {
      const ranges = lines.map(l => ({from:l.start-1,to:l.end}));
      if (cursor.partial.length) ranges.push({from:cursor.offset-cursor.partial.length-1,to:cursor.offset});
      ranges.sort((a,b) => a.from-b.from);
      let i = 0;
      for (const span of [...this.spans].sort((a,b) => a.at-b.at)) {
        while (i < ranges.length && ranges[i].to <= span.at) i++;
        if (i < ranges.length && ranges[i].from < span.at+span.length) required.spans.push(span);
      }
    }
    return required;
  }
  async verify(file:FileHandle, budget:ReadBudget) {
    while (this.checked < this.spans.length) {
      const {at,length,hash} = this.spans[this.checked];
      if (length > budget.remaining) return;
      const data = await bytes(file,at,length);
      budget.remaining -= data.length;
      if (data.length !== length || digest(data) !== hash) return false;
      this.checked++;
    }
    return true;
  }
}
export type ScanBudgets = Map<string,ReadBudget>;
export class HeaderPending extends Error {}
const headerPrefixBytes = 4096;
const headerDigest = (data:Buffer) => digest(data.subarray(0,headerPrefixBytes));
const rolloutVersion = (info:import('node:fs').BigIntStats) => [info.size,info.mtimeNs,info.ctimeNs].join('/');

export async function hasVerifiedHeader({path, budget}: {path: string; budget: ReadBudget}) {
  const info = await stat(path,{bigint:true});
  return budget.header?.version === rolloutVersion(info) && budget.header.fileKey === [info.dev,info.ino,info.birthtimeNs].join('/');
}

// Recheck the matched record without spending the body reader's entire poll allowance.
export async function checkHandoffLine(file: FileHandle, budget: ReadBudget, start: number, line: Buffer, checked: number) {
  if (!budget.remaining) return checked;
  if (!checked && start > 0) {
    const previous = await bytes(file,start-1,1);
    budget.remaining -= previous.length;
    if (previous[0] !== 10) return -1;
  }
  const length = Math.min(line.length-checked,Math.floor(budget.remaining/2));
  const part = await bytes(file,start+checked,length);
  budget.remaining -= part.length;
  return part.equals(line.subarray(checked,checked+length)) ? checked+length : -1;
}

export function beginRolloutScan(budgets:ScanBudgets) {
  for (const [path,budget] of budgets) {
    if (budget.opened && budget.header && (!budget.header.complete || budget.header.length > blockSize)) {
      budget.remaining = chunkSize;
      budget.opened = false;
    } else budgets.delete(path);
  }
}

// Windows indexes can mix ordinary and extended drive paths for the same session.
export function sessionPath(home: string, candidate: string) {
  const ordinary = (value: string) => process.platform === 'win32'
    ? value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '') : value;
  const base = ordinary(home);
  return realpathWithin(join(base, 'sessions'), resolve(base, ordinary(candidate)));
}

export async function openRollout(home: string, candidate: string, expected?: string, budgets?: ScanBudgets) {
  const path = sessionPath(home, candidate);
  const budget = budgets?.get(path) ?? {remaining:chunkSize};
  budgets?.set(path,budget);
  const firstOpen = !budget.opened;
  budget.opened = true;
  const file = await open(path, 'r');
  try {
    const info = await file.stat({bigint:true});
    const fileKey = [info.dev,info.ino,info.birthtimeNs].join('/');
    const version = rolloutVersion(info);
    const previous = budget.header;
    let cached:Header | undefined;
    if (previous?.fileKey === fileKey && info.size >= previous.length) {
      if (!firstOpen && version === previous.version) cached = previous;
      // Completed headers larger than a poll can leave validation to the body reader.
      else if (previous.partial || (previous.complete && (version === previous.version || info.size > previous.size ||
        (previous.length > chunkSize && info.size === previous.size)))) {
        const length = Math.min(previous.length,headerPrefixBytes);
        if (length > budget.remaining) throw new HeaderPending();
        const prefix = await bytes(file,0,length);
        budget.remaining -= prefix.length;
        if (prefix.length === length && headerDigest(prefix) === previous.prefix) cached = previous;
      }
    }
    if (!cached) delete budget.header;
    if (cached && (!cached.partial || (cached.complete && cached.version === version))) {
      if (rolloutVersion(await file.stat({bigint:true})) !== version) {
        budget.remaining = 0;
        throw new HeaderPending();
      }
      cached.version = version;
      cached.size = info.size;
      if (expected && (!cached.complete || cached.meta?.id !== expected)) throw new Error('rollout 会话头与索引线程不匹配');
      return {file,path,meta:cached.meta,budget};
    }
    let head:Buffer = cached?.partial ?? Buffer.alloc(0);
    let step = head.length ? blockSize : headerPrefixBytes;
    let text = head.toString('utf8').trimStart();
    const pending = (review?:HeaderReview) => {
      budget.header = {fileKey,version,size:info.size,prefix:headerDigest(head),partial:head,length:head.length,complete:false,review};
      throw new HeaderPending();
    };
    while (head.length < maxLine + 1 && !text.includes('\n')) {
      const length = Math.min(step,maxLine + 1 - head.length,budget.remaining);
      if (!length) pending();
      const part = await bytes(file,head.length,length);
      budget.remaining -= part.length;
      head = Buffer.concat([head,part]);
      text = head.toString('utf8').trimStart();
      if (text.includes('\n') || part.length < length || head.length >= info.size) break;
      step = Math.min(blockSize,step*2);
    }
    const complete = text.includes('\n');
    if (!complete && head.length <= maxLine) pending();
    const headerEnd = () => text.startsWith('{') ? head.indexOf(10,head.indexOf('{'))+1 : 0;
    const end = headerEnd();
    let review:HeaderReview | undefined;
    if (cached?.partial && end) {
      head = head.subarray(0,end);
      review = cached.review ?? {reviewCursor:0,cleanBytes:0,sweepVersion:version};
      if (review.sweepVersion !== version) {
        review.cleanBytes = 0;
        review.sweepVersion = version;
      }
      while (review.cleanBytes < head.length) {
        const at = review.reviewCursor;
        const length = Math.min(blockSize,head.length-at,head.length-review.cleanBytes,budget.remaining);
        if (!length) pending(review);
        const part = await bytes(file,at,length);
        budget.remaining -= part.length;
        if (part.length !== length) pending(review);
        if (!part.equals(head.subarray(at,at+length))) {
          part.copy(head,at);
          text = head.toString('utf8').trimStart();
          const nextEnd = headerEnd();
          if (nextEnd !== head.length) {
            if (nextEnd) head = head.subarray(0,nextEnd);
            pending();
          }
        }
        review.cleanBytes += length;
        review.reviewCursor = (at+length) % head.length;
      }
    }
    if (complete) {
      const afterVersion = rolloutVersion(await file.stat({bigint:true}));
      if (afterVersion !== (review?.sweepVersion ?? version)) {
        budget.remaining = 0;
        pending(review && {...review,cleanBytes:0,sweepVersion:afterVersion});
      }
    }
    const line = text.split('\n',1)[0];
    const data = Buffer.from(line);
    if (data.length > maxLine) throw new Error('rollout 首行超过读取上限');
    const first = parseLine(data, 0, data.length);
    const meta = complete && first?.type === 'session_meta' ? first.payload : undefined;
    if (expected && meta?.id !== expected) throw new Error('rollout 会话头与索引线程不匹配');
    // The reader may already have fetched body bytes after the session_meta newline.
    const length = meta && complete ? head.indexOf(10,head.indexOf('{'))+1 : head.length;
    const blocks:string[] | undefined = length > blockSize ? [] : undefined;
    if (blocks) for (let at=0; at<length; at+=blockSize) blocks.push(digest(head.subarray(at,Math.min(at+blockSize,length))));
    budget.header = {fileKey,version,size:info.size,prefix:headerDigest(head.subarray(0,length)),meta,complete,length,blocks,
      partial:meta ? head.subarray(0,length) : undefined};
    return { file, path, meta, budget };
  } catch (error) { await file.close(); throw error; }
}

export function commandReceipt(r: RecordLine): string | undefined {
  const p = r.payload;
  if (r.type !== 'response_item' || p.role !== 'user') return;
  const text = Array.isArray(p.content) ? p.content.map(c => c?.text).join('') : p.content;
  if (typeof text !== 'string' || !text.includes('"netCafeCommandId"')) return;
  try {
    const id = JSON.parse(text).netCafeCommandId;
    return typeof id === 'string' ? id : undefined;
  } catch { return; }
}

export const transition = (r: RecordLine) => r.type === 'event_msg' &&
  ['task_started','task_complete','turn_aborted','turn_failed','task_failed'].includes(r.payload.type);

// Look behind the tail only until the newest transition is known. Keep split JSON lines intact.
async function previousState(read: (at:number,length:number)=>Promise<Buffer>, before: number, limit:number,
  localReplies: boolean, partial?:string, receipt?: string): Promise<{ line?: Line; next?: number; partial?:string; receipt?: string }> {
  let right = before, suffix = Buffer.from(partial ?? '', 'base64');
  const floor = Math.max(0, before - limit);
  while (right > floor) {
    const left = Math.max(floor, right - chunkSize);
    const data = Buffer.concat([await read(left, right - left), suffix]);
    let end = data.lastIndexOf(10);
    while (end >= 0) {
      const prev = end === 0 ? -1 : data.lastIndexOf(10, end - 1);
      if (prev < 0 && left !== 0) break;
      const record = parseLine(data, prev + 1, end);
      if (record && transition(record)) return { line: { start: left + prev + 1, end: left + end + 1, record, commandId: receipt, stateOnly: true } };
      if (record && localReplies && !receipt) receipt = commandReceipt(record);
      end = prev;
    }
    // Include the first newline so the preceding block can complete this line.
    suffix = data.subarray(0, Math.min(end >= 0 ? end + 1 : data.length, maxLine + 1));
    right = left;
  }
  return { receipt, next: floor || undefined, partial: floor && suffix.length ? suffix.toString('base64') : undefined };
}

export async function readLines(file: FileHandle, cursor: Cursor, startedAt?: number, localReplies = false,
  legacyChange?: (lines: Line[], from: number, through: number) => number | undefined, budget:ReadBudget = {remaining:chunkSize}, retainHeader = false, captureHandoff = false,
  prefetch?: {through:number; record(at:number,data:Buffer):void}) {
  // Until the body reader takes over, a new file version must revalidate the header before reuse.
  if (!retainHeader && budget.header?.complete) delete budget.header.partial;
  const info = await file.stat({ bigint: true });
  const size = Number(info.size), fileKey = [info.dev, info.ino, info.birthtimeNs].join('/');
  const modified = [info.mtimeNs, info.ctimeNs].join('/');
  // Check the cached header against the blocks read by the body cursor.
  const blockDigest = (at:number, data:Buffer, previous?:string) => {
    const signature = digest(data);
    const header = budget.header;
    if (header?.blocks && at < header.length) {
      const length = Math.min(blockSize,header.length-at);
      const actual = data.length > length ? digest(data.subarray(0,length)) : signature;
      const expected = data.length < length ? previous : header.blocks[at/blockSize];
      if (expected !== undefined && actual !== expected) delete budget.header;
    }
    return signature;
  };
  const read = async (at:number,length:number) => {
    const data = await bytes(file,at,length);
    budget.remaining -= data.length;
    return data;
  };
  const bodyEnd = Math.min(size,prefetch?.through ?? size);
  const readBody = prefetch ? async (at:number,length:number) => {
    const data = await read(at,length);
    prefetch.record(at,data);
    return data;
  } : read;
  // Keep space for the two 192-byte cursor anchors after moving the playhead.
  const available = () => Math.max(0,budget.remaining - 384);
  const pending = {lines:[] as Line[],rewind:undefined,caughtUp:false,priorReceipt:undefined};
  if (available() < 384) return pending;
  const fingerprint = async (start: number, length: number) => digest(await read(start, length));
  const anchor = (end: number) => fingerprint(Math.max(0, end - 192), Math.min(end, 192));
  const changed = size !== cursor.size || modified !== cursor.modified;
  const replaced = (!!cursor.fileKey && fileKey !== cursor.fileKey) || size < (cursor.size ?? cursor.offset);
  const blocks = cursor.blocks?.slice() ?? [];
  let signed = cursor.signedEnd ?? 0;
  let mismatch: number | undefined = replaced ? 0 : cursor.rewindSearch?.block;
  if (!replaced && !cursor.blocks && cursor.size !== undefined && cursor.offset > 0 && legacyChange)
    cursor.legacyCheckEnd = cursor.offset;
  // An earlier release persisted the start of the split line, not the next block.
  if (cursor.legacyCheckEnd && (cursor.legacyScanAt ?? 0) % blockSize) {
    cursor.legacyScanAt = 0; cursor.legacyPartial = undefined; cursor.legacySkipping = false;
    blocks.length = 0; signed = 0; cursor.reviewLeft = 0;
  }
  if (!replaced && changed && cursor.head && await fingerprint(0,cursor.headLength!) !== cursor.head) mismatch = 0;
  if (!replaced && changed && cursor.anchor && cursor.anchorEnd! > signed && await anchor(cursor.anchorEnd!) !== cursor.anchor)
    mismatch ??= signed;
  if (blocks.length && (changed || (cursor.tailMismatch && !cursor.reviewLeft))) {
    if (cursor.reviewLeft) cursor.reviewAgain = true;
    else { cursor.reviewAt = 0; cursor.reviewLeft = blocks.length; }
  }
  for (let n = 0; mismatch === undefined && !cursor.legacyCheckEnd && n < 2 && cursor.reviewLeft; n++) {
    const index = (cursor.reviewAt ?? 0) % blocks.length, at = index * blockSize;
    if (available() < Math.min(blockSize, signed - at)) break;
    if (blockDigest(at,await read(at,Math.min(blockSize,signed-at)),blocks[index]) !== blocks[index]) {
      mismatch = Math.min(mismatch ?? at, at);
      break;
    }
    if (index === blocks.length-1) delete cursor.tailMismatch;
    cursor.reviewAt = index + 1;
    if (--cursor.reviewLeft === 0 && cursor.reviewAgain) {
      cursor.reviewLeft = blocks.length; cursor.reviewAt = 0; cursor.reviewAgain = false;
    }
  }
  // Do not overwrite a changed tail digest while earlier blocks are still under
  // review. The ordered sweep will rewind at the first differing block.
  if (changed) delete cursor.signingTail;
  let lastBlock = cursor.signingTail;
  let holdLastBlock = !!cursor.tailMismatch;
  const remainder = signed % blockSize;
  if (mismatch === undefined && !holdLastBlock && remainder && size > signed) {
    if (!lastBlock && available() >= remainder) lastBlock = await read(signed-remainder,remainder);
    if (lastBlock && blockDigest(signed-remainder,lastBlock,blocks.at(-1)) !== blocks.at(-1)) {
      cursor.tailMismatch = true;
      delete cursor.signingTail;
    }
    holdLastBlock = !lastBlock || !!cursor.tailMismatch;
  }

  // An old cursor has no digest for its middle. Compare already published events
  // as the baseline advances, without replaying lifecycle records on a touch/append.
  const buildAt = cursor.legacyScanAt ?? 0;
  let baseline: Buffer | undefined;
  let baselineRecords: Line[] = [];
  if (mismatch === undefined && cursor.legacyCheckEnd && buildAt < cursor.legacyCheckEnd) {
    lastBlock = undefined;
    cursor.signingTail = undefined;
    // Leave one block for header validation and a split record on upgrade polls.
    const buildBudget = size > cursor.offset ? 2*blockSize : chunkSize-blockSize;
    const length = Math.min(buildBudget,cursor.legacyCheckEnd-buildAt);
    const count = length <= available() ? length : Math.floor(available()/blockSize)*blockSize;
    baseline = await read(buildAt,count);
    if (legacyChange) {
      const first = buildAt - (cursor.legacyPartial?.length ?? 0);
      const data = cursor.legacyPartial?.length ? Buffer.concat([cursor.legacyPartial,baseline]) : baseline;
      const records: Line[] = [];
      let pos = 0, end: number;
      while ((end = data.indexOf(10,pos)) >= 0) {
        const record = !cursor.legacySkipping && parseLine(data,pos,end);
        if (record) records.push({start:first+pos,end:first+end+1,record});
        cursor.legacySkipping = false;
        pos = end + 1;
      }
      if (data.length-pos > maxLine) cursor.legacySkipping = true;
      cursor.legacyPartial = cursor.legacySkipping ? undefined : Buffer.from(data.subarray(pos));
      mismatch = legacyChange(records,first,first+pos);
      baselineRecords = records;
    }
    cursor.legacyScanAt = buildAt + baseline.length;
    for (let at = buildAt; at < cursor.legacyScanAt; at += blockSize)
      blocks[at/blockSize] = blockDigest(at,baseline.subarray(at-buildAt,at-buildAt+blockSize));
    signed = cursor.legacyScanAt;
    if (mismatch !== undefined && cursor.turnStarts) {
      const rewind = mismatch;
      const replayEnd = Math.min(size, Math.max(cursor.offset, cursor.offset + size - (cursor.size ?? size)));
      Object.assign(cursor, { generation:cursor.generation+1,legacyReplayEnd:replayEnd,legacyBudget:true,
        offset:signed,partial:cursor.legacyPartial ?? Buffer.alloc(0),skipping:!!cursor.legacySkipping,
        blocks,signedEnd:signed,fileKey,size,modified,reviewLeft:0,reviewAt:0,reviewAgain:false,
        replayTaskIndex:undefined,replaySequences:undefined,legacyScanAt:undefined,legacyCheckEnd:undefined,
        legacyPartial:undefined,legacySkipping:undefined,anchor:undefined });
      return { lines:baselineRecords.filter(l=>l.end>rewind),rewind,caughtUp:signed>=size,priorReceipt:undefined };
    }
    Object.assign(cursor,{blocks,signedEnd:signed,fileKey,size,modified});
    if (mismatch === undefined && signed < cursor.legacyCheckEnd && size === cursor.offset)
      return {lines:[] as Line[],rewind:undefined,caughtUp:false,priorReceipt:undefined};
  }
  if (mismatch !== undefined || (cursor.legacyScanAt ?? 0) >= (cursor.legacyCheckEnd ?? Infinity)) {
    delete cursor.legacyCheckEnd; delete cursor.legacyScanAt; delete cursor.legacyPartial; delete cursor.legacySkipping;
  }
  if (mismatch !== undefined) {
    lastBlock = undefined;
    cursor.signingTail = undefined;
    // Cursors predating lifecycle checkpoints rebuild turn ownership from the beginning.
    const block = cursor.turnStarts ? Math.floor(mismatch / blockSize) : 0;
    const at = block * blockSize, floor = Math.max(0,at-maxLine-1);
    let resume = cursor.rewindSearch?.block === at ? cursor.rewindSearch.before : at;
    while (resume > floor) {
      if (!available()) {
        cursor.rewindSearch = {block:at,before:resume};
        return pending;
      }
      const start = Math.max(floor,resume-Math.min(4096,available()));
      const newline = (await read(start,resume-start)).lastIndexOf(10);
      resume = start;
      if (newline >= 0) { resume += newline+1; break; }
    }
    delete cursor.rewindSearch;
    delete cursor.tailMismatch;
    holdLastBlock = false;
    const replayEnd = Math.min(size, Math.max(cursor.legacyReplayEnd ?? 0, cursor.offset, cursor.offset + size - (cursor.size ?? size)));
    Object.assign(cursor,newCursor(),{ offset:resume,generation:cursor.generation+1,legacyReplayEnd:replayEnd,
      replayTaskIndex:undefined,replaySequences:undefined,legacyCheckEnd:undefined,reviewAt:0,reviewLeft:0,reviewAgain:false,backtrack:undefined,backtrackReceipt:undefined,backtrackPartial:undefined });
    // Keep earlier blocks under review if the tail anchor found a change first.
    blocks.length = Math.min(block,blocks.length);
    signed = Math.min(signed,blocks.length * blockSize);
    cursor.reviewLeft = blocks.length;
    baseline = undefined;
  }
  delete cursor.prefix;
  delete cursor.prefixEnd;
  const cold = !cursor.fileKey && !cursor.offset && !cursor.generation && startedAt !== undefined &&
    Number(info.birthtimeMs) <= startedAt && bodyEnd > maxLine;
  if (cold) {
    cursor.offset = bodyEnd - chunkSize;
    cursor.skipping = (await readBody(cursor.offset - 1, 1))[0] !== 10;
  }
  const tailStart = cursor.offset, skipFirst = cursor.skipping;
  const tailBudget = baseline ? Math.max(0,chunkSize-blockSize-baseline.length) : cursor.legacyBudget ? chunkSize-blockSize : chunkSize;
  const lines: Line[] = [];
  let priorReceipt: string | undefined;
  const lookBehind = async (before:number) => {
    const state = await previousState(readBody,before,available(),localReplies,cursor.backtrackPartial,cursor.backtrackReceipt);
    cursor.backtrack = state.next;
    cursor.backtrackPartial = state.partial;
    cursor.backtrackReceipt = state.next === undefined ? undefined : state.receipt;
    if (state.line) lines.unshift(state.line);
    else if (state.next === undefined) priorReceipt = state.receipt;
  };
  if (cursor.backtrack !== undefined) await lookBehind(cursor.backtrack);
  const buf = await readBody(tailStart,cursor.backtrack !== undefined ? 0 : Math.max(0,Math.min(tailBudget,available(),bodyEnd-tailStart)));
  const from = tailStart - cursor.partial.length;
  cursor.offset += buf.length;
  if (cursor.legacyCheckEnd && buf.length) cursor.legacyCheckEnd = cursor.offset;
  const data = Buffer.concat([cursor.partial, buf]);
  let start = 0, end: number;
  while ((end = data.indexOf(10, start)) !== -1) {
    const record = !cursor.skipping && parseLine(data, start, end);
    if (record) {
      lines.push({ start: from + start, end: from + end + 1, record, ...(captureHandoff && {handoffLine:data.subarray(start,end+1)}) });
    }
    cursor.skipping = false;
    start = end + 1;
  }
  if (data.length - start > maxLine) cursor.skipping = true;
  cursor.partial = cursor.skipping ? Buffer.alloc(0) : Buffer.from(data.subarray(start));
  if (cold && (localReplies || !lines.some(l => transition(l.record)))) {
    await lookBehind(tailStart + (skipFirst ? data.indexOf(10) + 1 : 0));
    if (cursor.backtrack !== undefined) {
      lines.length = 0; cursor.offset = tailStart; cursor.partial = Buffer.alloc(0); cursor.skipping = skipFirst;
    }
  }
  if (cursor.offset > signed && !holdLastBlock && !cursor.legacyCheckEnd) {
    const from = signed - signed % blockSize;
    const through = cursor.offset;
    for (let at = from; at < through; at += blockSize) {
      const length = Math.min(blockSize, through-at);
      let data:Buffer;
      if (baseline && at >= buildAt && at + length <= buildAt + baseline.length)
        data = baseline.subarray(at-buildAt,at-buildAt+length);
      else if (at >= tailStart && at+length <= tailStart+buf.length)
        data = buf.subarray(at-tailStart,at-tailStart+length);
      else if (lastBlock && at+lastBlock.length === tailStart && at+length <= tailStart+buf.length)
        data = Buffer.concat([lastBlock,buf.subarray(0,at+length-tailStart)]);
      else {
        if (length > available()) break;
        data = await read(at,length);
      }
      blocks[at/blockSize] = blockDigest(at,data);
      cursor.signingTail = length < blockSize ? Buffer.from(data) : undefined;
      signed = at + length;
    }
  }
  cursor.blocks = blocks;
  cursor.signedEnd = signed;
  if (cursor.offset !== cursor.anchorEnd || mismatch !== undefined) {
    cursor.headLength = Math.min(cursor.offset, 192);
    cursor.head = await fingerprint(0, cursor.headLength);
    cursor.anchorEnd = cursor.offset;
    cursor.anchor = await anchor(cursor.offset);
  }
  cursor.fileKey = fileKey; cursor.size = size; cursor.modified = modified;
  return { lines, priorReceipt, rewind: mismatch !== undefined ? tailStart : undefined, caughtUp: cursor.backtrack === undefined && cursor.offset >= size };
}

async function* rollouts(dir: string, warn: (error: unknown) => void): AsyncGenerator<string> {
  try {
    for await (const e of await opendir(dir)) {
      if (e.isDirectory()) yield* rollouts(join(dir, e.name), warn);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) yield join(dir, e.name);
    }
  } catch (err) {
    if (!['ENOENT','EACCES','EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    warn(err);
  }
}

export class JsonlDiscovery {
  warning?: string;
  private nextFull = 0;
  private files = new Map<string, string>();
  requestFull() { this.nextFull = 0; }
  async discover(home: string, since: number, tracked: Iterable<string>, sleepingPaths: ReadonlySet<string> = new Set(), budgets?:ScanBudgets) {
    this.warning = undefined;
    const result = new Map<string, Thread>(), followed = new Set(tracked), pinned = new Set(followed);
    if (budgets) for (const [path,budget] of budgets) if (budget.header?.partial && !budget.header.complete) pinned.add(path);
    const paths = new Set(pinned);
    const now = Date.now(), root = join(home, 'sessions');
    const full = now >= this.nextFull;
    const dirs = full ? [root] : [now, now - 86400000].map(time => {
      const day = new Date(time);
      return join(root, String(day.getFullYear()), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0'));
    });
    if (full) this.files.clear();
    for (const dir of dirs) {
      let safeDir: string;
      try { safeDir = realpathWithin(root,dir); }
      catch (err) {
        if ((err as {status?:number}).status !== 400) this.warning = String(err);
        continue;
      }
      for await (const path of rollouts(safeDir, err => { this.warning = String(err); })) {
        paths.add(path);
        const name = basename(path, '.jsonl');
        const id = name.match(/([a-z0-9]{8}-[a-z0-9-]{27,})$/i)?.[1] ??
          name.replace(/^rollout-(?:\d{4}-\d{2}-\d{2}(?:T\d{2}-\d{2}-\d{2})?-)?/, '');
        if (id) this.files.set(id, path);
      }
    }
    if (full) this.nextFull = now + 45000;
    const load = async (path: string, ancestor = false) => {
      try {
        const safe = sessionPath(home, path);
        const { mtimeMs: updated } = await stat(safe);
        if (!ancestor && updated < since && !followed.has(path) && (!pinned.has(path) || updated < now-86400000)) return;
        const { file, meta: p } = await openRollout(home, safe,undefined,budgets);
        await file.close();
        if (typeof p?.id !== 'string') return;
        result.set(p.id, { id: p.id, path: safe, ...sourceInfo(p.source), closed: false,
          title: p.name || p.title || '', cwd: p.cwd, updated, model: p.model, effort: p.reasoning_effort, metadataSource: 'jsonl' });
        this.files.set(p.id, safe);
      } catch (error) {
        if (!(error instanceof HeaderPending) && (error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as {status?:number}).status !== 400) this.warning = String(error);
      }
    };
    for (const path of paths) if (full || !sleepingPaths.has(path)) await load(path);
    for (const t of result.values()) {
      const parent = t.parent && !result.has(t.parent) && this.files.get(t.parent);
      if (parent) await load(parent, true);
    }
    return result;
  }
}
