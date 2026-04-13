export type TaskStatus =
  | "CREATED"
  | "PLANNING"
  | "RUNNING"
  | "WAITING_FOR_INPUT"
  | "TAKEOVER"
  | "RESUMING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED";

export type ChatRole = "user" | "assistant" | "system";

export interface TaskMessage {
  id: string;
  at: string;
  role: ChatRole;
  text: string;
}

export interface PlanItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PendingInputRequest {
  id: string;
  prompt: string;
  field: string;
  sensitive?: boolean;
  requestedAt: string;
}

export interface UserInputResponse {
  requestId: string;
  text: string;
}

export interface TaskLog {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface Checkpoint {
  at: string;
  label: string;
  url: string;
  title: string;
  screenshotPath?: string;
}

export interface BrowserTabSummary {
  id: string;
  title: string;
  url: string;
}

export interface AgentMemory {
  currentObjective: string;
  currentPhase: string;
  completedMilestones: string[];
  importantContext: string[];
}

export interface ActionTrace {
  at: string;
  actionType: AgentAction["type"];
  urlBefore: string;
  urlAfter: string;
  pageTitle: string;
  note: string;
}

export interface TaskRecord {
  id: string;
  goal: string;
  startTabId?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  messages: TaskMessage[];
  plan: PlanItem[];
  logs: TaskLog[];
  checkpoints: Checkpoint[];
  memory: AgentMemory;
  actionHistory: ActionTrace[];
  currentInput?: PendingInputRequest;
  resumeNotes: string[];
  continuationMessage?: string;
  loopAlert?: string;
  latestUrl?: string;
  latestTitle?: string;
  error?: string;
}

export interface ObservedElement {
  id: string;
  tag: string;
  role: string;
  text: string;
  label: string;
  placeholder: string;
  type: string;
  href: string;
  value: string;
  disabled: boolean;
}

export interface PageObservation {
  url: string;
  title: string;
  textExcerpt: string;
  visibleElements: ObservedElement[];
}

export type AgentAction =
  | { type: "navigate"; url: string; reason?: string }
  | { type: "click"; targetId: string; reason?: string }
  | { type: "type"; targetId: string; text: string; secret?: boolean; reason?: string }
  | { type: "press"; key: string; reason?: string }
  | { type: "select"; targetId: string; value: string; reason?: string }
  | { type: "wait"; ms: number; reason?: string }
  | { type: "scroll"; direction: "up" | "down"; amount?: number; reason?: string }
  | { type: "request_input"; prompt: string; field: string; sensitive?: boolean; reason?: string }
  | { type: "finish"; summary: string }
  | { type: "fail"; error: string };

export interface AgentDecision {
  message: string;
  plan: string[];
  memory?: Partial<AgentMemory>;
  action: AgentAction;
}
