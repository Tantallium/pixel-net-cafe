import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { AgentEvent, Room } from '@pixel-net-cafe/shared';
import { commanderPrompt } from '../src/adapters/commanderPrompt.js';
import { GeminiCliCommander } from '../src/adapters/gemini/cli.js';
import { CodexCliCommander } from '../src/adapters/codex/commander.js';
import { definitions } from '../src/mcp/tools.js';
import { unavailable } from '../src/errors.js';
import { setup, TestWorkerRunner } from './helpers.js';

it('allows the dispatch preflight and rejects duplicate or invalid headers before creating a task',async()=>{
  const s = await setup();
  const preflight = await s.call('OPTIONS','/tasks',undefined,{origin:'http://localhost:5173',
    'access-control-request-method':'POST','access-control-request-headers':'Idempotency-Key'});
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers['access-control-allow-headers']).toContain('Idempotency-Key');
  for (const key of [['a','b'],'a, b','  ','x'.repeat(129)]) {
    const res = await s.app.inject({method:'POST',url:'/api/tasks',headers:{host:s.host,'idempotency-key':key},
      payload:{title:'title',description:'job'}});
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  }
  expect(s.manager.store.list()).toEqual([]);
});

it('keeps an unavailable audit task and permits a fresh dispatch with the same key',async()=>{
  const worker = Object.assign(new TestWorkerRunner(),{ checkAvailable:vi.fn().mockImplementationOnce(()=>{ throw unavailable('fixture'); }) });
  const s = await setup({worker});
  const body = {title:'retry',description:'work',idempotencyKey:'recover'};
  const failure = await s.call('POST','/tasks',body);
  expect(failure.statusCode).toBe(503);
  const id = failure.json().details.taskId;
  expect(s.manager.store.options(id).dispatchKey).toBeUndefined();
  s.rooms.db.sqlite.prepare("update tasks set request=json_set(request,'$.dispatchKey','recover') where id=?").run(id);
  const job = await s.create('retry',body);
  expect(job.id).not.toBe(id);
  expect((await s.create('retry',body)).id).toBe(job.id);
  expect(worker.starts).toHaveLength(1);
});

const isResult = (e: AgentEvent) => e.type === 'message' && (e.payload as any)?.role === 'worker_result';
const report = { currentGoal:'review', completed:[], inProgress:['test'], blockers:[], nextSteps:[] };

it('keeps the latest structured evidence without relaying raw tool output, paths beyond the cap, or user prompts', async () => {
  const s = await setup();
  const { tools } = s.rooms.scope();
  const job = await s.create('evidence');
  const worker = s.runner.starts[0];
  worker.event('status_change',{runtime:'turn.started'},{turn_id:'turn-evidence'});
  worker.event('file_change',{changes:['a','b','c','d','omitted'].map(path => ({path,patch:'large-diff'}))});
  worker.event('tool_end',{name:'test',projectTest:'passed',result:'raw-output'});
  worker.progress({...report,blockers:['blocked'],nextSteps:['review']});
  worker.event('message',{role:'user',text:'owner-secret'});
  s.runner.controls.get(job.id)!.complete();
  const result = await tools.call('wait_for_tasks',{taskIds:[job.id]});
  expect(result).toMatchObject({results:[{turnId:'turn-evidence',recentFiles:['a','b','c','d'],
    projectTest:'passed',reportedBlocker:'blocked',reportedNextStep:'review'}]});
  expect(JSON.stringify(result)).not.toMatch(/large-diff|raw-output|omitted|owner-secret/);
});

it('keeps both commander adapters asleep for a simulated 11m26 even after a wait expires', async () => {
  const s = await setup();
  const job = await s.create('quiet');
  const gemini = vi.spyOn(GeminiCliCommander.prototype,'command');
  const codex = vi.spyOn(CodexCliCommander.prototype,'command');
  vi.useFakeTimers();
  try {
    const taskIds = [job.id];
    const response = s.rooms.scope().tools.call('wait_for_tasks',{taskIds});
    await vi.advanceTimersByTimeAsync(686_000);
    expect(await response).toEqual({timedOut:true,pendingTaskIds:taskIds,results:[]});
    expect(gemini).not.toHaveBeenCalled();
    expect(codex).not.toHaveBeenCalled();
    expect(s.runner.starts).toHaveLength(1);
    expect(s.events.getEventsAfter(0).filter(isResult)).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    gemini.mockRestore();
    codex.mockRestore();
  }
});

