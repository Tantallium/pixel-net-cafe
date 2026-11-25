import { z } from 'zod';
import { eq, progressReports } from '@pixel-net-cafe/database';
import { COMMANDER_MCP_TOOLS, type CommanderMcpToolName, AgentEventTypeSchema, ApprovalCategorySchema, CreateTaskRequestSchema, CreateApprovalRequestSchema,
  UpdateCommanderGoalRequestSchema, SteerTaskRequestSchema, InterruptTaskRequestSchema } from '@pixel-net-cafe/protocol';
import type { TaskManager } from '../tasks/index.js';
import type { AgentManager } from '../agents/index.js';
import type { ApprovalService } from '../approvals/index.js';
import type { SnapshotService } from '../routes/snapshot.js';
import type { EventEngine } from '../events/index.js';
import type { DiffService } from '../diff/index.js';
import { ApiError } from '../errors.js';

const string = { type: 'string' }, integer = { type: 'integer' }, optionalId = { type: ['string','null'] };
const id = z.string().min(1);
const target = { agentId: id.optional(), taskId: id.optional() };
const toolNameSchema = z.enum(COMMANDER_MCP_TOOLS);
function tool(access: 'read' | 'write', description: string, properties: Record<string,unknown>, required: string[]) {
  const selectTarget = 'agentId' in properties && 'taskId' in properties
    && !required.includes('agentId') && !required.includes('taskId');
  return { access, description, inputSchema: { type: 'object', additionalProperties: false, properties, required,
    ...(selectTarget ? { anyOf: [{ required: ['agentId'] },{ required: ['taskId'] }] } : {}) } };
}
const registry = {
  list_agents: tool('read','列出全部代理',{},[]),
  get_agent_status: tool('read','读取代理当前状态',{ agentId: string },['agentId']),
  get_agent_events: tool('read','分页读取任务活动',{ agentId: string, taskId: string, beforeSeq: integer, limit: integer, types: { type: 'array', items: { enum: AgentEventTypeSchema.options } } },[]),
  get_agent_progress: tool('read','读取该任务最后一次进度上报',{ agentId: string, taskId: string },[]),
  dispatch_task: tool('write','创建并调度 Worker 任务',{ title: string, description: string, priority: integer, parentTaskId: optionalId,
    workerId: optionalId, sessionId: optionalId, workspacePath: optionalId, requestedModel: optionalId, requestedReasoningEffort: optionalId,
    mode: { enum: ['review','change'] } },['title','description']),
  steer_agent: tool('write','追加任务指令',{ agentId: string, taskId: string, instruction: string },['instruction']),
  interrupt_agent: tool('write','中断或取消任务',{ agentId: string, taskId: string, reason: string },[]),
  get_agent_diff: tool('read','读取任务摘要或单文件补丁',{ agentId: string, taskId: string, path: string },[]),
  report_commander_goal: tool('write','更新店长目标',{ goal: string, completedSubtasks: integer, totalSubtasks: integer },['goal']),
  request_approval: tool('write','向老板提交审批单',{ taskId: string, agentId: string, sessionId: optionalId,
    category: { enum: ApprovalCategorySchema.options }, title: string, reasonCode: string, summary: string,
    commandOrPath: string, diffPreview: optionalId },['taskId','agentId','category','title','reasonCode','summary','commandOrPath']),
} satisfies Record<CommanderMcpToolName, ReturnType<typeof tool>>;
export const definitions = COMMANDER_MCP_TOOLS.map(name => {
  const { description, inputSchema } = registry[name];
  return { name, description, inputSchema };
});
export class CommanderTools {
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
  async call(rawName: string, input: unknown) {
    const parsed = toolNameSchema.safeParse(rawName);
    if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', '未知 MCP 工具');
    const name = parsed.data;
    if (registry[name].access === 'read')
      return this.invoke(name, input);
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
  private async invoke(name: CommanderMcpToolName, input: unknown) {
    switch (name) {
      case 'list_agents':
        z.object({}).strict().parse(input);
        return this.agents.list();
      case 'get_agent_status': return this.agents.get(z.object({ agentId: id }).strict().parse(input).agentId);
      case 'get_agent_events': {
        const { taskId, agentId, ...page } = z.object({ ...target, limit: z.number().int().min(1).max(500).optional(),
          beforeSeq: z.number().int().nonnegative().optional(), types: z.array(AgentEventTypeSchema).optional() }).strict().parse(input);
        if (!taskId && agentId) {
          const agent = this.agents.get(agentId);
          if (agent.currentTaskId) return this.events.getTaskEvents(agent.currentTaskId, page);
          if (agent.role === 'commander') return this.events.getAgentEvents(agent.id, page);
          return { items: [], hasMore: false, nextBeforeSeq: null };
        }
        return this.events.getTaskEvents(this.taskFor({taskId,agentId}).id, page);
      }
      case 'get_agent_progress': {
        const task = this.taskFor(z.object(target).strict().parse(input));
        return this.tasks.store.db.orm.select().from(progressReports).where(eq(progressReports.taskId, task.id)).get() ?? { taskId: task.id, status: 'unavailable' };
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
      case 'report_commander_goal': return this.snapshot.setGoal(UpdateCommanderGoalRequestSchema.strict().parse(input));
      case 'request_approval': return this.approvals.create(CreateApprovalRequestSchema.strict().parse(input));
      default: return name satisfies never;
    }
  }
}
