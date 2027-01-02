import type { Agent, AgentEvent, Approval, ProgressReport, Session, Task, WorkerBudgets } from '@pixel-net-cafe/shared';
import type { MeterSource } from '../../usage/cli.js';
import type { DispatchOptions } from '@pixel-net-cafe/database';

export interface WorkerContext {
  meter?: MeterSource;
  budgets(): WorkerBudgets;
  task: Task;
  agent: Agent;
  session: Session;
  options: DispatchOptions;
  event(type: Extract<AgentEvent['type'], 'message' | 'tool_start' | 'tool_end' | 'file_change' | 'plan_update' | 'error' | 'status_change'>,
    payload: unknown, rawPayload?: unknown, id?: string): void;
  progress(report: Omit<ProgressReport, 'taskId' | 'agentId' | 'updatedAt'>, raw?: unknown): void;
  verifiedModel(actualModel: string | null, actualReasoningEffort?: string | null, raw?: unknown): void;
  externalSession(id: string): void;
  modelPending(): void;
  ready(): Promise<void>;
  approval(input: Pick<Approval, 'category' | 'title' | 'reasonCode' | 'summary' | 'commandOrPath'> &
    { diffPreview?: string }): Promise<Approval>;
}
export interface WorkerHandle {
  done: Promise<void>;
  steer(instruction: string): void | Promise<void>;
  /** Resolve after execution has stopped. */
  interrupt(reason?: string): void | Promise<void>;
}
export interface WorkerRunner {
  checkAvailable?(): void;
  start(context: WorkerContext): WorkerHandle;
}