it('shares a dispatch receipt across retries, never re-dispatches on timeout, and keeps approvals separate', async () => {
  const s = await setup();
  const { tools } = s.rooms.scope();
  const input = {idempotencyKey:'coordinator-task-1',title:'verify',description:'confirm results'};
  const job = await s.ok<{id:string;workerId:string}>('POST','/mcp/tools/dispatch_task',input);
  const {idempotencyKey,...body} = input;
  expect((await s.call('POST','/commander/dispatch',body,{'idempotency-key':idempotencyKey})).json()).toMatchObject({id:job.id});
  expect((await s.call('POST','/tasks',input,{'idempotency-key':'mismatch'})).statusCode).toBe(400);
  expect(await s.ok('POST','/tasks',input)).toMatchObject({id:job.id});
  expect((await s.call('POST','/tasks',{...input,title:'different'})).statusCode).toBe(409);
  const waiting = tools.call('wait_for_tasks',{taskIds:[job.id]});
  const approval = await s.ok<{id:string}>('POST','/approvals',{taskId:job.id,agentId:job.workerId,
    category:'other',title:'Verify',commandOrPath:'review',summary:'evidence',reasonCode:'fixture'});
  expect(s.manager.store.get(job.id).status).toBe('waiting');
  expect(s.events.getEventsAfter(0).filter(isResult)).toHaveLength(0);
  await s.ok('POST','/approvals/'+approval.id+'/decision',{decision:'approved',idempotencyKey:'decision'});
  expect(s.manager.store.get(job.id).status).toBe('running');
  s.runner.controls.get(job.id)!.complete();
  expect(await waiting).toMatchObject({results:[{taskId:job.id,status:'completed'}]});
  expect(await s.ok('POST','/tasks',input)).toMatchObject({id:job.id,status:'completed'});
  expect(s.runner.starts).toHaveLength(1);
  expect(s.events.getEventsAfter(0).filter(isResult)).toHaveLength(1);
});

it('persists delivery boundaries, including a result received during the command, across a restart', async () => {
  const dbPath = join(mkdtempSync(join('test-results','inbox-')),'cafe.db');
  const s = await setup({dbPath});
  const scope = s.rooms.scope();
  const launch = async (title:string) => {
    const job = await s.create(title);
    s.runner.controls.get(job.id)!.complete();
    await new Promise(resolve => setImmediate(resolve));
    return job.id;
  };
  const first = await launch('first');
  const input = commanderPrompt(s.events,scope.store,scope.snapshot,'inspect');
  expect(JSON.parse(input.prompt).workerResults).toMatchObject([{taskId:first}]);
  const [receipt] = scope.events.getEventsAfter(0).filter(isResult);
  expect(JSON.parse(input.prompt).workerResults[0].sequence).toBe(receipt.sequence);
  expect(await scope.tools.call('wait_for_tasks',{taskIds:[first]})).toMatchObject({results:JSON.parse(input.prompt).workerResults});
  const second = await launch('second');
  input.acknowledge();
  await s.close();
  const recovered = await setup({dbPath});
  const next = recovered.rooms.scope();
  const prompt = commanderPrompt(next.events,next.store,next.snapshot,'inspect');
  expect(JSON.parse(prompt.prompt).workerResults).toMatchObject([{taskId:second}]);
  expect(recovered.runner.starts).toHaveLength(0);
});

it('bounds prompt size with long history and many completed tasks while preserving the full audit log', async () => {
  const s = await setup();
  const { events,store,snapshot } = s.rooms.scope();
  for (let i=0; i<100; i++) snapshot.setGoal({goal:'长目标'.repeat(120)+i},false);
  const before = JSON.stringify({instruction:'inspect',workers:[],goal:snapshot.goal(),tools:definitions,
    format:'回复文字，或返回单一 JSON 对象 {"tool":工具名,"arguments":参数} 交给后端执行。'});
  const after = commanderPrompt(events,store,snapshot,'inspect').prompt;
  expect(Buffer.byteLength(after)).toBeLessThan(Buffer.byteLength(before)/5);
  for (let i=0; i<12; i++) {
    const task = await s.create('review '+i);
    s.runner.starts[i].event('message',{text:'已验证'.repeat(2000)});
    s.runner.controls.get(task.id)!.complete();
    await new Promise(resolve => setImmediate(resolve));
  }
  const batch = commanderPrompt(events,store,snapshot,'inspect');
  expect(JSON.parse(batch.prompt)).toMatchObject({moreWorkerResults:true,workerResults:{length:8}});
  expect(Buffer.byteLength(batch.prompt)).toBeLessThan(24_000);
  expect(snapshot.goal().history).toHaveLength(100);
  batch.acknowledge();
  const remaining = JSON.parse(commanderPrompt(events,store,snapshot,'inspect').prompt);
  expect(remaining.workerResults).toHaveLength(4);
  console.info('Prompt UTF-8 bytes, same tool catalog:',Buffer.byteLength(before),Buffer.byteLength(after),Buffer.byteLength(batch.prompt));
});

