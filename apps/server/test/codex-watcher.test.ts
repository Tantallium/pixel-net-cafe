import { spawn, spawnSync } from 'node:child_process';
import { deepStrictEqual } from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, toNamespacedPath } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFile, open, opendir, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@pixel-net-cafe/config';
import { CodexAutoWatcher } from '../src/watchers/codex.js';
import { beginRolloutScan, catalog, HeaderPending, IndexCatalog, JsonlDiscovery, newCursor, openRollout, sessionPath, readLines, type ScanBudgets } from '../src/watchers/source.js';
import { SQLite } from '@pixel-net-cafe/database';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CodexWatchAutoRoomPolicy, CodexWatcherStatus, SystemSnapshot } from '@pixel-net-cafe/shared';
import { WsServerFrameSchema } from '@pixel-net-cafe/protocol';
import WebSocket from 'ws';
import { setup } from './helpers.js';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, copyFile: vi.fn(fs.copyFile), open: vi.fn(fs.open), opendir: vi.fn(fs.opendir), rm: vi.fn(fs.rm), stat: vi.fn(fs.stat) };
});

function fixture(codexWatchAutoRoomPolicy: CodexWatchAutoRoomPolicy = 'all') {
  mkdirSync(resolve('test-results'), { recursive:true });
  const home = mkdtempSync(resolve('test-results','codex-watch-'));
  const dir = join(home,'sessions','2026','11','24');
  mkdirSync(dir, {recursive:true});
  const file = (id:string) => join(dir,'rollout-2026-11-24-' + id + '.jsonl');
  const line = (type:string, payload:object) => JSON.stringify({type,payload,timestamp:new Date().toISOString()}) + '\n';
  const add = (id:string,type:string,payload:object) => appendFileSync(file(id),line(type,payload));
  const config = { codexHome:home, codexWatchMode:'auto' as const, codexWatchAutoRoomPolicy, codexWatchPollMs:60000, codexWatchActiveWindowMs:60000 };
  return { home, dir, file, line, add, config };
}
function database(f: ReturnType<typeof fixture>, wal = true, rollback = 'PERSIST') {
  const db = new SQLite(join(f.home,'state_5.sqlite'));
  db.pragma('journal_mode=' + (wal ? 'WAL' : rollback));
  db.exec(`create table threads(id text primary key,rollout_path text,updated_at_ms integer,source text,cwd text,
    name text,title text,model text,reasoning_effort text,archived integer);
    create table thread_spawn_edges(parent_thread_id text,child_thread_id text,status text);`);
  const row = (id:string,source='cli',name=id,archived=0,updated=Date.now()) => {
    db.prepare('insert into threads values(?,?,?,?,?,?,?,?,?,?)').run(id,f.file(id),updated,source,f.home,name,'','catalog-model','low',archived);
    f.add(id,'session_meta',{id,cwd:f.home,source});
  };
  return {db,row};
}
function committedPersist(db: InstanceType<typeof SQLite>) {
  db.pragma('user_version=42');
}
const sub = (parent:string) => JSON.stringify({ subagent:{thread_spawn:{parent_thread_id:parent,depth:1}} });

it('reports per-request usage once across watcher rescans and restarts without calling a model', async () => {
  const f = fixture(), {db,row} = database(f);
  const dbPath = join(f.home,'observations.db');
  try {
    row('root'); row('child',sub('root'));
    f.add('root','event_msg',{type:'task_started',turn_id:'coordinator'});
    f.add('child','event_msg',{type:'task_started',turn_id:'worker'});
    const sample = (n:number) => ({type:'token_count',turn_id:'worker',info:{
      last_token_usage:{input_tokens:100,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:4},
      total_token_usage:{input_tokens:n*100,cached_input_tokens:n*80,output_tokens:n*10,reasoning_output_tokens:n*4},
    },rate_limits:{unrelated:'excluded-account-info'}});
    f.add('child','event_msg',sample(1));
    f.add('child','event_msg',sample(1));
    f.add('child','event_msg',{type:'token_count',info:null});
    const s = await setup({config:f.config,dbPath});
    await s.watcher.scan();
    const room = s.rooms.findExternal('root')!;
    const [task] = s.rooms.scope(room.id).store.list();
    const url = '/tasks/'+task.id+'/usage?roomId='+room.id;
    expect(await s.ok('GET',url)).toMatchObject({status:'partial',requests:1,inputTokens:100});
    await s.close();
    f.add('child','event_msg',sample(2));
    f.add('child','event_msg',{type:'task_complete',turn_id:'worker'});
    const next = await setup({config:f.config,dbPath});
    await next.watcher.scan();
    await next.watcher.scan();
    expect(await next.ok('GET',url)).toEqual({status:'complete',requests:2,inputTokens:200,cachedInputTokens:160,
      uncachedInputTokens:40,outputTokens:20,reasoningOutputTokens:8,cacheHitRate:0.8});
    const history = next.rooms.scope(room.id).events.getEventsAfter(0);
    expect(history.filter(e => (e.payload as any)?.role==='worker_result')).toHaveLength(1);
    expect(JSON.stringify(history)).not.toMatch(/excluded-account-info|process.started/);
    expect(next.runner.starts).toHaveLength(0);
  } finally { db.close(); }
});

