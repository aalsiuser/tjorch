/** Where a task is in its life. `waiting` always has exactly one active Wait explaining why. */
export type TaskState = "queued" | "running" | "waiting" | "done";

/**
 * Where a task sits on the board. The human moves cards; the engine moves them only when an agent
 * finishes (In progress → Review) and when a QA child finishes (Testing → Done). Only `in_progress`
 * tasks are run by the dispatcher.
 */
export type TaskStage = "backlog" | "in_progress" | "review" | "testing" | "done";
export const TASK_STAGES: readonly TaskStage[] = ["backlog", "in_progress", "review", "testing", "done"];

/** Why a task is waiting and what wakes it. */
export type WaitKind = "decision" | "time" | "task" | "children" | "human";

/** How the agent process of a turn ended. Independent of what the agent decided. */
export type TurnExit = "ok" | "failed" | "stopped" | "interrupted";

/** The explicit next action an agent chooses to end its turn. */
export type Disposition =
  | { kind: "next"; handover: string }
  | { kind: "ask"; question: string; options?: string[] }
  | { kind: "wait"; reason: string; until?: string; forTask?: number; forChildren?: boolean }
  | { kind: "handback"; reason: string }
  | { kind: "done"; result: string };

export interface Task {
  id: number;
  title: string;
  goal: string;
  workspace: string;
  agent: string;
  agentOptions: Record<string, unknown>;
  parentId: number | null;
  state: TaskState;
  stage: TaskStage;
  /** The QA child started when this card last moved to Testing. */
  qaTaskId: number | null;
  handover: string | null;
  result: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface Turn {
  id: number;
  taskId: number;
  seq: number;
  agent: string;
  startedAt: string;
  endedAt: string | null;
  exit: TurnExit | null;
  disposition: Disposition | null;
  diagnostic: string | null;
  /** True when this turn exists only because the previous one ended without a disposition. */
  reminder: boolean;
  stopRequested: boolean;
}

export interface Wait {
  id: number;
  taskId: number;
  kind: WaitKind;
  reason: string;
  wakeAt: string | null;
  forTask: number | null;
  question: string | null;
  options: string[] | null;
  answer: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface TaskEvent {
  id: number;
  taskId: number;
  turnId: number | null;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}

export interface NewTask {
  goal: string;
  workspace: string;
  agent: string;
  title?: string;
  agentOptions?: Record<string, unknown>;
  parentId?: number;
  /** Default `backlog`: the task does not run until it is moved to In progress. */
  stage?: "backlog" | "in_progress";
  createdBy?: string;
  /** Same key + same actor returns the task created the first time. */
  requestId?: string;
}

/** A schedule that creates ordinary tasks. Nothing about how they run is special. */
export interface Automation {
  id: number;
  title: string;
  /** Five-field cron expression in the server's local time. */
  schedule: string;
  goal: string;
  agent: string;
  workspace: string;
  enabled: boolean;
  /** The minute (ISO) this automation last created a task for. */
  lastSlot: string | null;
  createdAt: string;
}

export type NewAutomation = Pick<Automation, "schedule" | "goal" | "agent" | "workspace"> & { title?: string };

/** A file the human gave a task (a screenshot, a log, a PDF). Stored on disk; the brief lists its path. */
export interface Attachment {
  id: number;
  taskId: number;
  /** The `attachment.added` event; the brief marks attachments after the last delivered one as new. */
  eventId: number;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** Absolute path on the server's disk, readable by the agent. */
  path: string;
  createdBy: string;
  createdAt: string;
}

export interface NewAttachment {
  name: string;
  mime?: string;
  data: Uint8Array;
}

/** Thrown for a command that is not valid in the task's current state. */
export class CommandError extends Error {
  constructor(public readonly code: "not_found" | "invalid_state" | "invalid_input" | "forbidden", message: string) {
    super(message);
    this.name = "CommandError";
  }
}
