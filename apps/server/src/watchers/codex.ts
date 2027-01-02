import { existsSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from '@pixel-net-cafe/config';
import { DEFAULT_ROOM_ID, type AgentEvent, type CodexWatchAutoRoomPolicy, type CodexWatcherStatus, type Room, type Task } from '@pixel-net-cafe/shared';
import type { RoomManager } from '../rooms/index.js';
import { redact, redactText } from '../security/redact.js';
import { directoryKey, within } from '../security/policy.js';
import { ApiError } from '../errors.js';
import { codexTokenInfo } from '../usage/index.js';
import type { Boundary as MeterBoundary } from '../usage/cli.js';
import { beginRolloutScan, checkHandoffLine, commandReceipt, hasVerifiedHeader, HeaderPending, IndexCatalog, JsonlDiscovery, newCursor, openRollout, sessionPath, readLines, RolloutProof, sourceInfo, transition, type Cursor, type RecordLine, type ScanBudgets, type Thread } from './source.js';

type Scope = ReturnType<RoomManager['scope']>;
type OpenRollout = Awaited<ReturnType<typeof openRollout>>;
type Takeover = { cursor: Cursor; since: number; version: string };
type FirstBatch = { cursor: Cursor; chunk: Awaited<ReturnType<typeof readLines>>; activityAt: number };
type PendingBatch = FirstBatch & { path: string; since?: number; start?: number; fileKey: string; version: string; size: number; through: number; ready: boolean;
  proof:RolloutProof; review?:boolean; mixed?:boolean; publicationProof?:RolloutProof };
type Boundary = { path: string; fileKey: string; offset: number };
type Archive = { root: string; parent: string | null };
type Owner = { turn: string | null; started: number; turnCount: number; thread: string; task: string; status: string; ended: number | null; boundary: string | null };
class OwnershipChanged extends Error {}
type LegacyReply = { text: string; started: number | null; ended: number };
type TurnBinding = { taskId:string|null; active:boolean; terminal:boolean; staleReleased?:boolean; turnId?:string; lastMessage?:string };
const turnBinding = ({taskId,active,terminal,staleReleased,turnId,lastMessage}: TurnBinding): TurnBinding =>
  ({taskId,active,terminal,staleReleased,turnId,lastMessage});
type Observed = { thread?: Thread; titleVerified?: boolean; verifiedCwd?: string; turnId?: string; turnOrdinal?: number; staleReleased?: boolean; commandTurn?: boolean; legacyReplies?: LegacyReply[]; replyTurnStart?: number; replayTurn?: TurnBinding;
  ownerTask?: string; ownerSince?: number; lastMessage?: string; title: string; model?: string; effort?: string; catalogModel?: string; catalogEffort?: string };
type Follow = Observed & {
  id: string; roomId: string; path: string; cursor: Cursor; lastActivity: number; lastMessage?: string;
  active: boolean; terminal: boolean; taskId: string | null;
};
type Saved = { thread_id: string; room_id: string; path: string; byte_offset: number; skipping: number;
  active: number; terminal: number; task_id: string | null; last_activity: number; metadata: string };
function restore(row: Saved): Follow {
  const { position, ...metadata } = JSON.parse(row.metadata);
  if (position?.legacyPartial) position.legacyPartial = Buffer.from(position.legacyPartial,'base64');
  return { ...metadata, id: row.thread_id, roomId: row.room_id, path: row.path,
    cursor: { ...newCursor(), size: row.byte_offset || undefined, ...position, offset: row.byte_offset, skipping: !!row.skipping }, active: !!row.active,
    terminal: !!row.terminal, taskId: row.task_id, lastActivity: row.last_activity };
}
const transient = (err: unknown) => /BUSY|LOCKED|EACCES|EPERM|ENOENT|database is locked|locking protocol/i
  .test(String(err) + (err as NodeJS.ErrnoException)?.code);
const clean = (v: unknown, max = 2000) => typeof v === 'string' ? redactText(v).trim().slice(0, max) : '';
const headline = (v: unknown) => clean(v).split(/\r?\n/).find(Boolean)?.trim().slice(0, 200) || '';
const summary = (v: unknown) => clean(typeof v === 'string' ? v : JSON.stringify(redact(v)), 3000);
const watchEventPrefix = (room: string, thread: string) => (room === DEFAULT_ROOM_ID ? '' : room + ':') + 'watch:' + thread + ':';
const terminalStatus = (type: string) => type === 'task_complete' ? 'completed' : type === 'turn_aborted' ? 'cancelled' :
  type === 'turn_failed' || type === 'task_failed' ? 'failed' : undefined;

function activity({ type, payload: p }: RecordLine): Pick<AgentEvent, 'type' | 'payload'> | undefined {
  if (type === 'response_item') {
    switch (p.type) {
      case 'function_call': case 'custom_tool_call':
        return { type: 'tool_start', payload: { id: clean(p.call_id), name: clean(p.name), arguments: summary(p.arguments ?? p.input) } };
      case 'function_call_output': case 'custom_tool_call_output':
        return { type: 'tool_end', payload: { id: clean(p.call_id), output: summary(p.output) } };
      case 'message': {
        if (!['user','assistant'].includes(p.role)) return;
        const text = Array.isArray(p.content) ? p.content.map(c => clean(c?.text)).filter(Boolean).join('\n') : clean(p.content);
        if (text) return { type: 'message', payload: { role: p.role, text: clean(text) } };
      }
    }
  }
  if (type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'Plan')
    return { type: 'plan_update', payload: { text: summary(p.item.text ?? p.item.plan) } };
}

export class CodexAutoWatcher {
  private readonly home: string;
  private readonly sourceKey: string;
  private readonly startedAt = Date.now();
  private timer?: NodeJS.Timeout;
  private scanning?: Promise<CodexWatcherStatus>;
  private replaying?: Promise<CodexWatcherStatus>;
  private running = false;
  private autoRoomPolicy: CodexWatchAutoRoomPolicy;
  private lastScanAt: number | null = null;
  private error: string | null = null;
  private followed = new Map<string, Follow>();
  private cancellation = new AbortController();
  private nextHistory = 0;
  private discovery = new JsonlDiscovery();
  private budgets: ScanBudgets = new Map();
  private paths = new Map<string, string>();
  private ownerChecks = new Map<string, { owner:Owner; prior:Owner[]; descendantSince?: number; path: string; cursor: Cursor; starts: number; priorTurnEnded: boolean; priorIndex: number; priorEnds: number;
    witnesses:RolloutProof; witnessVersion:string;
    match?: { fileKey: string; version: string; size: bigint; line: Buffer; checked: number; reviewVersion?:string; causal?:RolloutProof; takeover: Takeover } }>();
  private pendingStarts = new Map<string, PendingBatch>();
  private pendingFamilies = new Map<string, { paths: Map<string,string>; until: number }>();
  private archived = new Map<string,Archive>();
  constructor(private config: Config, private rooms: RoomManager, private index = new IndexCatalog()) {
    this.autoRoomPolicy = config.codexWatchAutoRoomPolicy;
    this.home = resolve(config.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'));
    this.sourceKey = directoryKey(this.home);
    if (config.codexWatchMode === 'auto') rooms.meter = {home:this.home,boundary:id => rooms.watchBoundary?.(id) ??
      this.db.prepare(`select path, byte_offset as offset, json_extract(metadata,'$.position.fileKey') as fileKey
        from codex_watch_cursors where thread_id=?`).get(id) as MeterBoundary | undefined};
    rooms.onWatcherReplay = () => { if (this.running) void this.queueScan('replay'); };
    rooms.watchBoundary = id => {
      const candidate = this.paths.get(id);
      if (!this.running || !candidate) return;
      try {
        const path = sessionPath(this.home, candidate);
        const st = statSync(path, { bigint: true });
        return { path, fileKey: [st.dev, st.ino, st.birthtimeNs].join('/'), offset: Number(st.size) };
      } catch { return; }
    };
  }
  status(): CodexWatcherStatus {
    const live = [...this.followed.values()].filter(s => !s.staleReleased);
    return { mode: this.config.codexWatchMode, autoRoomPolicy: this.autoRoomPolicy, running: this.running, trackedRooms: new Set(live.map(t => t.roomId)).size,
      trackedWorkers: live.filter(t => t.active && t.taskId).length, lastScanAt: this.lastScanAt, error: this.error };
  }
  setAutoRoomPolicy(policy: CodexWatchAutoRoomPolicy) {
    if (policy === this.autoRoomPolicy) return this.scan();
    this.autoRoomPolicy = policy;
    const result = this.running ? this.queueScan('policy') : Promise.resolve(this.status());
    this.rooms.notify();
    return result;
  }
  start() {
    if (this.config.codexWatchMode !== 'auto' || this.running) return;
    this.db.transaction(() => {
      const keys = this.db.prepare('select distinct codex_home from codex_watch_archives').pluck().all() as string[];
      for (const key of keys) if (key !== this.sourceKey && directoryKey(key) === this.sourceKey) {
        this.db.prepare(`insert or ignore into codex_watch_archives(codex_home,thread_id,archived_root,parent_thread_id)
          select ?,thread_id,archived_root,parent_thread_id from codex_watch_archives where codex_home=?`).run(this.sourceKey,key);
        this.db.prepare('delete from codex_watch_archives where codex_home=?').run(key);
      }
      const exclusions = this.db.prepare('select thread_id,archived_root as root,parent_thread_id as parent from codex_watch_archives where codex_home=?')
        .all(this.sourceKey) as (Archive & {thread_id:string})[];
      this.archived = new Map(exclusions.map(({thread_id,root,parent}) => [thread_id,{root,parent}]));
    })();
    this.cancellation = new AbortController();
    this.running = true;
    void this.scan();
    this.timer = setInterval(() => void this.scan(), this.config.codexWatchPollMs).unref();
  }
  async stop() {
    this.running = false;
    this.cancellation.abort();
    clearInterval(this.timer);
    await this.scanning;
    await this.index.close();
    this.reconcile(Date.now() - this.config.codexWatchActiveWindowMs);
    this.followed.clear();
    this.paths.clear();
    this.budgets.clear();
    this.ownerChecks.clear();
    this.pendingStarts.clear();
    this.pendingFamilies.clear();
    this.archived.clear();
  }
  scan() {
    if (!this.running) return Promise.resolve(this.status());
    // The command may return and its worker append after an immediate replay has passed that file.
    if (this.scanning && this.scanning !== this.replaying) return this.scanning;
    return this.queueScan();
  }
  private queueScan(reason: 'scan' | 'policy' | 'replay' = 'scan') {
    const scan: Promise<CodexWatcherStatus> = Promise.resolve(this.scanning).then(async () => {
      if (!this.running) return this.status();
      if (reason === 'replay') this.replaying = scan;
      if (reason === 'policy') this.discovery.requestFull();
      const previous = this.status();
      this.error = null;
      try { await this.poll(); } catch (err) { this.error = clean(String(err), 500); }
      this.lastScanAt = Date.now();
      const next = this.status();
      if (reason === 'policy' || previous.trackedRooms !== next.trackedRooms || previous.trackedWorkers !== next.trackedWorkers || previous.error !== next.error)
        this.rooms.notify();
      return next;
    }).finally(() => {
      if (this.replaying === scan) this.replaying = undefined;
      if (this.scanning === scan) this.scanning = undefined;
    });
    return this.scanning = scan;
  }
  private get db() { return this.rooms.db.sqlite; }
  managesCursor(key:string | null, path:string | null) {
    if (key) return key === this.sourceKey;
    return !!path && within(join(this.sourceKey,'sessions'),directoryKey(path));
  }
  managesWatchTask(id:string) {
    const row = this.db.prepare(`select coalesce(json_extract(t.request,'$.sourceKey'),
      case when c.thread_id is not null then json_extract(c.metadata,'$.sourceKey') else json_extract(root.metadata,'$.sourceKey') end) as sourceKey,
      coalesce(c.path,root.path) as path
      from tasks t join rooms r on r.id=t.room_id left join codex_watch_cursors c on c.task_id=t.id and c.room_id=r.id
      left join codex_watch_cursors root on root.thread_id=r.external_thread_id and root.room_id=r.id where t.id=?`)
      .get(id) as {sourceKey:string | null;path:string | null};
    return this.managesCursor(row.sourceKey,row.path);
  }
  private ownerHistory(ids?: string[]) {
    return this.db.prepare(`select s.external_session_id as thread,t.id as task,t.status,t.completed_at as ended,
      json_extract(t.request,'$.watchBoundary') as boundary,json_extract(t.request,'$.watchTurnId') as turn,
      t.started_at as started,coalesce(json_extract(t.request,'$.watchTurnCount'),0) as turnCount
      from tasks t join sessions s on t.session_id=s.id where s.external_session_id is not null and t.status<>'queued'
      and coalesce(json_extract(t.request,'$.externalSource'),'')<>'codex-watch'
      ${ids ? 'and s.external_session_id in (select value from json_each(?))' : ''}
      order by t.completed_at is null,t.completed_at,t.rowid`).all(...(ids ? [JSON.stringify(ids)] : [])) as Owner[];
  }
  private restore(row: Saved) {
    const s = restore(row);
    if (s.staleReleased === undefined && !s.active && !s.terminal && s.taskId &&
        this.rooms.scope(s.roomId).manager.watchTaskStatus(s.id,s.taskId) === 'cancelled') {
      s.staleReleased = true;
      this.save(s);
    }
    return s;
  }
  private reconcile(since: number) {
    const otherSources = this.db.prepare(`select thread_id,path,json_extract(metadata,'$.sourceKey') as sourceKey
      from codex_watch_cursors where json_extract(metadata,'$.sourceKey') is not ?`).all(this.sourceKey) as
      {thread_id:string;path:string;sourceKey:string | null}[];
    const foreign = new Set(otherSources.filter(row => !this.managesCursor(row.sourceKey,row.path)).map(row => row.thread_id));
    for (const id of foreign) this.followed.delete(id);
    const rows = this.db.prepare(`select c.* from codex_watch_cursors c join rooms r on r.id=c.room_id where r.status='active'
      and (c.active=1 or (c.byte_offset=0 and c.task_id is null and c.terminal=0) or json_extract(c.metadata,'$.position.backtrack')>0 or json_extract(c.metadata,'$.position.reviewLeft')>0
        or json_extract(c.metadata,'$.position.signedEnd')<c.byte_offset or json_extract(c.metadata,'$.position.legacyReplayEnd')>0
        or json_extract(c.metadata,'$.position.legacyCheckEnd')>0 or (c.last_activity>=? and coalesce(json_extract(c.metadata,'$.staleReleased'),0)=0))`)
      .all(since) as Saved[];
    const valid = new Set<string>(), roots = new Set<string>();
    for (const row of rows) {
      if (foreign.has(row.thread_id)) continue;
      const scope = this.rooms.scope(row.room_id);
      let state = this.followed.get(row.thread_id);
      if (!state || state.roomId !== row.room_id || state.active !== !!row.active || state.taskId !== row.task_id) {
        state = this.restore(row);
        this.followed.set(row.thread_id, state);
      }
      if (!row.active) continue;
      const status = row.task_id && scope.manager.watchTaskStatus(row.thread_id, row.task_id);
      if (row.task_id && !row.terminal && (status === 'running' || status === 'waiting')) valid.add(row.task_id);
      else if (!row.task_id && !row.terminal && this.rooms.findOwnerRoomByCommanderThread(row.thread_id)?.id === row.room_id) {
        roots.add(row.thread_id);
        scope.agents.holdCommander('codex-watch');
      } else {
        state.active = false; state.terminal = true;
        if (!status) state.taskId = null;
        this.save(state);
      }
    }
    const tasks = this.db.prepare("select id,room_id from tasks where status in ('running','waiting') and json_extract(request,'$.externalSource')='codex-watch'")
      .all() as { id: string; room_id: string }[];
    for (const task of tasks) if (!valid.has(task.id) && this.managesWatchTask(task.id) && this.rooms.get(task.room_id).status === 'active') {
      this.rooms.scope(task.room_id).manager.finishExternal(task.id, { status: 'failed', unconfirmed:true, message: '监听游标已失联' });
    }
    // In-memory state must also follow a durable cursor deleted between scans.
    for (const [id, s] of this.followed) if (s.active && (s.taskId ? !valid.has(s.taskId) : !roots.has(id))) {
      if (!s.taskId && this.rooms.get(s.roomId).status === 'active') this.rooms.scope(s.roomId).agents.releaseCommander('codex-watch');
      s.active = false; s.terminal = true;
      this.followed.delete(id);
    }
    return foreign;
  }
  private updateArchives(threads: ReadonlyMap<string,Thread>) {
    if (!this.archived.size && ![...threads.values()].some(t => t.archived)) return;
    const children = new Map<string,string[]>(), parents = new Map<string,string | null>();
    const causes = new Map<string,string | null>();
    for (const id of new Set([...threads.keys(),...this.archived.keys()])) {
      const t = threads.get(id), saved = this.archived.get(id);
      // Old exclusions have only the cause. It still witnesses ancestry if the index loses its edge.
      const parent = t?.parent ?? saved?.parent ?? (saved && saved.root !== id ? saved.root : null);
      parents.set(id,parent);
      if (parent) {
        const siblings = children.get(parent);
        if (siblings) siblings.push(id); else children.set(parent,[id]);
      }
      if (t?.archived || (saved?.root === id && t?.archived !== false)) causes.set(id,id);
      else if (!parent && t?.archived === false && !t.ignored) causes.set(id,null);
    }
    const propagate = (queue: string[]) => {
      for (let i=0; i<queue.length; i++) {
        const id = queue[i], cause = causes.get(id)!;
        for (const child of children.get(id) ?? []) if (!causes.has(child)) {
          const entry = threads.get(child);
          if (cause === null && (entry?.archived !== false || entry.ignored)) continue;
          causes.set(child,cause);
          queue.push(child);
        }
      }
    };
    propagate([...causes.keys()]);
    // A changed edge ending at a missing parent cannot establish a new, unarchived family.
    const unresolved:string[] = [];
    for (const [id,saved] of this.archived) if (!causes.has(id) && threads.get(saved.root)?.archived !== false) {
      causes.set(id,saved.root);
      parents.set(id,saved.parent);
      unresolved.push(id);
    }
    propagate(unresolved);
    const next = new Map<string,Archive>();
    for (const [id,root] of causes) if (root) next.set(id,{root,parent:parents.get(id) ?? null});
    this.db.transaction(() => {
      const remove = this.db.prepare('delete from codex_watch_archives where codex_home=? and thread_id=?');
      const save = this.db.prepare('insert or replace into codex_watch_archives(codex_home,thread_id,archived_root,parent_thread_id) values(?,?,?,?)');
      for (const id of this.archived.keys()) if (!next.has(id)) remove.run(this.sourceKey,id);
      for (const [id,entry] of next) {
        const saved = this.archived.get(id);
        if (saved?.root !== entry.root || saved.parent !== entry.parent) save.run(this.sourceKey,id,entry.root,entry.parent);
      }
    })();
    this.archived = next;
  }
  private async discover(since: number, sleepers: Map<string,Saved>, full: boolean) {
    const path = join(this.home, 'state_5.sqlite');
    const pendingPaths = new Map<string,string>();
    for (const family of this.pendingFamilies.values()) for (const [id,path] of family.paths) pendingPaths.set(id,path);
    const ids = [...this.followed.keys(), ...sleepers.keys(), ...pendingPaths.keys()];
    if (existsSync(path)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return { threads: await this.index.read(path, since, ids, this.cancellation.signal, rows => this.updateArchives(rows)), indexed: true }; }
        catch (err) {
          if (!this.running) throw err;
          if (!attempt && transient(err)) { await delay(25); continue; }
          this.error = '索引降级，使用 JSONL：' + clean(String(err), 300);
          break;
        }
      }
    } else if (existsSync(this.home)) {
      try { await this.index.cleanup(this.home); }
      catch (err) { this.error = '私有索引清理：' + clean(String(err), 300); }
    }
    const tracked = [...pendingPaths.values(), ...[...this.followed.values()].map(s => s.path)];
    const archivedRoots = this.db.prepare(`select c.path, c.byte_offset, r.archived_at
      from codex_watch_cursors c join rooms r on r.id=c.room_id and r.external_thread_id=c.thread_id
      where r.status='archived' and r.archive_reason='completed'`).all() as
      {path:string;byte_offset:number;archived_at:number}[];
    for (const root of archivedRoots) {
      const file = await stat(root.path).catch(() => undefined);
      if (file && (file.size > root.byte_offset || file.mtimeMs >= root.archived_at)) tracked.push(root.path);
    }
    const paths = new Set([...sleepers.values()].map(s => s.path));
    if (full) tracked.push(...paths);
    const threads = await this.discovery.discover(this.home, since, tracked, paths,this.budgets);
    if (this.discovery.warning) this.error = [this.error, clean(this.discovery.warning,500)].filter(Boolean).join('；');
    return { threads, indexed: false };
  }
  private async afterOwner(t: Thread, owner: Owner, opened: OpenRollout, descendant = false, prior: Owner[] = [], descendantSince?: number) {
    let saved = this.ownerChecks.get(t.id);
    if (!saved || !isDeepStrictEqual(saved.owner,owner) || !isDeepStrictEqual(saved.prior,prior) ||
        saved.path !== opened.path || saved.descendantSince !== descendantSince)
      saved = undefined;
    const header = opened.budget.header!;
    const match = saved?.match;
    if (match) {
      if (match.fileKey === header.fileKey && match.version === header.version)
        return { ...match.takeover, cursor: { ...match.takeover.cursor } };
      if (match.fileKey === header.fileKey && header.size >= match.size) {
        if (match.reviewVersion !== header.version) {
          match.reviewVersion = header.version;
          match.checked = 0;
          if (match.causal) match.causal.checked = 0;
        }
        let valid:boolean | undefined;
        if (match.causal) valid = await match.causal.verify(opened.file,opened.budget);
        else {
          match.checked = await checkHandoffLine(opened.file,opened.budget,match.takeover.cursor.offset,match.line,match.checked);
          valid = match.checked < 0 ? false : match.checked === match.line.length ? true : undefined;
        }
        if (valid === undefined) return;
        if (valid) {
          Object.assign(match,{checked:0,version:header.version,size:header.size});
          match.takeover.version = header.version;
          return { ...match.takeover, cursor: { ...match.takeover.cursor } };
        }
      }
      // Restart at the owner's actual boundary if the matched record or file changed.
      saved = undefined;
      this.ownerChecks.delete(t.id);
    }
    if (!saved) {
      const cursor = newCursor();
      const boundary: Boundary | null = owner.boundary && JSON.parse(owner.boundary);
      if (boundary?.path === opened.path) {
        cursor.fileKey = boundary.fileKey;
        cursor.offset = boundary.offset;
      }
      saved = { owner,prior,descendantSince,path:opened.path,cursor,starts:0,priorTurnEnded:false,priorIndex:0,priorEnds:0,
        witnesses:new RolloutProof(),witnessVersion:header.version };
    }
    const check = { ...saved, cursor: { ...saved.cursor } };
    delete check.match;
    const { cursor } = check;
    const generation = cursor.generation;
    const chunk = await readLines(opened.file,cursor,undefined,false,undefined,opened.budget,this.autoRoomPolicy === 'subagents',true);
    if (generation !== cursor.generation) Object.assign(check, { starts:0,priorTurnEnded:false,priorIndex:0,priorEnds:0,
      witnesses:new RolloutProof(),witnessVersion:header.version });
    const boundary: Boundary | null = owner.boundary && JSON.parse(owner.boundary);
    const exact = boundary?.path === opened.path && boundary.fileKey === cursor.fileKey && !cursor.generation;
    const qualifies = (line: typeof chunk.lines[number]) => {
      const { record } = line;
      const time = Date.parse(record.timestamp ?? '');
      const terminal = record.type === 'event_msg' && ['task_complete','turn_aborted','task_failed','turn_failed'].includes(record.payload.type);
      // An end at the handoff belongs to one bridge only, in run order.
      if (!exact && prior.length) {
        while (check.priorIndex < prior.length && time > prior[check.priorIndex].ended!) {
          check.priorIndex++; check.priorEnds = 0;
        }
        const previous = prior[check.priorIndex];
        if (previous && time <= previous.ended!) {
          if (terminal && time >= previous.started && ++check.priorEnds >= Math.max(1,previous.turnCount)) {
            check.priorIndex++; check.priorEnds = 0;
          }
          return false;
        }
      }
      if (!exact && !descendant && terminal && time >= owner.started && time <= owner.ended!) check.priorTurnEnded = true;
      if (!(record.type === 'event_msg' && record.payload.type === 'task_started') && !(descendant && record.type === 'session_meta')) return false;
      if (descendant) return descendantSince === undefined ? time > owner.ended! : time >= descendantSince;
      if (exact) return line.start >= boundary!.offset;
      const ordinal = time >= owner.started ? ++check.starts : 0;
      if (time !== owner.ended) return time > owner.ended!;
      if (owner.turn && record.payload.turn_id) return record.payload.turn_id !== owner.turn;
      return owner.turnCount ? ordinal > owner.turnCount : check.priorTurnEnded;
    };
    const start = chunk.lines.find(line => {
      const {priorIndex,priorEnds,priorTurnEnded,starts} = check;
      const accepted = qualifies(line);
      if (!exact && !descendant && (accepted || priorIndex !== check.priorIndex || priorEnds !== check.priorEnds ||
          priorTurnEnded !== check.priorTurnEnded || (owner.turnCount && starts !== check.starts))) {
        check.witnesses.addLine(line.start,line.handoffLine!);
      }
      return accepted;
    });
    if (start) {
      const takeover = { cursor: { ...newCursor(), fileKey: header.fileKey, generation: cursor.generation, offset: start.start },
        since: Date.parse(start.record.timestamp ?? '') || owner.ended!, version:header.version };
      const causal = !exact && !descendant && (prior.length > 0 ||
        (Date.parse(start.record.timestamp ?? '') === owner.ended && !(owner.turn && start.record.payload.turn_id)));
      const verified = !causal || check.witnessVersion === header.version;
      this.ownerChecks.set(t.id, { ...check, match: { fileKey: header.fileKey, version:verified ? header.version : '', size:header.size,
        line:Buffer.from(start.handoffLine!),checked:0,causal:causal ? check.witnesses : undefined,takeover } });
      if (!verified) return;
      return { ...takeover, cursor: { ...takeover.cursor } };
    }
    this.ownerChecks.set(t.id, check);
  }
  private releaseObserved(id: string) {
    const state = this.followed.get(id);
    if (!state) return;
    if (state.active && this.rooms.get(state.roomId).status === 'active') {
      const scope = this.rooms.scope(state.roomId);
      scope.events.atomic(() => {
        const row = this.db.prepare(`select path,json_extract(metadata,'$.sourceKey') as sourceKey,task_id
          from codex_watch_cursors where thread_id=? and room_id=?`).get(id,state.roomId) as
          {path:string;sourceKey:string|null;task_id:string|null} | undefined;
        if (!row || row.task_id !== state.taskId || !this.managesCursor(row.sourceKey,row.path)) return;
        this.finish(scope,state,'cancelled');
        this.save(state);
      });
    }
    this.followed.delete(id);
  }
  private async archiveObserved(id: string) {
    const duplicate = this.rooms.findOwnerRoomByCommanderThread(id);
    if (!duplicate?.autoManaged) return;
    if (this.rooms.hasIndependentWork(duplicate.id)) return;
    await this.rooms.archive(duplicate.id);
    // Preserve historical identity in sessions; release only this observer-created binding.
    this.db.prepare('update rooms set external_thread_id=null where id=?').run(duplicate.id);
    for (const [key, s] of this.followed) if (s.roomId === duplicate.id) this.followed.delete(key);
  }
  private async poll() {
    const budgets = this.budgets;
    beginRolloutScan(budgets);
    const continuingHeaders = new Set([...budgets].filter(([,b]) => b.header && !b.header.complete).map(([path]) => path));
    const since = Date.now() - this.config.codexWatchActiveWindowMs;
    for (const [id,family] of this.pendingFamilies) if (family.until < Date.now()) this.pendingFamilies.delete(id);
    const foreign = this.reconcile(since);
    const full = Date.now() >= this.nextHistory;
    if (full) this.nextHistory = Date.now() + 45000;
    const sleepingRows = this.db.prepare(`select c.* from codex_watch_cursors c join rooms r on r.id=c.room_id
      where r.status='active' and c.active=0 and c.terminal=0 and json_extract(c.metadata,'$.position.backtrack') is null
      and coalesce(json_extract(c.metadata,'$.position.signedEnd'),c.byte_offset)>=c.byte_offset
      and json_extract(c.metadata,'$.position.legacyReplayEnd') is null and json_extract(c.metadata,'$.position.legacyCheckEnd') is null
      and coalesce(json_extract(c.metadata,'$.position.reviewLeft'),0)=0 and (c.task_id is not null or json_extract(c.metadata,'$.staleReleased')=1)`).all() as Saved[];
    const sleepers = new Map(sleepingRows.filter(row => !foreign.has(row.thread_id)).map(row => [row.thread_id,row]));
    for (const [id,row] of sleepers) {
      if (full) this.followed.set(id, this.restore(row));
      else this.followed.delete(id);
    }
    const known = new Map<string, Thread>();
    for (const s of this.followed.values()) {
      const root = this.rooms.get(s.roomId).externalThreadId;
      known.set(s.id, s.thread ? { ...s.thread, ...(!s.verifiedCwd && {rollbackCwd:'unverified' as const}) } : { id: s.id, path: s.path, parent: s.id === root ? null : root,
        updated: s.lastActivity, closed: false, ignored: false, title: s.title, cwd: '' });
    }
    const defer = (candidate: Thread, chain: Thread[]) => {
      const previous = this.pendingFamilies.get(candidate.id);
      this.pendingFamilies.set(candidate.id, { paths:new Map(chain.map(t => [t.id,t.path])),
        until:Math.max(previous?.until ?? Date.now()+86400000,candidate.updated+86400000) });
    };
    const threads = new Map(known);
    try {
      const dormant = new Set<string>();
      try {
        const discovered = await this.discover(since,sleepers,full);
        for (const [id,t] of discovered.threads) {
          if (foreign.has(id)) continue;
          const sleeping = sleepers.get(id);
          if (sleeping && !full) {
            if (!discovered.indexed || t.updated <= (JSON.parse(sleeping.metadata).thread?.updated ?? sleeping.last_activity)) dormant.add(id);
            else this.followed.set(id,this.restore(sleeping));
          }
          if (!discovered.indexed && !t.parent) t.parent = known.get(id)?.parent ?? null;
          threads.set(id,t);
        }
      } catch (err) { this.error = clean(String(err), 500); }
      if (!this.running) return;
      for (const t of threads.values()) if (this.archived.has(t.id)) t.ignored = true;
      const declaredParents = new Map([...threads.values()].map(t => [t.id,t.parent]));
      const history = this.ownerHistory();
      const owners = new Map(history.map(o => [o.thread, o]));
      const blocked = new Set<string>(), initial = new Map<string, Takeover>();
      for (const [id, owner] of owners) {
        if (foreign.has(id)) continue;
        const t = threads.get(id);
        if (!t) {
          if (owner.ended === null) blocked.add(id);
          continue;
        }
        if (owner.ended === null) {
          blocked.add(id);
          if (t.path) this.paths.set(id, resolve(this.home, t.path));
          continue;
        }
        const accepted = this.followed.get(id)?.ownerTask ?? (this.db.prepare(
          "select json_extract(c.metadata,'$.ownerTask') as task from codex_watch_cursors c join rooms r on r.id=c.room_id where c.thread_id=? and r.status='active'"
        ).get(id) as {task: string | null} | undefined)?.task;
        if (accepted === owner.task) { t.parent = null; continue; }
        try {
          const opened = await openRollout(this.home,t.path,id,budgets);
          try {
            const prior = history.filter(o => o.thread === id && o.task !== owner.task && o.ended !== null &&
              o.ended >= owner.started);
            const cursor = await this.afterOwner(t, owner, opened, false, prior);
            if (cursor) { initial.set(id,cursor); t.parent = null; }
            else blocked.add(id);
          } finally { await opened.file.close(); }
        } catch (err) { blocked.add(id); if (err instanceof HeaderPending) defer(t,[t]); else this.error = clean(String(err), 500); }
      }
      for (const id of blocked) {
        this.releaseObserved(id);
        if (owners.get(id)?.ended === null) await this.archiveObserved(id);
      }
      const synced = new Set<string>();
      for (const t of [...threads.values()].sort((a,b) => Number(!!a.parent) - Number(!!b.parent))) {
        if (!this.running) break;
        if (dormant.has(t.id)) continue;
        if (t.ignored) { this.pendingFamilies.delete(t.id); this.releaseObserved(t.id); continue; }
        if (t.updated < since && !this.followed.has(t.id) && !initial.has(t.id) &&
            !this.pendingFamilies.has(t.id) && !continuingHeaders.has(t.path)) continue;
        let root: Thread | undefined = t;
        const chain = [t];
        const seen = new Set<string>();
        while (root?.parent && !root.ignored && !seen.has(root.id) && !blocked.has(root.id)) {
          seen.add(root.id);
          if (blocked.has(root.parent)) {
            if (owners.get(root.parent)?.ended != null) defer(t,chain);
            this.releaseObserved(t.id);
            await this.archiveObserved(t.id);
            root = undefined; break;
          }
          const parent = threads.get(root.parent);
          if (!parent) {
            if (foreign.has(root.parent)) { root = undefined; break; }
            if (this.rooms.findOwnerRoomByCommanderThread(root.parent)) await this.archiveObserved(t.id);
            defer(t,chain);
          } else chain.push(parent);
          root = parent;
        }
        if (!root) continue;
        if (root.ignored || root.parent || blocked.has(root.id)) {
          if (root.ignored) {
            this.releaseObserved(t.id);
            if (this.archived.has(root.id)) this.pendingFamilies.delete(t.id);
            else defer(t,chain);
          }
          continue;
        }
        if (t === root && this.autoRoomPolicy === 'subagents') {
          const bound = this.rooms.findExternal(root.id);
          if (!bound || (bound.status === 'archived' && bound.archiveReason !== 'completed')) continue;
        }
        const files: OpenRollout[] = [];
        try {
          let invalid: Thread | undefined;
          for (const node of chain) {
            const file = await openRollout(this.home,node.path,node.id,budgets);
            files.push(file);
            const source = sourceInfo(file.meta?.source,declaredParents.get(node.id));
            if (source.ignored || (source.parent !== null && source.parent !== declaredParents.get(node.id))) {
              invalid = node;
              break;
            }
            this.verifyMetadata(node,file);
          }
          if (invalid) {
            this.releaseObserved(t.id);
            if (invalid === t) this.pendingFamilies.delete(t.id);
            else defer(t,chain);
            continue;
          }
          if (!this.running) break;
          const opened = files[0], rootFile = files[files.length-1];
          const rootStart = initial.get(root.id);
          if (rootStart && (rootStart.version !== rootFile.budget.header?.version || rootStart.cursor.fileKey !== rootFile.budget.header?.fileKey)) {
            defer(t,chain);
            continue;
          }
          const owner = owners.get(t.id) ?? owners.get(root.id);
          let takeover = initial.get(t.id);
          if (t !== root && owner && this.followed.get(t.id)?.ownerTask !== owner.task) {
            const start = rootStart?.since ?? this.followed.get(root.id)?.ownerSince;
            takeover = await this.afterOwner(t,owner,opened,true,[],start);
            if (!takeover) { defer(t,chain); continue; }
          }
          let existing = this.rooms.findExternal(root.id);
          if (existing?.provider === 'codex' && existing.status === 'archived' && existing.archiveReason === 'completed') {
            if (!(await hasVerifiedHeader(rootFile))) { defer(t,chain); continue; }
            await this.sync(root,existing,rootFile,rootStart,owners.get(root.id)?.task);
            existing = this.rooms.findExternal(root.id);
            if (existing?.status === 'active') {
              synced.add(root.id);
              if (t === root) continue;
            }
          }
          if (existing && (existing.status !== 'active' || existing.provider !== 'codex')) { this.pendingFamilies.delete(t.id); continue; }
          const needsFirst = t !== root && !synced.has(root.id) && (existing
            ? !this.db.prepare('select 1 from codex_watch_cursors where thread_id=? and room_id=?').get(root.id,existing.id)
            : this.autoRoomPolicy === 'subagents');
          if (needsFirst) {
            const childBatch = await this.firstBatch(t,opened,takeover);
            if (!childBatch) { defer(t,chain); continue; }
            const rootBatch = await this.firstBatch(root,rootFile,rootStart,existing);
            if (!rootBatch) { defer(t,chain); continue; }
            if (!(await Promise.all(files.map(hasVerifiedHeader))).every(Boolean)) { defer(t,chain); continue; }
            if (!this.running) break;
            if (this.rooms.findExternal(root.id)?.id !== existing?.id || chain.some(node => this.rooms.hasExternalWorker(node.id)) ||
                this.rooms.findOwnerRoomByCommanderThread(t.id)) continue;
            const ids = chain.map(node => node.id);
            this.publishFamily(root,t,existing,rootFile,opened,rootBatch,childBatch,() => {
              if (!isDeepStrictEqual(this.ownerHistory(ids),history.filter(o => ids.includes(o.thread)))) {
                for (const id of ids) this.pendingStarts.delete(id);
                throw new OwnershipChanged();
              }
            },rootStart,takeover,owner?.task);
            synced.add(root.id);
          } else {
            if (t !== root && !(await Promise.all(files.map(hasVerifiedHeader))).every(Boolean)) { defer(t,chain); continue; }
            if (!this.running) break;
            existing = this.rooms.findExternal(root.id);
            if (existing && (existing.status !== 'active' || existing.provider !== 'codex')) continue;
            if (!existing && this.autoRoomPolicy === 'subagents') continue;
            let room = this.roomFor(root,existing);
            if (t !== root && !synced.has(root.id)) {
              await this.sync(root,room,rootFile,rootStart,owners.get(root.id)?.task);
              room = this.rooms.findOwnerRoomByCommanderThread(root.id) ?? room;
            }
            await this.sync(t,room,opened,takeover,owner?.task);
            synced.add(root.id);
          }
          this.pendingFamilies.delete(t.id);
        } catch (err) {
          // An inactive room can outlive its rollout. Keep its cursor for a later restore.
          if (err instanceof ApiError && err.status === 400 && t.updated < since &&
              chain.length === 1 && !this.followed.get(t.id)?.active &&
              !statSync(resolve(this.home, t.path), { throwIfNoEntry: false })) {
            this.pendingFamilies.delete(t.id);
            continue;
          }
          defer(t,chain);
          if (!(err instanceof HeaderPending || err instanceof OwnershipChanged)) this.error = clean(String(err), 500);
        } finally { await Promise.all(files.map(opened => opened.file.close())); }
      }
    } finally {
      const waiting = new Set([...this.pendingFamilies.values()].flatMap(f => [...f.paths.keys()]));
      for (const id of this.pendingStarts.keys()) if (!waiting.has(id) || this.followed.has(id)) this.pendingStarts.delete(id);
      for (const id of this.ownerChecks.keys()) if (this.followed.has(id) || (!waiting.has(id) && !threads.has(id))) this.ownerChecks.delete(id);
      for (const [id,s] of this.followed) {
        const room = this.rooms.get(s.roomId);
        if (room.status === 'active' && (s.cursor.backtrack !== undefined || (s.lastActivity >= since && !s.staleReleased))) continue;
        if (room.status === 'active' && s.active) {
          const scope = this.rooms.scope(room.id);
          scope.events.atomic(() => { this.finish(scope,s,'cancelled',true); this.save(s); });
        }
        if (room.status !== 'active' || !(s.cursor.reviewLeft || (s.cursor.signedEnd ?? s.cursor.offset) < s.cursor.offset || s.cursor.legacyReplayEnd))
          this.followed.delete(id);
      }
    }
  }
  // A verified long header or cold tail can span polls. Advance only unpublished
  // reads here; the first body batch is applied by sync once both threads are ready.
  private async firstBatch(t: Thread, opened: OpenRollout, takeover?: Takeover, room?: Room): Promise<FirstBatch | undefined> {
    const header = opened.budget.header!, size = Number(header.size);
    let saved = this.pendingStarts.get(t.id);
    if (saved && (saved.path !== opened.path || saved.since !== takeover?.since || saved.start !== takeover?.cursor.offset ||
        saved.fileKey !== header.fileKey || size < saved.size)) saved = undefined;
    const localReplies = !!room && this.hasLocalReplies(room,t);
    if (saved && saved.version !== header.version) {
      saved.review = true;
      if (size === saved.size) { saved.proof.checked = 0; saved.mixed = false; }
      else if (saved.proof.checked) saved.mixed = true;
      if (saved.publicationProof) saved.publicationProof.checked = 0;
      saved.size = size;
      saved.version = header.version;
    }
    if (!saved?.ready) {
      const cursor = { ...(saved?.cursor ?? takeover?.cursor ?? newCursor()) };
      const proof = saved?.proof ?? new RolloutProof(), through = saved?.through ?? size;
      const catalogModel = t.model;
      const coldStart = t.parent || catalogModel ? this.startedAt : undefined;
      const chunk = await readLines(opened.file,cursor,coldStart,localReplies,undefined,opened.budget,true,false,
        {through,record:(at,data) => proof.add(at,data)});
      if (chunk.rewind !== undefined) { this.pendingStarts.delete(t.id); return; }
      const lines = saved?.chunk.lines ?? [];
      for (const line of chunk.lines) if (transition(line.record) || line.record.type === 'turn_context' || activity(line.record)) lines.push(line);
      const modelReady = catalogModel || lines.some(({record}) => record.type === 'turn_context' && record.payload.model);
      const ready = cursor.backtrack === undefined && (cursor.offset >= through || (lines.length > 0 && (!!t.parent || !!modelReady)));
      saved = { path:opened.path, since:takeover?.since, start:takeover?.cursor.offset, cursor, chunk:{...chunk,lines,priorReceipt:chunk.priorReceipt ?? saved?.chunk.priorReceipt},
        activityAt:Date.now(), fileKey:header.fileKey, version:header.version, size, through, ready, proof, review:saved?.review };
      this.pendingStarts.set(t.id,saved);
    }
    if (!saved.ready) return;
    if (saved.review) {
      let valid = await saved.proof.verify(opened.file,opened.budget);
      if (valid && saved.mixed) {
        const behindReceipt = !!saved.chunk.priorReceipt || saved.chunk.lines.some(line => line.stateOnly && line.commandId);
        saved.publicationProof ??= saved.proof.forPublication(saved.chunk.lines,saved.cursor,behindReceipt);
        valid = await saved.publicationProof.verify(opened.file,opened.budget);
      }
      if (!valid) {
        if (valid === false) this.pendingStarts.delete(t.id);
        return;
      }
      saved.review = saved.mixed = false;
      saved.proof.checked = 0;
      delete saved.publicationProof;
    }
    return saved;
  }
  private publishFamily(root: Thread, child: Thread, existing: Room | undefined, rootFile: OpenRollout, childFile: OpenRollout,
    rootBatch: FirstBatch, childBatch: FirstBatch, checkOwners: () => void, rootStart?: Takeover, childStart?: Takeover, ownerTask?: string) {
    const receipt = this.pendingReceipt(rootBatch.chunk);
    const pending = receipt && this.rooms.pendingCommands.get(receipt);
    const target = !existing && pending ? this.rooms.get(pending.roomId) : existing;
    const publish = (room: Room) => {
      checkOwners();
      if (pending && !existing) this.rooms.claimCommanderThread(room.id,root.id,receipt);
      const apply = (t: Thread, file: OpenRollout, batch: FirstBatch, start?: Takeover) => {
        this.applyBatch(t,room,this.stateFor(t,room,file.path),file.path,{...batch,cursor:{...batch.cursor},activityAt:Date.now()},
          start,ownerTask,this.hasLocalReplies(room,t));
        this.rooms.scope(room.id).events.afterCommit(() => {
          if (file.budget.header) delete file.budget.header.partial;
          this.pendingStarts.delete(t.id);
        });
      };
      apply(root,rootFile,rootBatch,rootStart);
      apply(child,childFile,childBatch,childStart);
    };
    if (target) this.rooms.scope(target.id).events.atomic(() => publish(target));
    else this.roomFor(root,undefined,publish);
  }
  private roomFor(root: Thread, room: Room | undefined, initialize?: (room: Room) => void): Room {
    const title = headline(root.title);
    const cwd = clean(root.cwd);
    if (!room) return this.rooms.create({ provider: 'codex', externalThreadId: root.id,
      name: title || 'GPT · ' + root.id.slice(0, 8), workspacePath: cwd || undefined }, true, initialize);
    if (room.autoManaged && room.status === 'active' && ((title && title !== room.name && this.followed.get(root.id)?.title !== title) || (cwd && cwd !== room.workspacePath)))
      return this.rooms.update(room.id, { name: title || room.name, workspacePath: cwd || room.workspacePath });
    return room;
  }
  private verifyMetadata(t:Thread, opened:OpenRollout) {
    const last = this.followed.get(t.id);
    const jsonl = t.metadataSource === 'jsonl';
    const indexCwd = jsonl || t.rollbackCwd === 'unverified' ? '' : clean(t.cwd);
    const headerCwd = clean(opened.meta?.cwd);
    t.cwd = t.rollbackCwd ? headerCwd || indexCwd : indexCwd || headerCwd;
    // An empty cwd leaves the workspace choice to the existing room or its creation defaults.
    if (!t.cwd) t.cwd = last ? last.verifiedCwd || '' : clean(this.db.prepare(
      "select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(t.id));
    t.model = (jsonl ? undefined : t.model) || opened.meta?.model;
    t.effort = (jsonl ? undefined : t.effort) || opened.meta?.reasoning_effort;
    if (!jsonl && !t.needsRolloutTitle && headline(t.title)) return;
    const verified = headline(opened.meta?.name) || headline(opened.meta?.title);
    if (!jsonl && headline(t.title) && verified !== headline(t.title)) this.error = '索引降级，使用已核对的会话标题';
    t.title = verified || (last?.titleVerified && last.title !== 'GPT · '+t.id.slice(0,8) && last.title) || '';
    delete t.needsRolloutTitle;
  }
  private watchHistory(roomId: string, thread: string) {
    const rows = this.db.prepare(`select t.id,t.status,json_extract(t.request,'$.watchTurnId') turn,
      json_extract(t.request,'$.watchStartOffset') start,json_extract(t.request,'$.runKey') runKey
      from tasks t join sessions se on se.id=t.session_id where t.room_id=? and se.external_session_id=?
      and json_extract(t.request,'$.externalSource')='codex-watch' order by t.rowid`).all(roomId,thread) as
      {id:string;status:Task['status'];turn:string|null;start:number|null;runKey:string}[];
    return rows.map(h => ({...h, offset:h.start ?? Number(h.runKey?.split(':').at(-1))}));
  }
  private stateFor(t: Thread, room: Room, path: string): Follow {
    const current = this.followed.get(t.id);
    if (current?.roomId === room.id) return current;
    const row = this.db.prepare('select * from codex_watch_cursors where thread_id=? and room_id=?').get(t.id,room.id) as Saved | undefined;
    return row ? this.restore(row) : { id:t.id,roomId:room.id,path,cursor:newCursor(),active:false,terminal:false,taskId:null,title:'',lastActivity:t.updated };
  }
  private hasLocalReplies(room: Room, t: Thread) {
    return !t.parent && !room.autoManaged && !!this.db.prepare(
      "select 1 from events where room_id=? and type='message' and json_extract(payload,'$.externalSessionId')=? and session_id=? and source='codex' limit 1"
    ).get(room.id,t.id,room.commanderSessionId);
  }
  private pendingReceipt(chunk: FirstBatch['chunk']) {
    if (this.rooms.pendingCommands.size) return chunk.lines.map(l => commandReceipt(l.record)).find(id => id && this.rooms.pendingCommands.has(id));
  }
  private async sync(t: Thread, room: Room, opened: OpenRollout, takeover?: Takeover, ownerTask?: string): Promise<void> {
    const { path, file } = opened;
    const previousState = this.followed.get(t.id);
    // Spawn edges can be committed after the child's first rollout.
    if (previousState && previousState.roomId !== room.id) {
      const previous = this.rooms.get(previousState.roomId);
      if (previous.status === 'active') {
        const old = this.rooms.scope(previous.id);
        this.finish(old, previousState, 'cancelled');
        if (previous.autoManaged && previous.externalThreadId === t.id) await this.archiveObserved(t.id);
      }
      this.followed.delete(t.id);
    }
    const s = this.stateFor(t,room,path);
    const before = s.cursor.offset;
    const initial = takeover?.cursor;
    const moved = s.path !== path;
    const cursor = initial ?? (!moved ? { ...s.cursor } : { ...newCursor(), generation: s.cursor.generation + 1, legacyReplayEnd: before });
    // Rollouts may omit stdout item ids. Recover the receipt of the turn spanning the cold tail.
    const hasLocalReplies = (!cursor.fileKey || cursor.backtrack !== undefined) && this.hasLocalReplies(room,t);
    let tasks: ReturnType<CodexAutoWatcher['watchHistory']> | undefined;
    const previousTasks = () => tasks ??= this.watchHistory(room.id,t.id);
    const chunk = await readLines(file, cursor, this.startedAt, hasLocalReplies, (lines, from, through) => {
      const prefix = watchEventPrefix(room.id,t.id) + cursor.generation + ':';
      const history = this.db.prepare(`select cast(substr(id,?) as integer) as end,type,payload from events
        where id>=? and id<? and room_id=? and cast(substr(id,?) as integer) between ? and ? order by end`)
        .all(prefix.length+1,prefix,prefix+';',room.id,prefix.length+1,from+1,through) as {end:number;type:string;payload:string}[];
      const byEnd = new Map(lines.map(line => [line.end,line]));
      let changedAt: number | undefined;
      for (const saved of history) {
        const line = byEnd.get(saved.end);
        const event = line && (activity(line.record) ?? (line.record.payload.last_agent_message &&
          {type:'message',payload:{text:clean(line.record.payload.last_agent_message)}}));
        if (!event || saved.type !== event.type || saved.payload !== JSON.stringify(redact(event.payload))) {
          changedAt = line?.start ?? from; break;
        }
      }
      if (t.parent) for (const line of lines) {
        if (line.start >= (changedAt ?? Infinity)) break;
        if (line.record.type !== 'event_msg') continue;
        const p = line.record.payload, status = terminalStatus(p.type);
        if (!status) continue;
        const history = previousTasks();
        const task = history.find(h => p.turn_id && h.turn === p.turn_id) ?? history.filter(h => h.offset <= line.end).at(-1);
        if (task && (!p.turn_id || !task.turn || task.turn === p.turn_id) && task.status !== status) return line.start;
      }
      return changedAt;
    },opened.budget);
    if (!this.running) return;
    const current = this.rooms.get(room.id);
    if (current.status === 'archived') {
      const freshStart = !t.parent && current.archiveReason === 'completed' && cursor.backtrack === undefined &&
        chunk.lines.some(({ record, end }) => record.type === 'event_msg' && record.payload.type === 'task_started' &&
          (before && !moved && cursor.generation === s.cursor.generation ? end > before :
            Date.parse(record.timestamp ?? '') >= (current.archivedAt ?? current.updatedAt)));
      if (!freshStart) return;
      room = this.rooms.resume(room.id, true);
    }
    if (!t.parent && room.autoManaged && this.rooms.pendingCommands.size) {
      const receipt = this.pendingReceipt(chunk);
      if (receipt) {
        const pending = this.rooms.pendingCommands.get(receipt)!;
        pending.observedThread = t.id;
        const target = pending.roomId;
        if (target !== room.id) {
          this.paths.set(t.id,path);
          this.rooms.claimCommanderThread(target,t.id,receipt);
          return this.sync(t,this.rooms.get(target),opened,takeover,ownerTask);
        }
      }
    }
    this.applyBatch(t,room,s,path,{cursor,chunk,activityAt:t.updated},takeover,ownerTask,hasLocalReplies);
  }
  private applyBatch(t: Thread, room: Room, s: Follow, path: string, batch: FirstBatch, takeover: Takeover | undefined,
    ownerTask: string | undefined, hasLocalReplies: boolean) {
    const {cursor,chunk} = batch, before = s.cursor.offset, moved = s.path !== path;
    const scope = this.rooms.scope(room.id);
    // Older stdout replies may lack both IDs. Bind a cold replay match to its owner
    // instruction, CLI session and reply time, and consume each saved reply only once.
    const legacyReplies = s.legacyReplies?.slice() ?? (hasLocalReplies ? this.db.prepare(`select json_extract(e.payload,'$.text') text, e.timestamp ended,
      (select o.timestamp from events o where o.session_id=e.session_id and o.sequence<e.sequence
        and o.type='message' and json_extract(o.payload,'$.role')='owner' order by o.sequence desc limit 1) started
      from events e where e.room_id=? and e.session_id=? and e.type='message' and e.source='codex'
        and json_extract(e.payload,'$.externalSessionId')=? and json_extract(e.payload,'$.itemId') is null
        and json_extract(e.payload,'$.commandId') is null order by e.sequence`).all(room.id,room.commanderSessionId,t.id) as
      LegacyReply[] : []);
    let turnStarted = s.replyTurnStart ?? 0;
    const savedReply = (text: string, timestamp?: string) => {
      if (!legacyReplies.length) return false;
      const time = Date.parse(timestamp ?? '');
      const match = legacyReplies.findIndex(r => r.started !== null && r.text === redactText(text) &&
        turnStarted <= r.ended && time >= r.started && time <= r.ended + 1000);
      if (match < 0) return false;
      legacyReplies.splice(match,1);
      return true;
    };
    if (s.active && s.taskId) {
      const status = scope.manager.watchTaskStatus(s.id, s.taskId);
      if (status !== 'running' && status !== 'waiting') {
        s.active = false; s.terminal = true;
        if (!status) s.taskId = null;
        this.save(s);
      }
    }
    const state = { ...s, ...(cursor.legacyReplayEnd !== undefined && s.replayTurn), cursor, path, ownerTask,
      ownerSince: takeover?.since ?? s.ownerSince, verifiedCwd: clean(t.cwd) || s.verifiedCwd,
      thread: { ...t, title: headline(t.title), cwd: clean(t.cwd) } };
    const title = headline(t.title) || room.name;
    const changed = title !== state.title;
    state.title = title;
    state.titleVerified = true;
    state.lastActivity = Math.max(state.lastActivity, t.updated || 0, batch.activityAt, (before && cursor.offset !== before) || cursor.generation !== s.cursor.generation ? Date.now() : 0);
    const child = !!t.parent;
    if (!chunk.lines.length && cursor.rewindSearch?.before === s.cursor.rewindSearch?.before && cursor.backtrack === s.cursor.backtrack && cursor.reviewLeft === s.cursor.reviewLeft && cursor.signedEnd === s.cursor.signedEnd && cursor.reviewAt === s.cursor.reviewAt && cursor.legacyScanAt === s.cursor.legacyScanAt && cursor.modified === s.cursor.modified && cursor.generation === s.cursor.generation && cursor.fileKey === s.cursor.fileKey && cursor.offset === before && !changed && s.lastActivity === state.lastActivity && state.verifiedCwd === s.verifiedCwd &&
        cursor.tailMismatch === s.cursor.tailMismatch && t.model === s.catalogModel && t.effort === s.catalogEffort && !(t.closed && s.active) && !(child && !s.active && !s.terminal && !s.staleReleased)) return;
    scope.events.atomic(() => {
      scope.events.afterCommit(() => { this.followed.set(t.id,state); });
      if (child && !scope.snapshot.goalSummary().currentGoal) scope.snapshot.setGoal({ goal: room.name }, true, 'codex-watch');
      if (!child && (changed || !before) && scope.snapshot.goalSummary().currentGoal !== title)
        scope.snapshot.setGoal({ goal: title }, true, 'codex-watch');
      if (cursor.backtrack !== undefined) {
        if (!child) scope.agents.holdCommander('codex-backtrack');
        this.save(state);
        return;
      }
      if (!child && s.cursor.backtrack !== undefined) scope.agents.releaseCommander('codex-backtrack');
      const historical = child && cursor.legacyReplayEnd !== undefined ? this.watchHistory(room.id,t.id) : [];
      const bind = (task: typeof historical[number]) => {
        state.taskId = task.id;
        state.active = task.status === 'running' || task.status === 'waiting';
        state.staleReleased = !!s.staleReleased && task.id === s.taskId;
        state.terminal = !state.active && !state.staleReleased;
        state.turnId = task.turn ?? undefined;
      };
      if ((chunk.rewind !== undefined || moved) && historical.length) {
        const at = chunk.rewind ?? 0;
        const task = historical.filter(h => h.offset <= at).at(-1) ?? historical[0];
        bind(task);
        const next = historical.findIndex(h => h.offset >= at);
        cursor.replayTaskIndex = next < 0 ? historical.length : next;
      }
      if (chunk.rewind !== undefined || moved) {
        cursor.turnStarts = (cursor.turnStarts ?? []).filter(turn => turn.end <= (chunk.rewind ?? 0));
        const turn = cursor.turnStarts.at(-1);
        const prefix = watchEventPrefix(room.id,t.id) + s.cursor.generation + ':';
        const previous = this.db.prepare(`select sequence from events
          where id>=? and id<? and cast(substr(id,?) as integer)<=? order by sequence desc limit 1`)
          .get(prefix,prefix+';',prefix.length+1,chunk.rewind ?? 0) as {sequence:number}|undefined;
        state.turnOrdinal = turn?.ordinal ?? 0;
        if (!child) state.turnId = turn?.id;
        cursor.replaySequences = previous ? {[s.cursor.generation]:previous.sequence} : {};
      }
      if (!before) cursor.turnStarts ??= [];
      const start = (key: number) => {
        if (state.active) return;
        if (child) {
          const task = scope.manager.startExternal({ title: state.title, description: '', mode: 'review', source: 'codex-watch',
            workspacePath: clean(t.cwd) || room.workspacePath, externalSessionId: t.id, runKey: 'watch:' + t.id + ':' + cursor.generation + ':' + key },this.sourceKey);
          state.taskId = task.taskId;
          scope.snapshot.observedProgress(false, true);
        } else {
          scope.agents.holdCommander('codex-watch');
          scope.snapshot.observedProgress(false, false, 'running');
        }
        state.active = true;
        state.terminal = false;
        state.staleReleased = false;
      };
      const model = (actual?: string, effort?: string) => {
        const m = clean(actual) || state.model, e = clean(effort) || state.effort;
        if (!m && !e) return;
        if (!child) scope.agents.setCommanderModel(m || null, e || null);
        else if (state.active && state.taskId) scope.manager.recordExternalEvents(state.taskId, { actualModel: m, actualReasoningEffort: e });
        state.model = m; state.effort = e;
      };
      if (child && !state.terminal && !state.active && !state.staleReleased) start(takeover?.cursor.offset ?? before);
      if (t.model !== s.catalogModel || t.effort !== s.catalogEffort) {
        model(t.model, t.effort);
        state.catalogModel = t.model; state.catalogEffort = t.effort;
      }
      const localReceipt = (id?: string) => !!id && !!this.db.prepare("select 1 from events where id=? and room_id=? and json_extract(payload,'$.role')='owner'").get(id,room.id);
      if (!child && localReceipt(chunk.priorReceipt)) state.commandTurn = true;
      for (const { record, end, commandId, stateOnly } of chunk.lines) {
        const p = record.payload;
        if (record.type === 'event_msg' && p.type === 'task_started') {
          state.commandTurn = false;
          turnStarted = Date.parse(record.timestamp ?? '') || 0;
          while (legacyReplies.length && legacyReplies[0].ended < turnStarted) legacyReplies.shift();
          state.turnOrdinal = (state.turnOrdinal ?? 0) + 1;
          if (cursor.turnStarts && cursor.turnStarts === s.cursor.turnStarts) cursor.turnStarts = cursor.turnStarts.slice();
          cursor.turnStarts?.push({end,id:p.turn_id,ordinal:state.turnOrdinal});
        }
        if (!child && localReceipt(commandId ?? commandReceipt(record))) state.commandTurn = true;
        // The prompt receipt travels with the turn, even if stdout has finished before the poll.
        const local = !child && state.commandTurn;
        if (record.type === 'turn_context') {
          if (!child && !state.active && !state.terminal && !state.staleReleased) start(end);
          model(p.model, p.reasoning_effort ?? p.effort);
          continue;
        }
        if (record.type === 'event_msg') {
          if (p.type === 'token_count') {
            const info = codexTokenInfo(p.info);
            if (info && !local && !stateOnly && (!p.turn_id || !state.turnId || p.turn_id === state.turnId)) {
              this.emit(scope,state,end,record,{type:'status_change',payload:{
                runtime:'token_count', info, turnId:state.turnId, requestId:clean(p.request_id,200) || undefined,
              }});
            }
            continue;
          }
          if (p.type === 'task_started') {
            if (child && end <= (cursor.legacyReplayEnd ?? -1)) {
              const ordered = historical[cursor.replayTaskIndex ?? 0];
              const prior = historical.find(h => p.turn_id && h.turn === p.turn_id) ??
                (ordered && (!ordered.turn || !p.turn_id) ? ordered : undefined);
              if (prior) {
                cursor.replayTaskIndex = historical.indexOf(prior)+1;
                bind(prior); state.turnId = p.turn_id; state.lastMessage = undefined;
                if (p.turn_id && !prior.turn) this.db.prepare("update tasks set request=json_set(request,'$.watchTurnId',?) where id=?").run(p.turn_id,prior.id);
                continue;
              }
            }
            if (state.turnId && p.turn_id === state.turnId && (state.staleReleased || state.terminal)) continue;
            if (state.active && ((state.turnId && p.turn_id && p.turn_id !== state.turnId) ||
              (s.active && cursor.generation !== s.cursor.generation && !p.turn_id))) this.finish(scope,state,'cancelled');
            state.turnId = p.turn_id;
            state.lastMessage = undefined;
            start(end);
            if (child && state.taskId) this.db.prepare("update tasks set request=json_set(request,'$.watchStartOffset',?,'$.watchTurnId',?) where id=?")
              .run(end,p.turn_id ?? null,state.taskId);
            model(state.model, state.effort); continue;
          }
          const result = terminalStatus(p.type);
          if (result) {
            if (p.turn_id && state.turnId && p.turn_id !== state.turnId) continue;
            const text = clean(p.last_agent_message);
            if (!stateOnly && text && text !== state.lastMessage && !savedReply(p.last_agent_message,record.timestamp) && !local) this.emit(scope, state, end, record, { type: 'message', payload: { text } });
            if (child && state.taskId && state.terminal && end <= (cursor.legacyReplayEnd ?? -1))
              scope.manager.settleReleasedWatch(state.id,state.taskId,result,true);
            if (!child && !local && (state.active || state.staleReleased)) {
              this.rooms.noteCompletion(room.id, result === 'completed' ? Date.now() : null);
            }
            this.finish(scope, state, result);
            state.commandTurn = false;
            continue;
          }
        }
        if (legacyReplies.length && record.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
          const text = Array.isArray(p.content) ? p.content.map(c => c?.text).join('\n') : p.content;
          if (typeof text === 'string' && savedReply(text,record.timestamp)) {
            state.lastMessage = clean(text);
            continue;
          }
        }
        const event = activity(record);
        if (event && !local) {
          if (!child && !state.terminal && !state.active && !state.staleReleased) start(end);
          if (!child && !t.title && p.role === 'user') {
            const name = headline((event.payload as { text?: string }).text);
            if (name) {
              t.title = name;
              state.title = name;
              if (room.autoManaged) this.rooms.update(room.id, { name });
              scope.snapshot.setGoal({ goal: name }, true, 'codex-watch');
              if (state.active) scope.snapshot.observedProgress(false, false, 'running');
            }
          }
          if (event.type === 'message' && p.role === 'assistant') state.lastMessage = (event.payload as { text: string }).text;
          this.emit(scope, state, end, record, event);
        }
      }
      if (t.closed && chunk.caughtUp) this.finish(scope, state, 'completed');
      if (cursor.legacyReplayEnd !== undefined && cursor.offset >= cursor.legacyReplayEnd) {
        delete cursor.legacyReplayEnd; delete cursor.replayTaskIndex; delete cursor.replaySequences; delete cursor.legacyBudget;
      }
      state.replayTurn = undefined;
      if (cursor.legacyReplayEnd !== undefined && (s.active || s.staleReleased) && s.taskId && s.taskId !== state.taskId) {
        // The durable active cursor keeps the actual worker/seat alive while the
        // historical playhead is still processing an earlier turn.
        state.replayTurn = turnBinding(state);
        Object.assign(state,turnBinding(s));
      }
      state.legacyReplies = legacyReplies.length ? legacyReplies : undefined;
      state.replyTurnStart = state.legacyReplies ? turnStarted : undefined;
      this.save(state);
    });
  }
  private emit(scope: Scope, s: Follow, end: number, line: RecordLine, event: Pick<AgentEvent, 'type' | 'payload'>) {
    const p = line.payload;
    const item = p.itemId ?? p.item_id ?? p.id ?? p.item?.id ?? line.id ?? line.event_id ?? p.event_id;
    const itemId = typeof item === 'string' ? clean(item) : null;
    const timestamp = Date.parse(line.timestamp ?? '');
    if (s.cursor.legacyReplayEnd !== undefined && end <= s.cursor.legacyReplayEnd) {
      const prefix = watchEventPrefix(s.roomId,s.id);
      const lookup = this.db.prepare(`select sequence from events where id>=? and id<? and room_id=?
        and task_id is ? and type=? and payload=?
        and (task_id is not null or case when json_extract(raw_payload,'$.watchTurnId') is not null and ? is not null
          then json_extract(raw_payload,'$.watchTurnId')=? else coalesce(json_extract(raw_payload,'$.watchOrdinal'),?)=? end)
        and case when json_extract(raw_payload,'$.watchItemId') is not null and ? is not null
          then json_extract(raw_payload,'$.watchItemId')=? else sequence>? and (timestamp=? or (? is null and id=?)) end
        order by sequence limit 1`);
      const payload = JSON.stringify(redact(event.payload));
      const after = s.cursor.replaySequences ??= {};
      for (let gen = s.cursor.generation-1; gen >= 0; gen--) {
        const base = prefix+gen+':', time = Number.isFinite(timestamp) ? timestamp : null;
        const match = lookup.get(base,base+';',s.roomId,s.taskId,event.type,payload,
          s.turnId ?? null,s.turnId ?? null,s.turnOrdinal ?? 0,s.turnOrdinal ?? 0,
          itemId,itemId,after[gen] ?? 0,time,time,base+end) as {sequence:number}|undefined;
        if (match) { after[gen] = Math.max(after[gen] ?? 0,match.sequence); return; }
      }
    }
    const task = s.taskId ? scope.store.get(s.taskId) : undefined;
    scope.events.append({ ...event, id: 'watch:' + s.id + ':' + s.cursor.generation + ':' + end, timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      rawPayload:{ ...event.payload as object,watchOrdinal:s.turnOrdinal ?? 0,...(s.turnId && {watchTurnId:s.turnId}),...(itemId && {watchItemId:itemId}) },
      source: 'codex', ...(task?.sessionId && task.workerId ? { agentId: task.workerId, sessionId: task.sessionId, taskId: task.id } : {}) });
  }
  private finish(scope: Scope, s: Follow, status: 'completed' | 'cancelled' | 'failed', stale = false) {
    if (s.taskId) {
      if (s.active) scope.manager.finishExternal(s.taskId, { status,
        ...(stale && { unconfirmed:true, message:'监听长时间没有更新，等待原线程回执' }) });
      else if (s.staleReleased && !stale) scope.manager.settleReleasedWatch(s.id, s.taskId, status);
    } else if (this.rooms.findOwnerRoomByCommanderThread(s.id)?.id === s.roomId) {
      if (s.active) scope.agents.releaseCommander('codex-watch');
      if (!stale || scope.snapshot.goalSummary().rootTurnOutcome === 'running') scope.snapshot.observedProgress(status === 'completed', false,
        status === 'cancelled' ? 'aborted' : status);
    }
    s.active = false;
    s.staleReleased = stale;
    s.terminal = !stale;
  }
  private save(s: Follow) {
    const { title, model, effort, catalogModel, catalogEffort, thread, turnId, staleReleased, commandTurn, ownerTask, ownerSince, lastMessage } = s;
    const { offset, partial, skipping, legacyPartial, signingTail, ...position } = s.cursor;
    this.db.prepare(`insert into codex_watch_cursors(thread_id,room_id,path,byte_offset,skipping,active,terminal,task_id,last_activity,metadata)
      values(?,?,?,?,?,?,?,?,?,?) on conflict(thread_id) do update set room_id=excluded.room_id,path=excluded.path,
      byte_offset=excluded.byte_offset,skipping=excluded.skipping,active=excluded.active,terminal=excluded.terminal,
      task_id=excluded.task_id,last_activity=excluded.last_activity,metadata=excluded.metadata`).run(s.id,s.roomId,s.path,s.cursor.offset - s.cursor.partial.length,
        Number(s.cursor.skipping),Number(s.active),Number(s.terminal),s.taskId,s.lastActivity,
        JSON.stringify({ sourceKey:this.sourceKey, title, model, effort, catalogModel, catalogEffort, thread, turnId, staleReleased, commandTurn, ownerTask, ownerSince, lastMessage,
          titleVerified:s.titleVerified, verifiedCwd:s.verifiedCwd, turnOrdinal:s.turnOrdinal, legacyReplies: s.legacyReplies, replyTurnStart: s.replyTurnStart, replayTurn: s.replayTurn,
          position:{...position,...(legacyPartial?.length && {legacyPartial:legacyPartial.toString('base64')})} }));
  }
}