describe('subagent auto-room policy', () => {
  const cursorCount = (s: Awaited<ReturnType<typeof setup>>) =>
    s.rooms.db.sqlite.prepare('select count(*) from codex_watch_cursors').pluck().get();
  const familyMessages = (s: Awaited<ReturnType<typeof setup>>, thread:string) => {
    const room = s.rooms.findExternal('root')!;
    return s.rooms.scope(room.id).events.getEventsAfter(0)
      .filter(e => e.type === 'message' && e.id.startsWith(room.id+':watch:'+thread+':')).map(e => (e.payload as {text:string}).text);
  };

  it.each(['root','middle','leaf'])('R1 defers the first family if a bridge starts and finishes on %s during preflight', async claimed => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    row('root'); row('middle',sub('root'),'middle',0,Date.now()-120000); row('leaf',sub('middle'));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let fired = false;
    vi.mocked(open).mockImplementation(async (...args) => {
      const file = await fs.open(...args);
      if (!fired && String(args[0]) === f.file('leaf')) {
        fired = true;
        const run = s.manager.startExternal({source:'bridge',externalSessionId:claimed,title:'bridge',description:'',mode:'review'});
        s.manager.finishExternal(run.taskId,{status:'completed'});
      }
      return file;
    });
    onTestFinished(() => { vi.mocked(open).mockImplementation(fs.open); });
    for (let i=0; i<2; i++) {
      expect(await s.watcher.scan()).toMatchObject({error:null,trackedRooms:0,trackedWorkers:0});
      expect(cursorCount(s)).toBe(0);
      expect(s.rooms.list().map(r => r.id)).toEqual(['room-gemini']);
    }
    expect(fired).toBe(true);
  });

  it.each(['root','child'])('R2 publishes only the revised %s message after an unpublished batch grows', async changed => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    row('root'); row('child',sub('root'));
    f.add(changed,'response_item',{type:'message',role:'assistant',content:'withdrawn'});
    const scan = await meterRollout(f.file(changed));
    s.rooms.db.sqlite.exec("create trigger hold_family before insert on codex_watch_cursors when new.thread_id='child' begin select raise(abort,'hold'); end");
    await scan(s);
    expect(cursorCount(s)).toBe(0);
    expect(s.watcher.status().error).toContain('hold');
    s.rooms.db.sqlite.exec('drop trigger hold_family');
    writeFileSync(f.file(changed),readFileSync(f.file(changed),'utf8').replace('withdrawn','corrected')+f.line('event_msg',{type:'token_count'}));
    for (let i=0; i<8 && !s.rooms.findExternal('root'); i++) await scan(s);
    expect(familyMessages(s,changed)).toEqual(['corrected']);
    await scan(s);
    expect(familyMessages(s,changed)).toEqual(['corrected']);
  });

  it('R2 rechecks the first message when it changes after its block was verified in a growing batch', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const scan = await meterRollout(f.file('root')), s = await setup({config:f.config});
    await scan(s);
    row('root'); row('child',sub('root'));
    db.exec("update threads set model=null,reasoning_effort=null where id='root'");
    f.add('root','response_item',{type:'message',role:'assistant',content:'withdrawn'});
    f.add('root','response_item',{type:'message',role:'developer',content:'x'.repeat(430*1024)});
    f.add('root','turn_context',{model:'body-model',reasoning_effort:'high'});
    s.rooms.db.sqlite.exec("create trigger hold_family before insert on codex_watch_cursors when new.thread_id='child' begin select raise(abort,'hold'); end");
    for (let i=0; i<8 && !s.watcher.status().error; i++) await scan(s);
    expect(s.watcher.status().error).toContain('hold');
    s.rooms.db.sqlite.exec('drop trigger hold_family');
    f.add('root','event_msg',{type:'token_count'});
    await scan(s);
    expect(cursorCount(s)).toBe(0);
    writeFileSync(f.file('root'),readFileSync(f.file('root'),'utf8').replace('withdrawn','corrected')+f.line('event_msg',{type:'token_count'}));
    for (let i=0; i<12 && !s.rooms.findExternal('root'); i++) await scan(s);
    expect(familyMessages(s,'root')).toEqual(['corrected']);
  });

  it('R3 invalidates a same-millisecond takeover when the preceding completion is rewritten', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    const run = s.manager.startExternal({source:'bridge',externalSessionId:'root',title:'bridge',description:'',mode:'review'});
    s.manager.finishExternal(run.taskId,{status:'completed'});
    const ended = s.rooms.db.sqlite.prepare('select completed_at from tasks where id=?').pluck().get(run.taskId) as number;
    const event = (type:string, timestamp:number) => JSON.stringify({timestamp:new Date(timestamp).toISOString(),type:'event_msg',payload:{type}})+'\n';
    row('root');
    appendFileSync(f.file('root'),event('task_complete',ended)+event('task_started',ended));
    await s.watcher.scan();
    writeFileSync(f.file('root'),readFileSync(f.file('root'),'utf8').replace('task_complete','task_progress'));
    row('child',sub('root'));
    expect((await s.watcher.scan()).trackedRooms).toBe(0);
    expect(cursorCount(s)).toBe(0);
    appendFileSync(f.file('root'),event('task_started',ended+1));
    writeFileSync(f.file('child'),JSON.stringify({timestamp:new Date(ended+2).toISOString(),type:'session_meta',payload:{id:'child',source:sub('root')}})+'\n');
    for (let i=0; i<5 && !s.rooms.findExternal('root'); i++) await s.watcher.scan();
    expect(s.watcher.status()).toMatchObject({trackedWorkers:1,error:null});
  });

  it('R3 admits an unchanged same-millisecond handoff behind a long prefix during pure appends', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const scan = await meterRollout(f.file('root')), s = await setup({config:f.config});
    await scan(s);
    const run = s.manager.startExternal({source:'bridge',externalSessionId:'root',title:'bridge',description:'',mode:'review'});
    s.manager.finishExternal(run.taskId,{status:'completed'});
    const ended = s.rooms.db.sqlite.prepare('select completed_at from tasks where id=?').pluck().get(run.taskId) as number;
    const timestamp = new Date(ended).toISOString();
    row('root');
    const event = (type:string) => JSON.stringify({timestamp,type:'event_msg',payload:{type}})+'\n';
    appendFileSync(f.file('root'),event('task_complete')+f.line('event_msg',{type:'token_count',pad:'x'.repeat(530*1024)})+event('task_started'));
    row('child',sub('root'));
    for (let i=0; i<12 && !s.rooms.findExternal('root'); i++) {
      f.add('root','event_msg',{type:'token_count',i});
      await scan(s);
    }
    expect(s.watcher.status()).toMatchObject({trackedWorkers:1,error:null});
  });

  it('R4 retains a removed archived ancestor and its SQLite-only edge until verified reparenting', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('arch','cli','archive',1); row('edge'); row('grand',sub('edge'));
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('arch','edge','open');
    const dbPath = join(f.home,'cafe.sqlite');
    const s = await setup({config:f.config,dbPath});
    expect((await s.watcher.scan()).trackedRooms).toBe(0);
    db.exec("delete from threads where id='arch'; delete from thread_spawn_edges");
    expect((await s.watcher.scan()).trackedRooms).toBe(0);
    await s.close();
    db.pragma('wal_checkpoint(TRUNCATE)'); db.pragma('journal_mode=DELETE');
    const next = await setup({config:f.config,dbPath});
    expect(await next.watcher.scan()).toMatchObject({trackedWorkers:0,trackedRooms:0,error:expect.stringContaining('索引降级')});
    db.pragma('journal_mode=WAL');
    row('new-root');
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('new-root','edge','open');
    db.prepare("update threads set source=? where id='edge'").run(sub('absent'));
    expect((await next.watcher.scan()).trackedRooms).toBe(0);
    expect(next.rooms.db.sqlite.prepare("select archived_root from codex_watch_archives where thread_id='grand'").pluck().get()).toBe('arch');
    db.exec("update threads set source='cli' where id='edge'");
    expect(await next.watcher.scan()).toMatchObject({trackedWorkers:2,trackedRooms:1,error:null});
    expect(next.rooms.db.sqlite.prepare('select thread_id from codex_watch_archives').pluck().all()).toEqual(['arch']);
  });

  it.each(['tagged','legacy'])('R5 keeps the other source’s %s worker, seat and cursors when IDs coincide', async format => {
    const a = fixture('subagents'), b = fixture('subagents'), catalog = database(b);
    onTestFinished(() => catalog.db.close());
    const dbPath = join(a.home,'shared.sqlite');
    catalog.row('b'); catalog.row('child',sub('b'),'child',1);
    const first = await setup({config:b.config,dbPath});
    await first.watcher.scan(); await first.close();
    a.add('a','session_meta',{id:'a'}); a.add('child','session_meta',{id:'child',source:sub('a')});
    const other = await setup({config:a.config,dbPath});
    expect((await other.watcher.scan()).trackedWorkers).toBe(1);
    const roomId = other.rooms.findExternal('a')!.id;
    const worker = other.rooms.scope(roomId).store.list(true)[0].id;
    await other.close();
    if (format === 'legacy') {
      const cafe = new SQLite(dbPath);
      cafe.exec("update codex_watch_cursors set metadata=json_remove(metadata,'$.sourceKey'); update tasks set request=json_remove(request,'$.sourceKey')");
      cafe.close();
    }
    catalog.db.pragma('wal_checkpoint(TRUNCATE)'); catalog.db.pragma('journal_mode=DELETE');
    renameSync(b.file('child'),b.file('child')+'.archived');
    const back = await setup({config:b.config,dbPath});
    const watcher = await back.watcher.scan();
    const scope = back.rooms.scope(roomId);
    expect(scope.store.get(worker).status).toBe('running');
    expect(scope.seats.list().filter(seat => seat.taskId === worker)).toHaveLength(1);
    expect(watcher).toMatchObject({trackedRooms:0,trackedWorkers:0,error:expect.stringContaining('索引降级')});
    expect(back.rooms.db.sqlite.prepare('select path from codex_watch_cursors where task_id=?').pluck().get(worker)).toBe(a.file('child'));
  });

  it('R5 only the owning source retires a worker whose cursor was lost', async () => {
    const a = fixture('subagents'), b = fixture('subagents'), dbPath = join(a.home,'shared.sqlite');
    a.add('a','session_meta',{id:'a'}); a.add('child','session_meta',{id:'child',source:sub('a')});
    const first = await setup({config:a.config,dbPath});
    await first.watcher.scan();
    const roomId = first.rooms.findExternal('a')!.id;
    const worker = first.rooms.scope(roomId).store.list(true)[0].id;
    await first.close();
    const cafe = new SQLite(dbPath);
    cafe.prepare('delete from codex_watch_cursors where task_id=?').run(worker);
    cafe.close();
    const other = await setup({config:b.config,dbPath});
    await other.watcher.scan();
    expect(other.rooms.scope(roomId).store.get(worker).status).toBe('running');
    expect(other.rooms.scope(roomId).seats.list().filter(seat => seat.taskId === worker)).toHaveLength(1);
    await other.close();
    renameSync(a.file('child'),a.file('child')+'.away');
    const owner = await setup({config:a.config,dbPath});
    await owner.watcher.scan();
    expect(owner.rooms.scope(roomId).store.get(worker).status).toBe('failed');
    expect(owner.rooms.scope(roomId).seats.list().filter(seat => seat.taskId === worker)).toHaveLength(0);
  });

  it('R6 stages an early task_started through a split developer message before exposing the boss', async () => {
    const f = fixture('subagents');
    f.add('root','session_meta',{id:'root'}); f.add('child','session_meta',{id:'child',source:sub('root')});
    f.add('root','event_msg',{type:'task_started',turn_id:'desktop'});
    f.add('root','response_item',{type:'message',role:'developer',content:'x'.repeat(300*1024)});
    f.add('root','turn_context',{model:'body-model',reasoning_effort:'high'});
    f.add('root','response_item',{type:'message',role:'assistant',content:'first reply'});
    const scan = await meterRollout(f.file('root')), s = await setup({config:f.config});
    for (let i=0; i<8 && !s.rooms.findExternal('root'); i++) await scan(s);
    const room = s.rooms.findExternal('root')!, scope = s.rooms.scope(room.id);
    expect(scope.snapshot.read().commander.agent).toMatchObject({status:'running',modelMetadata:{actualModel:'body-model',actualReasoningEffort:'high'}});
    expect(familyMessages(s,'root')).toEqual(['first reply']);
    expect(scope.seats.list().filter(seat => seat.taskId)).toHaveLength(1);
  });

  it('R6 applies verified session header metadata when the SQLite model is empty', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root'); row('child',sub('root'));
    db.exec("update threads set model=null,reasoning_effort=null where id='root'");
    writeFileSync(f.file('root'),f.line('session_meta',{id:'root',model:'header-model',reasoning_effort:'high'}));
    f.add('root','event_msg',{type:'task_started'});
    const s = await setup({config:f.config});
    await s.watcher.scan();
    expect(s.rooms.list().find(r => r.externalThreadId === 'root')?.modelMetadata)
      .toMatchObject({actualModel:'header-model',actualReasoningEffort:'high'});
  });

  it.runIf(process.platform === 'win32')('R7 loads a legacy mixed-case archive under a different spelling of the same home', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root'); row('child',sub('root'),'child',1);
    const dbPath = join(f.home,'cafe.sqlite');
    const first = await setup({config:f.config,dbPath});
    await first.watcher.scan();
    await first.close();
    const legacy = new SQLite(dbPath);
    legacy.exec(`create table old_archives(codex_home text not null,thread_id text not null,archived_root text not null,
      primary key(codex_home,thread_id)) without rowid;
      insert into old_archives select upper(codex_home),thread_id,archived_root from codex_watch_archives;
      drop table codex_watch_archives; alter table old_archives rename to codex_watch_archives`);
    legacy.close();
    db.pragma('wal_checkpoint(TRUNCATE)'); db.pragma('journal_mode=DELETE');
    const next = await setup({config:{...f.config,codexHome:f.home.toLowerCase()},dbPath});
    expect(await next.watcher.scan()).toMatchObject({trackedRooms:0,trackedWorkers:0,error:expect.stringContaining('索引降级')});
    expect(next.rooms.findExternal('root')).toBeUndefined();
  });

  it.each(['root','child'])('abandons first publication when a bridge claims the %s during preflight', async claimed => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    row('root'); row('child',sub('root'));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let injected = false;
    vi.mocked(open).mockImplementation(async (...args) => {
      const file = await fs.open(...args);
      if (!injected && String(args[0]) === f.file('child')) {
        injected = true;
        s.manager.startExternal({source:'bridge',externalSessionId:claimed,title:'bridge',description:'',mode:'review'});
      }
      return file;
    });
    onTestFinished(() => { vi.mocked(open).mockImplementation(fs.open); });
    await s.watcher.scan();
    expect(injected).toBe(true);
    await s.watcher.scan();
    expect(s.rooms.list().map(r => r.id)).toEqual(['room-gemini']);
    expect(cursorCount(s)).toBe(0);
  });

  it('rolls back the whole family on a worker write failure and broadcasts only a complete retry', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    row('root'); row('child',sub('root'));
    f.add('root','turn_context',{model:'first-model',reasoning_effort:'high'});
    const visible: unknown[] = [];
    s.rooms.listeners.add(() => {
      const room = s.rooms.list().find(r => r.externalThreadId === 'root');
      if (room) visible.push([room.activeSeats,room.modelMetadata.actualModel,cursorCount(s)]);
    });
    s.rooms.db.sqlite.exec("create trigger reject_worker before insert on codex_watch_cursors when new.thread_id='child' begin select raise(abort,'worker write failed'); end");
    expect((await s.watcher.scan()).error).toContain('worker write failed');
    expect(visible).toEqual([]);
    expect(s.rooms.findExternal('root')).toBeUndefined();
    expect(s.watcher.status()).toMatchObject({trackedRooms:0,trackedWorkers:0});
    expect(cursorCount(s)).toBe(0);
    s.rooms.db.sqlite.exec('drop trigger reject_worker');
    expect(await s.watcher.scan()).toMatchObject({trackedRooms:1,trackedWorkers:1,error:null});
    expect(visible.length).toBeGreaterThan(0);
    for (const snapshot of visible) expect(snapshot).toEqual([1,'first-model',2]);
  });

  it.each(['missing','outside','wrong identity','guardian header','long header'])('waits for the %s intermediate ancestor before admitting a leaf', async problem => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root'); row('middle',sub('root'),'middle',0,Date.now()-120000); row('leaf',sub('middle'));
    const header = f.line('session_meta',{id:'middle',source:sub('root')});
    if (problem === 'missing') renameSync(f.file('middle'),f.file('middle')+'.saved');
    if (problem === 'outside') {
      const outside = join(f.home,'outside.jsonl');
      writeFileSync(outside,header);
      db.prepare("update threads set rollout_path=? where id='middle'").run(outside);
    }
    if (problem === 'wrong identity') writeFileSync(f.file('middle'),f.line('session_meta',{id:'other',source:sub('root')}));
    if (problem === 'guardian header') writeFileSync(f.file('middle'),f.line('session_meta',{id:'middle',source:{subagent:'guardian'}}));
    if (problem === 'long header') writeFileSync(f.file('middle'),f.line('session_meta',{id:'middle',source:sub('root'),padding:'x'.repeat(320*1024)}));
    const s = await setup({config:{...f.config,codexWatchActiveWindowMs:1000}});
    await s.watcher.scan();
    expect(cursorCount(s)).toBe(0);
    expect(s.rooms.findExternal('root')).toBeUndefined();
    const clock = vi.spyOn(Date,'now').mockReturnValue(Date.now()+2000);
    try {
      if (problem !== 'long header') writeFileSync(f.file('middle'),header);
      if (problem === 'outside') db.prepare("update threads set rollout_path=? where id='middle'").run(f.file('middle'));
      for (let i=0; i<12 && !s.rooms.findExternal('root'); i++) await s.watcher.scan();
      expect(s.rooms.scope(s.rooms.findExternal('root')!.id).store.list(true).map(t => t.title)).toEqual(['leaf']);
    } finally { clock.mockRestore(); }
  });

  it('checks guardians and explicit parents for siblings joining an existing room, including edge-only workers', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root'); row('ready',sub('root')); row('other');
    const s = await setup({config:f.config});
    await s.watcher.scan();
    row('guardian',sub('root')); row('conflict',sub('root')); row('below',sub('conflict'));
    writeFileSync(f.file('guardian'),f.line('session_meta',{id:'guardian',source:{subagent:'guardian'}}));
    writeFileSync(f.file('conflict'),f.line('session_meta',{id:'conflict',source:sub('other')}));
    row('edge','{"subagent":{"thread_spawn":{}}}');
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('root','edge','open');
    await s.watcher.scan();
    expect(s.rooms.scope(s.rooms.findExternal('root')!.id).store.list(true).map(t => t.title).sort()).toEqual(['edge','ready']);
    expect(cursorCount(s)).toBe(3);
    expect(s.rooms.findExternal('other')).toBeUndefined();
  });

  it('waits through split developer records and publishes the staged worker and boss messages together', async () => {
    const f = fixture('subagents');
    f.add('root','session_meta',{id:'root'}); f.add('child','session_meta',{id:'child',source:sub('root')});
    for (const content of ['short','x'.repeat(300*1024)]) f.add('root','response_item',{type:'message',role:'developer',content});
    f.add('root','turn_context',{model:'body-model',reasoning_effort:'high'});
    f.add('root','response_item',{type:'message',role:'assistant',content:'boss first'});
    f.add('child','response_item',{type:'message',role:'assistant',content:'worker first'});
    const scan = await meterRollout(f.file('root')), s = await setup({config:f.config});
    await scan(s);
    expect(s.rooms.findExternal('root')).toBeUndefined();
    expect(cursorCount(s)).toBe(0);
    for (let i=0; i<6 && !s.rooms.findExternal('root'); i++) await scan(s);
    const scope = s.rooms.scope(s.rooms.findExternal('root')!.id);
    expect(scope.snapshot.read().commander.agent).toMatchObject({status:'running',modelMetadata:{actualModel:'body-model',actualReasoningEffort:'high'}});
    const messages = scope.events.getEventsAfter(0).filter(e => e.type==='message').map(e => (e.payload as {text:string}).text);
    expect(messages).toEqual(expect.arrayContaining(['boss first','worker first']));
    expect(scope.seats.list().filter(seat => seat.taskId)).toHaveLength(1);
  });

  it.each(['WAL header','JSONL header','JSONL cold tail'])('continues an unpublished %s after the activity window in a historical directory', async source => {
    const f = fixture('subagents'), indexed = source.startsWith('WAL') ? database(f) : undefined;
    onTestFinished(() => indexed?.db.close());
    const dir = join(f.home,'sessions','2001','01','01');
    mkdirSync(dir,{recursive:true});
    for (const [id,parent] of [['root',null],['child','root']] as const) {
      const path = join(dir,'rollout-'+id+'.jsonl'), src = parent ? sub(parent) : 'cli';
      if (indexed) {
        indexed.row(id,src);
        indexed.db.prepare('update threads set rollout_path=? where id=?').run(path,id);
      }
      writeFileSync(path,f.line('session_meta',{id,source:src,...(parent && source.endsWith('header') && {padding:'x'.repeat(320*1024)})}));
      if (parent && source.endsWith('tail')) appendFileSync(path,f.line('event_msg',{type:'task_started'})+
        f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(240));
    }
    const s = await setup({config:{...f.config,codexWatchActiveWindowMs:1000}});
    expect((await s.watcher.scan()).trackedRooms).toBe(0);
    const clock = vi.spyOn(Date,'now').mockReturnValue(Date.now()+2500);
    try {
      for (let i=0; i<20 && !s.rooms.findExternal('root'); i++) await s.watcher.scan();
      expect(s.watcher.status()).toMatchObject({trackedRooms:1,trackedWorkers:1,error:null});
    } finally { clock.mockRestore(); }
  });

  it('carries archived ancestry across real fallback until an indexed unarchive', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root'); row('middle',sub('root'),'middle',1); row('leaf'); row('grandchild',sub('leaf'));
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('middle','leaf','open');
    const dbPath = join(f.home,'cafe.sqlite');
    const s = await setup({config:f.config,dbPath});
    expect((await s.watcher.scan()).trackedRooms).toBe(0);
    db.pragma('wal_checkpoint(TRUNCATE)'); db.pragma('journal_mode=DELETE');
    expect(await s.watcher.scan()).toMatchObject({trackedRooms:0,trackedWorkers:0,error:expect.stringContaining('索引降级')});
    await s.close();
    const next = await setup({config:f.config,dbPath});
    expect(await next.watcher.scan()).toMatchObject({trackedRooms:0,trackedWorkers:0,error:expect.stringContaining('索引降级')});
    db.pragma('journal_mode=WAL');
    db.prepare("update threads set archived=0 where id='middle'").run();
    expect(await next.watcher.scan()).toMatchObject({trackedRooms:1,trackedWorkers:3,error:null});
    expect(next.rooms.db.sqlite.prepare('select count(*) from codex_watch_archives').pluck().get()).toBe(0);
  });

  it('restores an older bound manual commander alongside its newly discovered worker', async () => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    row('root','cli','root',0,Date.now()-120000);
    f.add('root','turn_context',{model:'older-model',reasoning_effort:'high'});
    f.add('root','response_item',{type:'message',role:'assistant',content:'older message'});
    const s = await setup({config:f.config});
    await s.watcher.scan();
    const room = s.rooms.create({provider:'codex',name:'manual',externalThreadId:'root'});
    row('child',sub('root'));
    expect(await s.watcher.scan()).toMatchObject({trackedRooms:1,trackedWorkers:1,error:null});
    expect(s.rooms.scope(room.id).snapshot.read().commander.agent).toMatchObject({status:'running',modelMetadata:{actualModel:'older-model'}});
    expect(observedMessages(s,'root')).toContain('older message');
  });

  it.each(['recent', 'outside the discovery window'])('admits a previously solo %s commander and its seated child together', async age => {
    const f = fixture(), { db, row } = database(f);
    try {
      row('root', 'cli', '夜班巡查');
      f.add('root', 'event_msg', { type: 'task_started' });
      f.add('root', 'turn_context', { model: 'root-model', reasoning_effort: 'high' });
      f.add('root', 'response_item', { type: 'message', role: 'assistant', content: '母线程记录' });
      const s = await setup({ config: { ...f.config, codexWatchAutoRoomPolicy: undefined } });
      expect(await s.watcher.scan()).toMatchObject({ autoRoomPolicy: 'subagents', trackedRooms: 0, trackedWorkers: 0 });
      expect(s.rooms.list()).toHaveLength(1);
      expect(cursorCount(s)).toBe(0);
      expect((await s.snapshot()).commander.agent.status).toBe('idle');
      if (age !== 'recent') db.prepare('update threads set updated_at_ms=?').run(Date.now() - 120000);
      row('child', sub('root'), '核对日志');
      f.add('child', 'turn_context', { model: 'child-model', reasoning_effort: 'low' });
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
      const room = s.rooms.findExternal('root')!, scope = s.rooms.scope(room.id);
      expect(room).toMatchObject({ autoManaged: true, name: '夜班巡查' });
      expect(scope.snapshot.read().commander).toMatchObject({ agent: { status: 'running', modelMetadata: {
        actualModel: 'root-model', actualReasoningEffort: 'high' } }, goal: { currentGoal: room.name, rootTurnOutcome: 'running' } });
      expect(observedMessages(s, 'root')).toContain('母线程记录');
      const [worker] = scope.store.list();
      expect(worker).toMatchObject({ title: '核对日志', status: 'running', externalSource: 'codex-watch' });
      expect(scope.agents.get(worker.workerId!).modelMetadata.actualModel).toBe('child-model');
      expect(scope.seats.list().some(seat => seat.taskId === worker.id)).toBe(true);
      expect(cursorCount(s)).toBe(2);
    } finally { db.close(); }
  });

  it('resolves nested spawn edges and excludes guardians, archived threads, missing parents, cycles and inactive children', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      row('solo'); row('guardian', '{"subagent":"guardian"}'); row('below-guardian', sub('guardian'));
      db.prepare('insert into thread_spawn_edges values(?,?,?)').run('solo', 'guardian', 'open');
      row('archived', sub('solo'), '旧代理', 1); row('below-archive', sub('archived'));
      row('old', sub('solo'), '过期', 0, Date.now() - 120000);
      row('cycle-a', sub('cycle-b')); row('cycle-b', sub('cycle-a')); row('orphan', sub('absent'));
      const s = await setup({ config: f.config });
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0, error: null });
      expect(cursorCount(s)).toBe(0);
      row('grandchild', sub('child')); row('child', sub('root')); row('root');
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 2, error: null });
      const scope = s.rooms.scope(s.rooms.findExternal('root')!.id);
      expect(s.rooms.list()).toHaveLength(2);
      expect(scope.store.list().map(task => task.title).sort()).toEqual(['child', 'grandchild']);
      expect(scope.seats.list().filter(seat => seat.taskId)).toHaveLength(2);
      expect(cursorCount(s)).toBe(3);
    } finally { db.close(); }
  });

  it('continues bound manual and automatic rooms after workers leave and respects user archive', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      const s = await setup({ config: f.config });
      await s.watcher.scan();
      const manual = s.rooms.create({ provider: 'codex', name: '手工', externalThreadId: 'manual' });
      row('manual'); row('root'); row('child', sub('root'));
      for (const id of ['manual', 'root']) f.add(id, 'event_msg', { type: 'task_started' });
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 2, trackedWorkers: 1 });
      expect(s.rooms.scope(manual.id).snapshot.read().commander.agent.status).toBe('running');
      const auto = s.rooms.findExternal('root')!;
      f.add('child', 'event_msg', { type: 'task_complete' });
      expect(await s.watcher.scan()).toMatchObject({ trackedWorkers: 0 });
      db.prepare("update threads set archived=1 where id='child'").run();
      f.add('root', 'response_item', { type: 'message', role: 'assistant', content: '子代理已离席' });
      await s.watcher.scan();
      expect(observedMessages(s, 'root')).toContain('子代理已离席');
      await s.ok('DELETE', '/rooms/' + auto.id);
      row('new-child', sub('root'));
      await s.watcher.scan();
      expect(s.rooms.findExternal('root')).toMatchObject({ id: auto.id, status: 'archived' });
      expect(s.rooms.list().map(r => r.id)).toEqual(['room-gemini', manual.id]);
    } finally { db.close(); }
  });

  it('admits only descendants past the owner boundary and excludes an independently claimed child', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      const s = await setup({ config: f.config });
      await s.watcher.scan();
      const run = s.manager.startExternal({ source: 'bridge', externalSessionId: 'bridge', title: '桥接', mode: 'review', description: '' });
      row('bridge'); row('before', sub('bridge'));
      f.add('bridge', 'event_msg', { type: 'task_started', turn_id: 'owned' });
      row('other-root'); row('owned-child', sub('other-root')); row('below-owned', sub('owned-child'));
      s.manager.startExternal({ source: 'bridge', externalSessionId: 'owned-child', title: '外部子线程', mode: 'review', description: '' });
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0, error: null });
      s.manager.finishExternal(run.taskId, { status: 'completed' });
      // A separate root turn can be discovered several polls before it spawns its own worker.
      const later = new Date(Date.now() + 1000).toISOString();
      appendFileSync(f.file('bridge'), JSON.stringify({ timestamp: later, type: 'event_msg', payload: { type: 'task_started', turn_id: 'desktop' } }) + '\n');
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0 });
      expect(cursorCount(s)).toBe(0);
      for (const [id,delta] of [['too-early',-1],['at-start',0],['after',1]] as const) {
        row(id,sub('bridge'));
        writeFileSync(f.file(id),JSON.stringify({timestamp:new Date(Date.parse(later)+delta).toISOString(),type:'session_meta',payload:{id,source:sub('bridge')}})+'\n');
      }
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 2, error: null });
      const scope = s.rooms.scope(s.rooms.findExternal('bridge')!.id);
      expect(scope.store.list().map(t => t.title).sort()).toEqual(['after','at-start']);
      expect(scope.snapshot.read().commander.goal.rootTurnOutcome).toBe('running');
      expect(s.rooms.findExternal('other-root')).toBeUndefined();
    } finally { db.close(); }
  });

  it.each(['pure append','same-length body edit','same-length rewrite','rewrite and append'])('validates the matched handoff during %s without starving first publication', async change => {
    const f = fixture('subagents'), {db,row} = database(f);
    onTestFinished(() => db.close());
    const s = await setup({config:f.config});
    await s.watcher.scan();
    const run = s.manager.startExternal({source:'bridge',externalSessionId:'root',title:'bridge',description:'',mode:'review'});
    row('root'); f.add('root','event_msg',{type:'task_started',turn_id:'bridge'});
    f.add('root','response_item',{type:'message',role:'assistant',content:'owned'});
    await s.watcher.scan();
    s.manager.finishExternal(run.taskId,{status:'completed'});
    const stamp = Date.now()+1000;
    const start = JSON.stringify({timestamp:new Date(stamp).toISOString(),type:'event_msg',payload:{type:'task_started',turn_id:'desktop'}})+'\n';
    const tokens = f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)});
    appendFileSync(f.file('root'),start+tokens.repeat(50)+f.line('event_msg',{type:'token_count',marker:'bodyA'}));
    const marker = readFileSync(f.file('root')).lastIndexOf('bodyA');
    const scan = await meterRollout(f.file('root'));
    await scan(s);
    expect(s.rooms.findExternal('root')).toBeUndefined();
    const keepsHandoff = change === 'pure append' || change === 'same-length body edit';
    if (!keepsHandoff) {
      const original = readFileSync(f.file('root'),'utf8');
      writeFileSync(f.file('root'),original.replace(start,start.replace('task_started','task_skipped')));
    }
    row('child',sub('root'));
    writeFileSync(f.file('child'),JSON.stringify({type:'session_meta',timestamp:new Date(stamp).toISOString(),payload:{id:'child',source:sub('root')}})+'\n');
    for (let i=0; i<8; i++) {
      if (change === 'same-length body edit') await overwriteAt(f.file('root'),marker,i%2 ? 'bodyA' : 'bodyB');
      else if (change !== 'same-length rewrite') appendFileSync(f.file('root'),tokens);
      await scan(s);
      if (s.rooms.findExternal('root')) break;
    }
    if (keepsHandoff) {
      expect(s.watcher.status()).toMatchObject({trackedRooms:1,trackedWorkers:1,error:null});
      expect(observedMessages(s,'root')).not.toContain('owned');
    } else {
      expect(s.rooms.findExternal('root')).toBeUndefined();
      expect(cursorCount(s)).toBe(0);
    }
  });

  it.each(['root', 'child'])('waits for the matching complete %s header and rejects an escaping child path', async long => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      row('root'); row('child', sub('root'));
      const bad = join(f.home, 'outside.jsonl');
      writeFileSync(bad, f.line('session_meta', { id: 'child', source: sub('root') }));
      db.prepare("update threads set rollout_path=? where id='child'").run(bad);
      const s = await setup({ config: f.config });
      expect((await s.watcher.scan()).trackedRooms).toBe(0);
      expect(cursorCount(s)).toBe(0);
      db.prepare("update threads set rollout_path=? where id='child'").run(f.file('child'));
      const header = f.line('session_meta', { id: long, source: long === 'root' ? 'cli' : sub('root'), pad: 'x'.repeat(320 * 1024) });
      writeFileSync(f.file(long), header.slice(0, -2));
      const scan = await meterRollout(f.file(long));
      await scan(s);
      expect(s.rooms.list()).toHaveLength(1);
      expect(cursorCount(s)).toBe(0);
      appendFileSync(f.file(long), header.slice(-2));
      f.add('root', 'turn_context', { model: 'verified-root', reasoning_effort: 'high' });
      f.add('root', 'response_item', { type: 'message', role: 'assistant', content: '开房前的消息' });
      for (let i = 0; i < 10 && !s.rooms.findExternal('root'); i++) await scan(s);
      expect(s.watcher.status()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
      expect(s.rooms.scope(s.rooms.findExternal('root')!.id).snapshot.read().commander.agent)
        .toMatchObject({ status: 'running', modelMetadata: { actualModel: 'verified-root', actualReasoningEffort: 'high' } });
      expect(observedMessages(s, 'root')).toContain('开房前的消息');
      f.add(long, 'response_item', { type: 'message', role: 'assistant', content: '开房后追加' });
      await scan(s);
      expect(observedMessages(s, 'root')).toContain('开房后追加');
    } finally { db.close(); }
  });

  it.each([true, false])('uses JSONL spawn metadata to recover an old root on disk and filter guardians (UUID=%s)', async uuid => {
    const f = fixture('subagents'), root = uuid ? randomUUID() : 'old-parent', child = randomUUID(), guardian = randomUUID();
    const day = new Date(), dir = join(f.home, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    mkdirSync(dir, { recursive: true });
    f.add(root, 'session_meta', { id: root, title: '文件母线程', cwd: f.home, source: 'cli' });
    f.add(root, 'turn_context', { model: 'jsonl-model', reasoning_effort: 'high' });
    const old = new Date(Date.now() - 120000);
    utimesSync(f.file(root), old, old);
    f.add(guardian, 'session_meta', { id: guardian, source: { subagent: 'guardian' } });
    const belowGuardian = randomUUID();
    f.add(belowGuardian, 'session_meta', { id: belowGuardian, source: JSON.parse(sub(guardian)) });
    const solo = randomUUID();
    f.add(solo, 'session_meta', { id: solo, source: 'cli' });
    const s = await setup({ config: f.config });
    expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0, error: null });
    expect(cursorCount(s)).toBe(0);
    writeFileSync(join(dir, 'rollout-' + child + '.jsonl'), f.line('session_meta', { id: child, name: '文件子线程', source: JSON.parse(sub(root)) }));
    expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
    const room = s.rooms.findExternal(root)!;
    expect(room).toMatchObject({ name: '文件母线程', autoManaged: true });
    const scope = s.rooms.scope(room.id);
    expect(scope.snapshot.read().commander.agent).toMatchObject({ status: 'running', modelMetadata: { actualModel: 'jsonl-model' } });
    expect(scope.store.list().map(t => t.title)).toEqual(['文件子线程']);
  });

  it.each(['root', 'child'])('finishes cold %s lookbehind before publishing the first room', async cold => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      row('root'); row('child', sub('root'));
      f.add('root', 'event_msg', { type: 'task_started' });
      f.add('child', 'event_msg', { type: 'task_started' });
      appendFileSync(f.file(cold), f.line('event_msg', { type: 'token_count', pad: 'x'.repeat(8192) }).repeat(256));
      const scan = await meterRollout(f.file(cold));
      const s = await setup({ config: f.config });
      await scan(s);
      expect(s.rooms.findExternal('root')).toBeUndefined();
      expect(cursorCount(s)).toBe(0);
      for (let i = 0; i < 24 && !s.rooms.findExternal('root'); i++) await scan(s);
      expect(s.watcher.status()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
      const scope = s.rooms.scope(s.rooms.findExternal('root')!.id);
      expect(scope.snapshot.read().commander.agent.status).toBe('running');
      expect(scope.seats.list().filter(seat => seat.taskId)).toHaveLength(1);
    } finally { db.close(); }
  });

  it('admits a ready sibling while an earlier child is still in cold lookbehind', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      row('root'); row('cold', sub('root')); row('ready', sub('root'));
      const tokens = f.line('event_msg', { type: 'token_count', pad: 'x'.repeat(8192) });
      for (const [id, count] of [['root', 48], ['cold', 256]] as const) {
        f.add(id, 'event_msg', { type: 'task_started' });
        appendFileSync(f.file(id), tokens.repeat(count));
      }
      const scan = await meterRollout(f.file('root'));
      const s = await setup({ config: f.config });
      await scan(s);
      const scope = s.rooms.scope(s.rooms.findExternal('root')!.id);
      expect(scope.snapshot.read().commander.agent.status).toBe('running');
      expect(scope.store.list(true).map(t => t.title)).toEqual(['ready']);
    } finally { db.close(); }
  });

  it('rechecks both rollout versions before publication when a child changes into a guardian', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      const s = await setup({ config: f.config });
      await s.watcher.scan();
      row('root'); row('child', sub('root'));
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let reads = 0;
      vi.mocked(open).mockImplementation(async (...args) => {
        const file = await fs.open(...args);
        if (String(args[0]) === f.file('root')) {
          const read = file.read.bind(file);
          file.read = (async (...params: Parameters<typeof read>) => {
            const result = await read(...params);
            if (++reads === 2) writeFileSync(f.file('child'), f.line('session_meta', { id: 'child', source: { subagent: 'guardian' } }));
            return result;
          }) as typeof read;
        }
        return file;
      });
      onTestFinished(() => { vi.mocked(open).mockImplementation(fs.open); });
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0, error: null });
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0, error: null });
      expect(cursorCount(s)).toBe(0);
      writeFileSync(f.file('child'), f.line('session_meta', { id: 'child', source: JSON.parse(sub('root')) }));
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
    } finally { db.close(); }
  });

  it.each(['rollout before stdout', 'header before receipt', 'stale worker index'])('reconciles a real pending first command and its child (%s)', async timing => {
    const f = fixture('subagents');
    const stale = timing === 'stale worker index', instruction = stale ? 'header before receipt' : timing;
    const index = stale ? database(f) : undefined;
    onTestFinished(() => index?.db.close());
    const s = await setup({ config: { ...f.config, defaultWorkspace:f.home, windowsDesktop: null,
      codexEntry: fileURLToPath(new URL('./fixtures/codex-commander.mjs', import.meta.url)) } });
    await s.watcher.scan();
    const manual = s.rooms.create({ provider: 'codex', name: '首条命令' });
    const response = s.call('POST', '/rooms/' + manual.id + '/command', { instruction }).then(r => r);
    let observer: string | undefined, childPath = '';
    let replayRead = false;
    const releaseReplay = Promise.withResolvers<void>();
    try {
      const ready = join(f.home, 'ready');
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
      const root = readFileSync(ready, 'utf8'), child = randomUUID();
      const sessionDir = join(f.home, 'sessions');
      const parentFile = readdirSync(sessionDir, { recursive: true, encoding: 'utf8' }).find(p => p.endsWith(root + '.jsonl'))!;
      childPath = join(sessionDir,parentFile.replace(root,child));
      writeFileSync(childPath,
        f.line('session_meta', { id: child, title: 'child', source: JSON.parse(sub(root)) }));
      if (index) {
        const insert = index.db.prepare('insert into threads(id,rollout_path,updated_at_ms,source,cwd,name,archived) values(?,?,?,?,?,?,0)');
        insert.run(root,join(sessionDir,parentFile),Date.now(),'cli',f.home,root);
        insert.run(child,childPath,Date.now(),sub(root),f.home,'child');
      }
      expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 1, trackedWorkers: 1, error: null });
      const current = s.rooms.findExternal(root)!;
      if (instruction === 'rollout before stdout') expect(current.id).toBe(manual.id);
      else { expect(current.autoManaged).toBe(true); observer = current.id; }
      expect(s.rooms.scope(current.id).seats.list().filter(seat => seat.taskId)).toHaveLength(1);
      if (index) {
        index.db.prepare('update threads set updated_at_ms=? where id=?').run(Date.now()-120000,child);
        appendFileSync(childPath,f.line('response_item',{type:'message',role:'assistant',content:'before claim'}));
        await s.watcher.scan();
        expect(observedMessages(s,root)).toContain('before claim');
        const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        vi.mocked(open).mockImplementation(async (...args) => {
          const handle = await fs.open(...args);
          if (String(args[0])===childPath) {
            const close = handle.close.bind(handle);
            handle.close = async () => {
              if (!replayRead && s.rooms.findExternal(root)?.id===manual.id && observedMessages(s,root).includes('before claim')) {
                replayRead = true;
                await releaseReplay.promise;
              }
              await close();
            };
          }
          return handle;
        });
        onTestFinished(() => { releaseReplay.resolve(); vi.mocked(open).mockImplementation(fs.open); });
      }
    } finally { writeFileSync(join(f.home, 'release'), 'ok'); }
    const result = await response;
    expect(result.statusCode, result.body).toBe(200);
    let scan: Promise<CodexWatcherStatus>;
    try {
      if (stale) {
        await vi.waitFor(() => expect(replayRead).toBe(true));
        appendFileSync(childPath,f.line('response_item',{type:'message',role:'assistant',content:'after claim'}));
      }
      scan = s.watcher.scan();
    } finally { releaseReplay.resolve(); }
    expect(await scan).toMatchObject({ trackedWorkers: 1, error: null });
    expect(s.rooms.findExternal(result.json().sessionId)?.id).toBe(manual.id);
    expect(s.rooms.list().filter(r => r.provider === 'codex').map(r => r.id)).toEqual([manual.id]);
    if (observer) expect(s.rooms.get(observer).status).toBe('archived');
    expect(s.rooms.scope(manual.id).store.list(true)[0]).toMatchObject({ title: 'child', status: 'running' });
    if (stale) {
      const worker = s.rooms.scope(manual.id).store.list(true)[0];
      const messages = s.rooms.scope(manual.id).events.getTaskEvents(worker.id,{}).items.filter(e => e.type==='message').map(e => (e.payload as {text:string}).text);
      expect(messages.sort()).toEqual(['after claim','before claim']);
      expect(s.rooms.scope(manual.id).seats.list().some(seat => seat.taskId===worker.id)).toBe(true);
    }
    expect(s.rooms.pendingCommands.size).toBe(0);
  }, 15000);

  it('rescans an active JSONL solo in an old date directory on switching to all', async () => {
    const f = fixture('subagents'), root = randomUUID(), old = join(f.home, 'sessions', '2020', '01', '01');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'rollout-' + root + '.jsonl'), f.line('session_meta', { id: root, source: 'cli', name: 'resumed' }));
    const s = await setup({ config: f.config });
    expect(await s.watcher.scan()).toMatchObject({ trackedRooms: 0 });
    expect(await s.watcher.setAutoRoomPolicy('all')).toMatchObject({ trackedRooms: 1, error: null });
    expect(s.rooms.findExternal(root)?.name).toBe('resumed');
  });

  it('changes a stopped watcher without scanning and broadcasts only changed values', async () => {
    const s = await setup(), notify = vi.spyOn(s.rooms, 'notify');
    for (let i = 0; i < 2; i++) expect(await s.ok('PATCH', '/codex-watcher/policy', { autoRoomPolicy: 'all' }))
      .toMatchObject({ autoRoomPolicy: 'all', running: false, lastScanAt: null });
    expect(notify).toHaveBeenCalledOnce();
  });

  it('finishes a fresh scan when a concurrent poll already skipped a solo', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      const s = await setup({ config: f.config });
      await s.watcher.scan();
      row('solo'); row('manual');
      s.rooms.create({ provider: 'codex', name: '手工', externalThreadId: 'manual' });
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      vi.mocked(open).mockImplementation(async (...args) => {
        if (String(args[0]) === f.file('manual')) { paused.resolve(); await release.promise; }
        return fs.open(...args);
      });
      onTestFinished(() => { vi.mocked(open).mockImplementation(fs.open); });
      const poll = s.watcher.scan();
      await paused.promise;
      const change = s.watcher.setAutoRoomPolicy('all'), repeated = s.watcher.setAutoRoomPolicy('all'), explicit = s.watcher.scan();
      release.resolve();
      await poll;
      const results = await Promise.all([change,repeated,explicit]);
      for (const result of results) expect(result).toMatchObject({ autoRoomPolicy: 'all', trackedRooms: 2, error: null });
      expect(new Set(results.map(status => status.lastScanAt)).size).toBe(1);
    } finally { db.close(); }
  });

  it('switches live over the global PATCH, publishes room updates, and rejects invalid input', async () => {
    const f = fixture('subagents'), { db, row } = database(f);
    try {
      row('solo');
      const s = await setup({ config: f.config }), path = '/codex-watcher/policy';
      await s.watcher.scan();
      const url = await s.app.listen({ host: '127.0.0.1', port: 0 });
      const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws?rooms=1');
      const updates: CodexWatcherStatus[] = [];
      ws.on('message', data => {
        const frame = WsServerFrameSchema.parse(JSON.parse(data.toString()));
        if (frame.kind === 'rooms_update' && frame.codexWatcher) updates.push(frame.codexWatcher);
      });
      try {
        await once(ws, 'open');
        expect(await s.ok('PATCH', path, { autoRoomPolicy: 'all' })).toMatchObject({ autoRoomPolicy: 'all', trackedRooms: 1 });
        const id = s.rooms.findExternal('solo')!.id;
        await expect.poll(() => updates.some(st => st.autoRoomPolicy==='all')).toBe(true);
        const final = await s.ok<CodexWatcherStatus>('PATCH', path, { autoRoomPolicy: 'subagents' });
        expect(final).toMatchObject({ autoRoomPolicy: 'subagents', trackedRooms: 1 });
        await expect.poll(() => updates.at(-1)).toEqual(final);
        expect((await s.snapshot()).codexWatcher).toEqual(final);
        row('later');
        f.add('solo', 'response_item', { type: 'message', role: 'assistant', content: '继续跟踪' });
        await s.watcher.scan();
        expect(s.rooms.findExternal('solo')!.id).toBe(id);
        expect(observedMessages(s, 'solo')).toContain('继续跟踪');
        expect(s.rooms.findExternal('later')).toBeUndefined();
        for (const body of [{}, { autoRoomPolicy: 'auto' }, { autoRoomPolicy: 'all', extra: true }])
          expect((await s.call('PATCH', path, body)).statusCode).toBe(400);
        expect((await s.call('PATCH', path + '?roomId=room-gemini', { autoRoomPolicy: 'all' })).statusCode).toBe(400);
        expect(await s.ok('GET', '/codex-watcher/status')).toMatchObject({ autoRoomPolicy: 'subagents' });
      } finally { ws.close(); }
    } finally { db.close(); }
  });
});