it('delivers a single batch for four workers without waking the commander or rereading progress', async () => {
  const s = await setup();
  const scope = s.rooms.scope();
  const tasks = await Promise.all([1,2,3,4].map(i => s.create('job ' + i)));
  const taskIds = tasks.map(t => t.id);
  const before = s.events.latest();
  const listeners = s.events.listeners.size;
  const command = vi.spyOn(scope, 'command');
  const settled = vi.fn();
  const wait = scope.tools.call('wait_for_tasks', { taskIds }).then(settled);
  expect(s.events.listeners.size).toBe(listeners + 1);
  const get = vi.spyOn(scope.store, 'get');
  for (let i=0; i<38; i++) s.runner.starts[i % 4].progress(report);
  expect(get).not.toHaveBeenCalled();
  expect(s.events.getEventsAfter(before).filter(isResult)).toHaveLength(0);
  for (const t of tasks.slice(0,3)) s.runner.controls.get(t.id)!.complete();
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).not.toHaveBeenCalled();
  s.runner.controls.get(tasks[3].id)!.fail(new Error('bad Bearer synthetic-value'));
  await wait;
  expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    timedOut:false, pendingTaskIds:[], results:taskIds.map((taskId,i) =>
      expect.objectContaining({taskId,status:i === 3 ? 'failed' : 'completed'})),
  }));
  expect(command).not.toHaveBeenCalled();
  expect(s.events.listeners.size).toBe(listeners);
  const notices = s.events.getEventsAfter(before).filter(isResult);
  expect(notices).toHaveLength(4);
  expect(notices.every(e => e.agentId === s.events.room.commanderId && e.taskId === null && e.source === 'backend')).toBe(true);
  expect(JSON.stringify([notices,settled.mock.calls])).not.toContain('synthetic-value');
});

it('compares explicit per-worker inquiries with one event-driven batch using the same offline CLI',async () => {
  const s = await setup({config:{geminiEntry:fileURLToPath(new URL('./fixtures/gemini-cli.mjs',import.meta.url))}});
  const jobs = await Promise.all([0,1,2,3].map(i => s.create('worker '+i)));
  const run = (instruction:string) => s.ok<{response:string;result:unknown}>('POST','/commander/command',{instruction});
  const command = vi.spyOn(GeminiCliCommander.prototype,'command');
  try {
    let inquiryBytes = 0;
    for (let i=0;i<jobs.length;i++) {
      const reply = await run('fixture status '+i);
      expect(reply.result).toMatchObject({status:'unavailable'});
      inquiryBytes += JSON.parse(reply.response).fixtureBytes;
    }
    expect(command).toHaveBeenCalledTimes(4);
    command.mockClear();
    const tools = s.rooms.scope().tools;
    const invoke = tools.call.bind(tools);
    const calls = vi.spyOn(tools,'call').mockImplementation((...args) => {
      const result = invoke(...args);
      if (args[0] === 'wait_for_tasks') {
        for (let i=0;i<38;i++) s.runner.starts[i%4].progress(report);
        for (const job of jobs) s.runner.controls.get(job.id)!.complete();
      }
      return result;
    });
    const batch = await run('fixture wait all');
    expect(batch.result).toMatchObject({timedOut:false,pendingTaskIds:[],results:{length:4}});
    expect(command).toHaveBeenCalledTimes(1);
    expect(calls).toHaveBeenCalledTimes(1);
    const batchBytes = JSON.parse(batch.response).fixtureBytes;
    expect(batchBytes).toBeLessThan(inquiryBytes/3);
    console.info('Offline CLI calls / UTF-8 bytes, explicit inquiries vs batch:',4,inquiryBytes,1,batchBytes);
  } finally { command.mockRestore(); }
},30000);

