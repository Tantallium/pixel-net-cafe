import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { COMMANDER_MCP_TOOLS } from '@pixel-net-cafe/protocol';
import type { Room } from '@pixel-net-cafe/shared';
import { expect, it } from 'vitest';
import { handleRpc } from '../src/mcp/stdioServer.js';
import { setup } from './helpers.js';
import { project } from './wave2-fixtures.js';

function startStdio(address: URL, roomEnv?: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const stdio = spawn(process.execPath,['--import','tsx',fileURLToPath(new URL('../src/mcp/stdioServer.ts',import.meta.url)), ...args],
    { env:{ ...process.env, PIXEL_NET_CAFE_ROOM_ID:roomEnv, PIXEL_NET_CAFE_PORT:address.port,PIXEL_NET_CAFE_TOKEN:'local-test', ...env }, windowsHide:true,
      stdio:['pipe','pipe','inherit'] });
  const stream = createInterface({ input:stdio.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method: string, params = {}) {
    const id = ++seq;
    stdio.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    const reply = JSON.parse((await stream.next()).value!);
    expect(reply.id).toBe(id);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  return { rpc, async close() {
    const closed = once(stdio, 'close');
    stdio.stdin.end();
    await closed;
  } };
}

it('resolves stdio via explicit port, then loopback URL and rejects remote or credentialed URLs', async () => {
  const s = await setup();
  const address = new URL(await s.app.listen({host:'127.0.0.1',port:0}));
  for (const [port,url,valid] of [[address.port,'https://example.invalid',true],
    [undefined,address.href,true],[undefined,'https://example.invalid',false],[undefined,'http://user@localhost',false]] as const) {
    const client = startStdio(address,undefined,[],{PIXEL_NET_CAFE_PORT:port,PIXEL_NET_CAFE_URL:url});
    try {
      if (valid) expect((await client.rpc('tools/list')).tools.length).toBeGreaterThan(0);
      else await expect(client.rpc('tools/list')).rejects.toThrow('仅允许本机');
    } finally { await client.close(); }
  }
});

it.each(['http','stdio'])('executes and rejects each commander tool through %s', async transport => {
  const s = await setup({ config:project(), token:'local-test' });
  const address = new URL(await s.app.listen({ host:'127.0.0.1', port:0 }));
  const { rpc, close } = startStdio(address);
  async function call(name: string, args: Record<string,unknown> = {}) {
    if (transport === 'http') {
      const r = await s.call('POST','/mcp/tools/'+name,args,{authorization:'Bearer local-test'});
      if (r.statusCode !== 200) throw new Error(r.body);
      return r.json();
    }
    const r = await rpc('tools/call',{name,arguments:args});
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  }
  try {
    expect(await rpc('initialize',{ protocolVersion:'2025-06-18' })).toMatchObject({protocolVersion:'2025-06-18',capabilities:{tools:{}}});
    const list = transport === 'http' ? await s.ok<any>('GET','/mcp/tools') : await rpc('tools/list');
    expect(list.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...COMMANDER_MCP_TOOLS].sort());
    for (const tool of list.tools) {
      expect(tool.inputSchema).toMatchObject({type:'object',additionalProperties:false});
      await expect(call(tool.name,{ unexpected:1 })).rejects.toThrow();
    }
    expect(await call('report_commander_goal',{goal:'Release'})).toMatchObject({currentGoal:'Release'});
    const task = await call('dispatch_task',{title:'build',description:'Run tests'});
    const agentId = task.workerId, taskId = task.id;
    await expect.poll(() => s.manager.store.get(taskId).status).toBe('running');
    expect(await call('list_agents')).toHaveLength(2);
    expect(await call('get_agent_status',{agentId})).toMatchObject({id:agentId,currentTaskId:taskId});
    expect(await call('steer_agent',{taskId,instruction:'test again'})).toMatchObject({status:'running'});
    expect(s.runner.steers).toContain('test again');
    expect(await call('get_agent_events',{agentId,types:['message']})).toMatchObject({items:[{payload:{action:'steer'}}]});
    const report = {currentGoal:'run',completed:[],inProgress:['test'],blockers:[],nextSteps:[]};
    s.runner.starts[0].progress(report);
    expect(await call('get_agent_progress',{agentId})).toMatchObject(report);
    expect(await call('get_agent_diff',{taskId})).toMatchObject({files:[]});
    for (const decision of ['approved','rejected']) {
      const a = await call('request_approval',{taskId,agentId,category:'delete_file',title:'delete',reasonCode:'delete_file',summary:'delete file',commandOrPath:'change.txt'});
      expect(a.status).toBe('pending');
      await expect(call('steer_agent',{taskId,instruction:'resume early'})).rejects.toThrow();
      expect(await s.ok('POST','/approvals/'+a.id+'/decision',{decision,idempotencyKey:'owner-choice'})).toMatchObject({status:decision});
    }
    expect(await call('interrupt_agent',{taskId})).toMatchObject({status:'cancelled'});
    expect(await call('wait_for_tasks',{taskIds:[taskId]})).toMatchObject({
      timedOut:false,results:[{taskId,status:'cancelled'}],pendingTaskIds:[],
    });
    expect(await call('get_agent_events',{agentId})).toEqual({items:[],hasMore:false,nextBeforeSeq:null});
    const next = await call('dispatch_task',{title:'follow up',description:'Second task',workerId:agentId});
    await expect.poll(() => s.manager.store.get(next.id).status).toBe('running');
    expect(s.manager.store.get(next.id)).toMatchObject({workerId:agentId,status:'running'});
    await call('steer_agent',{agentId,instruction:'follow up'});
    expect(await call('get_agent_events',{agentId,types:['message']})).toMatchObject({items:[{taskId:next.id}]});
    expect(await call('get_agent_events',{taskId,types:['message']})).toMatchObject({items:[{taskId}]});
    const commander = s.events.append({agentId:'commander-gemini',type:'message',payload:{text:'commander update'}});
    expect(await call('get_agent_events',{agentId:'commander-gemini',limit:1})).toMatchObject({items:[{id:commander.id}]});
    await expect(call('interrupt_agent',{taskId})).rejects.toThrow();
    expect((await s.call('POST','/mcp/tools/dispatch_task',{title:'new',description:'test'})).statusCode).toBe(401);
    await expect(call('unknown_tool')).rejects.toThrow();
  } finally {
    await close();
  }
}, 20000);

it.each(['environment', 'flag'])('selects the stdio room by %s and overrides it for one call', async mode => {
  const s = await setup({ token: 'local-test' });
  const room = await s.ok<Room>('POST', '/rooms', { name: 'MCP', provider: 'codex' });
  const other = await s.ok<Room>('POST', '/rooms', { name: 'one call', provider: 'gemini' });
  const address = new URL(await s.app.listen({ host: '127.0.0.1', port: 0 }));
  const cli = mode === 'flag' ? startStdio(address, 'room-gemini', ['--room-id', room.id]) : startStdio(address, room.id);
  const goal = async (goal: string, roomId?: string) => {
    const reply = await cli.rpc('tools/call', { name: 'report_commander_goal', arguments: { goal, roomId } });
    expect(reply.isError, reply.content[0].text).toBeUndefined();
  };
  try {
    const list = await cli.rpc('tools/list');
    for (const tool of list.tools) expect(tool.inputSchema.properties.roomId).toMatchObject({ type: 'string' });
    await goal('selected room');
    expect(s.rooms.scope(room.id).snapshot.goal().currentGoal).toBe('selected room');
    expect((await s.snapshot()).commander.goal.currentGoal).toBe('');
    await goal('one call override', other.id);
    expect(s.rooms.scope(other.id).snapshot.goal().currentGoal).toBe('one call override');
    await goal('still selected');
    expect(s.rooms.scope(room.id).snapshot.goal().currentGoal).toBe('still selected');
  } finally { await cli.close(); }
});

it('returns protocol errors and ignores notifications without calling the tool',async()=>{
  const bridge = async()=>{throw new Error('unexpected call');};
  expect(await handleRpc('?',bridge)).toMatchObject({error:{code:-32700}});
  expect(await handleRpc('{}',bridge)).toMatchObject({error:{code:-32600}});
  expect(await handleRpc('{"jsonrpc":"2.0","id":1,"method":"unknown"}',bridge)).toMatchObject({error:{code:-32601}});
  expect(await handleRpc('{"jsonrpc":"2.0","method":"notifications/initialized"}',bridge)).toBeUndefined();
});

it('can cancel a live stdio wait or disconnect while keeping the worker alive', async () => {
  const s = await setup({token:'local-test'});
  const address = new URL(await s.app.listen({host:'127.0.0.1',port:0}));
  const task = await s.create('stdio wait');
  const base = s.events.listeners.size;
  const proc = spawn(process.execPath,['--import','tsx',fileURLToPath(new URL('../src/mcp/stdioServer.ts',import.meta.url))],
    {env:{...process.env,PIXEL_NET_CAFE_ROOM_ID:'room-gemini',PIXEL_NET_CAFE_PORT:address.port,PIXEL_NET_CAFE_TOKEN:'local-test'},
      windowsHide:true,stdio:['pipe','pipe','inherit']});
  const stream = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const send = (msg:object) => proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  const wait = (id:number) => send({id,method:'tools/call',params:{name:'wait_for_tasks',arguments:{taskIds:[task.id]}}});
  const closed = once(proc,'close');
  try {
    wait(1);
    await expect.poll(() => s.events.listeners.size,{timeout:8000}).toBe(base+1);
    send({id:2,method:'ping'});
    expect(JSON.parse((await stream.next()).value!)).toMatchObject({id:2,result:{}});
    send({method:'notifications/cancelled',params:{requestId:1}});
    await expect.poll(() => s.events.listeners.size).toBe(base);
    wait(3);
    await expect.poll(() => s.events.listeners.size).toBe(base+1);
  } finally { proc.stdin.end(); await closed; }
  await expect.poll(() => s.events.listeners.size).toBe(base);
  expect(s.manager.store.get(task.id).status).toBe('running');
}, 20_000);

it('limits routine event and history reads while keeping original records available by explicit request', async () => {
  const s = await setup();
  const {tools} = s.rooms.scope();
  await tools.call('report_commander_goal',{goal:'first'});
  const summary = await tools.call('report_commander_goal',{goal:'current'});
  expect(summary).toMatchObject({history:[{id:expect.any(String),goal:'current'}],moreHistory:true});
  expect(JSON.stringify(summary)).not.toContain('first');
  expect(await tools.call('report_commander_goal',{goal:'current',detail:'full'})).toMatchObject({history:{length:2}});
  const {id:taskId} = await s.create('long output');
  const worker = s.runner.starts[0];
  const text = 'x'.repeat(4000);
  for (let i=0;i<26;i++) worker.event('message',{text,output:'audit-only'},{full:'audit-only'});
  const page = await tools.call('get_agent_events',{taskId,types:['message']}) as any;
  expect(page.items).toHaveLength(12);
  expect(page.hasMore).toBe(true);
  expect(page.items[0]).not.toHaveProperty('rawPayload');
  expect(page.items[0].payload.text).toHaveLength(320);
  expect(JSON.stringify(page)).not.toContain('audit-only');
  const full = await tools.call('get_agent_events',{taskId,types:['message'],beforeSeq:page.nextBeforeSeq,detail:'full'});
  expect(full).toMatchObject({items:[{payload:{text},rawPayload:{full:'audit-only'}}]});
  worker.progress({currentGoal:text,blockers:['1','2','3','4'],inProgress:[],completed:[],nextSteps:[]});
  expect(await tools.call('get_agent_progress',{taskId})).toMatchObject({blockers:['1','2','3']});
  expect(await tools.call('get_agent_progress',{taskId,detail:'full'})).toMatchObject({currentGoal:text,blockers:{length:4}});
});

it('drains long HTTP waits before server shutdown', async () => {
  const s = await setup();
  const task = await s.create('pending');
  const address = await s.app.listen({host:'127.0.0.1',port:0});
  const base = s.events.listeners.size;
  const pending = fetch(address+'/api/mcp/tools/wait_for_tasks',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({taskIds:[task.id]})});
  await expect.poll(() => s.events.listeners.size).toBe(base+1);
  await s.close();
  expect((await pending).status).toBe(409);
  expect(s.events.listeners.size).toBe(base);
});