it.each(['equal','ordinary'])('rejects OFF spill after ZIP extraction (%s timestamps)',async timing=>{
  const f=fixture(), {db,row}=database(f,false), path=db.name;
  let restored=join(f.home,'restored');
  while(restored.length<180) restored=join(restored,'ordinary-zip-archive');
  const alpha=join(f.home,'alpha'), bravo=join(f.home,'bravo');
  mkdirSync(alpha); mkdirSync(bravo);
  row('restored','cli','saved');
  writeFileSync(f.file('restored'),f.line('session_meta',{id:'restored',source:'cli',cwd:alpha}));
  db.prepare('update threads set rollout_path=?,cwd=?').run(relative(f.home,f.file('restored')),alpha);
  db.transaction(()=>{for(let i=0;i<150;i++) db.prepare('insert into threads(id,name) values(?,?)').run('pad'+i,'x'.repeat(4000));})();
  db.close();
  const committed=readFileSync(path),journal=readFileSync(path+'-journal');
  const page1=journal.indexOf(Buffer.from('SQLite format 3\0'));
  expect(page1).toBeGreaterThan(0);
  expect(journal.readUInt32BE(page1+24)+1).toBe(committed.readUInt32BE(24));
  const writer=new SQLite(path);
  try {
    writer.unsafeMode(true); writer.pragma('journal_mode=OFF'); writer.pragma('cache_size=5');
    writer.exec('begin');
    writer.prepare("update threads set name='rollback-draft-' || name,cwd=?").run(bravo);
    writer.exec('rollback');
  } finally {writer.close();}
  expect(readFileSync(path).subarray(0,100)).toEqual(committed.subarray(0,100));
  expect(readFileSync(path+'-journal').equals(journal)).toBe(true);
  const zip=spawnSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',[
    'import os,sys,time,zipfile,pathlib',
    'p,d=map(pathlib.Path,sys.argv[1:3]); z=p.with_suffix(".zip")',
    'with zipfile.ZipFile(z,"w",zipfile.ZIP_DEFLATED) as out:',
    ' for member in [p,p.with_name(p.name+"-journal"),*sorted((p.parent/"sessions").rglob("*.jsonl"))]: out.write(member,member.relative_to(p.parent))',
    'with zipfile.ZipFile(z) as src: src.extractall(d)',
    'db=d/p.name; journal=d/(p.name+"-journal")',
    'if sys.argv[3]=="equal": os.utime(journal,ns=(db.stat().st_mtime_ns,db.stat().st_mtime_ns))',
    // A coarse filesystem can stamp both extracted members in the same tick.
    'elif journal.stat().st_mtime_ns<=db.stat().st_mtime_ns: os.utime(journal,ns=(db.stat().st_mtime_ns,db.stat().st_mtime_ns+1000000))',
  ].join('\n'),path,restored,timing],{windowsHide:true});
  expect(zip.status,zip.stderr.toString()).toBe(0);
  const copy=join(restored,'state_5.sqlite'),delta=statSync(copy+'-journal',{bigint:true}).mtimeNs-statSync(copy,{bigint:true}).mtimeNs;
  expect(timing==='equal'?delta===0n:delta>0n).toBe(true);
  expect(readFileSync(copy+'-journal').subarray(0,28)).toEqual(Buffer.alloc(28));
  const inspect=new SQLite(copy,{readonly:true});
  try {expect(inspect.prepare("select name,cwd from threads where id='restored'").get()).toEqual({name:'rollback-draft-saved',cwd:bravo});}
  finally {inspect.close();}
  for (const home of [f.home,restored]) {
    const before=sourceTree(home);
    const s=await setup({config:{...f.config,codexHome:home,defaultWorkspace:f.home,windowsDesktop:null,
      codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))}});
    expect((await s.watcher.scan()).error).toContain('索引降级');
    const room=s.rooms.findExternal('restored')!;
    expect(await s.ok('GET','/rooms')).toEqual(expect.arrayContaining([expect.objectContaining({id:room.id,workspacePath:alpha})]));
    expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject({workspacePath:alpha,name:'GPT · restored'});
    const command=await s.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
    expect(JSON.parse(command.response).cwd).toBe(alpha);
    await s.close();
    deepStrictEqual(sourceTree(home),before);
  }
});

it.each(['append','rewrite','grow','moved','terminal','touch'])('upgrades a legacy two-turn worker without duplicating its completed tasks (%s)',async change=>{
  const f=fixture(), dbPath=join(f.home,'cafe.db');
  f.add('root','session_meta',{id:'root',source:'cli'});
  f.add('worker','session_meta',{id:'worker',source:JSON.parse(sub('root'))});
  const filler=f.line('event_msg',{type:'token_count',padding:'x'.repeat(4096)});
  for(const id of ['one','two']){
    f.add('worker','event_msg',{type:'task_started',turn_id:id});
    appendFileSync(f.file('worker'),filler);
    f.add('worker','response_item',{type:'message',role:'assistant',content:'message '+id});
    f.add('worker','event_msg',{type:'task_complete',turn_id:id});
    appendFileSync(f.file('worker'),filler);
  }
  const first=await setup({config:f.config,dbPath}); await first.watcher.scan();
  const room=first.rooms.findExternal('root')!, scope=first.rooms.scope(room.id);
  const original=scope.store.list().map(t=>t.id).sort();
  expect(original).toHaveLength(2);
  first.rooms.db.sqlite.exec("update codex_watch_cursors set metadata=json_remove(metadata,'$.position.blocks','$.position.signedEnd','$.position.reviewAt','$.position.reviewLeft') where thread_id='worker'");
  first.rooms.db.sqlite.exec("update tasks set request=json_remove(request,'$.watchStartOffset','$.watchTurnId')");
  first.rooms.db.sqlite.exec("update events set raw_payload=payload where id like '%watch:%'");
  await first.close();
  const path=f.file('worker');
  const rewritten=['rewrite','moved','grow'].includes(change);
  const correction=change==='grow' ? 'message one with a corrected sentence' : 'changed one';
  if(change==='append') appendFileSync(path,filler);
  else if(rewritten) {
    const originalBytes=statSync(path).size;
    writeFileSync(path,readFileSync(path,'utf8').replace('message one',correction));
    if(change==='grow') expect(statSync(path).size-originalBytes).toBe(26);
    if(change==='moved') renameSync(path,f.file('relocated'));
  }
  else if(change==='terminal') writeFileSync(path,readFileSync(path,'utf8').replace('"task_complete"','"turn_aborted" '));
  else utimesSync(path,new Date(),new Date(Date.now()+5000));
  const next=await setup({config:f.config,dbPath}); await next.watcher.scan();
  const after=next.rooms.scope(room.id);
  expect(after.store.list().map(t=>t.id).sort()).toEqual(original);
  const completed=change==='terminal'?1:2;
  expect(after.store.list().filter(t=>t.status==='completed')).toHaveLength(completed);
  expect(after.snapshot.goalSummary()).toMatchObject({completedSubtasks:completed,totalSubtasks:2});
  expect((await next.ok<SystemSnapshot>('GET','/snapshot?roomId='+room.id)).commander.goal)
    .toMatchObject({completedSubtasks:completed,totalSubtasks:2});
  expect(next.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.generation') g from codex_watch_cursors where thread_id='worker'").get())
    .toEqual({g:rewritten || change==='terminal'?1:0});
  const messages=after.events.getEventsAfter(0).filter(e=>e.taskId && e.type==='message').map(e=>(e.payload as {text:string}).text);
  expect(messages).toEqual(rewritten?['message one','message two',correction]:['message one','message two']);
});

it('consumes both completed bridge turns at adjacent millisecond boundaries',async()=>{
  const f=fixture(), s=await setup({config:f.config}); await s.watcher.scan();
  const base=Date.now(), clock=vi.spyOn(Date,'now').mockReturnValue(base);
  try {
    for(let i=0;i<2;i++){
      const run=await s.ok<{taskId:string}>('POST','/external-runs/start',{title:'bridge '+i,externalSessionId:'adjacent'});
      clock.mockReturnValue(base+(i+1)*1000);
      await s.ok('POST','/external-runs/'+run.taskId+'/finish',{status:'completed'});
    }
    const {db,row}=database(f,true);
    try {
      row('adjacent');
      for(const [index,id] of ['first','second','independent'].entries()){
        const time=base+Math.min(2,index+1)*1000;
        for(const [type,payload] of [['event_msg',{type:'task_started'}],['response_item',{type:'message',role:'assistant',content:id}],['event_msg',{type:'task_complete'}]])
          appendFileSync(f.file('adjacent'),JSON.stringify({type,payload,timestamp:new Date(time).toISOString()})+'\n');
      }
      await s.watcher.scan();
      const scope=s.rooms.scope(s.rooms.findExternal('adjacent')!.id);
      expect(scope.events.getEventsAfter(0).filter(e=>e.type==='message').map(e=>(e.payload as {text:string}).text)).toEqual(['independent']);
    } finally {db.close();}
  } finally {clock.mockRestore();}
});

it('preserves same-name legacy 2/5 progress while transferring an observer with two automatic titles',async()=>{
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('manual'); row('renamed'); row('parent');
    const s=await setup({config:f.config}); await s.watcher.scan();
    const manual=s.rooms.findExternal('manual')!, auto=s.rooms.findExternal('renamed')!;
    await s.ok('POST','/commander/goal?roomId='+manual.id,{goal:manual.name,completedSubtasks:2,totalSubtasks:5});
    db.exec("update threads set name='new title' where id='renamed'");
    await s.watcher.scan();
    s.rooms.db.sqlite.exec("update events set payload=json_remove(payload,'$.source') where type='plan_update'");
    expect(s.rooms.scope(auto.id).snapshot.goal().history.map(g=>g.goal)).toEqual(['new title','renamed']);
    expect(s.rooms.hasIndependentWork(auto.id)).toBe(false);
    expect(s.rooms.hasIndependentWork(manual.id)).toBe(true);
    await s.ok('POST','/external-runs/start',{title:'legitimate',externalSessionId:'renamed'});
    await s.ok('POST','/external-runs/start',{title:'parent bridge',externalSessionId:'parent'});
    db.exec("insert into thread_spawn_edges values('parent','manual','open')");
    await s.watcher.scan();
    expect(s.rooms.get(auto.id).status).toBe('archived');
    expect(s.rooms.list().some(r=>r.id===manual.id)).toBe(true);
    expect(s.rooms.scope(manual.id).snapshot.goal()).toMatchObject({completedSubtasks:2,totalSubtasks:5});
  } finally {db.close();}
});

it.each(['owner','owner after settings','automatic','tagged three titles','untagged three titles'])('recognizes a historical owner goal between observer renames (%s)',async kind=>{
  const f=fixture(), {db,row}=database(f);
  try {
    row('observer','cli','first automatic title');
    const s=await setup({config:f.config}); await s.watcher.scan();
    const room=s.rooms.findExternal('observer')!;
    const manual=kind.startsWith('owner');
    const third=kind.endsWith('three titles');
    if (kind==='owner after settings') await s.ok('PUT','/settings/runtime?roomId='+room.id,{maxConcurrency:2});
    if(manual) await s.ok('POST','/commander/goal?roomId='+room.id,{goal:'owner release plan'});
    if(third) {db.exec("update threads set name='middle title'");await s.watcher.scan();}
    db.exec("update threads set name='second automatic title'");
    await s.watcher.scan();
    if(kind!=='tagged three titles') s.rooms.db.sqlite.exec("update events set payload=json_remove(payload,'$.source'),raw_payload=json_remove(raw_payload,'$.source') where type='plan_update'");
    const history=s.rooms.scope(room.id).snapshot.goal().history.map(g=>g.goal);
    expect(history).toEqual(['second automatic title',...(manual?['owner release plan']:third?['middle title']:[]),'first automatic title']);
    const response=await s.call('POST','/external-runs/start',{title:'takeover',externalSessionId:'observer'});
    const retained=manual || kind==='untagged three titles';
    expect(response.statusCode).toBe(retained?409:200);
    expect(s.rooms.get(room.id).status).toBe(retained?'active':'archived');
    expect((await s.ok<{id:string}[]>('GET','/rooms')).some(r=>r.id===room.id)).toBe(retained);
  } finally {db.close();}
});

