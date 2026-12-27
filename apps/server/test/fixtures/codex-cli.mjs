import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const argv = process.argv.slice(2);
const resume = argv.includes('resume');
const id = resume ? argv.at(-2) : randomUUID();
const emit = data => process.stdout.write(JSON.stringify(data) + '\n');
emit({ type: 'thread.started', thread_id: id });
emit({ type: 'turn.started', requested_model: 'never-confirm-request' });
function message(text) { emit({ type: 'item.completed', item: { type: 'agent_message', text } }); }
const budget = input.startsWith('budget');
const cumulative = input.startsWith('budget cumulative') ? 1 : input.startsWith('后端执行结果\nmeter-second') ? 2 :
  input.startsWith('后端执行结果\nmeter-final') ? 3 : 0;
if (cumulative) {
  message(cumulative === 3 ? 'done' : JSON.stringify({pncAction:{op:'read',path:cumulative === 1 ? 'second.txt' : 'final.txt'}}));
} else if (budget || input.startsWith('repeat') || input.startsWith('后端执行结果\nrepeat-marker')) {
  message(JSON.stringify({pncAction:{op:'read',path:budget?'change.txt':'repeat.txt'}}));
} else if (resume) {
  message('resumed ' + input);
} else if (input.startsWith('exit') || input.startsWith('incomplete')) {
  if (input.startsWith('exit')) {
    emit({ type: 'error', message: 'fixture error' });
    emit({ type: 'turn.failed', error: { message: 'failed fixture' } });
    process.exitCode = 7;
  }
  process.exit(process.exitCode ?? 0);
} else if (input.startsWith('hang')) {
  const descendant = spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{ stdio: 'ignore', windowsHide: true });
  writeFileSync('children.json', JSON.stringify([process.pid,descendant.pid]));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else if (input.startsWith('propose')) {
  message(JSON.stringify({ pncAction: { op: 'delete', path: 'remove.txt' } }));
} else if (input.startsWith('write')) {
  message(JSON.stringify({ pncAction: { op: 'write', path: 'from-agent.txt', text: 'real effect\n' } }));
} else {
  if (input.startsWith('verified')) {
    for (const model of ['first-model','routed-model'])
      emit({ type: 'model.changed', actual_model: model, actual_reasoning_effort: 'medium' });
  }
  for (const type of ['item.started','item.completed']) emit({ type, item: { type: 'command_execution', command: 'fixture' } });
  emit({ type: 'item.completed', item: { type: 'file_change', changes: [{path:'test.txt'}] } });
  emit({ type: 'item.updated', item: { type: 'todo_list', items: ['check'] } });
  emit({ type: 'progress', report: { currentGoal:'check', completed:[], inProgress:[], blockers:[], nextSteps:[] } });
  message('hello');
  await new Promise(resolve => setTimeout(resolve, 200));
}
emit({ type: 'turn.completed', ...(budget && {usage:{input_tokens:1024,cached_input_tokens:1000}}),
  ...(cumulative && {usage:{input_tokens:1024*cumulative,cached_input_tokens:1000*cumulative,
    output_tokens:20*cumulative,reasoning_output_tokens:0}}) });