it('handles late subscribers, duplicate finish, cancellation, room isolation and an uncommitted event', async () => {
  const s = await setup();
  const { tools } = s.rooms.scope();
  const first = await s.create('cancel');
  const { taskId } = await s.ok<{taskId:string}>('POST','/external-runs/start',{title:'external'});
  const other = await s.ok<Room>('POST','/rooms',{name:'another',provider:'codex'});
  await expect(s.rooms.scope(other.id).tools.call('wait_for_tasks',{taskIds:[taskId]})).rejects.toMatchObject({status:404});
  const request = { taskIds:[first.id, taskId], mode:'any' };
  const waiting = tools.call('wait_for_tasks',request);
  expect(() => s.events.atomic(() => {
    s.manager.finishExternal(taskId,{status:'failed'});
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(s.events.getEventsAfter(0).filter(isResult)).toHaveLength(0);
  await s.manager.interrupt(first.id, 'stopped');
  expect(await waiting).toMatchObject({timedOut:false,results:[{taskId:first.id,status:'cancelled'}],pendingTaskIds:[taskId]});
  for (const status of ['completed','failed'] as const)
    s.manager.finishExternal(taskId,{status,summary:'Result Bearer private-value ' + 'x'.repeat(2000)});
  const late = await tools.call('wait_for_tasks',{taskIds:[taskId]});
  expect(late).toMatchObject({timedOut:false,results:[{taskId,status:'completed',summary:expect.stringContaining('Result')}]});
  const notifications = s.events.getEventsAfter(0).filter(isResult);
  expect(notifications).toHaveLength(2);
  expect(JSON.stringify([notifications,late])).not.toContain('private-value');
  expect(JSON.stringify(late).length).toBeLessThan(1000);
});

it('cleans up on timeout and caller cancellation without changing the task', async () => {
  const s = await setup();
  const { tools } = s.rooms.scope();
  const task = await s.create('in progress');
  const initial = s.events.listeners.size;
  vi.useFakeTimers();
  try {
    const args = {taskIds:[task.id],timeoutMs:30_000};
    const pending = tools.call('wait_for_tasks', args);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toEqual({timedOut:true,pendingTaskIds:[task.id],results:[]});
    expect(s.events.listeners.size).toBe(initial);
    const cancel = new AbortController();
    const aborted = tools.call('wait_for_tasks', args, cancel.signal);
    cancel.abort();
    await expect(aborted).rejects.toThrow();
    expect(s.events.listeners.size).toBe(initial);
    expect(s.manager.store.get(task.id).status).toBe('running');
    for (const input of [{taskIds:[]}, {taskIds:[task.id,task.id]}, {...args,timeoutMs:1000}, {...args,mode:'unknown'}])
      await expect(tools.call('wait_for_tasks',input)).rejects.toThrow();
  } finally { vi.useRealTimers(); }
});

it('uses the newest verified worker state when a provisional receipt is corrected before another worker finishes',async () => {
  const s = await setup();
  const {tools,events} = s.rooms.scope();
  const first = await s.create('disconnected');
  const other = await s.create('still active');
  const waiting = tools.call('wait_for_tasks',{taskIds:[first.id,other.id]});
  events.append({type:'status_change',taskId:first.id,payload:{task:{...first,status:'cancelled',resultUnconfirmed:true}}});
  s.runner.controls.get(first.id)!.complete();
  s.runner.controls.get(other.id)!.complete();
  expect(await waiting).toMatchObject({results:[{taskId:first.id,status:'completed'},{taskId:other.id,status:'completed'}]});
});

it.each(['gemini','codex'] as const)('uses a stable %s prompt and delivers compact receipts on the next successful command only', async provider => {
  const s = await setup({config:{
    geminiEntry:fileURLToPath(new URL('./fixtures/gemini-cli.mjs',import.meta.url)),
    codexEntry:fileURLToPath(new URL('./fixtures/codex-commander.mjs',import.meta.url)),
    windowsDesktop:null,
  }});
  const room = await s.ok<Room>('POST','/rooms',{provider,name:'receipt room'});
  const scope = s.rooms.scope(room.id);
  const url = '/rooms/' + room.id + '/command';
  const inspect = async () => JSON.parse((await s.ok<{response:string}>('POST',url,{instruction:'inspect prompt'})).response);
  scope.snapshot.setGoal({goal:'old unused goal'.repeat(20)});
  scope.snapshot.setGoal({goal:'current'});
  const previous = await inspect();
  const task = await s.ok<{id:string}>('POST','/rooms/'+room.id+'/dispatch',{title:'one job',description:'do not echo worker instructions'});
  s.runner.starts[0].event('message',{text:'worker answer'});
  s.runner.controls.get(task.id)!.complete();
  await new Promise(resolve => setImmediate(resolve));
  expect(scope.events.getEventsAfter(0).filter(isResult)).toHaveLength(1);
  expect((await s.call('POST',url,{instruction:provider==='gemini'?'exit':'confirmed then exit'})).statusCode).toBe(503);
  const delivered = await inspect();
  expect(delivered.workerResults).toMatchObject([{taskId:task.id,title:'one job',status:'completed'}]);
  expect(delivered.goal.currentGoal).toBe('current');
  expect(JSON.stringify(delivered)).not.toMatch(/old unused goal|do not echo worker instructions/);
  expect(delivered.workers).toEqual([]);
  expect(delivered.tools).toEqual(previous.tools);
  expect(Object.keys(delivered)[0]).toBe('tools');
  expect((await inspect()).workerResults).toEqual([]);
  const another = await s.ok<{id:string}>('POST','/rooms/'+room.id+'/dispatch',{title:'second',description:'test'});
  s.runner.controls.get(another.id)!.complete();
  await scope.tools.call('wait_for_tasks',{taskIds:[another.id]});
  const invalid = await s.call('POST',url,{instruction:'fenced invalid tool'});
  expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
  expect((await inspect()).workerResults).toEqual([]);
}, 30_000);