it('keeps discovering JSONL read-only when TEMP is inside the synthetic source',async()=>{
  const f=fixture(), temp=join(f.home,'temp');
  mkdirSync(temp); f.add('readonly','session_meta',{id:'readonly'});
  for(const key of ['TEMP','TMP','TMPDIR']) vi.stubEnv(key,temp);
  try {
    const before=sourceState(f.dir);
    const s=await setup({config:f.config});
    expect((await s.watcher.scan()).error).toContain('临时目录位于 Codex 源目录内');
    expect(s.rooms.findExternal('readonly')?.status).toBe('active');
    expect(readdirSync(temp)).toEqual([]); expect(sourceState(f.dir)).toEqual(before);
    await s.close();
  } finally {vi.unstubAllEnvs();}
});

it('retires only quiet legacy SQLite snapshots and preserves recent, unrelated and active directories',async()=>{
  const f=fixture(), temp=join(f.home,'..','temp-'+randomUUID());
  mkdirSync(temp);
  for(const key of ['TEMP','TMP','TMPDIR']) vi.stubEnv(key,temp);
  try {
    expect(tmpdir()).toBe(resolve(temp));
    const past=new Date(Date.now()-120000);
    for(const name of ['netcafe-index-jU23F5','netcafe-index-AbCdEf','netcafe-index-GhIjKl','netcafe-index-'+process.pid+'-ABCDEF']){
      const dir=join(temp,name); mkdirSync(dir);
      const copy=join(dir,'index.sqlite'), db=new SQLite(copy); db.exec('create table threads(id,rollout_path,source)'); db.close();
      if(name.endsWith('GhIjKl')) writeFileSync(join(dir,'keep.txt'),'unrelated');
      if(!name.endsWith('AbCdEf')) {utimesSync(copy,past,past); utimesSync(dir,past,past);}
    }
    const index=new IndexCatalog(), oldCopy=join(temp,'netcafe-index-jU23F5','index.sqlite');
    if (process.platform==='win32') {
      const holder=spawn('python',['-I','-B','-c',"import sys; f=open(sys.argv[1],'r+b'); print('ready',flush=True); sys.stdin.readline()",oldCopy],
        {windowsHide:true});
      const closed=once(holder,'close');
      try {
        await once(holder.stdout!,'data'); await index.cleanup(f.home);
        expect(existsSync(oldCopy)).toBe(true);
      } finally {holder.stdin!.end('\n'); await closed;}
    } else await index.cleanup(f.home);
    await index.close();
    expect(readdirSync(temp).sort()).toEqual(['netcafe-index-AbCdEf','netcafe-index-GhIjKl','netcafe-index-'+process.pid+'-ABCDEF'].sort());
  } finally {vi.unstubAllEnvs();}
});

it('observes a live WAL and incremental UTF-8 rollouts without writing to Codex or duplicating other owners', async () => {
  const f = fixture(), s = await setup({ config:f.config });
  await s.watcher.scan();
  const {db,row} = database(f,true);
  try {
    await s.ok('POST','/external-runs/start',{title:'桥接任务',externalSessionId:'bridged'});
    await s.create('内部执行器');
    s.runner.starts[0].externalSession('internal');
    row('child', 'cli', '整理日志');
    row('root','vscode','巡查 token=super-secret\n第二行');
    row('nested',sub('child'));
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('root','child','open');
    row('guardian','{"subagent":{"other":"guardian"}}'); row('archived','cli','已归档',1);
    row('cold','cli','旧任务',0,Date.now()-86400000);
    row('bridged'); row('bridge-child',sub('bridged')); row('internal');
    f.add('root','event_msg',{type:'task_started'});
    f.add('root','turn_context',{model:'actual-root',reasoning_effort:'xhigh'});
    f.add('root','response_item',{type:'custom_tool_call',name:'检查',call_id:'root-call',input:'api_key=secret-input'});
    f.add('child','turn_context',{model:'actual-child',reasoning_effort:'medium'});
    f.add('child','response_item',{type:'function_call',name:'read',call_id:'abc',arguments:'password=hidden-input'});
    const stateFiles = readdirSync(f.home).filter(p=>p.startsWith('state_5.'));
    const before = stateFiles.map(p=>readFileSync(join(f.home,p)));
    const scan = () => s.ok<CodexWatcherStatus>('POST','/codex-watcher/scan',{});
    expect(await scan()).toMatchObject({error:null,running:true,trackedRooms:1,trackedWorkers:2});
    expect(readdirSync(f.home).filter(p=>p.startsWith('state_5.'))).toEqual(stateFiles);
    expect(stateFiles.map(p=>readFileSync(join(f.home,p)))).toEqual(before);
    const room = s.rooms.findExternal('root')!;
    const scope = s.rooms.scope(room.id);
    expect(s.rooms.list()).toHaveLength(2);
    expect(room).toMatchObject({name:'巡查 token=[REDACTED]',autoManaged:true,workspacePath:f.home});
    expect(scope.snapshot.read().commander).toMatchObject({agent:{status:'running',modelMetadata:{actualModel:'actual-root',actualReasoningEffort:'xhigh',verification:'confirmed'}},
      goal:{currentGoal:room.name,totalSubtasks:2}});
    const task = scope.store.list().find(t=>t.title==='整理日志')!;
    expect(task.externalSource).toBe('codex-watch');
    expect(scope.agents.get(task.workerId!).modelMetadata).toMatchObject({actualModel:'actual-child',actualReasoningEffort:'medium',verification:'confirmed'});
    const latest = scope.events.latest();
    const bytes = Buffer.from(f.line('response_item',{type:'message',role:'assistant',content:[{text:'收到中文，token=private'}]}));
    const split = bytes.indexOf(Buffer.from('中'))+1;
    appendFileSync(f.file('child'),bytes.subarray(0,split));
    await scan();
    expect(scope.events.latest()).toBe(latest);
    appendFileSync(f.file('child'),bytes.subarray(split));
    f.add('child','response_item',{type:'function_call_output',call_id:'abc',output:'cookie: value'});
    f.add('root','response_item',{type:'custom_tool_call_output',call_id:'root-call',output:'done'});
    f.add('root','event_msg',{type:'task_complete'});
    f.add('child','event_msg',{type:'turn_aborted'});
    db.prepare("insert into thread_spawn_edges values('child','nested','closed')").run();
    expect(await scan()).toMatchObject({error:null,trackedWorkers:0});
    expect(scope.snapshot.read().commander.agent.status).toBe('idle');
    expect(scope.seats.list().every(seat=>seat.status==='free')).toBe(true);
    expect(scope.store.get(task.id).status).toBe('cancelled');
    expect(scope.store.list().find(t=>t.id!==task.id)?.status).toBe('completed');
    const all = scope.events.getEventsAfter(0);
    expect(all.filter(e=>e.type==='tool_start')).toHaveLength(2);
    expect(all.filter(e=>e.type==='tool_end')).toHaveLength(2);
    expect(JSON.stringify(all)).toContain('收到中文，token=[REDACTED]');
    expect(JSON.stringify(all)).not.toMatch(/super-secret|secret-input|hidden-input|token=private|cookie: value/);
    const cursor = scope.events.latest();
    await scan();
    expect(scope.events.latest()).toBe(cursor);
    await s.close();
    expect(s.watcher.status()).toMatchObject({running:false,trackedRooms:0,trackedWorkers:0});
  } finally { db.close(); }
});

it('discovers JSONL-only rooms automatically, observes later turns, resumes the cursor after restart and respects archive', async () => {
  const f = fixture(), root=randomUUID(), child=randomUUID();
  const config = {...f.config, codexWatchPollMs:100};
  const dbPath = join(f.home,'cafe-test.db');
  f.add(root,'session_meta',{id:root,cwd:f.home,source:'exec'});
  f.add(root,'event_msg',{type:'task_started'});
  f.add(root,'turn_context',{model:'restored-model',reasoning_effort:'high'});
  f.add(root,'response_item',{type:'message',role:'user',content:[{text:'核对夜班终端'}]});
  f.add(child,'session_meta',{id:child,cwd:f.home,source:JSON.parse(sub(root)),title:'检查工位'});
  f.add(child,'event_msg',{type:'task_started'});
  const first = await setup({config, dbPath});
  await expect.poll(()=>first.watcher.status().trackedWorkers).toBe(1);
  const room = first.rooms.findExternal(root)!;
  expect(room.name).toBe('核对夜班终端');
  const task = first.rooms.scope(room.id).store.list()[0];
  await first.close();
  const second = await setup({config,dbPath});
  await second.watcher.scan();
  const scope = second.rooms.scope(room.id);
  expect(scope.store.list().map(t=>t.id)).toEqual([task.id]);
  expect(scope.snapshot.read().commander.agent.modelMetadata.actualModel).toBe('restored-model');
  f.add(child,'event_msg',{type:'task_complete'});
  await expect.poll(()=>scope.store.get(task.id).status).toBe('completed');
  f.add(child,'event_msg',{type:'task_started'});
  await expect.poll(()=>scope.store.list().length).toBe(2);
  f.add(child,'event_msg',{type:'task_complete'});
  f.add(root,'event_msg',{type:'task_complete'});
  await expect.poll(()=>scope.snapshot.read().commander.agent.status).toBe('idle');
  await second.rooms.archive(room.id);
  f.add(root,'event_msg',{type:'task_started'});
  expect((await second.watcher.scan()).error).toBeNull();
  expect(second.rooms.list().map(r=>r.id)).toEqual(['room-gemini']);
});

it('reconciles a late spawn edge and a bridge that learns its session id after discovery', async () => {
  const f = fixture(), {db,row} = database(f);
  try {
    row('parent'); row('initially-top-level'); row('late-bridge');
    for (const id of ['parent','initially-top-level','late-bridge']) f.add(id,'event_msg',{type:'task_started'});
    const s = await setup({ config:f.config });
    await s.watcher.scan();
    const orphan = s.rooms.findExternal('initially-top-level')!;
    const duplicate = s.rooms.findExternal('late-bridge')!;
    const run = await s.ok<{taskId:string}>('POST','/external-runs/start',{title:'桥接'});
    await s.ok('POST','/external-runs/'+run.taskId+'/events',{externalSessionId:'late-bridge'});
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('parent','initially-top-level','open');
    expect(await s.watcher.scan()).toMatchObject({error:null,trackedWorkers:1});
    expect(s.rooms.get(orphan.id).status).toBe('archived');
    expect(s.rooms.get(duplicate.id).status).toBe('archived');
    const parent=s.rooms.scope(s.rooms.findExternal('parent')!.id);
    expect(parent.snapshot.read().tasks).toMatchObject([{title:'initially-top-level',externalSource:'codex-watch'}]);
    expect((await s.snapshot()).tasks[0].id).toBe(run.taskId);
  } finally { db.close(); }
});

it('shows standalone progress, releases a silent commander and tolerates a busy catalog', async () => {
  const f = fixture(), {db,row}=database(f,false);
  row('solo'); f.add('solo','event_msg',{type:'task_started'});
  committedPersist(db);
  const s=await setup({config:{...f.config,codexWatchActiveWindowMs:1000}});
  try {
    await s.watcher.scan();
    const scope=s.rooms.scope(s.rooms.findExternal('solo')!.id);
    expect(scope.snapshot.read().commander.goal).toMatchObject({totalSubtasks:1,completedSubtasks:0});
    db.exec('begin exclusive');
    const retry = s.watcher.scan();
    setTimeout(()=>db.exec('commit'),10);
    expect((await retry).error).toBeNull();
    f.add('solo','event_msg',{type:'task_complete'});
    await s.watcher.scan();
    expect(scope.snapshot.read().commander.goal).toMatchObject({totalSubtasks:1,completedSubtasks:1});
    f.add('solo','event_msg',{type:'task_started'});
    await s.watcher.scan();
    expect(scope.snapshot.read().commander.agent.status).toBe('running');
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+2000);
    try { await s.watcher.scan(); } finally { clock.mockRestore(); }
    expect(scope.snapshot.read().commander.agent.status).toBe('idle');
  } finally { db.close(); }
});

function sourceState(home: string) {
  return readdirSync(home).sort().map(name => {
    const path = join(home,name), st = statSync(path, {bigint:true});
    return st.isFile() ? {name, bytes:readFileSync(path), modified:st.mtimeNs, changed:st.ctimeNs} : {name};
  });
}

function sourceTree(root:string) {
  return ['',...readdirSync(root,{recursive:true,encoding:'utf8'}).sort()].map(name=>{
    const path=join(root,name), st=statSync(path,{bigint:true});
    return {name,mtime:st.mtimeNs,ctime:st.ctimeNs,bytes:st.isFile()?readFileSync(path):undefined};
  });
}

it('reads uncheckpointed commits and retries the last-writer exit without touching source bytes or timestamps', async () => {
  const f = fixture(), {db,row} = database(f,true);
  const path = join(f.home,'state_5.sqlite');
  db.pragma('wal_autocheckpoint=0');
  db.pragma('wal_checkpoint(TRUNCATE)');
  row('only-in-wal-1'); row('only-in-wal-2');
  const mainOnly = join(f.dir,'checkpointed.sqlite');
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await real.copyFile(path, mainOnly);
  const old = new SQLite(mainOnly);
  expect(old.prepare('select count(*) as n from threads').get()).toEqual({n:0});
  old.close();
  const live = sourceState(f.home);
  expect([...(await catalog(path,0,[])).keys()]).toEqual(['only-in-wal-1','only-in-wal-2']);
  expect(sourceState(f.home)).toEqual(live);
  let closed: ReturnType<typeof sourceState> | undefined;
  vi.mocked(copyFile).mockImplementationOnce(async (source, dest) => {
    expect(source).toBe(path);
    db.close();
    closed = sourceState(f.home);
    expect(closed.map(s=>s.name)).toEqual(['sessions','state_5.sqlite']);
    await real.copyFile(source,dest);
  });
  const s = await setup({config:f.config});
  expect(await s.watcher.scan()).toMatchObject({error:null,trackedRooms:2});
  expect(closed).toBeDefined();
  expect(sourceState(f.home)).toEqual(closed);
});

it.each(['table','column','corrupt','locked'])('keeps cached tails, JSONL discovery and the stale sweep alive with a %s index', async fault => {
  const f = fixture(), {db,row} = database(f,fault!=='locked');
  row('parent'); row('live'); row('silent');
  for (const id of ['live','silent']) db.prepare('insert into thread_spawn_edges values(?,?,?)').run('parent',id,'open');
  f.add('parent','event_msg',{type:'task_started'});
  if (fault==='locked') committedPersist(db);
  const s = await setup({config:{...f.config,codexWatchActiveWindowMs:1000}});
  await s.watcher.scan();
  const scope = s.rooms.scope(s.rooms.findExternal('parent')!.id);
  expect(scope.store.list()).toHaveLength(2);
  if (fault === 'column') db.exec('alter table threads rename column source to obsolete');
  if (fault === 'table') db.exec('drop table threads');
  if (fault === 'corrupt') { db.close(); writeFileSync(join(f.home,'state_5.sqlite'),'invalid sqlite database'); }
  if (fault === 'locked') db.exec("begin exclusive; update threads set name='uncommitted'");
  const future = Date.now()+2000;
  const clock = vi.spyOn(Date,'now').mockReturnValue(future);
  try {
    f.add('live','event_msg',{type:'task_complete'});
    f.add('fresh','session_meta',{id:'fresh',source:'cli',cwd:f.home});
    const {utimesSync} = await import('node:fs');
    utimesSync(f.file('fresh'),new Date(future),new Date(future));
    const status = await s.watcher.scan();
    expect(status.error).toContain('索引降级');
    expect(status.trackedWorkers).toBe(0);
    expect(s.rooms.findExternal('fresh')?.status).toBe('active');
    expect(scope.store.list().map(t=>[t.title,t.status]).sort()).toEqual([['live','completed'],['silent','cancelled']]);
    expect(scope.seats.list().every(x=>x.status==='free')).toBe(true);
    expect(scope.snapshot.read().commander.agent.status).toBe('idle');
  } finally { clock.mockRestore(); if (db.open) db.close(); }
});

it.each(['current','legacy ID','legacy no ID'])('settles the released worker in place and preserves 1/1 (%s)', async version => {
  const f = fixture(), {db,row} = database(f);
  try {
    row('root'); row('child',sub('root'));
    f.add('root','event_msg',{type:'task_started',turn_id:'root-turn'});
    const identity = version === 'legacy no ID' ? {} : {turn_id:'one'};
    f.add('child','event_msg',{type:'task_started',...identity});
    const s = await setup({config:{...f.config,codexWatchActiveWindowMs:1000}});
    await s.watcher.scan();
    const scope = s.rooms.scope(s.rooms.findExternal('root')!.id), first = scope.store.list()[0].id;
    const clock = vi.spyOn(Date,'now').mockReturnValue(Date.now()+2100);
    try {
      expect((await s.watcher.scan()).trackedWorkers).toBe(0);
      expect(scope.store.get(first).status).toBe('cancelled');
      expect(scope.store.get(first).resultUnconfirmed).toBe(true);
      expect(await scope.tools.call('wait_for_tasks',{taskIds:[first]})).toMatchObject({results:[
        {status:'unconfirmed',...(version==='current' && {turnId:'one'})}]});
      if (version !== 'current') {
        s.rooms.db.sqlite.exec("update codex_watch_cursors set metadata=json_remove(metadata,'$.staleReleased','$.position.blocks','$.position.signedEnd') where thread_id='child'");
        s.rooms.db.sqlite.exec("update tasks set request=json_remove(request,'$.watchTurnId','$.watchStartOffset')");
      }
      f.add('child','event_msg',{type:'task_complete',...identity});
      db.prepare("update threads set updated_at_ms=? where id='child'").run(Date.now());
      await s.watcher.scan();
    } finally { clock.mockRestore(); }
    expect(scope.store.list().map(t=>[t.id,t.status])).toEqual([[first,'completed']]);
    expect(scope.store.get(first).resultUnconfirmed).toBeFalsy();
    expect(await scope.tools.call('wait_for_tasks',{taskIds:[first]})).toMatchObject({results:[{status:'completed'}]});
    f.add('root','event_msg',{type:'turn_aborted',turn_id:'root-turn'});
    db.prepare("update threads set updated_at_ms=? where id='root'").run(Date.now());
    await s.watcher.scan();
    const snapshot=await s.ok<SystemSnapshot>('GET','/snapshot?roomId='+scope.store.roomId);
    expect(snapshot.commander.goal).toMatchObject({completedSubtasks:1,totalSubtasks:1,rootTurnOutcome:'aborted'});
    const {isCommanderGoalComplete}=await import('../../web/src/stores/domain');
    expect(isCommanderGoalComplete(snapshot)).toBe(false);
    f.add('child','event_msg',{type:'task_started',turn_id:'two'});
    expect((await s.watcher.scan()).trackedWorkers).toBe(1);
    expect(scope.store.list()).toHaveLength(2);
    expect(scope.seats.list().filter(x=>x.status!=='free')).toHaveLength(1);
  } finally { db.close(); }
});

