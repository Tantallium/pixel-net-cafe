import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, toNamespacedPath } from 'node:path';
import { randomUUID } from 'node:crypto';
let input = '';
for await (const part of process.stdin) input += part;
const { instruction } = JSON.parse(input);
const args = process.argv.slice(2);
if (!args.includes('exec') || !args.includes('--json') || !args.includes('shell_tool')) process.exit(2);
const resumed = args.includes('resume');
const id = resumed ? args.at(-2) : instruction === 'claim existing' ? 'already-owned' : randomUUID();
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
const early = ['rollout before stdout','header before receipt','stdout before prompt','namespaced cwd'].includes(instruction);
if (!early) emit({ type: 'thread.started', thread_id: id });
if (['long line', 'stdout budget', 'event budget', 'wait for cancellation'].includes(instruction)) {
  if (instruction === 'long line') process.stdout.write('界'.repeat(175_000));
  if (instruction === 'stdout budget') {
    const line = JSON.stringify({ type: 'fixture', padding: 'x'.repeat(256 * 1024) }) + '\n';
    process.stdout.write(line.repeat(16));
  }
  if (instruction === 'event budget') {
    const line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'bounded' } }) + '\n';
    process.stdout.write(line.repeat(1024));
  }
  // Keep the pipe open so only the supervisor can finish the request promptly.
  await new Promise(resolve => setTimeout(resolve, 30_000));
}
emit({ type: 'model.confirmed', actual_model: 'fixture-confirmed', actual_reasoning_effort: 'high' });
if (instruction === 'confirmed then exit') process.exitCode = 7;
const legacyReply = ['reply alpha','reply beta'].includes(instruction);
const text = instruction === 'fenced invalid tool' ? '  ```json\n{"tool":"wait_for_tasks","arguments":{}}\n```  '
    : instruction === 'inspect prompt' ? input : legacyReply ? instruction : instruction === 'set goal' ? JSON.stringify({ tool: 'report_commander_goal', arguments: { goal: 'GPT 房间目标' } })
  : instruction === 'sensitive goal' ? JSON.stringify({ tool: 'report_commander_goal', arguments: { goal: 'Bearer synthetic-codex-marker' } })
  : JSON.stringify({ resumed, id, model: args[args.indexOf('-m') + 1], cwd: process.cwd(), home: process.env.CODEX_HOME,
    hasUnlistedCredential: 'FIXTURE_PARTNER_CREDENTIAL' in process.env });
if (instruction === 'watch receipt' || early || instruction === 'large receipt' || legacyReply) {
  const day = new Date();
  const dir = join(process.env.CODEX_HOME, 'sessions', String(day.getFullYear()), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0'));
  mkdirSync(dir, {recursive:true});
  const path = join(dir, 'rollout-' + id + '.jsonl');
  const add = (type,payload) => appendFileSync(path, JSON.stringify({type,payload,timestamp:new Date().toISOString()}) + '\n');
  if (!existsSync(path)) add('session_meta',{id,source:'cli',cwd:instruction === 'namespaced cwd' ? toNamespacedPath(process.cwd()) : process.cwd()});
  if (instruction === 'large receipt') add('response_item',{type:'message',role:'assistant',content:'outside the cold window'});
  const gate = async (release = 'release') => {
    if (release === 'release') appendFileSync(join(process.env.CODEX_HOME,'ready'),id);
    const until = Date.now() + 10000;
    while (!existsSync(join(process.env.CODEX_HOME,release))) {
      if (Date.now() >= until) throw new Error('fixture gate timed out');
      await new Promise(r => setTimeout(r,10));
    }
  };
  if (instruction === 'stdout before prompt' || instruction === 'namespaced cwd') {
    await gate();
    emit({ type:'thread.started',thread_id:id });
    await gate('acknowledged');
  }
  add('event_msg',{type:'task_started'});
  if (instruction === 'header before receipt') await gate();
  add('response_item',{type:'message',role:'user',content:[{text:legacyReply ? instruction : input}]});
  if (instruction === 'large receipt' || instruction === 'reply alpha') for (let i=0;i<160;i++) add('event_msg',{type:'token_count',padding:'x'.repeat(8192)});
  if (instruction === 'rollout before stdout') await gate();
  if (early && instruction !== 'stdout before prompt' && instruction !== 'namespaced cwd') emit({ type:'thread.started',thread_id:id });
  add('response_item',{type:'message',role:'assistant',content:[{text}]});
  add('event_msg',{type:'task_complete',last_agent_message:text});
}
emit({ type: 'item.completed', item: { type: 'agent_message', ...(legacyReply ? {} : {id:'item-1'}), text } });
emit({ type: 'turn.completed' });
