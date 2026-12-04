export type BackendId =
  | 'acp'
  | 'exec'
  | 'desktop-read'
  | 'desktop-extension'
  | 'desktop-cdp';

export type TaskSource = 'cli' | 'desktop';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export interface TaskSummary {
  id: string;
  title: string;
  source: TaskSource;
  backend: BackendId;
  status: TaskStatus;
  projectPath?: string;
  sessionId?: string;
  taskId?: string;
  startedAt: number;
  updatedAt: number;
  lastText?: string;
  error?: string;
  experimental?: boolean;
}

export interface PlanItem {
  id?: string;
  text: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export type ToolCallStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskEvent =
  | {
      type: 'message';
      ts: number;
      role: 'user' | 'assistant';
      text: string;
      /** 同一键的消息会覆盖显示，用于流式答复的增量更新 */
      replaceKey?: string;
      /** 桌面版 Trae 面板提供：消耗额度 */
      cost?: string;
      /** 桌面版 Trae 面板提供：任务进度，例如 9% */
      progress?: string;
      /** 桌面版 Trae 面板提供：建议指令 */
      suggestions?: string[];
    }
  | { type: 'thought'; ts: number; text: string }
  | {
      type: 'tool_call';
      ts: number;
      id: string;
      name: string;
      status: ToolCallStatus;
      input?: unknown;
      output?: string;
      diff?: string;
    }
  | { type: 'plan'; ts: number; items: PlanItem[] }
  | { type: 'status'; ts: number; status: TaskStatus }
  | {
      type: 'usage';
      ts: number;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    }
  | {
      type: 'permission';
      ts: number;
      requestId: string;
      kind: string;
      title: string;
      options?: PermissionOption[];
      schema?: unknown;
    }
  | { type: 'error'; ts: number; message: string };

export interface AdapterCapabilities {
  send: boolean;
  resume: boolean;
  cancel: boolean;
  approvals: boolean;
  readonly: boolean;
  experimental: boolean;
}

export interface AdapterInfo {
  id: BackendId;
  name: string;
  source: TaskSource;
  available: boolean;
  version?: string;
  reason?: string;
  capabilities: AdapterCapabilities;
}

export interface CreateTaskInput {
  projectPath: string;
  prompt: string;
  title?: string;
  backend?: BackendId;
}

export interface ApprovalDecision {
  approve?: boolean;
  optionId?: string;
  response?: unknown;
}

export interface TaskFilter {
  source?: TaskSource;
  status?: TaskStatus;
  backend?: BackendId;
}
