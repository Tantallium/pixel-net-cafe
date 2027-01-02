import { mkdirSync, mkdtempSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { TurnEvents } from '../src/adapters/codex/events.js';
import { cliMeters, matchMeter, threadDelta } from '../src/usage/cli.js';
import { summarizeUsage } from '../src/usage/index.js';
import { setup } from './helpers.js';
import { fixture } from './wave2-fixtures.js';

const count = (input_tokens:number,cached_input_tokens:number,output_tokens:number) =>
  ({input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens:0});
const first = count(1200,1000,20), next = count(1400,1100,40), total = count(2600,2100,60);
const expected = {status:'complete',requests:2,inputTokens:2600,cachedInputTokens:2100,
  uncachedInputTokens:500,outputTokens:60,reasoningOutputTokens:0,cacheHitRate:2100/2600};
const thread = 'meter-thread';
function local() {
  const root = resolve('test-results');
  mkdirSync(root,{recursive:true});
  const home = mkdtempSync(join(root,'meter-'));
  mkdirSync(join(home,'sessions'));
  const path = join(home,'sessions','rollout-meter.jsonl');
  const lines = [{type:'session_meta',payload:{id:thread}} as unknown];
  function add(turn_id:string,response_id:string,usage:unknown,turn_token_usage:unknown,thread_token_usage:unknown) {
    lines.push({type:'token_usage_record',timestamp:new Date().toISOString(),payload:{
      thread_id:thread,turn_id,response_id,usage,turn_token_usage,thread_token_usage,private:'never-export'}});
    writeFileSync(path,lines.map(l=>JSON.stringify(l)).join('\n')+'\n');
  }
  const source = {home,boundary:()=>({path,offset:statSync(path).size})};
  return {home,path,add,source};
}

it('retains the partial flag for real errors and for diagnostics during an active turn',()=>{
  const diagnostic = (message:string)=>({type:'error',source:'codex',payload:{message},rawPayload:{message}});
  const config = diagnostic('Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  example');
  const preview = diagnostic('Under-development features enabled: prefer_mxc. Under-development features are incomplete and may behave unpredictably.');
  const start = {type:'turn.started'}, done = {type:'turn.completed',usage:{...first,requests:1}};
  expect(summarizeUsage([config,preview,start,done]).status).toBe('complete');
  expect(summarizeUsage([start,config,done]).status).toBe('partial');
  expect(summarizeUsage([diagnostic('connection interrupted'),start,done]).status).toBe('partial');
  expect(summarizeUsage([config,preview,start,{type:'turn.failed'}]).status).toBe('unknown');
});

it.each(['live','historical'])('reconciles %s Codex resume receipts without counting a startup notice or the previous turn twice',async mode=>{
  const {source,add} = local();
  const s = await setup();
  let available = true;
  s.rooms.meter = {home:source.home,boundary:()=>available ? source.boundary() : undefined};
  const room = s.rooms.create({provider:'codex',name:'meter test'});
  const scope = s.rooms.scope(room.id);
  const job = await s.ok<{id:string}>('POST','/rooms/'+room.id+'/dispatch',{title:'meter test',description:'read',mode:'review'});
  const ctx = s.runner.starts[0];
  for (const [i,usage] of [first,next].entries()) {
    const t = new TurnEvents(ctx,mode === 'live' ? {meter:ctx.meter,resumed:i ? thread : null} : undefined);
    t.line(JSON.stringify({type:'thread.started',thread_id:thread}));
    t.line(JSON.stringify({type:'item.completed',item:{type:'error',message:'Under-development features enabled: prefer_mxc. Under-development features are incomplete and may behave unpredictably.'}}));
    t.line('{"type":"turn.started"}');
    add('t'+i,'resp'+i,usage,usage,i ? total : first);
    t.line(JSON.stringify({type:'turn.completed',usage:i ? total : first}));
    await t.finishReceipt();
    if (mode === 'live') expect(t.inputTokens).toBe(usage.input_tokens);
  }
  const waiting = scope.tools.call('wait_for_tasks',{taskIds:[job.id]});
  s.runner.controls.get(job.id)!.complete();
  await waiting;
  const suffix = '/usage?roomId='+room.id;
  const task = '/tasks/'+job.id+suffix, session = '/sessions/'+ctx.session.id+suffix;
  if (mode === 'live') available = false; // Persisted measurements survive missing files.
  const before = scope.events.latest();
  expect(await s.ok('GET',task)).toEqual(expected);
  expect(await s.ok('GET',session)).toEqual(expected);
  expect(scope.events.latest()).toBe(before);
  const receipts = scope.events.getTaskEvents(job.id).items.filter(e=>(e.payload as any).runtime==='turn.completed');
  expect(receipts).toHaveLength(2);
  expect(receipts[0].rawPayload).toMatchObject({usage:total});
  expect(JSON.stringify(receipts)).not.toContain('never-export');
  if (mode === 'historical') {
    available = false;
    expect(await s.ok('GET',task)).toEqual(expected); // A complete result survives loss of the rollout.
    scope.events.append({type:'status_change',taskId:job.id,sessionId:ctx.session.id,agentId:ctx.agent.id,payload:{runtime:'late'}});
    expect(await s.ok('GET',task)).toEqual({...expected,status:'partial',requests:null});
  }
});

it('uses sequence to detect a resumed thread when both starts share a timestamp',async()=>{
  const s = await setup();
  const task = await s.create('resume');
  const ctx = s.runner.starts[0];
  const start = {type:'thread.started',thread_id:thread};
  ctx.event('status_change',{runtime:start.type,externalSessionId:thread},start);
  ctx.event('status_change',{runtime:start.type,externalSessionId:thread},start);
  ctx.event('status_change',{runtime:'turn.completed'},{type:'turn.completed',usage:total});
  s.rooms.db.sqlite.prepare('update events set timestamp=1 where task_id=?').run(task.id);
  expect(await s.ok('GET','/tasks/'+task.id+'/usage')).toMatchObject({status:'unknown',inputTokens:null});
});

it.each(['behind','undiscovered'])('meters the first resumed turn while the watcher is %s',async mode=>{
  const {home,source,add,path} = local();
  add('old','1',first,first,first);
  const boundary = source.boundary();
  const s = await setup();
  await s.create('resume');
  const event = new TurnEvents(s.runner.starts[0],{resumed:thread,meter:{home,boundary:()=>mode==='behind'?boundary:undefined}});
  event.line(JSON.stringify({type:'thread.started',thread_id:thread}));
  event.line(JSON.stringify({type:'turn.started',turn_id:'current'}));
  add('current','2',next,next,total);
  if (mode==='undiscovered') writeFileSync(join(home,'sessions','rollout-'+thread+'.jsonl'),readFileSync(path));
  event.line(JSON.stringify({type:'turn.completed',usage:total}));
  await event.finishReceipt();
  expect(event.inputTokens).toBe(next.input_tokens);
});

it('rejects prior tasks and competing totals while allowing clock skew and delayed bridge delivery',async()=>{
  const {source,add} = local();
  add('a','r1',first,first,first);
  add('a','r2',next,total,total);
  const rows = await cliMeters(source,thread);
  const at = rows[0].at;
  expect(matchMeter(rows,total,at+1000,at+2000)?.usage.requests).toBe(2);
  expect(matchMeter(rows,total,at-3000,at-1000)?.usage.requests).toBe(2);
  expect(matchMeter(rows,total,at+600000,at+600001,undefined,{after:0})).toBeUndefined();
  const late = at+120000;
  for (const id of ['a',undefined]) {
    expect(matchMeter(rows,total,late,late+1,id,{after:0})?.usage.requests).toBe(2);
    expect(matchMeter(rows,total,late,late+1,id,{after:at})).toBeUndefined();
  }
  add('b','r3',next,next,count(4000,3200,100));
  const more = await cliMeters(source,thread);
  expect(matchMeter(more,total,late,late+1,undefined,{after:0})).toBeUndefined();
  expect(matchMeter(more,total,late,late+1,'a',{after:0})?.turnId).toBe('a');
});

it('counts verified distinct responses within one turn and rejects partial, ambiguous or mismatched evidence',async()=>{
  const {source,add} = local();
  add('A','1',first,first,first);
  add('A','2',next,total,total);
  add('A','2',next,total,total);
  const rows = await cliMeters(source,thread);
  expect(matchMeter(rows,total,0,Date.now())).toMatchObject({turnId:'A',usage:{...total,requests:2}});
  expect(matchMeter(rows,total,0,1)).toBeUndefined();
  expect(matchMeter(rows,total,0,Date.now(),'B')).toBeUndefined();
  expect(matchMeter(rows,next,0,Date.now())).toBeUndefined();
  expect(await cliMeters(source,'another-thread')).toEqual([]);
  expect(await cliMeters(source,thread,{...source.boundary(),fileKey:'changed'})).toEqual([]);
  const beforeB = source.boundary();
  add('B','3',next,total,total);
  expect(await cliMeters(source,thread,beforeB)).toHaveLength(1);
  const ambiguous = await cliMeters(source,thread);
  expect(matchMeter(ambiguous,total,0,Date.now())).toBeUndefined();
  expect(matchMeter(ambiguous,total,0,Date.now(),'B')?.usage.requests).toBeUndefined();
  add('C','4',next,next,count(4000,3200,100));
  const perTurn = await cliMeters(source,thread);
  expect(matchMeter(perTurn,next,0,Date.now(),'C')?.usage).toEqual({...next,requests:1});
  expect(matchMeter(perTurn,count(4000,3200,100),0,Date.now(),'C')?.usage).toEqual({...next,requests:1});
  expect(threadDelta(total,first)).toEqual(next);
  for (const snapshot of [undefined,total,count(30000,26000,100)]) expect(threadDelta(total,snapshot)).toEqual({});
});

it.each([
  ['full evidence',2,2],
  ['reconnected with turn ID',2,2],
  ['reconnected without turn ID',2,2],
  ['missing prefix beyond replay budget',9,null],
  ['different turn',2,null],
] as const)('reconciles run-codex with %s using its persisted task boundary',async (mode,size,requests)=>{
  const {source,add,path} = local();
  const s = await setup();
  s.rooms.meter = {home:source.home,boundary:()=>undefined};
  s.rooms.watchBoundary = () => {
    const st = statSync(path,{bigint:true});
    return {...source.boundary(),fileKey:[st.dev,st.ino,st.birthtimeNs].join('/')};
  };
  const room = s.rooms.create({provider:'codex',name:'bridge'});
  const suffix = '?roomId='+room.id;
  const job = await s.ok<{taskId:string;sessionId:string}>('POST','/external-runs/start'+suffix,
    {title:'long external task',source:'run-codex',externalSessionId:thread,mode:'review'});
  add('a','resp1',first,first,first);
  add('a','resp2',next,total,total);
  const lines = readFileSync(path,'utf8').trimEnd().split('\n');
  if (mode.startsWith('reconnected')) {
    for (const i of [1,2]) lines[i] = JSON.stringify({...JSON.parse(lines[i]),timestamp:new Date(Date.now()-120000).toISOString()});
  }
  lines.splice(2,0,JSON.stringify({type:'response_item',payload:{text:'x'.repeat(size*1024*1024)}}));
  writeFileSync(path,lines.join('\n')+'\n');
  const run = '/external-runs/'+job.taskId;
  await s.ok('POST',run+'/events'+suffix,{events:[
    {type:'status_change',payload:{runtime:'turn.started',...(mode==='reconnected with turn ID' && {turnId:'a'})}},
    {type:'status_change',payload:{runtime:'turn.completed',usage:total,
      ...(mode==='different turn' && {turnId:'b'})}},
  ]});
  await s.ok('POST',run+'/finish'+suffix,{status:'completed'});
  const before = s.rooms.scope(room.id).events.latest();
  const want = {...expected,requests,status:requests ? 'complete' : 'partial'};
  expect(await s.ok('GET','/tasks/'+job.taskId+'/usage'+suffix)).toEqual(want);
  expect(await s.ok('GET','/sessions/'+job.sessionId+'/usage'+suffix)).toEqual(want);
  expect(s.rooms.scope(room.id).events.latest()).toBe(before);
});

it.each([2000,2500])('applies a %i input budget to measured increments in the supervised worker', async workerInputTokenBudget=>{
  const {home} = local();
  writeFileSync(join(home,'second.txt'),'meter-second');
  writeFileSync(join(home,'final.txt'),'meter-final');
  const s = await setup({production:true,config:{defaultWorkspace:home,codexHome:home,codexEntry:fixture,
    windowsDesktop:null,workerInputTokenBudget}});
  const job = await s.create('budget cumulative',{mode:'review'});
  const outcome = await new Promise<string>(resolve=>{
    s.events.listeners.add(e=>{
      const status = (e.payload as any)?.task?.status;
      if (e.taskId===job.id && ['waiting','completed','failed'].includes(status)) resolve(status);
    });
  });
  if (workerInputTokenBudget === 2000) {
    expect(outcome).toBe('waiting');
    const [approval] = (await s.snapshot()).pendingApprovals;
    expect(approval.summary).toContain('2048');
    const waiting = s.rooms.scope().tools.call('wait_for_tasks',{taskIds:[job.id]});
    await s.ok('POST','/approvals/'+approval.id+'/decision',{decision:'approved',idempotencyKey:'resume'});
    await waiting;
  } else expect(outcome).toBe('completed');
  expect(await s.ok('GET','/tasks/'+job.id+'/usage')).toMatchObject({status:'partial',requests:null,
    inputTokens:3072,cachedInputTokens:3000,uncachedInputTokens:72,outputTokens:60});
},20000);
