/**
 * The tjorch plugin contract, version 1.
 *
 * A plugin is an ES module whose default export is a `TjorchPlugin`. It is listed in `config.toml`
 * under `plugins` and runs inside the server process, so it is trusted code. Plugins import this
 * package only — never tjorch's internals — which is what keeps the core free to change.
 */
export const PLUGIN_API_VERSION = 1;

export interface TjorchPlugin {
  /** Unique name; also the key of the plugin's event cursor. */
  name: string;
  /** The contract version the plugin was written for. The server refuses a version it does not know. */
  apiVersion: 1;
  register(api: PluginApi): void | Promise<void>;
}

export interface PluginApi {
  /**
   * Receive every committed task event, in order, starting after the last one this plugin finished.
   * Delivery is at-least-once: if the handler throws, or the server stops, the same event comes
   * again later. Use `event.id` to make side effects idempotent.
   */
  onEvent(handler: (event: PluginEvent) => void | Promise<void>): void;
  /** The same task commands the CLI and UI use. They act as the plugin (`plugin:<name>`). */
  tasks: TaskCommands;
  /** This plugin's table from `config.toml` (`[plugin.<name>]`), or an empty object. */
  config: Record<string, unknown>;
  log(message: string): void;
}

export interface TaskCommands {
  /** New tasks start in `backlog` unless `stage: "in_progress"` is given. */
  create(input: { goal: string; workspace: string; agent: string; title?: string; parentId?: number; stage?: "backlog" | "in_progress"; requestId?: string }): PluginTask;
  get(id: number): PluginTask;
  list(filter?: { state?: PluginTask["state"]; stage?: PluginTask["stage"]; parentId?: number }): PluginTask[];
  /** The open wait of a task: why it is waiting, and the question if it needs a decision. */
  wait(id: number): PluginWait | null;
  message(id: number, text: string): PluginTask;
  /** Gives the task a file (e.g. a screenshot from a chat). The next brief lists its path. Attach before `message`. */
  attach(id: number, file: { name: string; mime?: string; data: Uint8Array }): PluginAttachment;
  answer(id: number, waitId: number, answer: string): PluginTask;
  resume(id: number): PluginTask;
  stop(id: number): PluginTask;
  reopen(id: number, instructions: string): PluginTask;
  /** Moves the card on the board; same rules as `tjorch task move`. */
  move(id: number, stage: PluginTask["stage"], note?: string): PluginTask;
}

export interface PluginTask {
  id: number;
  title: string;
  goal: string;
  workspace: string;
  agent: string;
  parentId: number | null;
  state: "queued" | "running" | "waiting" | "done";
  /** Board column. Only `in_progress` tasks run. */
  stage: "backlog" | "in_progress" | "review" | "testing" | "done";
  /** QA child started when the card last moved to Testing. */
  qaTaskId: number | null;
  handover: string | null;
  result: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PluginAttachment {
  id: number;
  taskId: number;
  name: string;
  mime: string;
  size: number;
  /** Where the file is on the server's disk. */
  path: string;
  createdBy: string;
  createdAt: string;
}

export interface PluginWait {
  id: number;
  kind: "decision" | "time" | "task" | "children" | "human";
  reason: string;
  question: string | null;
  options: string[] | null;
}

/**
 * Event kinds in version 1: task.created, task.waiting, task.woken, task.done, task.reopened,
 * turn.started, turn.disposition, turn.stop_requested, turn.ended, message, decision.answered,
 * task.moved (payload: from, to, note), task.qa_started (payload: qaTaskId),
 * attachment.added (payload: attachmentId, name, mime, size).
 * New kinds may be added in a minor release; ignore the ones you do not know.
 */
export interface PluginEvent {
  id: number;
  taskId: number;
  turnId: number | null;
  actor: string;
  kind: string;
  payload: Record<string, unknown>;
  at: string;
}