it('reads equal-length replacement, truncate/regrowth and changed paths at identical offsets', async () => {
  const f = fixture(), {db,row} = database(f);
  const content = (word:string) => f.line('session_meta',{id:'root'}) + f.line('response_item',{type:'message',role:'assistant',content:word});
  try {
    row('root'); writeFileSync(f.file('root'),content('first'));
    const s = await setup({config:f.config});
    await s.watcher.scan();
    const scope = s.rooms.scope(s.rooms.findExternal('root')!.id);
    renameSync(f.file('root'),join(f.dir,'old-generation'));
    writeFileSync(f.file('root'),content('other'));
    await s.watcher.scan();
    writeFileSync(f.file('root'),content('third') + f.line('event_msg',{type:'token_count'}));
    await s.watcher.scan();
    writeFileSync(f.file('alternate'),content('final'));
    db.prepare('update threads set rollout_path=?').run(f.file('alternate'));
    await s.watcher.scan();
    const messages = scope.events.getEventsAfter(0).filter(e=>e.type==='message' && e.source==='codex');
    expect(messages.map(e=>(e.payload as {text:string}).text)).toEqual(['first','other','third','final']);
    expect(new Set(messages.map(e=>e.id)).size).toBe(4);
    expect(s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.generation') n from codex_watch_cursors").get()).toEqual({n:3});
  } finally { db.close(); }
});

it('recovers a split UTF-8 character after closing and reopening the cafe database', async () => {
  const f = fixture(), {db,row}=database(f);
  try {
    row('root'); row('child',sub('root'));
    const config = f.config, dbPath = join(f.home,'recovery.db'), first = await setup({config,dbPath});
    await first.watcher.scan();
    const bytes=Buffer.from(f.line('response_item',{type:'message',role:'assistant',content:'恢复中文'}));
    const cut=bytes.indexOf(Buffer.from('中'))+1;
    appendFileSync(f.file('child'),bytes.subarray(0,cut));
    await first.watcher.scan();
    await first.close();
    appendFileSync(f.file('child'),bytes.subarray(cut));
    const second=await setup({config,dbPath});
    expect((await second.watcher.scan()).trackedWorkers).toBe(1);
    const scope=second.rooms.scope(second.rooms.findExternal('root')!.id);
    expect(scope.events.getEventsAfter(0).filter(e=>(e.payload as {text?:string}).text==='恢复中文')).toHaveLength(1);
  } finally { db.close(); }
});

it('locates the last transition behind a cold 256 KiB token-only tail', async () => {
  const f = fixture(), {db,row}=database(f);
  try {
    row('root'); row('worker',sub('root')); row('ended');
    const tokens=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(160);
    for (const id of ['root','worker','ended']) {
      f.add(id,'event_msg',{type:'task_started'});
      if (id==='ended') f.add(id,'event_msg',{type:'turn_aborted'});
      appendFileSync(f.file(id),tokens);
    }
    const s=await setup({config:f.config});
    await s.watcher.scan();
    for(let n=0;n<8 && s.watcher.status().trackedWorkers!==1;n++) await s.watcher.scan();
    expect(s.watcher.status().trackedWorkers).toBe(1);
    const scope=s.rooms.scope(s.rooms.findExternal('root')!.id);
    expect(scope.snapshot.read().commander).toMatchObject({agent:{status:'running'},goal:{rootTurnOutcome:'running'}});
    expect(scope.store.list()).toMatchObject([{status:'running'}]);
    expect(s.rooms.scope(s.rooms.findExternal('ended')!.id).snapshot.goal()).toMatchObject({rootTurnOutcome:'aborted'});
  } finally { db.close(); }
});

it('archives a late child of an owned ancestor and resumes only the independent turn after the bridge boundary', async () => {
  const f=fixture(), {db,row}=database(f);
  try {
    row('bridge'); row('orphan'); row('middle',sub('bridge'));
    const s=await setup({config:f.config});
    await s.watcher.scan();
    const orphan=s.rooms.findExternal('orphan')!;
    const run=s.manager.startExternal({source:'bridge',externalSessionId:'bridge',title:'old',mode:'review',description:''});
    f.add('bridge','event_msg',{type:'task_started'});
    f.add('bridge','response_item',{type:'message',role:'assistant',content:'old private work'});
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('middle','orphan','open');
    await s.watcher.scan();
    expect(s.rooms.get(orphan.id).status).toBe('archived');
    f.add('bridge','event_msg',{type:'task_complete'});
    s.manager.finishExternal(run.taskId,{status:'completed'});
    await s.watcher.scan();
    expect(s.rooms.findOwnerRoomByCommanderThread('bridge')).toBeUndefined();
    f.add('bridge','event_msg',{type:'task_started',turn_id:'desktop'});
    f.add('bridge','response_item',{type:'message',role:'assistant',content:'desktop continuation'});
    await s.watcher.scan();
    const room=s.rooms.findOwnerRoomByCommanderThread('bridge')!;
    expect(room.autoManaged).toBe(true);
    const events=JSON.stringify(s.rooms.scope(room.id).events.getEventsAfter(0));
    expect(events).toContain('desktop continuation');
    expect(events).not.toContain('old private work');
    expect(s.rooms.scope(room.id).store.list()).toHaveLength(0);
    expect(s.manager.store.get(run.taskId).status).toBe('completed');
  } finally { db.close(); }
});

it('keeps an inactive room when its old rollout disappears', async () => {
  const f = fixture(), {db,row} = database(f);
  try {
    row('old');
    const s = await setup({config:f.config});
    await s.watcher.scan();
    const room = s.rooms.findExternal('old')!;
    expect(room).toBeTruthy();
    db.prepare("update threads set updated_at_ms=? where id='old'").run(Date.now()-120000);
    renameSync(f.file('old'), f.file('old')+'.saved');
    expect((await s.watcher.scan()).error).toBeNull();
    expect(s.rooms.findExternal('old')?.id).toBe(room.id);
    renameSync(f.file('old')+'.saved', f.file('old'));
    expect((await s.watcher.scan()).error).toBeNull();
  } finally { db.close(); }
});

it('accepts namespaced rollout paths only inside sessions', () => {
  const f = fixture();
  writeFileSync(f.file('valid'), '');
  expect(sessionPath(f.home, toNamespacedPath(f.file('valid')))).toBe(sessionPath(f.home, f.file('valid')));
  expect(() => sessionPath(f.home, toNamespacedPath(f.home))).toThrow(/授权范围/);
});

it('rejects an incorrect session header and paths outside sessions before creating a room', async () => {
  const f=fixture(), {db,row}=database(f);
  try {
    for (const id of ['wrong','outside','alias','valid']) row(id);
    writeFileSync(f.file('wrong'),'\ufeff\r\n' + f.line('session_meta',{id:'other-thread'}));
    const outside=join(f.home,'outside');
    mkdirSync(outside);
    writeFileSync(join(outside,'rollout.jsonl'),f.line('session_meta',{id:'alias'}));
    const alias=join(f.dir,'alias-dir');
    symlinkSync(outside,alias,process.platform==='win32'?'junction':'dir');
    const set=db.prepare('update threads set rollout_path=? where id=?');
    set.run(join(outside,'rollout.jsonl'),'outside'); set.run(join(alias,'rollout.jsonl'),'alias');
    const s=await setup({config:f.config});
    expect((await s.watcher.scan()).error).toBeTruthy();
    expect(s.rooms.list().filter(r=>r.autoManaged).map(r=>r.externalThreadId)).toEqual(['valid']);
  } finally { db.close(); }
});

it('reads CLI stdout once when its rollout arrives on a later scan and preserves repeated independent messages', async () => {
  const f=fixture();
  const config={...f.config,windowsDesktop:null,codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))};
  const s=await setup({config});
  await s.watcher.scan();
  const room=s.rooms.create({name:'GPT',provider:'codex'});
  const {sessionId,response}=await s.ok<{sessionId:string;response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'watch receipt'});
  expect(s.rooms.get(room.id).externalThreadId).toBe(sessionId);
  expect(s.rooms.scope(room.id).store.session(room.commanderSessionId).externalSessionId).toBe(sessionId);
  await s.watcher.scan();
  const scope=s.rooms.scope(room.id);
  const matching=()=>scope.events.getEventsAfter(0).filter(e=>e.type==='message' && (e.payload as {text?:string}).text===response);
  expect(matching()).toHaveLength(1);
  const day=new Date(), path=join(f.home,'sessions',String(day.getFullYear()),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0'),'rollout-'+sessionId+'.jsonl');
  appendFileSync(path,f.line('event_msg',{type:'task_started'}));
  for (const role of ['user','user','assistant']) appendFileSync(path,f.line('response_item',{type:'message',role,content:response}));
  await s.watcher.scan();
  expect(matching()).toHaveLength(4);
  s.rooms.create({name:'owner',provider:'codex',externalThreadId:'already-owned'});
  const other=s.rooms.create({name:'contender',provider:'codex'});
  expect((await s.call('POST','/rooms/'+other.id+'/command',{instruction:'claim existing'})).statusCode).toBe(409);
  expect(s.rooms.get(other.id).externalThreadId).toBeNull();
  expect(s.rooms.scope(other.id).store.session(other.commanderSessionId).externalSessionId).toBeNull();
});

it('stats old date trees only on full discovery while still checking tracked old files and discovering old resumptions', async () => {
  const f=fixture(), archive=join(f.home,'sessions','2000','01','01');
  mkdirSync(archive,{recursive:true});
  const names=Array.from({length:20},(_,i)=>join(archive,'rollout-old-'+i+'.jsonl'));
  for (const [i,path] of names.entries()) writeFileSync(path,f.line('session_meta',{id:'old-'+i}));
  const discovery=new JsonlDiscovery(), calls=vi.mocked(stat);
  const count=()=>calls.mock.calls.filter(([path])=>String(path).startsWith(archive)).length;
  calls.mockClear();
  await discovery.discover(f.home,0,[]);
  expect(count()).toBe(20);
  calls.mockClear();
  await discovery.discover(f.home,0,[names[0]]);
  expect(count()).toBe(1);
  const resumed=join(archive,'rollout-resumed.jsonl');
  writeFileSync(resumed,f.line('session_meta',{id:'resumed'}));
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+46000);
  try {
    calls.mockClear();
    expect((await discovery.discover(f.home,0,[names[0]])).has('resumed')).toBe(true);
    expect(count()).toBe(21);
  } finally { clock.mockRestore(); }
});

it('follows an independent CLI turn after an internal Worker exits, across cafe restart', async () => {
  const f=fixture(), {db,row}=database(f), dbPath=join(f.home,'cafe.db');
  try {
    row('managed');
    const s=await setup({config:f.config,dbPath});
    const original=await s.create('internal');
    s.runner.starts[0].externalSession('managed');
    f.add('managed','event_msg',{type:'task_started'});
    await s.watcher.scan();
    f.add('managed','response_item',{type:'message',role:'assistant',content:'internal history'});
    s.runner.controls.get(original.id)!.complete();
    await vi.waitFor(()=>expect(s.manager.store.get(original.id).status).toBe('completed'));
    await s.close();
    const next=await setup({config:f.config,dbPath});
    await next.watcher.scan();
    expect(next.rooms.findOwnerRoomByCommanderThread('managed')).toBeUndefined();
    f.add('managed','event_msg',{type:'task_started'});
    f.add('managed','response_item',{type:'message',role:'assistant',content:'independent work'});
    await next.watcher.scan();
    const room=next.rooms.findOwnerRoomByCommanderThread('managed')!;
    const events=JSON.stringify(next.rooms.scope(room.id).events.getEventsAfter(0));
    expect(events).toContain('independent work');
    expect(events).not.toContain('internal history');
  } finally { db.close(); }
});

it('releases a previously observed child seat immediately when a bridge claims that thread', async () => {
  const f=fixture(), {db,row}=database(f);
  try {
    row('parent'); row('child',sub('parent'));
    f.add('child','event_msg',{type:'task_started'});
    const s=await setup({config:f.config});
    await s.watcher.scan();
    const scope=s.rooms.scope(s.rooms.findExternal('parent')!.id);
    const original=scope.store.list()[0].id;
    expect(scope.seats.list().filter(x=>x.status!=='free')).toHaveLength(1);
    s.manager.startExternal({source:'bridge',externalSessionId:'child',title:'bridge owns child',mode:'review',description:''});
    expect((await s.watcher.scan()).trackedWorkers).toBe(0);
    expect(scope.store.get(original).status).toBe('cancelled');
    expect(scope.seats.list().every(x=>x.status==='free')).toBe(true);
    expect((await s.snapshot()).seats.filter(x=>x.status!=='free')).toHaveLength(1);
  } finally { db.close(); }
});

it.each(['MEMORY','OFF'])('falls back to rollout metadata during a %s cache spill', async mode => {
  const f=fixture(), {db,row}=database(f,false,'DELETE'), path=join(f.home,'state_5.sqlite');
  try {
    row('spill');
    if (mode==='OFF') db.unsafeMode(true);
    expect(db.pragma('journal_mode='+mode,{simple:true})).toBe(mode.toLowerCase());
    db.pragma('cache_size=5');
    const insert=db.prepare('insert into threads(id,name) values(?,?)');
    db.transaction(()=>{ for(let i=0;i<300;i++) insert.run('filler-'+i,'committed'.padEnd(4000,'.')); })();
    db.exec("begin; update threads set name='draft-title-' || substr(name,1,3990)");
    expect(readFileSync(path).includes(Buffer.from('draft-title-'))).toBe(true);
    expect(existsSync(path+'-journal')).toBe(false);
    const before=sourceState(f.home);
    const s=await setup({config:f.config});
    expect((await s.watcher.scan()).error).toContain('索引降级');
    const room=s.rooms.findExternal('spill')!;
    expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject({name:expect.not.stringContaining('draft-title-')});
    expect(sourceState(f.home)).toEqual(before);
    db.exec('rollback');
    db.close();
    const closed=sourceState(f.home);
    const reader=new SQLite(path,{readonly:true});
    try {
      expect(reader.pragma('quick_check',{simple:true})).toBe('ok');
      const drafts=reader.prepare("select count(*) n from threads where name like 'draft-title-%'").get() as {n:number};
      if (mode==='OFF') expect(drafts.n).toBeGreaterThan(0);
      else expect(drafts.n).toBe(0);
    } finally { reader.close(); }
    await s.watcher.scan();
    expect(JSON.stringify(await s.ok('GET','/rooms/'+room.id))).not.toContain('draft-title-');
    expect(JSON.stringify(await s.ok('GET','/rooms'))).not.toContain('draft-title-');
    expect(sourceState(f.home)).toEqual(closed);
  } finally { if (db.open) db.close(); }
});

it('reads committed PERSIST metadata and rejects an active journal', async () => {
  const f=fixture(), {db,row}=database(f), path=join(f.home,'state_5.sqlite'), index=new IndexCatalog();
  db.pragma('journal_mode=PERSIST');
  row('persist','cli','committed'); committedPersist(db); db.close();
  expect(readFileSync(path+'-journal').subarray(0,28)).toEqual(Buffer.alloc(28));
  const before=sourceState(f.home);
  expect((await index.read(path,0,[])).get('persist')?.title).toBe('committed');
  expect(sourceState(f.home)).toEqual(before);
  const writer=new SQLite(path);
  try {
    writer.pragma('journal_mode=PERSIST');
    writer.exec("begin exclusive; update threads set name='pending'");
    await expect(index.read(path,0,[])).rejects.toThrow(/BUSY/);
  } finally { writer.close(); await index.close(); }
});

it('publishes a journal-corroborated PERSIST title with an untitled rollout and an older journal mtime',async()=>{
  const f=fixture(),{db,row}=database(f,false),path=db.name;
  row('persist-room','cli','confirmed index title');
  db.prepare("update threads set reasoning_effort='medium' where id=?").run('persist-room');
  db.close();
  utimesSync(path+'-journal',new Date(),new Date(statSync(path).mtimeMs-5000));
  const before=sourceState(f.home),s=await setup({config:f.config});
  expect((await s.watcher.scan()).error).toBeNull();
  const room=s.rooms.findExternal('persist-room')!;
  expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject({name:'confirmed index title'});
  expect(await s.ok('GET','/rooms')).toEqual(expect.arrayContaining([expect.objectContaining({id:room.id,name:'confirmed index title'})]));
  expect(sourceState(f.home)).toEqual(before);
});

it.each(['','   '])('uses the matching session title for a blank PERSIST index title (%j)',async title=>{
  const f=fixture(),{db,row}=database(f,false);
  row('director','cli',title);
  writeFileSync(f.file('director'),f.line('session_meta',{id:'director',title:'rollout verified title'}));
  db.prepare("update threads set reasoning_effort='medium' where id='director'").run();
  db.close();
  const s=await setup({config:f.config}); expect((await s.watcher.scan()).error).toBeNull();
  const room=s.rooms.findExternal('director')!;
  const fields={id:room.id,name:'rollout verified title',workspacePath:f.home};
  expect(await s.ok('GET','/rooms')).toEqual(expect.arrayContaining([expect.objectContaining(fields)]));
  expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject(fields);
});

it.each(['WAL','PERSIST'])('resolves a cwd disagreement independently of a corroborated title (%s)',async mode=>{
  const f=fixture(),{db,row}=database(f,mode==='WAL'), metaCwd=join(f.home,'session-workspace');
  mkdirSync(metaCwd);
  row('director','cli','confirmed index title');
  writeFileSync(f.file('director'),f.line('session_meta',{id:'director',cwd:metaCwd,title:'session title'}));
  db.prepare("update threads set reasoning_effort='medium' where id='director'").run();
  if(mode==='PERSIST') db.close();
  try {
    const s=await setup({config:f.config}); expect((await s.watcher.scan()).error).toBeNull();
    const room=s.rooms.findExternal('director')!, fields={id:room.id,name:'confirmed index title',workspacePath:mode==='WAL'?f.home:metaCwd};
    expect(await s.ok('GET','/rooms')).toEqual(expect.arrayContaining([expect.objectContaining(fields)]));
    expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject(fields);
  } finally {if(db.open) db.close();}
});

it('restores the verified directory of a dormant room when two rollback views disagree',async()=>{
  const f=fixture(),{db,row}=database(f,false),dbPath=join(f.home,'cafe.db');
  row('dormant','cli','confirmed title');
  writeFileSync(f.file('dormant'),f.line('session_meta',{id:'dormant'}));
  db.prepare("update threads set reasoning_effort='medium'").run();
  db.close();
  const first=await setup({config:f.config,dbPath}); await first.watcher.scan();
  const room=first.rooms.findExternal('dormant')!;
  expect(room.workspacePath).toBe(f.home);
  first.rooms.db.sqlite.prepare("update codex_watch_cursors set last_activity=0 where thread_id='dormant'").run();
  await first.close();
  const writer=new SQLite(db.name);
  try {
    writer.pragma('journal_mode=PERSIST');
    writer.prepare("update threads set cwd=?,updated_at_ms=? where id='dormant'").run(f.dir,Date.now());
  } finally {writer.close();}
  const next=await setup({config:f.config,dbPath}); expect((await next.watcher.scan()).error).toBeNull();
  expect(await next.ok('GET','/rooms/'+room.id)).toMatchObject({workspacePath:f.home});
});

it.each(['OFF','empty WAL cwd'])('keeps the dormant WAL workspace through %s discovery and commander execution',async mode=>{
  const f=fixture(), {db,row}=database(f), id='dormant', dbPath=join(f.home,'cafe.db');
  const project=join(f.home,'project'), alpha=join(project,'alpha');
  mkdirSync(alpha,{recursive:true});
  const config={...f.config,defaultWorkspace:project,codexWatchActiveWindowMs:1000,windowsDesktop:null,
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))};
  const verified=(s:Awaited<ReturnType<typeof setup>>, thread=id)=>s.rooms.db.sqlite.prepare(
    "select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(thread);
  try {
    row(id);
    writeFileSync(f.file(id),f.line('session_meta',{id})+f.line('event_msg',{type:'task_started',turn_id:'old'})
      +f.line('event_msg',{type:'task_complete',turn_id:'old'}));
    db.prepare('update threads set cwd=? where id=?').run(alpha,id);
    const first=await setup({config,dbPath});
    await first.watcher.scan();
    const room=first.rooms.findExternal(id)!;
    expect(room.workspacePath).toBe(alpha);
    expect(verified(first)).toBe(alpha);
    expect(first.rooms.db.sqlite.prepare('select active,terminal from codex_watch_cursors where thread_id=?').get(id))
      .toEqual({active:0,terminal:1});
    await first.close();
    await new Promise(done=>setTimeout(done,1100));
    row('no-history');
    writeFileSync(f.file('no-history'),f.line('session_meta',{id:'no-history'}));
    db.prepare('update threads set cwd=null,updated_at_ms=?').run(Date.now());
    if(mode==='OFF'){
      db.unsafeMode(true); db.pragma('wal_checkpoint(TRUNCATE)');
      expect(db.pragma('journal_mode=OFF',{simple:true})).toBe('off');
    }
    f.add(id,'event_msg',{type:'task_started',turn_id:'fresh'});
    const next=await setup({config,dbPath});
    const {error}=await next.watcher.scan();
    if(mode==='OFF') expect(error).toContain('索引降级');
    else expect(error).toBeNull();
    const fields={id:room.id,workspacePath:alpha};
    expect(await next.ok('GET','/rooms')).toEqual(expect.arrayContaining([expect.objectContaining(fields)]));
    expect(await next.ok('GET','/rooms/'+room.id)).toMatchObject(fields);
    const command=await next.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
    expect(JSON.parse(command.response).cwd).toBe(alpha);
    expect(verified(next)).toBe(alpha);
    expect(next.rooms.findExternal('no-history')?.workspacePath).toBe(project);
    expect(verified(next,'no-history')).toBeNull();
  } finally {db.close();}
});

it('keeps the trusted title when an OFF writer leaves an older PERSIST journal behind', async () => {
  const f=fixture(), {db,row}=database(f,false), path=join(f.home,'state_5.sqlite');
  row('mixed','cli','committed name');
  const insert=db.prepare('insert into threads(id,name) values(?,?)');
  db.transaction(()=>{for(let i=0;i<100;i++) insert.run('pad-'+i,'x'.repeat(4000));})();
  committedPersist(db);
  db.close();
  const s=await setup({config:f.config}); await s.watcher.scan();
  const room=s.rooms.findExternal('mixed')!;
  expect(room.name).toBe('committed name');
  const writer=new SQLite(path);
  try {
    writer.unsafeMode(true); writer.pragma('journal_mode=OFF'); writer.pragma('cache_size=5');
    writer.exec("begin; update threads set name='draft-' || name; rollback");
  } finally {writer.close();}
  expect(readFileSync(path+'-journal').subarray(0,28)).toEqual(Buffer.alloc(28));
  expect(readFileSync(path).includes(Buffer.from('draft-'))).toBe(true);
  const before=sourceState(f.home);
  expect((await s.watcher.scan()).error).toContain('索引降级');
  expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject({name:'committed name'});
  expect(sourceState(f.home)).toEqual(before);
});

it('copies no bytes on unchanged index scans and refreshes on a WAL commit', async () => {
  const f=fixture(), {db,row}=database(f,true), path=join(f.home,'state_5.sqlite'), index=new IndexCatalog();
  try {
    db.exec("create table padding(data blob); insert into padding values(zeroblob(8388608));");
    row('cache'); db.pragma('wal_checkpoint(TRUNCATE)');
    const copied=vi.mocked(copyFile); copied.mockClear();
    expect((await index.read(path,0,[])).has('cache')).toBe(true);
    expect(copied.mock.calls.length).toBeGreaterThan(0);
    copied.mockClear();
    expect((await index.read(path,Date.now()+1000,[])).size).toBe(0);
    expect((await index.read(path,Date.now()+1000,['cache'])).has('cache')).toBe(true);
    expect(copied).not.toHaveBeenCalled();
    row('new'); expect((await index.read(path,0,[])).has('new')).toBe(true);
    expect(copied).toHaveBeenCalled();
  } finally {db.close(); await index.close();}
});

