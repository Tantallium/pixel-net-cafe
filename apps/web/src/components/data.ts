import { ApprovalSchema } from '@pixel-net-cafe/protocol';
import type { AgentEvent, AgentStatus, Task, TaskStatus } from '@pixel-net-cafe/shared';
import { useEntityStore, useEventStore } from '../stores/domain';
import type { Target } from '../stores/ui';

export const taskStatus: Record<TaskStatus, string> = {
  queued: '排队中', starting: '启动中', running: '运行中', waiting: '等待审批', completed: '已完成', failed: '失败', cancelled: '已取消',
};
export const taskLabel = (task: Task) => task.resultUnconfirmed ? '结果待确认' : taskStatus[task.status];
export const agentStatus: Record<AgentStatus, string> = {
  idle: '待命', starting: '启动中', running: '运行中', waiting: '待审批', error: '出错', offline: '离线',
};
export const types: Record<AgentEvent['type'], string> = {
  message: '活动消息', tool_start: '开始使用工具', tool_end: '工具执行结束', file_change: '更新文件',
  plan_update: '更新计划', progress: '汇报进度', model_change: '模型变更', status_change: '状态变更',
  approval: '审批', error: '执行出错', seat_change: '工位变更', queue_change: '队列变更',
};
export const approvalStatus = { pending: '待审批', approved: '已批准', rejected: '已拒绝', expired: '已过期' };
const approvalSummary = ApprovalSchema.pick({ status: true, title: true });

export function summarize(event: AgentEvent) {
  const payload = event.payload;
  if (payload !== null && typeof payload === 'object') {
    const { text, currentGoal, path, command, name, message, instruction, changes } = payload as Record<string, unknown>;
    if (event.type === 'approval') {
      const approval = approvalSummary.safeParse('approval' in payload ? payload.approval : payload);
      if (approval.success) {
        const { status, title } = approval.data;
        return (status === 'pending' ? '发起审批' : approvalStatus[status]) + ' · ' + title;
      }
    }
    if (typeof text === 'string') return text;
    if (event.type === 'message' && typeof instruction === 'string') return instruction;
    if (event.type === 'error' && typeof message === 'string') return message;
    if (event.type === 'tool_start' || event.type === 'tool_end') {
      if (typeof command === 'string') return command;
      if (typeof name === 'string') return name;
    }
    if (event.type === 'progress' && typeof currentGoal === 'string') return currentGoal;
    if (event.type === 'file_change' && typeof path === 'string') return path;
    if (event.type === 'file_change' && Array.isArray(changes)) {
      const paths = changes.flatMap((change: { path?: unknown }) => typeof change?.path === 'string' ? [change.path] : []);
      if (paths.length) return paths.join('、');
    }
  }
  return types[event.type];
}

export const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', timeStyle: 'medium' });
export const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
export const sessionStatuses = { active: '活动中', paused: '已暂停', completed: '已完成', archived: '已归档', failed: '失败' };
export const elapsed = (ms: number) => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟' : minutes > 0 ? minutes + ' 分钟' : '不足 1 分钟';
};
const emptyEvents: readonly AgentEvent[] = [];
export function useDetails(target: Target) {
  const seat = useEntityStore((s) => typeof target === 'number' ? s.seats.find((r) => r.slotIndex === target) : undefined);
  const agent = useEntityStore((s) => target === 'commander' ? s.commander?.agent : s.agents.find((a) => a.id === seat?.agentId));
  const task = useEntityStore((s) => s.tasks.find((t) => t.id === (seat?.taskId ?? agent?.currentTaskId)));
  const report = useEntityStore((s) => task && s.progressByTaskId[task.id]);
  const events = useEventStore((s) => task ? s.byTask[task.id] ?? emptyEvents : emptyEvents);
  const pending = useEntityStore((s) => s.pendingApprovals.some((a) => a.taskId === task?.id));
  return { seat, agent, task, report, events, pending };
}
