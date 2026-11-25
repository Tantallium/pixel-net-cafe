import { randomUUID } from 'node:crypto';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const { instruction } = JSON.parse(prompt);
if (instruction === 'held') await new Promise(resolve => setTimeout(resolve, 250));
if (instruction === 'exit') process.exitCode = 7;
else if (instruction === 'missing') console.log(JSON.stringify({ stats:{} }));
else {
  const resume = process.argv.indexOf('--resume');
  const session_id = resume === -1 ? randomUUID() : process.argv[resume + 1];
  const response = instruction === 'dispatch' ? JSON.stringify({tool:'dispatch_task',arguments:{title:'from commander',description:'test'}})
    : instruction === 'sensitive goal' ? JSON.stringify({tool:'report_commander_goal',arguments:{goal:'Bearer synthetic-gemini-marker'}}) : 'summary';
  const model = instruction === 'verified' ? { actual_model: 'fixture-reported-model', actual_reasoning_effort: 'high' }
    : { stats: { models: { 'previous-model': { tokens: { candidates: 40 } } } } };
  console.log(JSON.stringify({ session_id, response, ...model }));
}