it.each(['scan','stop','restart'])('cleans a temporarily busy private snapshot on the next %s', async action => {
  const f=fixture(), {db,row}=database(f,true), path=join(f.home,'state_5.sqlite'), index=new IndexCatalog();
  const real=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let copyPath='', holder: ReturnType<typeof spawn> | undefined;
  row('cleanup');
  vi.mocked(copyFile).mockImplementationOnce(async (src,dst)=>{
    await real.copyFile(src,dst); copyPath=String(dst);
    if (process.platform==='win32') {
      holder=spawn('python',['-I','-B','-c',"import sys; f=open(sys.argv[1],'rb'); print('ready',flush=True); sys.stdin.readline()",copyPath],
        {windowsHide:true,stdio:['pipe','pipe','pipe']});
      await once(holder.stdout!,'data');
    } else vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('busy'),{code:'EBUSY'}));
  });
  try {
    expect((await index.read(path,0,[])).has('cleanup')).toBe(true);
    expect(existsSync(copyPath)).toBe(true);
    if (action==='restart') {
      if (!holder) vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('busy'),{code:'EBUSY'}));
      await expect(index.close()).rejects.toThrow('仍被占用');
    }
    if (holder) { const exited=once(holder,'exit'); holder.stdin!.end('\n'); await exited; holder=undefined; }
    if (action==='restart') {
      const next=new IndexCatalog();
      await next.read(path,0,[]); await next.close();
    } else if (action==='scan') await index.read(path,0,[]); else await index.close();
    expect(existsSync(resolve(copyPath,'..'))).toBe(false);
  } finally { holder?.stdin?.end(); await index.close(); db.close(); }
});

it('continues JSONL discovery after EACCES in a sibling and advances the full-scan timer', async () => {
  const f=fixture(), root=join(f.home,'sessions'), denied=join(root,'2001'), good=join(root,'2002');
  mkdirSync(denied); mkdirSync(good);
  writeFileSync(join(f.home,'state_5.sqlite'),'broken');
  writeFileSync(join(good,'rollout-good.jsonl'),f.line('session_meta',{id:'good'}));
  const real=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let attempts=0;
  vi.mocked(opendir).mockImplementation(async (p,opts)=>{
    if(String(p)===denied) { attempts++; throw Object.assign(new Error('EACCES fixture directory'),{code:'EACCES'}); }
    return real.opendir(p,opts);
  });
  try {
    const s=await setup({config:f.config});
    expect((await s.watcher.scan()).error).toContain('EACCES');
    expect(s.rooms.findExternal('good')?.status).toBe('active');
    await s.watcher.scan(); expect(attempts).toBe(1);
  } finally { vi.mocked(opendir).mockImplementation(real.opendir); }
});

it('detects a middle rewrite with unchanged head and tail, and ignores a timestamp-only change', async () => {
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('middle');
    const padding=f.line('event_msg',{type:'token_count',padding:'x'.repeat(5000)});
    const first=f.line('session_meta',{id:'middle'})+padding+f.line('response_item',{type:'message',role:'assistant',content:'middle A'})+padding;
    writeFileSync(f.file('middle'),first);
    const s=await setup({config:f.config}); await s.watcher.scan();
    const scope=s.rooms.scope(s.rooms.findExternal('middle')!.id);
    const messages=()=>scope.events.getEventsAfter(0).filter(e=>e.type==='message').map(e=>(e.payload as {text:string}).text);
    const generation=()=>s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.generation') n from codex_watch_cursors where thread_id='middle'").get();
    writeFileSync(f.file('middle'),first.replace('middle A','middle B')+padding);
    await s.watcher.scan(); expect(messages()).toEqual(['middle A','middle B']); expect(generation()).toEqual({n:1});
    utimesSync(f.file('middle'),new Date(),new Date(Date.now()+5000));
    await s.watcher.scan(); expect(messages()).toEqual(['middle A','middle B']); expect(generation()).toEqual({n:1});
  } finally {db.close();}
});

it('waits for a complete matching header in empty, headless and partial indexed files', async () => {
  const f=fixture(), {db,row}=database(f,true), ids=['empty','headless','partial'];
  try {
    for(const id of ids) row(id);
    writeFileSync(f.file('empty'),'');
    writeFileSync(f.file('headless'),f.line('event_msg',{type:'task_started'}));
    writeFileSync(f.file('partial'),f.line('session_meta',{id:'partial'}).trimEnd());
    const s=await setup({config:f.config}); await s.watcher.scan();
    expect(s.rooms.list().filter(r=>r.autoManaged)).toHaveLength(0);
    expect(s.rooms.db.sqlite.prepare('select count(*) n from codex_watch_cursors').get()).toEqual({n:0});
    appendFileSync(f.file('partial'),'\n'); await s.watcher.scan();
    expect(s.rooms.list().filter(r=>r.autoManaged).map(r=>r.externalThreadId)).toEqual(['partial']);
  } finally {db.close();}
});

it('continues cold state lookbehind across bounded polls', async () => {
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('deep'); f.add('deep','event_msg',{type:'task_started',turn_id:'begin'});
    appendFileSync(f.file('deep'),f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(640));
    const s=await setup({config:f.config}); await s.watcher.scan();
    expect(s.rooms.scope(s.rooms.findExternal('deep')!.id).snapshot.read().commander.agent.status).toBe('starting');
    expect(s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.backtrack') n from codex_watch_cursors").get())
      .toEqual({n:expect.any(Number)});
    const room=s.rooms.findExternal('deep')!;
    for(let n=0;n<30 && s.rooms.scope(room.id).snapshot.read().commander.agent.status==='starting';n++) await s.watcher.scan();
    expect(s.rooms.scope(room.id).snapshot.read().commander).toMatchObject({agent:{status:'running'},goal:{rootTurnOutcome:'running'}});
  } finally {db.close();}
});


it.each(['rollout before stdout','header before receipt','stdout before prompt',...(process.platform==='win32' ? ['namespaced cwd'] : [])])('keeps the first CLI command in its manual room (%s)', async instruction => {
  const f=fixture(), config={...f.config,windowsDesktop:null,codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))};
  const s=await setup({config}); await s.watcher.scan();
  const room=s.rooms.create({name:'manual',provider:'codex'});
  const pending=s.call('POST','/rooms/'+room.id+'/command',{instruction}).then(res=>res);
  let observer: string | undefined;
  try {
    await vi.waitFor(()=>expect(existsSync(join(f.home,'ready'))).toBe(true),{timeout:5000});
    const id=readFileSync(join(f.home,'ready'),'utf8');
    await s.watcher.scan();
    const owner=s.rooms.findOwnerRoomByCommanderThread(id)!;
    if(instruction==='rollout before stdout') expect(owner.id).toBe(room.id);
    else { expect(owner.autoManaged).toBe(true); observer=owner.id; }
    if (instruction === 'namespaced cwd') expect(owner.workspacePath).toBe(toNamespacedPath(room.workspacePath));
  } finally { writeFileSync(join(f.home,'release'),'ok'); }
  if (instruction==='stdout before prompt' || instruction==='namespaced cwd') {
    try {
      await vi.waitFor(()=>expect(s.rooms.get(room.id).externalThreadId).toBeTruthy(),{timeout:3000});
    } finally {writeFileSync(join(f.home,'acknowledged'),'ok');}
  }
  const result=await pending;
  expect(result.statusCode,result.body).toBe(200);
  expect(s.rooms.findOwnerRoomByCommanderThread(result.json().sessionId)?.id).toBe(room.id);
  if (observer) expect(s.rooms.get(observer).status).toBe('archived');
  expect(s.rooms.pendingCommands.size).toBe(0);
  await s.watcher.scan();
  expect(s.rooms.list().filter(r=>r.autoManaged)).toHaveLength(0);
},15000);

it.each(['timestamp','id','count','none'])('keeps a same-millisecond continuation without replaying the bridge turn (native receipt=%s)', async receipt => {
  const f=fixture(), s=await setup({config:f.config}); await s.watcher.scan();
  const run=s.manager.startExternal({title:'bridge',description:'',mode:'review',source:'bridge',externalSessionId:'tie'});
  if (receipt==='count' || receipt==='id') s.manager.recordExternalEvents(run.taskId,{events:[{type:'status_change',payload:{runtime:'turn.started'},
    ...(receipt==='id' && {rawPayload:{turn_id:'old'}})}]});
  s.manager.finishExternal(run.taskId,{status:'completed'});
  const task=s.manager.store.get(run.taskId);
  if (receipt==='id') expect(s.manager.store.options(run.taskId)).toMatchObject({watchTurnId:'old'});
  if (receipt==='count') expect(s.manager.store.options(run.taskId)).toMatchObject({watchTurnCount:1});
  const append=(type:string,payload:object,offset=0)=>appendFileSync(f.file('tie'),JSON.stringify({type,payload,timestamp:new Date(task.completedAt!+offset).toISOString()})+'\n');
  append('session_meta',{id:'tie'});
  if (receipt==='none') {
    append('event_msg',{type:'task_started',turn_id:'archived'},-60_000);
    append('event_msg',{type:'task_complete',turn_id:'archived'},-60_000);
  }
  for(const id of ['old','next']) {
    append('event_msg',{type:'task_started',...(receipt!=='count' && {turn_id:id})},receipt==='timestamp' && id==='old' ? -1 : 0);
    append('response_item',{type:'message',role:'assistant',content:id+' message'});
    append('event_msg',{type:'task_complete',turn_id:id});
  }
  // The first full discovery ran before the file existed. Use the current index to announce it.
  const {db,row}=database(f,true);
  try {
    row('tie'); await s.watcher.scan();
    const room=s.rooms.findOwnerRoomByCommanderThread('tie')!;
    const text=s.rooms.scope(room.id).events.getEventsAfter(0).filter(e=>e.type==='message').map(e=>(e.payload as {text:string}).text);
    expect(text).toEqual(['next message']);
  } finally {db.close();}
});

it.each(['scoped','default alias','legacy','legacy after settings'])('retains an observed room with an owner goal set through the %s route', async route => {
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('orphan'); row('bridge'); const s=await setup({config:f.config}); await s.watcher.scan();
    const room=s.rooms.findExternal('orphan')!;
    const url=route==='scoped' ? '/rooms/'+room.id+'/goal' : '/commander/goal?roomId='+room.id;
    if (route==='legacy after settings') await s.ok('PUT','/settings/runtime?roomId='+room.id,{maxConcurrency:2});
    await s.ok('POST',url,{goal:'owner plan'});
    if (route.startsWith('legacy')) s.rooms.db.sqlite.prepare("update events set payload=json_remove(payload,'$.source'),raw_payload=json_remove(raw_payload,'$.source') where room_id=? and type='plan_update'").run(room.id);
    s.manager.startExternal({title:'bridge',description:'',mode:'review',source:'bridge',externalSessionId:'bridge'});
    db.prepare('insert into thread_spawn_edges values(?,?,?)').run('bridge','orphan','open');
    await s.watcher.scan();
    expect(s.rooms.list().find(r=>r.id===room.id)).toMatchObject({currentGoal:'owner plan'});
  } finally {db.close();}
});

it.each(['current','no item ID','no item ID or nonce','split legacy line'])('replays a large local command rollout exactly once after restart (%s)', async version => {
  const f=fixture(), dbPath=join(f.home,'netcafe.db'), config={...f.config,windowsDesktop:null,codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))};
  const first=await setup({config:{...config,codexWatchMode:'disabled'},dbPath});
  const room=first.rooms.create({name:'manual',provider:'codex'});
  const {response,sessionId}=await first.ok<{response:string;sessionId:string}>('POST','/rooms/'+room.id+'/command',{instruction:'large receipt'});
  const local=first.rooms.scope(room.id).events.getSessionEvents(room.commanderSessionId,{types:['message']}).items[0];
  expect(local.payload).toMatchObject({externalSessionId:sessionId,commandId:expect.any(String),itemId:'item-1'});
  if (version!=='current') first.rooms.db.sqlite.prepare("update events set payload=json_remove(payload,'$.itemId','$.commandId'),raw_payload=json_remove(raw_payload,'$.item.id') where id=?").run(local.id);
  await first.close();
  const day=new Date(), path=join(f.home,'sessions',String(day.getFullYear()),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0'),'rollout-'+sessionId+'.jsonl');
  expect(statSync(path).size).toBeGreaterThan(1024*1024);
  if (version==='no item ID or nonce' || version==='split legacy line') writeFileSync(path,readFileSync(path,'utf8').replace('netCafeCommandId','legacyField'));
  let remainder = '';
  if (version==='split legacy line') {
    const content = readFileSync(path,'utf8'), cut = content.lastIndexOf('"role":"assistant"') + 12;
    remainder = content.slice(cut); writeFileSync(path,content.slice(0,cut));
  }
  const next=await setup({config,dbPath}); await next.watcher.scan();
  for(let i=0;i<8;i++) await next.watcher.scan();
  const scope=next.rooms.scope(room.id), messages=()=>scope.events.getEventsAfter(0).filter(e=>e.type==='message'&&(e.payload as {text:string}).text===response);
  expect(messages()).toHaveLength(1);
  if (remainder) { appendFileSync(path,remainder); await next.watcher.scan(); expect(messages()).toHaveLength(1); }
  expect(JSON.stringify(scope.events.getEventsAfter(0))).not.toContain('outside the cold window');
  appendFileSync(path,f.line('event_msg',{type:'task_started',turn_id:'independent'})+f.line('response_item',{type:'message',role:'assistant',content:response}));
  await next.watcher.scan(); expect(messages()).toHaveLength(2);
});

it('consumes two saved stdout replies in order and keeps an independent third beta',async()=>{
  const f=fixture(),dbPath=join(f.home,'netcafe.db');
  const config={...f.config,windowsDesktop:null,codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))};
  const old=await setup({config:{...config,codexWatchMode:'disabled'},dbPath});
  const room=old.rooms.create({name:'manual',provider:'codex'});
  let sessionId='';
  for(const instruction of ['reply alpha','reply beta']){
    const result=await old.ok<{sessionId:string;response:string}>('POST','/rooms/'+room.id+'/command',{instruction});
    if(sessionId) expect(result.sessionId).toBe(sessionId);
    sessionId=result.sessionId; expect(result.response).toBe(instruction);
  }
  old.rooms.db.sqlite.exec("update events set payload=json_remove(payload,'$.commandId') where source='codex' and type='message'");
  await old.close();
  const day=new Date(), path=join(f.home,'sessions',String(day.getFullYear()),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0'),'rollout-'+sessionId+'.jsonl');
  expect(readFileSync(path,'utf8')).not.toContain('netCafeCommandId');
  const next=await setup({config,dbPath}); await next.watcher.scan();
  const replies=()=>next.rooms.scope(room.id).events.getEventsAfter(0).filter(e=>e.source==='codex' && e.type==='message'
    && (e.payload as {role?:string}).role!=='user').map(e=>(e.payload as {text:string}).text);
  expect(replies()).toEqual(['reply alpha','reply beta']);
  appendFileSync(path,f.line('event_msg',{type:'task_started'})+f.line('response_item',{type:'message',role:'assistant',content:'reply beta'}));
  for(let n=0;n<10 && replies().length<3;n++) await next.watcher.scan();
  expect(replies()).toEqual(['reply alpha','reply beta','reply beta']);
});

it('does not open the eleven released rollouts on a fast poll after full discovery', async () => {
  const f=fixture(), {db,row}=database(f,true);
  try {
    const ids=['root',...Array.from({length:10},(_,i)=>'child-'+i)];
    for(const id of ids) { row(id,id==='root'?'cli':sub('root')); f.add(id,'event_msg',{type:'task_started'}); }
    const s=await setup({config:{...f.config,codexWatchActiveWindowMs:1000}}); await s.watcher.scan();
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+46000);
    try {
      await s.watcher.scan();
      clock.mockReturnValue(Date.now()+46000);
      await s.watcher.scan(); vi.mocked(open).mockClear();
      expect(await s.watcher.scan()).toMatchObject({trackedRooms:0,trackedWorkers:0});
      expect(vi.mocked(open).mock.calls.filter(([p])=>String(p).endsWith('.jsonl'))).toHaveLength(0);
      expect(s.rooms.db.sqlite.prepare("select count(*) n from codex_watch_cursors where json_extract(metadata,'$.staleReleased')=1").get()).toEqual({n:11});
    } finally {clock.mockRestore();}
  } finally {db.close();}
});

it('shares the rollback copy with readers in both orders and refuses a reserved writer', async () => {
  const f=fixture(), {db,row}=database(f,false), path=join(f.home,'state_5.sqlite');
  row('reader'); committedPersist(db); db.close();
  const script=fileURLToPath(new URL('../scripts/copy-rollback-index.py',import.meta.url));
  const python=process.platform==='win32' ? 'python' : 'python3';
  const copy=(name:string)=>spawnSync(python,['-I','-B',script,path,join(f.dir,name)],{windowsHide:true,timeout:3000});
  const before=sourceState(f.home);
  const reader=new SQLite(path,{readonly:true,timeout:0});
  try {
    reader.exec('begin');
    expect(reader.prepare('select id from threads').pluck().get()).toBe('reader');
    expect(copy('reader-first.sqlite').status).toBe(0);
    reader.exec('commit');

    const gate=[
      'import runpy,shutil,sys',
      'copy=shutil.copyfileobj',
      'def wait(*args):',
      " print('locked', flush=True); sys.stdin.readline(); copy(*args)",
      'shutil.copyfileobj=wait',
      "runpy.run_path(sys.argv[1])['copy_committed'](*sys.argv[2:])",
    ].join('\n');
    const proc=spawn(python,['-I','-B','-c',gate,script,path,join(f.dir,'helper-first.sqlite')],{windowsHide:true});
    const finish=once(proc,'close');
    try {
      await Promise.race([once(proc.stdout,'data'),finish.then(()=>{ throw new Error('copy exited before locking'); })]);
      expect(reader.prepare('select id from threads').pluck().get()).toBe('reader');
    } finally { proc.stdin.end('\n'); expect((await finish)[0]).toBe(0); }
    expect(sourceState(f.home)).toEqual(before);
  } finally {reader.close();}
  const writer=new SQLite(path);
  try {
    writer.exec('begin immediate');
    const blocked=copy('writer-first.sqlite');
    expect(blocked.status).toBe(1);
    expect(existsSync(join(f.dir,'writer-first.sqlite'))).toBe(false);
  } finally {writer.close();}
});

it.each(['deadline','shutdown'])('reaps a stalled copy and its child before cleanup (%s)',async action=>{
  const f=fixture(), {db,row}=database(f,false);
  row('rollback'); committedPersist(db); db.close();
  const script=join(f.dir,'stall.py'), receipt=join(f.dir,'copy.json');
  writeFileSync(script,[
    'import json,os,pathlib,subprocess,sys,time',
    'child=subprocess.Popen([sys.executable,"-I","-B","-c","import time; time.sleep(60)"])',
    'dest=pathlib.Path(sys.argv[2]); dest.write_bytes(b"partial")',
    'pathlib.Path('+JSON.stringify(receipt)+').write_text(json.dumps([os.getpid(),child.pid,str(dest)]))',
    'time.sleep(60)',
  ].join('\n'));
  const s=await setup({config:{...f.config,codexWatchMode:'disabled'}});
  const watcher=new CodexAutoWatcher({...loadConfig({}),...f.config},s.rooms,
    new IndexCatalog(action==='deadline' ? 800 : 30000,script));
  watcher.start();
  try {
    const scan=watcher.scan();
    await vi.waitFor(()=>expect(existsSync(receipt)).toBe(true),{timeout:3000});
    const [parent,child,copy]=JSON.parse(readFileSync(receipt,'utf8')) as [number,number,string];
    if(action==='shutdown') await watcher.stop();
    else {
      expect((await scan).error).toContain('索引降级');
      expect(s.rooms.findExternal('rollback')).toBeDefined();
    }
    expect(existsSync(resolve(copy,'..'))).toBe(false);
    for(const pid of [parent,child]) await expect.poll(()=>{
      try {process.kill(pid,0); return true;} catch {return false;}
    }).toBe(false);
    await scan;
  } finally {await watcher.stop();}
},7000);

it('bounds each 93-byte append and finishes a rolling middle check on a quiet 8.5 MB rollout',async()=>{
  const f=fixture(), path=f.file('budget');
  const filler=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)});
  const half=filler.repeat(512);
  writeFileSync(path,f.line('session_meta',{id:'budget'})+half+
    f.line('response_item',{type:'message',role:'assistant',content:'revision A'})+half+
    f.line('event_msg',{type:'task_started'}));
  const file=await open(path,'r+'), cursor=newCursor();
  try {
    const initial=await file.stat();
    expect(initial.size).toBeGreaterThan(8_400_000);
    await readLines(file,cursor,Date.now()+100);
    while (cursor.signedEnd! < cursor.offset) await readLines(file,cursor);
    const read=vi.spyOn(file,'read');
    const counts:number[]=[];
    const append=f.line('event_msg',{type:'token_count'}).trimEnd().padEnd(92)+'\n';
    expect(Buffer.byteLength(append)).toBe(93);
    for(let i=0;i<3;i++){
      appendFileSync(path,append); read.mockClear();
      await readLines(file,cursor);
      counts.push(read.mock.calls.reduce((n,args)=>n+Number(args[2]),0));
      expect(cursor.generation).toBe(0);
    }
    expect(Math.max(...counts)).toBeLessThan(512*1024);
    console.info('93-byte append reads',counts,'rollout bytes',initial.size);
    const middle=readFileSync(path).indexOf('revision A');
    await file.write(Buffer.from('revision B'),0,10,middle);
    for(let i=0;i<80 && !cursor.generation;i++) await readLines(file,cursor);
    expect(cursor.generation).toBe(1);
  } finally {await file.close();}
});

