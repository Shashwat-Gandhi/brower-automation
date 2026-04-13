import { v4 as uuid } from "uuid";
import {
  ActionTrace,
  Checkpoint,
  PendingInputRequest,
  PlanItem,
  TaskLog,
  TaskMessage,
  TaskRecord,
  TaskStatus,
  UserInputResponse,
} from "./types.js";

export class TaskStore {
  private tasks = new Map<string, TaskRecord>();
  private inputResolvers = new Map<string, (response: UserInputResponse) => void>();
  private resumeResolvers = new Map<string, () => void>();

  create(goal: string, initialPlan: string[], startTabId?: string): TaskRecord {
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id: uuid(),
      goal,
      startTabId,
      status: "CREATED",
      createdAt: now,
      updatedAt: now,
      messages: [],
      plan: initialPlan.map((text, index) => ({
        id: `seed-${index + 1}`,
        text,
        status: index === 0 ? "in_progress" : "pending",
      })),
      logs: [],
      checkpoints: [],
      memory: {
        currentObjective: goal,
        currentPhase: "starting",
        completedMilestones: [],
        importantContext: [],
      },
      actionHistory: [],
      resumeNotes: [],
    };

    this.tasks.set(task.id, task);
    this.appendMessage(task.id, "user", goal);
    this.log(task.id, "info", `Task created with goal: ${goal}`);
    return task;
  }

  all(): TaskRecord[] {
    return Array.from(this.tasks.values());
  }

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  setStatus(taskId: string, status: TaskStatus): void {
    const task = this.mustGet(taskId);
    task.status = status;
    task.updatedAt = new Date().toISOString();
  }

  setPlan(taskId: string, entries: string[]): void {
    const task = this.mustGet(taskId);
    task.plan = entries.map((text, index) => ({
      id: `plan-${index + 1}`,
      text,
      status: this.resolvePlanStatus(index, entries.length),
    }));
    task.updatedAt = new Date().toISOString();
  }

  appendMessage(taskId: string, role: TaskMessage["role"], text: string): TaskMessage {
    const task = this.mustGet(taskId);
    const message: TaskMessage = {
      id: uuid(),
      at: new Date().toISOString(),
      role,
      text,
    };
    task.messages.push(message);
    task.updatedAt = new Date().toISOString();
    return message;
  }

  setMemory(taskId: string, partial: Partial<TaskRecord["memory"]>): void {
    const task = this.mustGet(taskId);
    task.memory = {
      currentObjective: partial.currentObjective ?? task.memory.currentObjective,
      currentPhase: partial.currentPhase ?? task.memory.currentPhase,
      completedMilestones: partial.completedMilestones ?? task.memory.completedMilestones,
      importantContext: partial.importantContext ?? task.memory.importantContext,
    };
    task.updatedAt = new Date().toISOString();
  }

  addActionTrace(taskId: string, trace: ActionTrace): void {
    const task = this.mustGet(taskId);
    task.actionHistory.push(trace);
    if (task.actionHistory.length > 40) {
      task.actionHistory = task.actionHistory.slice(-40);
    }
    task.updatedAt = new Date().toISOString();
  }

  setContinuationMessage(taskId: string, message: string | undefined): void {
    const task = this.mustGet(taskId);
    task.continuationMessage = message;
    task.updatedAt = new Date().toISOString();
  }

  setLoopAlert(taskId: string, message: string | undefined): void {
    const task = this.mustGet(taskId);
    task.loopAlert = message;
    task.updatedAt = new Date().toISOString();
  }

  requestInput(taskId: string, prompt: string, field: string, sensitive = false): PendingInputRequest {
    const task = this.mustGet(taskId);
    const request: PendingInputRequest = {
      id: uuid(),
      prompt,
      field,
      sensitive,
      requestedAt: new Date().toISOString(),
    };
    task.currentInput = request;
    task.status = "WAITING_FOR_INPUT";
    task.updatedAt = new Date().toISOString();
    this.appendMessage(taskId, "assistant", prompt);
    return request;
  }

  clearInput(taskId: string): void {
    const task = this.mustGet(taskId);
    delete task.currentInput;
    task.updatedAt = new Date().toISOString();
  }

  waitForInput(taskId: string): Promise<UserInputResponse> {
    return new Promise((resolve) => {
      this.inputResolvers.set(taskId, resolve);
    });
  }

  resolveInput(taskId: string, text: string): boolean {
    const task = this.mustGet(taskId);
    const request = task.currentInput;
    if (!request) {
      return false;
    }

    const resolver = this.inputResolvers.get(taskId);
    if (!resolver) {
      return false;
    }

    this.inputResolvers.delete(taskId);
    task.messages.push({
      id: uuid(),
      at: new Date().toISOString(),
      role: "user",
      text,
    });
    task.updatedAt = new Date().toISOString();
    resolver({ requestId: request.id, text });
    return true;
  }

  addResumeNote(taskId: string, note: string): void {
    const task = this.mustGet(taskId);
    task.resumeNotes.push(note);
    task.updatedAt = new Date().toISOString();
    if (note.trim()) {
      this.appendMessage(taskId, "user", `Takeover note: ${note.trim()}`);
    }
  }

  waitForResume(taskId: string): Promise<void> {
    return new Promise((resolve) => {
      this.resumeResolvers.set(taskId, resolve);
    });
  }

  resolveResume(taskId: string): boolean {
    const resolver = this.resumeResolvers.get(taskId);
    if (!resolver) {
      return false;
    }

    this.resumeResolvers.delete(taskId);
    resolver();
    return true;
  }

  addCheckpoint(taskId: string, checkpoint: Checkpoint): void {
    const task = this.mustGet(taskId);
    task.checkpoints.push(checkpoint);
    task.latestUrl = checkpoint.url;
    task.latestTitle = checkpoint.title;
    task.updatedAt = new Date().toISOString();
  }

  fail(taskId: string, error: string): void {
    const task = this.mustGet(taskId);
    task.status = "FAILED";
    task.error = error;
    task.updatedAt = new Date().toISOString();
  }

  log(taskId: string, level: TaskLog["level"], message: string): void {
    const task = this.mustGet(taskId);
    task.logs.push({
      at: new Date().toISOString(),
      level,
      message,
    });
    task.updatedAt = new Date().toISOString();
  }

  private resolvePlanStatus(index: number, length: number): PlanItem["status"] {
    if (length === 0) {
      return "pending";
    }
    if (index === 0) {
      return "in_progress";
    }
    return "pending";
  }

  private mustGet(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }
    return task;
  }
}
