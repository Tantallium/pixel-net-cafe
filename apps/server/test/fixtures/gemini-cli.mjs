import { randomUUID } from 'node:crypto';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const { instruction, workers } = JSON.parse(prompt);
if (instruction === 'held') await new Promise(resolve => setTimeout(resolve, 250));
if (instruction === 'exit') process.exitCode = 7;
else if (instruction === 'missing') console.log(JSON.stringify({ stats:{} }));
else {
  const resume = process.argv.indexOf('--resume');
  const session_id = resume === -1 ? randomUUID() : process.argv[resume + 1];
  const response = instruction === 'fenced invalid tool' ? '  ```json\n{"tool":"wait_for_tasks","arguments":{}}\n```  '
    : instruction === 'inspect prompt' ? prompt
    : instruction.startsWith('fixture status ') ? JSON.stringify({tool:'get_agent_progress',
        arguments:{taskId:workers[Number(instruction.at(-1))].currentTaskId},fixtureBytes:Buffer.byteLength(prompt)})
    : instruction === 'fixture wait all' ? JSON.stringify({tool:'wait_for_tasks',
        arguments:{taskIds:workers.map(worker=>worker.currentTaskId)},fixtureBytes:Buffer.byteLength(prompt)})
    : instruction === 'dispatch' ? JSON.stringify({tool:'dispatch_task',arguments:{title:'from commander',description:'test'}})
    : instruction === 'sensitive goal' ? JSON.stringify({tool:'report_commander_goal',arguments:{goal:'Bearer synthetic-gemini-marker'}}) : 'summary';
  const model = instruction === 'verified' ? { actual_model: 'fixture-reported-model', actual_reasoning_effort: 'high' }
    : instruction === 'usage' ? { stats:{models:{fixture:{api:{totalRequests:2},tokens:{prompt:100,cached:75,candidates:10,thoughts:5}}}} }
    : { stats: { models: { 'previous-model': { tokens: { candidates: 40 } } } } };
  console.log(JSON.stringify({ session_id, response, ...model }));
}