it('collects pending command receipts through the async tail with an unrelated large live thread',async()=>{
  const f=fixture(), {db,row}=database(f,true);
  try {
    const s=await setup({config:f.config}); await s.watcher.scan();
    const room=s.rooms.create({name:'waiting',provider:'codex'});
    s.rooms.pendingCommands.set('receipt',{roomId:room.id,startedAt:Date.now(),workspace:room.workspacePath});
    row('unrelated'); f.add('unrelated','event_msg',{type:'task_started'});
    appendFileSync(f.file('unrelated'),f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(1024));
    vi.mocked(readSync).mockClear();
    await s.watcher.scan();
    expect(s.rooms.findExternal('unrelated')?.autoManaged).toBe(true);
    expect(s.rooms.get(room.id).externalThreadId).toBeNull();
    expect(()=>s.rooms.claimCommanderThread(room.id,'unrelated','receipt')).toThrow(expect.objectContaining({status:409}));
    // readSync(fd,buffer,offset,length,position) was the synchronous receipt lookup.
    const synchronous=vi.mocked(readSync).mock.calls.filter(args=>args.length===5);
    expect(synchronous).toHaveLength(0);
  } finally {db.close();}
});

it.each([[false,false],[true,false],[false,true]])('replays the changed block of an 8.5 MB live worker without duplicating stable messages or tasks (active=%s, growth=%s)',async (active,growth)=>{
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('live-root'); row('rewritten',sub('live-root'));
    const s=await setup({config:f.config}); await s.watcher.scan();
    const scope=s.rooms.scope(s.rooms.findExternal('live-root')!.id);
    const path=f.file('rewritten');
    const message=(text:string,id?:string)=>f.line('response_item',{type:'message',role:'assistant',content:text,id});
    const fill=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(512);
    appendFileSync(path,f.line('event_msg',{type:'task_started',turn_id:'first'})+message('stable receipt')+fill+
      message('middle A','edited')+message('same block','same-block')+f.line('event_msg',{type:'task_complete',turn_id:'first'})+
      f.line('event_msg',{type:'task_started',turn_id:'second'})+message('stable receipt')+fill+
      f.line('event_msg',{type:'task_complete',turn_id:'second'}));
    const progress=()=>scope.snapshot.goalSummary();
    for(let i=0;i<40 && progress().completedSubtasks!==2;i++) await s.watcher.scan();
    expect(progress()).toMatchObject({completedSubtasks:2,totalSubtasks:2});
    if(active) {
      f.add('rewritten','event_msg',{type:'task_started',turn_id:'third'}); await s.watcher.scan();
    }
    const tasks=()=>scope.store.list().map(t=>[t.id,t.status]).sort();
    const original=tasks();
    const corrected=growth?'middle A with a correction':'middle B';
    const source=readFileSync(path,'utf8');
    expect(Buffer.byteLength(source)).toBeGreaterThan(8_400_000);
    writeFileSync(path,source.replace('middle A',corrected));
    expect(statSync(path).size-Buffer.byteLength(source)).toBe(growth?18:0);
    const append=f.line('event_msg',{type:'token_count'}).trimEnd().padEnd(92)+'\n';
    for(let i=0;i<3;i++){appendFileSync(path,append);await s.watcher.scan();}
    const texts=()=>scope.events.getEventsAfter(0).filter(e=>e.taskId && e.type==='message').map(e=>(e.payload as {text:string}).text);
    for(let i=0;i<150 && !texts().includes(corrected);i++) await s.watcher.scan();
    for(let i=0;i<20;i++) await s.watcher.scan();
    expect(texts()).toEqual(['stable receipt','middle A','same block','stable receipt',corrected]);
    expect(tasks()).toEqual(original);
    expect(progress()).toMatchObject({completedSubtasks:2,totalSubtasks:active?3:2});
  } finally {db.close();}
});

it('recovers a changed middle on the first restart from a head-and-anchor-only durable cursor',async()=>{
  const f=fixture(), id='upgrade', dbPath=join(f.home,'cafe.db');
  const filler=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)});
  const original=f.line('session_meta',{id})+f.line('response_item',{type:'message',role:'assistant',content:'unchanged'})+filler+f.line('response_item',{type:'message',role:'assistant',content:'revision A'})+filler;
  writeFileSync(f.file(id),original);
  const first=await setup({config:f.config,dbPath}); await first.watcher.scan();
  const room=first.rooms.findExternal(id)!;
  first.rooms.db.sqlite.exec("update codex_watch_cursors set metadata=json_remove(metadata,'$.position.blocks','$.position.signedEnd','$.position.reviewAt','$.position.reviewLeft')");
  await first.close();
  writeFileSync(f.file(id),original.replace('revision A','revision B')+filler);
  const next=await setup({config:f.config,dbPath}); await next.watcher.scan();
  const messages=next.rooms.scope(room.id).events.getEventsAfter(0).filter(e=>e.type==='message').map(e=>(e.payload as {text:string}).text);
  expect(messages).toEqual(['unchanged','revision A','revision B']);
  expect(next.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.generation') n from codex_watch_cursors").get()).toEqual({n:1});
});

it.each([
  ['boss',0],['boss',18],['worker',0],['worker',18],
] as const)('recovers the second turn across an invisible token span (%s, +%i bytes)',async(role,growth)=>{
  const f=fixture(),{db,row}=database(f),dbPath=join(f.home,'cafe.db');
  try {
    row('boss'); if(role==='worker') row(role,sub('boss'));
    const path=f.file(role), first=await setup({config:f.config,dbPath});
    await first.watcher.scan();
    const token=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)}).repeat(512);
    const message=(id:string,content:string)=>f.line('response_item',{id,type:'message',role:'assistant',content});
    appendFileSync(path,f.line('event_msg',{type:'task_started',turn_id:'one'})+message('id-1','same text')+
      f.line('event_msg',{type:'task_complete',turn_id:'one'})+f.line('event_msg',{type:'task_started',turn_id:'two'})+
      token+message('edited','middle A')+message('stable','stable neighbor')+message('id-2','same text')+
      token+f.line('event_msg',{type:'task_complete',turn_id:'two'}));
    const position=(s:typeof first)=>JSON.parse(s.rooms.db.sqlite.prepare(
      'select metadata from codex_watch_cursors where thread_id=?').pluck().get(role) as string).position;
    for(let n=0;n<120 && position(first).signedEnd<statSync(path).size;n++) await first.watcher.scan();
    expect(position(first).signedEnd).toBe(statSync(path).size);
    const room=first.rooms.findExternal('boss')!;
    await first.close();
    const corrected=growth?'middle A with a correction':'middle B', original=readFileSync(path,'utf8');
    writeFileSync(path,original.replace('middle A',corrected));
    expect(statSync(path).size-Buffer.byteLength(original)).toBe(growth);
    const next=await setup({config:f.config,dbPath}); await next.watcher.scan();
    for(let n=0;n<180;n++) {
      const p=position(next);
      if(p.generation===1 && p.signedEnd===statSync(path).size && !p.legacyReplayEnd) break;
      await next.watcher.scan();
    }
    expect(position(next)).toMatchObject({generation:1,signedEnd:statSync(path).size});
    const events=next.rooms.db.sqlite.prepare(`select json_extract(payload,'$.text') text,json_extract(raw_payload,'$.watchTurnId') turn,
      json_extract(raw_payload,'$.watchOrdinal') ordinal,json_extract(raw_payload,'$.watchItemId') item from events
      where room_id=? and type='message' and json_extract(raw_payload,'$.watchItemId') is not null order by sequence`).raw().all(room.id);
    expect(events).toEqual([['same text','one',1,'id-1'],['middle A','two',2,'edited'],['stable neighbor','two',2,'stable'],
      ['same text','two',2,'id-2'],[corrected,'two',2,'edited']]);
  } finally {db.close();}
});

async function meterRollout(path:string, ranges?:{offset:number; length:number}[]) {
  const fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let bytes=0;
  vi.mocked(open).mockImplementation(async(...args)=>{
    const handle=await fs.open(...args);
    if(String(args[0])===path){
      const read=handle.read.bind(handle);
      handle.read=(async(...params:Parameters<typeof read>)=>{
        const result=await read(...params);
        bytes+=result.bytesRead;
        if (typeof params[3]==='number') ranges?.push({offset:params[3],length:result.bytesRead});
        return result;
      }) as typeof read;
    }
    return handle;
  });
  onTestFinished(()=>{vi.mocked(open).mockImplementation(fs.open);});
  return async (s:Awaited<ReturnType<typeof setup>>)=>{
    await s.watcher.scan();
    expect(bytes).toBeLessThanOrEqual(262144);
    const total=bytes;
    bytes=0;
    return total;
  };
}

async function overwriteAt(path:string, at:number, text:string) {
  const file=await open(path,'r+');
  try {await file.write(text,at,'utf8');} finally {await file.close();}
}

function observedMessages(s:Awaited<ReturnType<typeof setup>>, id:string) {
  const room=s.rooms.findExternal(id);
  return room ? s.rooms.scope(room.id).events.getEventsAfter(0).filter(e=>e.type==='message' && e.source==='codex')
    .map(e=>(e.payload as {text:string}).text) : [];
}

it.each(['cold WAL','warm JSONL','200 KiB control'])('keeps a consistent header during twelve appending polls (%s)',async mode=>{
  const f=fixture(), id='busy', path=f.file(id);
  const index=mode==='warm JSONL'?undefined:database(f);
  const scan=await meterRollout(path);
  const message=(key:string,text:string)=>f.line('response_item',{type:'message',role:'assistant',id:key,content:text});
  try {
    index?.row(id);
    const header=f.line('session_meta',{id,source:'cli',cwd:f.home,padding:'x'.repeat((mode==='200 KiB control'?199:300)*1024)});
    writeFileSync(path,header+message('edit','source A'));
    const s=await setup({config:f.config});
    const reads=[await scan(s)];
    if(mode==='200 KiB control') expect(s.rooms.findExternal(id)).toBeTruthy();
    if(mode==='warm JSONL'){
      for(let i=0;i<6 && !observedMessages(s,id).includes('source A');i++) await scan(s);
      expect(observedMessages(s,id)).toEqual(['source A']);
    }
    const at=readFileSync(path).indexOf('source A');
    const file=await open(path,'r+');
    try {await file.write(Buffer.from('source B'),0,8,at);} finally {await file.close();}
    for(let i=1;i<=12;i++){
      appendFileSync(path,message('live-'+i,'append '+i));
      reads.push(await scan(s));
      if(mode==='cold WAL') expect(s.rooms.findExternal(id)).toBeFalsy();
      else if(i>=6) expect(observedMessages(s,id)).toContain('append '+i);
    }
    const eof=statSync(path).size;
    const quietPolls=mode==='cold WAL'?Math.ceil(Buffer.byteLength(header)/262144):0;
    for(let i=0;i<quietPolls;i++) reads.push(await scan(s));
    expect(s.rooms.findExternal(id)).toBeTruthy();
    expect(s.rooms.db.sqlite.prepare("select byte_offset, json_extract(metadata,'$.position.signedEnd') as signedEnd from codex_watch_cursors where thread_id=?")
      .get(id)).toEqual({byte_offset:eof,signedEnd:eof});
    console.info('append poll 12', {mode,quietPolls,eof,peakBytes:Math.max(...reads)});
    for(let i=0;i<12;i++) await scan(s);
    const texts=observedMessages(s,id);
    for(const text of ['source B',...Array.from({length:12},(_,i)=>'append '+(i+1))])
      expect(texts.filter(value=>value===text)).toHaveLength(1);
    expect(s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.signedEnd') from codex_watch_cursors where thread_id=?")
      .pluck().get(id)).toBe(statSync(path).size);
  } finally {index?.db.close();}
});

it.each(['replacement','prefix rewrite','truncation'])('invalidates a partially read long header after %s',async change=>{
  const f=fixture(), path=f.file('header'), budgets:ScanBudgets=new Map();
  const header=(prefix:string,title:string)=>f.line('session_meta',{id:'header',prefix,pad:'x'.repeat(120*1024),title,rest:'y'.repeat(180*1024)});
  writeFileSync(path,header('A','old'));
  await expect(openRollout(f.home,path,'header',budgets)).rejects.toBeInstanceOf(HeaderPending);
  if(change==='replacement'){
    writeFileSync(path+'.new',header('A','new'));
    renameSync(path+'.new',path);
  } else if(change==='prefix rewrite') writeFileSync(path,header('B','new'));
  else writeFileSync(path,f.line('session_meta',{id:'header',title:'new'}));
  beginRolloutScan(budgets);
  if(change!=='truncation'){
    for(let poll=0;poll<2;poll++){
      await expect(openRollout(f.home,path,'header',budgets)).rejects.toBeInstanceOf(HeaderPending);
      beginRolloutScan(budgets);
    }
  }
  const opened=await openRollout(f.home,path,'header',budgets);
  try {expect(opened.meta?.title).toBe('new');} finally {await opened.file.close();}
});

it.each([200,300])('defers a %i KiB header if the file changes before the final stat',async padding=>{
  const f=fixture(), id='version-during-read', path=f.file(id), budgets:ScanBudgets=new Map();
  const header=f.line('session_meta',{id,source:'cli',pad:'x'.repeat(padding*1024),cwd:'alpha'});
  writeFileSync(path,header);
  if(padding===300){
    await expect(openRollout(f.home,path,id,budgets)).rejects.toBeInstanceOf(HeaderPending);
    beginRolloutScan(budgets);
    await expect(openRollout(f.home,path,id,budgets)).rejects.toBeInstanceOf(HeaderPending);
    beginRolloutScan(budgets);
  }
  const fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let changed=false;
  vi.mocked(open).mockImplementation(async(...args)=>{
    const file=await fs.open(...args);
    if(String(args[0])===path){
      const stat=file.stat.bind(file);
      let calls=0;
      file.stat=(async(...params:Parameters<typeof stat>)=>{
        if(++calls===2 && !changed){
          changed=true;
          writeFileSync(path,header.replace('"alpha"','"delta"')+f.line('event_msg',{type:'task_started'}));
        }
        return stat(...params);
      }) as typeof stat;
    }
    return file;
  });
  onTestFinished(()=>{vi.mocked(open).mockImplementation(fs.open);});
  await expect(openRollout(f.home,path,id,budgets)).rejects.toBeInstanceOf(HeaderPending);
  expect(changed).toBe(true);
  for(let poll=1;poll<=3;poll++){
    beginRolloutScan(budgets);
    try {
      const next=await openRollout(f.home,path,id,budgets);
      try {expect(next.meta?.cwd).toBe('delta');} finally {await next.file.close();}
      return;
    } catch(error) {if(!(error instanceof HeaderPending)) throw error;}
  }
  expect.fail('The stable header was never published');
});

it('revalidates a completed discovery header if its version changes before the body reader',async()=>{
  const f=fixture(), id='version-after-discovery', path=f.file(id), budgets:ScanBudgets=new Map();
  const header=f.line('session_meta',{id,source:'cli',pad:'x'.repeat(300*1024),cwd:'alpha'});
  writeFileSync(path,header);
  for(let poll=0;poll<2;poll++){
    await expect(openRollout(f.home,path,id,budgets)).rejects.toBeInstanceOf(HeaderPending);
    beginRolloutScan(budgets);
  }
  const discovered=await openRollout(f.home,path,id,budgets);
  try {expect(discovered.meta?.cwd).toBe('alpha');} finally {await discovered.file.close();}
  writeFileSync(path,header.replace('"alpha"','"delta"')+f.line('event_msg',{type:'task_started'}));
  await expect(openRollout(f.home,path,id,budgets)).rejects.toBeInstanceOf(HeaderPending);
  for(let poll=1;poll<=2;poll++){
    beginRolloutScan(budgets);
    try {
      const next=await openRollout(f.home,path,id,budgets);
      try {expect(next.meta?.cwd).toBe('delta');} finally {await next.file.close();}
      return;
    } catch(error) {if(!(error instanceof HeaderPending)) throw error;}
  }
  expect.fail('The changed discovery header was never revalidated');
});

it.each(['after discovery','during cached stat'])('publishes only the final JSONL metadata (%s)',async timing=>{
  const f=fixture(), id='publish-header', path=f.file(id);
  const alpha=join(f.home,'alpha'), delta=join(f.home,'delta'), omega=join(f.home,'omega');
  for(const dir of [alpha,delta,omega]) mkdirSync(dir);
  const header=(cwd:string,title:string)=>f.line('session_meta',{id,source:'cli',cwd,title});
  writeFileSync(path,header(alpha,'first title'));
  const fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  onTestFinished(()=>{vi.mocked(open).mockImplementation(fs.open);});
  let changed=false, reads=0;
  const rewriteOnPublish=(cwd:string,title:string)=>{
    let opens=0;
    changed=false;
    const rewrite=()=>{writeFileSync(path,header(cwd,title)); changed=true;};
    vi.mocked(open).mockImplementation(async(...args)=>{
      const file=await fs.open(...args);
      if(String(args[0])!==path) return file;
      const read=file.read.bind(file);
      file.read=(async(...params:Parameters<typeof read>)=>{
        const result=await read(...params); reads+=result.bytesRead; return result;
      }) as typeof read;
      // The first open is JSONL discovery; the second is the final publication open.
      if(++opens===2){
        if(timing==='after discovery') rewrite();
        else {
          const stat=file.stat.bind(file);
          let first=true;
          file.stat=(async(...params:Parameters<typeof stat>)=>{
            const info=await stat(...params);
            if(first){first=false; rewrite();}
            return info;
          }) as typeof stat;
        }
      }
      return file;
    });
  };
  rewriteOnPublish(delta,'final discovery title');
  const s=await setup({config:{...f.config,defaultWorkspace:f.home,windowsDesktop:null,
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))}});
  const scan=async()=>{reads=0; await s.watcher.scan(); expect(reads).toBeLessThanOrEqual(262144);};
  const list=()=>s.ok<{id:string;externalThreadId?:string;workspacePath:string;name:string}[]>('GET','/rooms');
  const verify=async(cwd:string,title:string)=>{
    const room=(await list()).find(r=>r.externalThreadId===id)!;
    expect(room).toMatchObject({workspacePath:cwd,name:title});
    expect(await s.ok('GET','/rooms/'+room.id)).toMatchObject({workspacePath:cwd,name:title,externalThreadId:id});
    const verified=s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(id);
    expect(verified).toBe(cwd);
    const command=await s.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
    expect(JSON.parse(command.response)).toMatchObject({cwd});
  };
  await scan();
  expect(changed).toBe(true);
  if(timing==='during cached stat'){
    expect((await list()).some(r=>r.externalThreadId===id)).toBe(false);
    await scan();
  }
  await verify(delta,'final discovery title');
  if(timing==='after discovery'){
    rewriteOnPublish(omega,'final refreshed title');
    await scan();
    expect(changed).toBe(true);
    await verify(omega,'final refreshed title');
  }
});

it.each(['partial','partial with append','cached with append'])('updates the room and command cwd after a middle header edit (%s)',async mode=>{
  const f=fixture(), id='middle-header', path=f.file(id);
  const alpha=join(f.home,'alpha'), delta=join(f.home,'delta');
  mkdirSync(alpha); mkdirSync(delta);
  const header=f.line('session_meta',{id,pad:'x'.repeat(120*1024),cwd:alpha,title:'first title',rest:'y'.repeat(180*1024)});
  const message=(text:string)=>f.line('response_item',{type:'message',role:'assistant',id:text,content:text});
  writeFileSync(path,header+message('initial line'));
  const scan=await meterRollout(path);
  const s=await setup({config:{...f.config,defaultWorkspace:f.home,windowsDesktop:null,
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))}});
  expect(await scan(s)).toBe(262144);
  expect(s.rooms.findExternal(id)).toBeFalsy();
  if(mode==='cached with append'){
    for(let i=0;i<12;i++) await scan(s);
    expect(s.rooms.findExternal(id)?.workspacePath).toBe(alpha);
    expect(observedMessages(s,id)).toEqual(['initial line']);
  }
  const before=readFileSync(path), at=before.indexOf('alpha');
  expect(at).toBeGreaterThan(120*1024);
  expect(at).toBeLessThan(121*1024);
  await overwriteAt(path,at,'delta');
  if(mode==='partial with append') await overwriteAt(path,before.indexOf('first title'),'fresh title');
  if(mode!=='partial') appendFileSync(path,message('append during correction'));
  expect(readFileSync(path).subarray(0,4096).equals(before.subarray(0,4096))).toBe(true);
  for(let i=0;i<14;i++) await scan(s);
  const room=s.rooms.findExternal(id)!;
  const rooms=await s.ok<{id:string;workspacePath:string}[]>('GET','/rooms');
  const detail=await s.ok<{workspacePath:string;name:string}>('GET','/rooms/'+room.id);
  const command=await s.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
  const verified=s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(id);
  expect({list:rooms.find(r=>r.id===room.id)?.workspacePath,detail:detail.workspacePath,child:JSON.parse(command.response).cwd,verified})
    .toEqual({list:delta,detail:delta,child:delta,verified:delta});
  expect(detail.name).toBe(mode==='partial with append'?'fresh title':'first title');
  expect(observedMessages(s,id).filter(text=>text==='initial line' || text==='append during correction'))
    .toEqual(mode==='partial'?['initial line']:['initial line','append during correction']);
});

