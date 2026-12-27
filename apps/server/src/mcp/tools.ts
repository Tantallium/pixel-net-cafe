import { z } from 'zod';
import { eq, progressReports } from '@pixel-net-cafe/database';
import type { PaginatedEventsResponse } from '@pixel-net-cafe/shared';
import { COMMANDER_MCP_TOOLS, type CommanderMcpToolName, AgentEventTypeSchema, ApprovalCategorySchema, CreateTaskRequestSchema, CreateApprovalRequestSchema,
  UpdateCommanderGoalRequestSchema, SteerTaskRequestSchema, InterruptTaskRequestSchema, WaitForTasksRequestSchema } from '@pixel-net-cafe/protocol';
import type { TaskManager } from '../tasks/index.js';
import { waitForTasks } from '../tasks/results.js';
import type { AgentManager } from '../agents/index.js';
import type { ApprovalService } from '../approvals/index.js';
import type { SnapshotService } from '../routes/snapshot.js';
import type { EventEngine } from '../events/index.js';
import type { DiffService } from '../diff/index.js';
import { ApiError } from '../errors.js';

const string = { type: 'string' }, integer = { type: 'integer' }, optionalId = { type: ['string','null'] };
const id = z.string().min(1);
const target = { agentId: id.optional(), taskId: id.optional() };
const detail = z.enum(['summary','full']).default('summary');
const verbosity = {type:'string',enum:detail.removeDefault().options,default:'summary'};
const short = (text:string) => text.length <= 320 ? text : text.slice(0,319) + '…';

