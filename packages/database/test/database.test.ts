import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { agents, commanderGoals, eq, openDatabase, sessions, SQLite } from '../src/index.js';

beforeEach(() => { mkdirSync('test-results', { recursive: true }); });

it('creates the room and legacy tables, enables WAL and enforces foreign keys after reopening the same file', () => {
  const path = join('test-results', randomUUID() + '.db');
  let db = openDatabase(path);
  try {
    expect(db.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.sqlite.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name").pluck().all())
      .toEqual(['agents','approvals','codex_watch_archives','codex_watch_cursors','commander_goals','events','progress_reports','rooms','runtime_settings','seats','sessions','tasks']);
    const modelMetadata = { requestedModel: 'requested', actualModel: null, verification: 'pending' as const,
      requestedReasoningEffort: null, actualReasoningEffort: null, lastVerifiedAt: null };
    db.orm.insert(agents).values({ id: 'worker', role: 'worker', provider: 'codex', name: 'worker', status: 'idle',
      avatarVariant: 'dragon_violet', modelMetadata, createdAt: 1, updatedAt: 1 }).run();
    const session = { id: 'archived', agentId: 'worker', title: '历史', status: 'archived' as const,
      archivedAt: 2, createdAt: 1, updatedAt: 2 };
    db.orm.insert(sessions).values(session).run();
    db.close();
    db = openDatabase(path);
    expect(db.orm.select().from(agents).where(eq(agents.id, 'worker')).get()?.modelMetadata).toEqual(modelMetadata);
    expect(db.orm.select().from(sessions).where(eq(sessions.id, session.id)).get()).toMatchObject(session);
    expect(() => db.orm.delete(agents).where(eq(agents.id, 'worker')).run()).toThrow();
  } finally { db.close(); }
});

it('migrates the occupied legacy seat, goals and event history once and enforces room-local slots', () => {
  const path = join('test-results', randomUUID() + '.db');
  const legacy = new SQLite(path);
  legacy.exec(readFileSync(new URL('./fixtures/single-room.sql', import.meta.url), 'utf8'));
  legacy.exec(`INSERT INTO agents VALUES
    ('commander-gemini','老板','commander','gemini','idle','commander_catgirl','{}',NULL,NULL,1,1),
    ('worker','员工','worker','codex','running','dragon_sky','{}',NULL,NULL,1,1);
    INSERT INTO sessions VALUES ('session-commander-gemini','commander-gemini',NULL,'店长','.', 'active',1,1,NULL),
      ('session','worker','external','会话','.', 'active',1,1,NULL);
    INSERT INTO commander_goals VALUES ('goal','历史目标',1,2,1);
    INSERT INTO tasks(goal_id,id,commander_id,worker_id,session_id,title,description,status,priority,created_at,request)
      VALUES ('goal','task','commander-gemini','worker','session','历史任务','','running',50,1,'{}');
    INSERT INTO runtime_settings VALUES (1,4,'.','test','high',1,'legacy',1);
    INSERT INTO seats VALUES ('seat-0',0,'active','worker','task',1);
    INSERT INTO events(id,agent_id,session_id,task_id,source,type,timestamp,payload)
      VALUES ('event','worker','session','task','codex','message',1,'{}');`);
  legacy.close();
  for (let open = 0; open < 2; open++) {
    const db = openDatabase(path, {workerTurnBudget:open ? 7 : 5,workerInputTokenBudget:1234,workerRepeatLimit:0});
    try {
      expect(db.sqlite.prepare('select * from runtime_settings').get()).toMatchObject({
        worker_turn_budget:5,worker_input_token_budget:1234,worker_repeat_limit:0,default_worker_model:'test'});
      for (const [query, index] of [
        ["select id from tasks where room_id='r' and json_extract(request,'$.dispatchKey')='k'",'room_dispatch_key'],
        ["select id from tasks where room_id='r' and status='queued'",'room_tasks'],
        ["select sequence from events where room_id='r' and session_id='s' and type='message' order by sequence",'room_session_type_events'],
      ]) expect(JSON.stringify(db.sqlite.prepare('explain query plan '+query).all())).toContain(index);
      expect(db.sqlite.prepare("SELECT * FROM rooms WHERE id='room-gemini'").get()).toMatchObject({
        commander_id: 'commander-gemini', commander_session_id: 'session-commander-gemini' });
      for (const table of ['tasks','events','commander_goals','seats']) {
        expect(db.sqlite.prepare('SELECT room_id FROM ' + table + ' WHERE room_id=?').all('room-gemini')).toHaveLength(1);
      }
      expect(db.sqlite.prepare('SELECT * FROM seats WHERE id=?').get('seat-0')).toMatchObject({ status: 'active', agent_id: 'worker', task_id: 'task' });
      const seat = db.sqlite.prepare('INSERT INTO seats(id,room_id,slot_index,status,updated_at) VALUES(?,?,?,?,1)');
      expect(db.orm.select().from(commanderGoals).get()).toMatchObject({
        goal: '历史目标', completedSubtasks: 1, totalSubtasks: 2, rootTurnOutcome: open === 0 ? null : 'aborted' });
      if (open === 0) {
        db.orm.update(commanderGoals).set({ rootTurnOutcome: 'aborted' }).where(eq(commanderGoals.id, 'goal')).run();
        db.sqlite.exec(`INSERT INTO agents(id,name,role,provider,status,avatar_variant,model_metadata,created_at,updated_at,room_id)
          VALUES('gpt','GPT','commander','codex','idle','commander_gpt','{}',1,1,'r');
          INSERT INTO sessions(id,room_id,agent_id,title,status,created_at,updated_at) VALUES('gs','r','gpt','GPT','active',1,1);
          INSERT INTO rooms(id,name,provider,commander_id,commander_session_id,workspace_path,auto_managed,status,max_concurrency,created_at,updated_at)
          VALUES('r','GPT','codex','gpt','gs','.',0,'active',2,1,1);`);
        seat.run('other','r',0,'free');
      }
      expect(() => seat.run('duplicate','r',0,'free')).toThrow(/UNIQUE/);
      expect(() => seat.run('invalid','r',1,'active')).toThrow(/CHECK/);
      expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  }
});

it('rolls back the whole transaction when its second write violates a constraint', () => {
  const db = openDatabase(':memory:');
  try {
    const row = { id: 'g', goal: '目标', updatedAt: 1 };
    expect(() => db.orm.transaction(tx => {
      tx.insert(commanderGoals).values(row).run();
      tx.insert(commanderGoals).values(row).run();
    })).toThrow();
    expect(db.orm.select().from(commanderGoals).all()).toEqual([]);
  } finally { db.close(); }
});