it.each([
  {timing:'before review',padKiB:120,reviewPolls:0},
  {timing:'after the cwd range was reviewed',padKiB:120,reviewPolls:1},
  {timing:'after the cwd range was reviewed in a 600 KiB header',padKiB:400,reviewPolls:3},
])('uses the rewritten header cwd the first time a room is listed ($timing)',async({padKiB,reviewPolls})=>{
  const f=fixture(), id='first-room-header', path=f.file(id);
  const alpha=join(f.home,'alpha'), delta=join(f.home,'delta');
  mkdirSync(alpha); mkdirSync(delta);
  const header=f.line('session_meta',{id,source:'cli',pad:'x'.repeat(padKiB*1024),cwd:alpha,
    title:'旧标题',rest:'y'.repeat((padKiB===120?180:200)*1024)});
  writeFileSync(path,header);
  const ranges:{offset:number; length:number}[]=[];
  const scan=await meterRollout(path,ranges);
  const s=await setup({config:{...f.config,defaultWorkspace:f.home,windowsDesktop:null,
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))}});
  const list=()=>s.ok<{id:string;workspacePath:string}[]>('GET','/rooms');
  const initialRooms=await list();
  expect(await scan(s)).toBe(262144);
  expect(await list()).toEqual(initialRooms);

  const before=Buffer.from(header), at=before.indexOf('alpha');
  expect(at).toBeGreaterThan(padKiB*1024);
  expect(at).toBeLessThan((padKiB+1)*1024);
  for(let poll=0;poll<reviewPolls;poll++){
    f.add(id,'response_item',{type:'message',role:'assistant',id:'before-'+poll,content:'appended before rewrite'});
    ranges.length=0;
    await scan(s);
    expect(await list()).toEqual(initialRooms);
  }
  if(reviewPolls){
    const reviewStart=ranges.findIndex(({offset,length})=>offset===0 && length>4096);
    const review=ranges.slice(reviewStart<0?1:reviewStart);
    expect(review.some(({offset,length})=>offset<=at && offset+length>=at+5)).toBe(true);
  }
  await overwriteAt(path,at,'delta');
  if(reviewPolls===3) await overwriteAt(path,before.indexOf('旧标题'),'新标题');
  f.add(id,'response_item',{type:'message',role:'assistant',id:'appended',content:'appended during discovery'});
  expect(readFileSync(path).subarray(0,4096).equals(before.subarray(0,4096))).toBe(true);

  const reads:number[]=[];
  for(let poll=1;poll<=12;poll++){
    reads.push(await scan(s));
    const room=(await list()).find(candidate=>!initialRooms.some(existing=>existing.id===candidate.id));
    if(!room) continue;
    const detail=await s.ok<{workspacePath:string;name:string}>('GET','/rooms/'+room.id);
    const command=await s.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
    const verified=s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(id);
    expect({list:room.workspacePath,detail:detail.workspacePath,child:JSON.parse(command.response).cwd,verified})
      .toEqual({list:delta,detail:delta,child:delta,verified:delta});
    if(reviewPolls===3) expect(detail.name).toBe('新标题');
    console.info('first room after header edit', {poll,reads});
    return;
  }
  expect.fail('The room never appeared after the header rewrite');
});

it.each([
  {scenario:'relocation during the first sweep',rewritePoll:3},
  {scenario:'relocation-after-retry',rewritePoll:6},
])('uses the relocated cwd the first time a room is listed ($scenario)',async({rewritePoll})=>{
  const f=fixture(), id='relocated-cwd', path=f.file(id);
  const alpha=join(f.home,'alpha'), delta=join(f.home,'delta');
  mkdirSync(alpha); mkdirSync(delta);
  const header=(pad:string,middle:string,rest='')=>Buffer.from(f.line('session_meta',{
    id,source:'cli',pad,old:delta,middle,cwd:alpha,rest,
  }));
  const oldAt=358492, cwdAt=409874;
  const pad='x'.repeat(oldAt-header('','').indexOf('"old":'));
  const middle='z'.repeat(cwdAt-header(pad,'').indexOf('"cwd":'));
  const before=header(pad,middle,'y'.repeat(614877-header(pad,middle).length));
  expect(before.length).toBe(614877);
  expect(before.indexOf('"old":')).toBe(oldAt);
  expect(before.indexOf('"cwd":')).toBe(cwdAt);
  writeFileSync(path,before);

  const ranges:{offset:number;length:number}[]=[];
  const scan=await meterRollout(path,ranges);
  const s=await setup({config:{...f.config,defaultWorkspace:f.home,windowsDesktop:null,
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url))}});
  const list=()=>s.ok<{id:string;externalThreadId?:string;workspacePath:string}[]>('GET','/rooms');
  const reads=[await scan(s)];
  for(let poll=1;poll<=rewritePoll;poll++){
    expect((await list()).some(room=>room.externalThreadId===id)).toBe(false);
    f.add(id,'response_item',{type:'message',role:'assistant',id:'before-'+poll,content:'before rewrite'});
    ranges.length=0;
    reads.push(await scan(s));
  }
  expect((await list()).some(room=>room.externalThreadId===id)).toBe(false);
  for(const at of [oldAt,cwdAt]){
    expect(ranges.some(({offset,length})=>offset<=at && offset+length>=at+6)).toBe(true);
  }
  const size=statSync(path).size;
  await overwriteAt(path,cwdAt,'"old":');
  await overwriteAt(path,oldAt,'"cwd":');
  expect(statSync(path).size).toBe(size);
  f.add(id,'response_item',{type:'message',role:'assistant',id:'after-edit',content:'after rewrite'});
  const after=readFileSync(path);
  expect(after.indexOf(10)).toBe(before.length-1);
  expect(after.subarray(0,4096).equals(before.subarray(0,4096))).toBe(true);
  expect(JSON.parse(after.subarray(0,before.length-1).toString()).payload.cwd).toBe(delta);

  for(let poll=1;poll<=12;poll++){
    reads.push(await scan(s));
    const room=(await list()).find(candidate=>candidate.externalThreadId===id);
    if(!room) continue;
    const detail=await s.ok<{workspacePath:string}>('GET','/rooms/'+room.id);
    const command=await s.ok<{response:string}>('POST','/rooms/'+room.id+'/command',{instruction:'show cwd'});
    const verified=s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.verifiedCwd') from codex_watch_cursors where thread_id=?").pluck().get(id);
    expect({list:room.workspacePath,detail:detail.workspacePath,child:JSON.parse(command.response).cwd,verified})
      .toEqual({list:delta,detail:delta,child:delta,verified:delta});
    console.info('first room after cwd relocation',{rewritePoll,poll,peakBytes:Math.max(...reads)});
    return;
  }
  expect.fail('The room never appeared after cwd relocation');
});

it('publishes a 320 KiB title header and catches up after one body append',async()=>{
  const f=fixture(), id='large-title', path=f.file(id);
  const title='Review '+'x'.repeat(320*1024);
  expect(Buffer.byteLength(title)).toBe(327687);
  writeFileSync(path,f.line('session_meta',{id,source:'cli',cwd:f.home,title,pad:'y'.repeat(280*1024)}));
  const scan=await meterRollout(path);
  const s=await setup({config:f.config});
  const reads=[await scan(s)];
  expect(s.rooms.findExternal(id)).toBeFalsy();
  f.add(id,'response_item',{type:'message',role:'assistant',id:'after-open',content:'single body append'});
  const eof=statSync(path).size;
  const position=s.rooms.db.sqlite.prepare("select byte_offset, json_extract(metadata,'$.position.signedEnd') as signedEnd from codex_watch_cursors where thread_id=?");
  let firstRoom=0;
  for(let poll=1;poll<=12;poll++){
    reads.push(await scan(s));
    if(s.rooms.findExternal(id)) firstRoom ||= poll;
    if(!firstRoom || !observedMessages(s,id).includes('single body append')) continue;
    const cursor=position.get(id) as {byte_offset:number;signedEnd:number} | undefined;
    if(cursor?.signedEnd!==eof) continue;
    expect(cursor).toEqual({byte_offset:eof,signedEnd:eof});
    console.info('long title settled',{firstRoom,poll,eof,peakBytes:Math.max(...reads)});
    return;
  }
  expect.fail('The room never caught up after the append');
});

it('defers a long session header until the body stops changing across twelve polls',async()=>{
  const f=fixture(), id='same-size-body', path=f.file(id);
  const header=Buffer.from(f.line('session_meta',{id,source:'cli',cwd:f.home,pad:'x'.repeat(300*1024)}));
  const messages=Array.from({length:12},(_,i)=>String(i+1).padStart(2,'0'));
  writeFileSync(path,Buffer.concat([header,Buffer.from(messages.map(key=>f.line('response_item',
    {type:'message',role:'assistant',id:key,content:'base-'+key})).join(''))]));
  const original=readFileSync(path);
  const scan=await meterRollout(path);
  const s=await setup({config:f.config});
  expect(await scan(s)).toBe(262144);
  expect(s.rooms.findExternal(id)).toBeFalsy();

  const reads:number[]=[];
  const modified=Date.now();
  for(const [index,key] of messages.entries()){
    const at=original.indexOf('base-'+key,header.length);
    expect(at).toBeGreaterThan(header.length);
    await overwriteAt(path,at,'edit-'+key);
    const time=new Date(modified+(index+1)*1000);
    utimesSync(path,time,time);
    expect(statSync(path).size).toBe(original.length);
    reads.push(await scan(s));
    expect(s.rooms.findExternal(id)).toBeFalsy();
  }
  expect(readFileSync(path).subarray(0,header.length).equals(header)).toBe(true);
  const quietPolls=Math.ceil(header.length/262144);
  for(let i=0;i<quietPolls;i++) reads.push(await scan(s));
  expect(s.rooms.findExternal(id)).toBeTruthy();
  expect(observedMessages(s,id)).toEqual(messages.map(key=>'edit-'+key));
  const eof=statSync(path).size;
  expect(s.rooms.db.sqlite.prepare("select byte_offset, json_extract(metadata,'$.position.signedEnd') as signedEnd from codex_watch_cursors where thread_id=?")
    .get(id)).toEqual({byte_offset:eof,signedEnd:eof});
  console.info('room after equal-length body edits', {quietPolls,eof,reads});
});

it.each(['continuous','restart','restore A before review'])('reconciles a rewritten signed partial block after an append (%s)',async mode=>{
  const f=fixture(), id='short-header-tail', path=f.file(id), {db,row}=database(f);
  const scan=await meterRollout(path);
  const message=(key:string,text:string)=>f.line('response_item',{type:'message',role:'assistant',id:key,content:text});
  try {
    row(id);
    const head=(padding:string)=>f.line('session_meta',{id,source:'cli',padding});
    const header=head('x'.repeat(293-Buffer.byteLength(head(''))));
    const token=(padding:string)=>f.line('event_msg',{type:'token_count',padding});
    const prefix=header+f.line('event_msg',{type:'task_started',turn_id:'one'})+token('x'.repeat(4000)).repeat(85);
    const a=message('edit','source A');
    const original=prefix+token('x'.repeat(353664-Buffer.byteLength(prefix+token('')+a)))+a;
    expect(Buffer.byteLength(header)).toBe(293);
    expect(Buffer.byteLength(original)).toBe(353664);
    expect(original.indexOf('source A')).toBe(353613);
    writeFileSync(path,original);
    const options={config:f.config,dbPath:join(f.home,'cafe.db')};
    let s=await setup(options);
    const position=()=>JSON.parse(s.rooms.db.sqlite.prepare('select metadata from codex_watch_cursors where thread_id=?').pluck().get(id) as string).position;
    await scan(s);
    for(let i=0;i<12 && position().signedEnd!==353664;i++) await scan(s);
    expect(position()).toMatchObject({generation:0,signedEnd:353664});
    const previousDigest=position().blocks.at(-1);
    expect(observedMessages(s,id)).toEqual(['source A']);
    await overwriteAt(path,353613,'source B');
    appendFileSync(path,message('append','one fresh append'));
    await scan(s);
    expect(position().blocks.at(-1)).toBe(previousDigest);
    expect(position().signedEnd).toBe(353664);
    if(mode==='restore A before review'){
      expect(position().tailMismatch).toBe(true);
      expect(position().reviewLeft).toBeGreaterThan(0);
      await overwriteAt(path,353613,'source A');
      for(let i=0;i<12;i++) await scan(s);
      expect.soft(position().tailMismatch).toBeFalsy();
      expect.soft(position()).toMatchObject({generation:0,reviewLeft:0,signedEnd:353819});
      appendFileSync(path,token('q'.repeat(700))+message('later','later marker'));
      for(let i=0;i<8;i++) await scan(s);
      expect(statSync(path).size).toBe(354775);
      expect.soft(position().signedEnd).toBe(354775);
      const at=readFileSync(path).indexOf('one fresh append');
      expect(at).toBe(353760);
      await overwriteAt(path,at,'two fresh append');
      await s.close();
      s=await setup(options);
      for(let i=0;i<14;i++) await scan(s);
      expect(position().signedEnd).toBe(354775);
      expect(observedMessages(s,id)).toEqual(['source A','one fresh append','later marker','two fresh append']);
      return;
    }
    if(mode==='restart') {await s.close(); s=await setup(options);}
    for(let i=1;i<14;i++) await scan(s);
    expect(position()).toMatchObject({generation:1,signedEnd:statSync(path).size});
    expect(observedMessages(s,id).sort()).toEqual(['one fresh append','source A','source B']);
  } finally {db.close();}
});

it.each(['unsigned','signed','8 KiB header','300 KiB header'])('checks an old cursor within 256 KiB per poll (%s)',async scenario=>{
  const f=fixture(), {db,row}=database(f), dbPath=join(f.home,'cafe.db'), id='signing';
  const real=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let bytes=0;
  try {
    row(id);
    const path=f.file(id);
    if(scenario.endsWith('header')) writeFileSync(path,f.line('session_meta',{id,padding:'x'.repeat(parseInt(scenario)*1024)}));
    const first=await setup({config:f.config,dbPath});
    await first.watcher.scan();
    if(scenario==='300 KiB header') for(let n=0;n<4;n++) await first.watcher.scan();
    const token=f.line('event_msg',{type:'token_count',padding:'x'.repeat(7900)});
    const msg=(text:string)=>f.line('response_item',{type:'message',role:'assistant',content:text});
    appendFileSync(path,msg('stable before')+token.repeat(100)+msg('published middle A')+token.repeat(94)+msg('stable after'));
    expect(statSync(path).size).toBeGreaterThan(1_550_000);
    for(let i=0;i<12;i++) await first.watcher.scan();
    const room=first.rooms.findExternal(id)!;
    first.rooms.db.sqlite.exec("update codex_watch_cursors set metadata=json_remove(metadata,'$.position.blocks','$.position.signedEnd','$.position.reviewAt','$.position.reviewLeft','$.position.turnStarts')");
    first.rooms.db.sqlite.exec("update events set raw_payload=payload where id like '%watch:%'");
    await first.close();
    vi.mocked(open).mockImplementation(async(...args)=>{
      const file=await real.open(...args);
      if(String(args[0])===path){
        const read=file.read.bind(file);
        file.read=(async(...params:Parameters<typeof read>)=>{const out=await read(...params); bytes+=out.bytesRead; return out;}) as typeof file.read;
      }
      return file;
    });
    const next=await setup({config:f.config,dbPath}); await next.watcher.scan();
    const progress=()=>JSON.parse(next.rooms.db.sqlite.prepare('select metadata from codex_watch_cursors where thread_id=?').pluck().get(id) as string).position;
    const content=readFileSync(path), at=content.indexOf('published middle A');
    const reads=[bytes];
    for(let n=0;n<4 && !progress().signedEnd;n++){bytes=0; await next.watcher.scan(); reads.push(bytes);}
    expect(progress().signedEnd).toBeGreaterThan(0); expect(progress().signedEnd).toBeLessThan(at);
    if(scenario==='signed'){
      for(let n=0;n<8 && progress().signedEnd<at+18;n++){bytes=0; await next.watcher.scan(); reads.push(bytes);}
      expect(progress().signedEnd).toBeGreaterThan(at+18);
    }
    const file=await real.open(path,'r+'); try {await file.write(Buffer.from('published middle B'),0,18,at);} finally {await file.close();}
    appendFileSync(path,msg('live append'));
    bytes=0; await next.watcher.scan(); reads.push(bytes);
    const scope=next.rooms.scope(room.id);
    if(scenario==='300 KiB header') {bytes=0; await next.watcher.scan(); reads.push(bytes);}
    expect(scope.events.getEventsAfter(0).some(e=>(e.payload as {text?:string})?.text==='live append')).toBe(true);
    for(let i=0;i<48;i++){bytes=0; await next.watcher.scan(); reads.push(bytes);}
    expect(progress().signedEnd).toBe(statSync(path).size);
    expect(Math.max(...reads)).toBeLessThanOrEqual(256*1024);
    console.info('legacy digest reads',reads,'bytes; edited message at',at);
    expect(scope.events.getEventsAfter(0).filter(e=>e.type==='message').map(e=>(e.payload as {text:string}).text))
      .toEqual(['stable before','published middle A','stable after','live append','published middle B']);
    expect(scope.store.list()).toHaveLength(0);
  } finally {vi.mocked(open).mockImplementation(real.open);db.close();}
});

it('settles a quiet root and recovers a legacy inactive running goal on disabled restart',async()=>{
  const f=fixture(), id='quiet', dbPath=join(f.home,'cafe.db');
  f.add(id,'session_meta',{id}); f.add(id,'event_msg',{type:'task_started'});
  const config={...f.config,codexWatchActiveWindowMs:1000};
  const first=await setup({config,dbPath}); await first.watcher.scan();
  const room=first.rooms.findExternal(id)!;
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+2100);
  try {await first.watcher.scan();} finally {clock.mockRestore();}
  const url='/snapshot?roomId='+room.id;
  const expected={agent:{status:'idle'},goal:{rootTurnOutcome:'aborted'}};
  expect((await first.ok<SystemSnapshot>('GET',url)).commander).toMatchObject(expected);
  first.rooms.db.sqlite.prepare("update commander_goals set root_turn_outcome='running' where room_id=?").run(room.id);
  await first.close();
  const next=await setup({config:{...config,codexWatchMode:'disabled'},dbPath});
  expect((await next.ok<SystemSnapshot>('GET',url)).commander).toMatchObject(expected);
});

it('finishes 17 MB of pending backfill across a 1 s activity window and 2 s polls',async()=>{
  const f=fixture(), {db,row}=database(f,true);
  try {
    row('deep'); f.add('deep','event_msg',{type:'task_started',turn_id:'start'});
    const target=16_943_477, path=f.file('deep'), remainingBytes=target-statSync(path).size;
    const token=f.line('event_msg',{type:'token_count',padding:'x'.repeat(8192)});
    const count=Math.floor(remainingBytes/token.length)-1;
    const lastLine=f.line('event_msg',{type:'token_count'}).trimEnd().padEnd(remainingBytes-count*token.length-1)+'\n';
    appendFileSync(path,token.repeat(count)+lastLine);
    expect(statSync(path).size).toBe(target);
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let pollBytes = 0;
    vi.mocked(open).mockImplementation(async (...args) => {
      const file = await real.open(...args);
      if (String(args[0]) === f.file('deep')) {
        const read = file.read.bind(file);
        file.read = (async (...params: Parameters<typeof read>) => {
          const result = await read(...params);
          pollBytes += result.bytesRead;
          return result;
        }) as typeof file.read;
      }
      return file;
    });
    const s=await setup({config:{...f.config,codexWatchActiveWindowMs:1000,codexWatchPollMs:2000}});
    await s.watcher.scan();
    expect(pollBytes).toBeGreaterThan(0);
    expect(pollBytes).toBeLessThanOrEqual(256*1024);
    const scope=s.rooms.scope(s.rooms.findExternal('deep')!.id);
    const remaining=()=>(s.rooms.db.sqlite.prepare("select json_extract(metadata,'$.position.backtrack') n from codex_watch_cursors").get() as {n:number|null}).n;
    let last=remaining(); expect(last).toBeGreaterThan(8_000_000);
    const now=Date.now(), clock=vi.spyOn(Date,'now');
    try {
      for(let i=1;i<=80 && last!==null;i++){
        pollBytes=0;
        clock.mockReturnValue(now+i*2000); await s.watcher.scan();
        expect(pollBytes).toBeLessThanOrEqual(256*1024);
        const next=remaining();
        if(next!==null) expect(next).toBeLessThan(last!);
        last=next;
      }
      expect(last).toBeNull();
      expect(scope.snapshot.read().commander).toMatchObject({agent:{status:'running'},goal:{rootTurnOutcome:'running'}});
    } finally {clock.mockRestore();vi.mocked(open).mockImplementation(real.open);}
  } finally {db.close();}
});



it('archives a completed subagent room and watches the next root turn in the same room', async () => {
  const f = fixture('subagents'), root = randomUUID(), child = randomUUID();
  f.add(root, 'session_meta', { id: root, cwd: f.home, source: 'exec' });
  f.add(root, 'event_msg', { type: 'task_started', turn_id: 'one' });
  f.add(child, 'session_meta', { id: child, cwd: f.home, source: JSON.parse(sub(root)) });
  f.add(child, 'event_msg', { type: 'task_started', turn_id: 'child-one' });
  const dbPath = join(f.home, 'cafe-reopen.db');
  const s = await setup({ config: f.config, dbPath });
  await s.watcher.scan();
  const room = s.rooms.findExternal(root)!;
  const task = s.rooms.scope(room.id).store.list()[0];
  f.add(root, 'event_msg', { type: 'task_complete', turn_id: 'one', last_agent_message: '第一轮收尾' });
  await s.watcher.scan();
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id).status).toBe('active');
  f.add(child, 'event_msg', { type: 'task_complete', turn_id: 'child-one' });
  await s.watcher.scan();
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id)).toMatchObject({ status: 'archived', archiveReason: 'completed' });
  await s.watcher.scan();
  expect(s.rooms.get(room.id).status).toBe('archived');
  await s.close();
  const restarted = await setup({ config: f.config, dbPath });
  await restarted.watcher.scan();
  expect(restarted.rooms.get(room.id).status).toBe('archived');
  f.add(root, 'event_msg', { type: 'task_started', turn_id: 'two' });
  await restarted.watcher.scan();
  expect(restarted.rooms.findExternal(root)).toMatchObject({ id: room.id, status: 'active' });
  const scope = restarted.rooms.scope(room.id);
  expect(scope.store.list()).toMatchObject([{ id: task.id, status: 'completed' }]);
  expect(observedMessages(restarted, root).filter(message => message === '第一轮收尾')).toHaveLength(1);
  expect(scope.snapshot.goal().rootTurnOutcome).toBe('running');
});
