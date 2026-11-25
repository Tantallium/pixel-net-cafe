import { randomUUID } from 'node:crypto';
import { agents, and, approvals, eq, inArray, tasks, type CafeDatabase } from '@pixel-net-cafe/database';
import { ApprovalDecisionRequestSchema, CreateApprovalRequestSchema } from '@pixel-net-cafe/protocol';
import type { Approval } from '@pixel-net-cafe/shared';
import type { z } from 'zod';
import { required, ApiError } from '../errors.js';
import { EventEngine } from '../events/index.js';
import { PolicyGuard, filePath } from '../security/policy.js';
import { resolve, relative, isAbsolute } from 'node:path';
import { TaskStore } from '../tasks/store.js';

export class ApprovalService {
  private waiters = new Map<string, Set<(result: Approval) => void>>();
  constructor(private db: CafeDatabase, private events: EventEngine, private store: TaskStore) {}
  list(pending = false) {
    return this.db.orm.select().from(approvals).where(and(
      inArray(approvals.taskId, this.db.orm.select({ id: tasks.id }).from(tasks).where(eq(tasks.roomId, this.store.roomId))),
      pending ? eq(approvals.status, 'pending') : undefined)).all();
  }
  private emit(approval: Approval) {
    this.events.append({ type: 'approval', taskId: approval.taskId, agentId: approval.agentId,
      sessionId: approval.sessionId!, payload: { approval, task: this.store.get(approval.taskId),
        agent: this.db.orm.select().from(agents).where(eq(agents.id, approval.agentId)).get() } });
  }
  create(input: z.infer<typeof CreateApprovalRequestSchema>) {
    return this.events.atomic(() => {
      const task = this.store.get(input.taskId);
      if (task.externalSource) throw new ApiError(409, 'CONFLICT', '外部任务由原启动器管理审批');
      if (!['running','starting','waiting'].includes(task.status) || task.workerId !== input.agentId ||
          (input.sessionId != null && task.sessionId !== input.sessionId))
        throw new ApiError(409, 'CONFLICT', '审批必须关联正在执行此任务的 Worker 和会话');
      new PolicyGuard().decision(input.category);
      if (['delete_file','modify_main_branch'].includes(input.category)) {
        const options = this.store.options(task.id);
        const cwd = task.worktreePath ? resolve(task.worktreePath, options.subdirectory ?? '.') : options.workspacePath;
        filePath(cwd, isAbsolute(input.commandOrPath) ? relative(cwd, input.commandOrPath) : input.commandOrPath);
      }
      const approval = this.db.orm.insert(approvals).values({ ...input, id: randomUUID(), sessionId: task.sessionId,
        status: 'pending', createdAt: Date.now() }).returning().get();
      this.db.orm.update(tasks).set({ status: 'waiting' }).where(eq(tasks.id, task.id)).run();
      this.db.orm.update(agents).set({ status: 'waiting', updatedAt: Date.now() }).where(eq(agents.id, input.agentId)).run();
      this.emit(approval);
      return approval;
    });
  }
  async request(input: z.infer<typeof CreateApprovalRequestSchema>): Promise<Approval> {
    const approval = this.create(CreateApprovalRequestSchema.parse(input));
    return this.wait(approval.id);
  }
  private wait(id: string): Promise<Approval> {
    const listeners = this.waiters.get(id) ?? new Set();
    this.waiters.set(id, listeners);
    return new Promise(resolve => listeners.add(resolve));
  }
  async waitForTask(id: string) {
    let pending = this.pending(id);
    while (pending.length) {
      const results = await Promise.all(pending.map(a => this.wait(a.id)));
      if (results.some(a => a.status !== 'approved')) throw new ApiError(403, 'FORBIDDEN', '任务操作未获批准');
      pending = this.pending(id);
    }
  }
  decide(id: string, input: z.infer<typeof ApprovalDecisionRequestSchema>) {
    if (!input.idempotencyKey.trim()) throw new ApiError(400, 'VALIDATION_ERROR', '审批幂等键不能为空白');
    const result = this.events.atomic(() => {
      const old = required(this.db.orm.select().from(approvals).where(eq(approvals.id, id)).get(), '审批');
      this.store.get(old.taskId);
      if (old.status !== 'pending') {
        if (old.idempotencyKey === input.idempotencyKey) return old;
        throw new ApiError(409, 'APPROVAL_ALREADY_DECIDED', '审批已有最终结果');
      }
      const approval = this.db.orm.update(approvals).set({ status: input.decision, decidedBy: input.decidedBy,
        idempotencyKey: input.idempotencyKey, decidedAt: Date.now(), decisionNote: input.note ?? null })
        .where(eq(approvals.id, id)).returning().get();
      if (!this.pending(approval.taskId).length) {
        this.db.orm.update(tasks).set({ status: 'running' }).where(eq(tasks.id, approval.taskId)).run();
        this.db.orm.update(agents).set({ status: 'running', updatedAt: Date.now() }).where(eq(agents.id, approval.agentId)).run();
      }
      this.emit(approval);
      return approval;
    });
    this.events.afterCommit(() => this.notify(result));
    return result;
  }
  private pending(taskId: string) {
    return this.db.orm.select().from(approvals).where(and(eq(approvals.taskId, taskId), eq(approvals.status, 'pending'))).all();
  }
  expire(taskId: string) {
    for (const old of this.pending(taskId)) {
      const row = this.db.orm.update(approvals).set({ status: 'expired', decidedAt: Date.now() })
        .where(eq(approvals.id, old.id)).returning().get();
      this.emit(row);
      this.events.afterCommit(() => this.notify(row));
    }
  }
  private notify(row: Approval) {
    for (const notify of this.waiters.get(row.id) ?? []) notify(row);
    this.waiters.delete(row.id);
  }
}
