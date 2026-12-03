import type {
  AdapterInfo,
  ApprovalDecision,
  CreateTaskInput,
  TaskEvent,
  TaskFilter,
  TaskSummary,
} from '../types.js';

export interface AgentAdapter {
  readonly id: string;
  init(): Promise<void>;
  info(): Promise<AdapterInfo>;
  listTasks(filter?: TaskFilter): Promise<TaskSummary[]>;
  createTask(input: CreateTaskInput): Promise<TaskSummary>;
  resume?(input: {
    sessionId: string;
    projectPath: string;
    title?: string;
  }): Promise<TaskSummary>;
  send(taskId: string, text: string): Promise<void>;
  cancel(taskId: string): Promise<void>;
  approve(
    taskId: string,
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<void>;
  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void;
  dispose(): Promise<void>;
}