function briefEvents(page: PaginatedEventsResponse) {
  const fields = ['action','runtime','status','role','name','text','message','path','currentGoal','taskId'];
  return { ...page, items:page.items.map(({rawPayload,payload,...event}) => {
    const data = payload as Record<string,unknown> | null;
    const brief:Record<string,string> = {};
    for (const field of fields) {
      const value = data?.[field];
      if (typeof value === 'string') brief[field] = short(value);
    }
    const task = data?.task as {status?:string;resultUnconfirmed?:boolean} | undefined;
    if (task?.status) brief.status = task.resultUnconfirmed ? 'unconfirmed' : task.status;
    return {...event, payload:brief};
  }) };
}
const toolNameSchema = z.enum(COMMANDER_MCP_TOOLS);
function tool(access: 'read' | 'write', description: string, properties: Record<string,unknown>, required: string[]) {
  const selectTarget = 'agentId' in properties && 'taskId' in properties
    && !required.includes('agentId') && !required.includes('taskId');
  return { access, description, inputSchema: { type: 'object', additionalProperties: false, properties, required,
    ...(selectTarget ? { anyOf: [{ required: ['agentId'] },{ required: ['taskId'] }] } : {}) } };
}
const registry = {
  list_agents: tool('read','列出全部代理',{},[]),
  get_agent_status: tool('read','按需读取一次状态。等待任务请用 wait_for_tasks，勿轮询',{ agentId: string },['agentId']),
  get_agent_events: tool('read','按需读取任务活动摘要，核对原文可指定 detail=full 和小页',{ agentId: string, taskId: string, beforeSeq: integer, limit: integer, detail:verbosity, types: { type: 'array', items: { enum: AgentEventTypeSchema.options } } },[]),
  get_agent_progress: tool('read','按需读取最后一次进度摘要。勿循环调用',{ agentId: string, taskId: string, detail:verbosity },[]),
  wait_for_tasks: tool('read','派单后一次等待多项任务。默认等全部结束，any 等任一结束。超时只返回待确认编号，不重新派单',{
    taskIds:{ type:'array', items:{type:'string',minLength:1,maxLength:200}, minItems:1, maxItems:32, uniqueItems:true },
    mode:{ type:'string', enum:['all','any'], default:'all' },
    timeoutMs:{ type:'integer', minimum:30000, maximum:240000, default:180000 },
  },['taskIds']),
  dispatch_task: tool('write','只派发一次，保存返回的 id。网络重试沿用同一 idempotencyKey。完成后自动通知店长，需等待时合并调用 wait_for_tasks',{
    idempotencyKey:{type:'string',minLength:1,maxLength:128}, title: string, description: string, priority: integer, parentTaskId: optionalId,
    workerId: optionalId, sessionId: optionalId, workspacePath: optionalId, requestedModel: optionalId, requestedReasoningEffort: optionalId,
    mode: { enum: ['review','change'] } },['title','description']),
  steer_agent: tool('write','追加任务指令',{ agentId: string, taskId: string, instruction: string },['instruction']),
  interrupt_agent: tool('write','中断或取消任务',{ agentId: string, taskId: string, reason: string },[]),
  get_agent_diff: tool('read','读取任务摘要或单文件补丁',{ agentId: string, taskId: string, path: string },[]),
  report_commander_goal: tool('write','更新店长目标，默认只返回当前目标',{ goal: string, completedSubtasks: integer, totalSubtasks: integer, detail:verbosity },['goal']),
  request_approval: tool('write','向老板提交审批单',{ taskId: string, agentId: string, sessionId: optionalId,
    category: { enum: ApprovalCategorySchema.options }, title: string, reasonCode: string, summary: string,
    commandOrPath: string, diffPreview: optionalId },['taskId','agentId','category','title','reasonCode','summary','commandOrPath']),
} satisfies Record<CommanderMcpToolName, ReturnType<typeof tool>>;
export const definitions = COMMANDER_MCP_TOOLS.map(name => {
  const { description, inputSchema } = registry[name];
  return { name, description, inputSchema };
});
export class CommanderTools {
  private readonly closing = new AbortController();
  close() { this.closing.abort(new ApiError(409,'CONFLICT','房间或服务正在关闭，任务结果待确认')); }
  constructor(private tasks: TaskManager, private agents: AgentManager, private events: EventEngine,
    private approvals: ApprovalService, private snapshot: SnapshotService, private diff: DiffService) {}
  private taskFor(p: { taskId?: string; agentId?: string }) {
    if (!p.taskId && !p.agentId) throw new ApiError(400, 'VALIDATION_ERROR', '需要 taskId 或 agentId');
    const agent = p.agentId ? this.agents.get(p.agentId) : null;
    const taskId = p.taskId ?? agent?.currentTaskId;
    if (!taskId) throw new ApiError(404, 'NOT_FOUND', '代理没有在用任务');
    const task = this.tasks.store.get(taskId);
    if (agent && agent.id !== task.workerId) throw new ApiError(409,'CONFLICT','任务与 Worker 不匹配');
    return task;
  }
  async call(rawName: string, input: unknown, signal?: AbortSignal) {
    const parsed = toolNameSchema.safeParse(rawName);
    if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', '未知 MCP 工具');
    const name = parsed.data;
    if (registry[name].access === 'read')
      return this.invoke(name, input, signal);
    try {
      const result = await this.invoke(name,input);
      const taskId = result && typeof result === 'object'
        ? ('taskId' in result ? result.taskId : 'commanderId' in result ? result.id : null) : null;
      this.events.append({ taskId: typeof taskId === 'string' ? taskId : null, type: 'tool_end',
        payload: { name, actor: 'commander', outcome: 'success' } });
      return result;
    } catch (error) {
      this.events.append({ type: 'error', payload: { name, actor: 'commander', outcome: 'rejected',
        code: error instanceof ApiError ? error.code : 'TOOL_ERROR' } });
      throw error;
    }
  }
  private async invoke(name: CommanderMcpToolName, input: unknown, signal?: AbortSignal) {
    switch (name) {
      case 'wait_for_tasks':
        return waitForTasks(this.tasks.store, this.events, WaitForTasksRequestSchema.parse(input),
          signal ? AbortSignal.any([this.closing.signal,signal]) : this.closing.signal);
      case 'list_agents':
        z.object({}).strict().parse(input);
        return this.agents.list();
      case 'get_agent_status': return this.agents.get(z.object({ agentId: id }).strict().parse(input).agentId);
      case 'get_agent_events': {
        const { taskId, agentId, detail:level, ...page } = z.object({ ...target, detail, limit: z.number().int().min(1).max(500).optional(),
          beforeSeq: z.number().int().nonnegative().optional(), types: z.array(AgentEventTypeSchema).optional() }).strict().parse(input);
        const present = (result:PaginatedEventsResponse) => level === 'full' ? result : briefEvents(result);
        page.limit = level === 'full' ? page.limit ?? 1 : Math.min(page.limit ?? 12,20);
        if (!taskId && agentId) {
          const agent = this.agents.get(agentId);
          if (agent.currentTaskId) return present(this.events.getTaskEvents(agent.currentTaskId, page));
          if (agent.role === 'commander') return present(this.events.getAgentEvents(agent.id, page));
          return { items: [], hasMore: false, nextBeforeSeq: null };
        }
        return present(this.events.getTaskEvents(this.taskFor({taskId,agentId}).id, page));
      }
      case 'get_agent_progress': {
        const request = z.object({...target,detail}).strict().parse(input);
        const task = this.taskFor(request);
        const report = this.tasks.store.db.orm.select().from(progressReports).where(eq(progressReports.taskId, task.id)).get();
        if (!report) return { taskId:task.id, status:'unavailable' };
        if (request.detail === 'full') return report;
        const brief = (items:string[]) => items.slice(0,3).map(short);
        return { ...report, currentGoal:short(report.currentGoal), completed:brief(report.completed),
          inProgress:brief(report.inProgress), blockers:brief(report.blockers), nextSteps:brief(report.nextSteps) };
      }
      case 'get_agent_diff': {
        const p = z.object({ ...target, path: id.optional() }).strict().parse(input);
        const taskId = this.taskFor(p).id;
        return p.path ? this.diff.file(taskId,p.path) : this.diff.summary(taskId);
      }
      case 'steer_agent': {
        const p = SteerTaskRequestSchema.extend(target).strict().parse(input);
        return this.tasks.steer(this.taskFor(p).id, p.instruction);
      }
      case 'interrupt_agent': {
        const p = InterruptTaskRequestSchema.extend(target).strict().parse(input);
        return this.tasks.interrupt(this.taskFor(p).id,p.reason);
      }
      case 'dispatch_task': return this.tasks.create(CreateTaskRequestSchema.strict().parse(input));
      case 'report_commander_goal': {
        const {detail:level,...goal} = UpdateCommanderGoalRequestSchema.extend({detail}).strict().parse(input);
        const {history,...current} = this.snapshot.setGoal(goal);
        // Clients use history[0].id as the stable handle for this goal.
        return level === 'full' ? {...current,history} : {...current,history:history.slice(0,1),moreHistory:history.length>1};
      }
      case 'request_approval': return this.approvals.create(CreateApprovalRequestSchema.strict().parse(input));
      default: return name satisfies never;
    }
  }
}
