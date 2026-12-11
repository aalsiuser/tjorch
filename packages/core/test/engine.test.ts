import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandError, Engine, openDb } from "../src/index.js";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/db.js";

const MIGRATION_1 = MIGRATIONS[0]!;

function setup(options: { turnBudget?: number } = {}) {
  let t = Date.parse("2026-01-01T00:00:00Z");
  const clock = { advance: (ms: number) => (t += ms) };
  const engine = new Engine(openDb(":memory:"), { ...options, now: () => new Date((t += 1000)) });
  const root = mkdtempSync(join(tmpdir(), "tjorch-engine-"));
  /** A real directory per name, because workspaces must exist. */
  const ws = (name = "ws") => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
  const create = (goal = "do the thing", extra: { workspace?: string; [key: string]: unknown } = {}) =>
    engine.createTask({ goal, agent: "fake", stage: "in_progress", ...extra, workspace: ws(extra.workspace ?? "ws") });
  return { engine, create, clock, ws, root };
}

describe("task lifecycle", () => {
  it("runs a task to done through an explicit disposition", () => {
    const { engine, create } = setup();
    const task = create();
    expect(task.state).toBe("queued");
    const claim = engine.claimNext()!;
    expect(claim.task.state).toBe("running");
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "shipped" });
    expect(engine.getTask(task.id).state).toBe("running"); // takes effect when the process is gone
    const after = engine.endTurn(claim.turn.id, { exit: "ok" });
    expect(after.state).toBe("done");
    expect(after.result).toBe("shipped");
    expect(engine.claimNext()).toBeNull();
  });

  it("queues another turn on `next` and carries the handover into the brief", () => {
    const { engine, create } = setup();
    create();
    const first = engine.claimNext()!;
    engine.setDisposition(first.turn.id, first.token, { kind: "next", handover: "half done, tests missing" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    const second = engine.claimNext()!;
    expect(second.turn.seq).toBe(2);
    expect(engine.buildBrief(second.turn.id)).toContain("half done, tests missing");
  });

  it("never runs two turns of one task at once", () => {
    const { engine, create } = setup();
    create();
    expect(engine.claimNext()).not.toBeNull();
    expect(engine.claimNext()).toBeNull();
  });

  it("serves queued tasks first in, first out", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    expect(engine.claimNext()!.task.id).toBe(a.id);
    expect(engine.claimNext()!.task.id).toBe(b.id);
  });
});

describe("the stop hook", () => {
  it("gives one reminder turn when the agent ends without a disposition, then hands back", () => {
    const { engine, create } = setup();
    const task = create();
    const first = engine.claimNext()!;
    expect(engine.endTurn(first.turn.id, { exit: "ok" }).state).toBe("queued");
    const reminder = engine.claimNext()!;
    expect(reminder.turn.reminder).toBe(true);
    expect(engine.buildBrief(reminder.turn.id)).toContain("ended without a next action");
    expect(engine.endTurn(reminder.turn.id, { exit: "ok" }).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.kind).toBe("human");
  });

  it("hands a failed turn to the human with the diagnostic and does not retry", () => {
    const { engine, create } = setup();
    const task = create();
    const claim = engine.claimNext()!;
    engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: "spawn ENOENT" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toContain("spawn ENOENT");
    expect(engine.claimNext()).toBeNull();
  });

  it("hands a turn that failed after choosing `done` to the human, naming what the agent wanted", () => {
    const { engine, create } = setup();
    const task = create();
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "ok" });
    engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: "exit 1" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toBe('the turn failed: exit 1 (the agent had chosen "done")');
  });

  it("lets the first disposition stand: a repeat is fine, a change is refused", () => {
    const { engine, create } = setup();
    create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    expect(() => engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "wait, more" })).toThrow(/cannot be changed/);
  });

  it("is idempotent", () => {
    const { engine, create } = setup();
    create();
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "next", handover: "more" });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    const again = engine.endTurn(claim.turn.id, { exit: "failed" });
    expect(again.state).toBe("queued");
  });

  it("rejects a disposition with the wrong token or after the turn ended", () => {
    const { engine, create } = setup();
    create();
    const claim = engine.claimNext()!;
    expect(() => engine.setDisposition(claim.turn.id, "nope", { kind: "done", result: "x" })).toThrow(CommandError);
    engine.endTurn(claim.turn.id, { exit: "ok" });
    expect(() => engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "x" })).toThrow(/already ended/);
  });

  it("recovers turns left open by a restart", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    const ca = engine.claimNext()!;
    engine.claimNext();
    engine.setDisposition(ca.turn.id, ca.token, { kind: "done", result: "finished before the crash" });
    expect(engine.recover()).toBe(2);
    expect(engine.getTask(a.id).state).toBe("waiting");
    expect(engine.activeWait(a.id)!.reason).toContain('the agent had chosen "done"');
    expect(engine.getTask(b.id).state).toBe("waiting");
    expect(engine.activeWait(b.id)!.reason).toContain("interrupted");
  });

  it("hands back when the turn budget is used up, and never marks the task done", () => {
    const { engine, create } = setup({ turnBudget: 2 });
    const task = create();
    for (let i = 0; i < 2; i++) {
      const c = engine.claimNext()!;
      engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "more" });
      engine.endTurn(c.turn.id, { exit: "ok" });
    }
    expect(engine.claimNext()).toBeNull();
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toContain("turn budget");
    engine.resume(task.id);
    expect(engine.claimNext()).not.toBeNull(); // a human resume gives a fresh budget
  });

  it("runs only one agent per workspace at a time", () => {
    const { engine, create } = setup();
    create("a");
    create("b");
    const other = create("c", { workspace: "other" });
    const first = engine.claimNext()!;
    expect(engine.claimNext()!.task.id).toBe(other.id);
    expect(engine.claimNext()).toBeNull();
    engine.setDisposition(first.turn.id, first.token, { kind: "done", result: "ok" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    expect(engine.claimNext()).not.toBeNull();
  });
});

describe("decisions and messages", () => {
  it("asks, accepts one answer for the current question, and shows it in the next brief", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "ask", question: "Deploy now?", options: ["yes", "no"] });
    engine.endTurn(c.turn.id, { exit: "ok" });
    const wait = engine.activeWait(task.id)!;
    expect(wait.kind).toBe("decision");
    expect(wait.options).toEqual(["yes", "no"]);
    expect(() => engine.answer(task.id, wait.id + 1, "yes")).toThrow(/no longer open/);
    expect(engine.answer(task.id, wait.id, "yes").state).toBe("queued");
    expect(() => engine.answer(task.id, wait.id, "no")).toThrow(/no longer open/);
    const next = engine.claimNext()!;
    const brief = engine.buildBrief(next.turn.id);
    expect(brief).toContain("Deploy now?");
    expect(brief).toContain("Answer: yes");
  });

  it("delivers a message sent during a run to the next turn without starting a second one", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.message(task.id, "also update the README");
    expect(engine.getTask(task.id).state).toBe("running");
    engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "h" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.buildBrief(engine.claimNext()!.turn.id)).toContain("also update the README");
  });

  it("resumes a task that waits for the human when they send a message", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "handback", reason: "need credentials" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.message(task.id, "they are in .env now").state).toBe("queued");
  });

  it("stops a running turn into the human's hands even if the agent chose something else", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "next", handover: "keep going" });
    engine.stop(task.id);
    expect(engine.getTurn(c.turn.id).stopRequested).toBe(true);
    engine.endTurn(c.turn.id, { exit: "stopped" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.activeWait(task.id)!.reason).toBe('the turn was stopped (the agent had chosen "next")');
  });

  it("lets a stop win even when the agent exits cleanly right after it", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "too late" });
    engine.stop(task.id);
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.getTask(task.id).state).toBe("waiting");
    expect(engine.getTurn(c.turn.id).exit).toBe("stopped");
  });

  it("delivers a message again when the turn it was meant for never got going", () => {
    const { engine, create } = setup();
    const task = create();
    engine.message(task.id, "use the staging database");
    const failed = engine.claimNext()!;
    engine.endTurn(failed.turn.id, { exit: "failed", diagnostic: "could not start" });
    engine.resume(task.id);
    expect(engine.buildBrief(engine.claimNext()!.turn.id)).toContain("use the staging database");
  });

  it("treats two spellings of one directory as the same workspace, and refuses a missing one", () => {
    const { engine, create, ws, root } = setup();
    const real = ws("real");
    symlinkSync(real, join(root, "alias"));
    create("a", { workspace: "real" });
    const b = engine.createTask({ goal: "b", agent: "fake", stage: "in_progress", workspace: join(root, "alias") });
    expect(b.workspace).toBe(engine.getTask(1).workspace);
    expect(engine.claimNext()).not.toBeNull();
    expect(engine.claimNext()).toBeNull();
    expect(() => engine.createTask({ goal: "c", agent: "fake", workspace: join(root, "missing") })).toThrow(/not an existing directory/);
  });

  it("reopens a finished task with new instructions", () => {
    const { engine, create } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "v1" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.reopen(task.id, "add dark mode").state).toBe("queued");
    expect(engine.buildBrief(engine.claimNext()!.turn.id)).toContain("add dark mode");
  });
});

describe("waits and hierarchy", () => {
  const finish = (engine: Engine) => {
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.endTurn(c.turn.id, { exit: "ok" });
  };

  it("wakes a timed wait only once the time has come", () => {
    const { engine, create, clock } = setup();
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "CI is running", until: "2026-01-01T01:00:00Z" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.tick()).toBe(0);
    clock.advance(2 * 3600_000);
    expect(engine.tick()).toBe(1);
    expect(engine.getTask(task.id).state).toBe("queued");
  });

  it("wakes a parent when all its children are done", () => {
    const { engine, create } = setup();
    const parent = create("parent");
    const c = engine.claimNext()!;
    const child = engine.createChildTask(c.turn.id, c.token, { goal: "child 1" });
    expect(child).toMatchObject({ parentId: parent.id, agent: "fake", workspace: parent.workspace, createdBy: `task ${parent.id}` });
    engine.createChildTask(c.turn.id, c.token, { goal: "child 2" });
    expect(() => engine.createChildTask(c.turn.id, "wrong", { goal: "x" })).toThrow(/wrong turn token/);
    engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "children work", forChildren: true });
    engine.endTurn(c.turn.id, { exit: "ok" });
    finish(engine);
    expect(engine.getTask(parent.id).state).toBe("waiting");
    finish(engine);
    expect(engine.getTask(parent.id).state).toBe("queued");
    const brief = engine.buildBrief(engine.claimNext()!.turn.id);
    expect(brief).toContain("## The tasks you waited for");
    expect(brief).toContain('"child 1" is done: ok');
  });

  it("wakes a task waiting for another task when that one is done", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    const ca = engine.claimNext()!;
    engine.setDisposition(ca.turn.id, ca.token, { kind: "wait", reason: "needs b", forTask: b.id });
    engine.endTurn(ca.turn.id, { exit: "ok" });
    const cb = engine.claimNext()!;
    expect(() => engine.setDisposition(cb.turn.id, cb.token, { kind: "wait", reason: "x", forTask: a.id })).toThrow(/itself waiting/);
    engine.setDisposition(cb.turn.id, cb.token, { kind: "done", result: "ok" });
    engine.endTurn(cb.turn.id, { exit: "ok" }); // settles a's wait in the same step
    expect(engine.getTask(a.id).state).toBe("queued");
  });

  it("hands back when two tasks choose to wait for each other in the same moment", () => {
    const { engine, create } = setup();
    const a = create("a", { workspace: "a" });
    const b = create("b", { workspace: "b" });
    const ca = engine.claimNext()!;
    const cb = engine.claimNext()!;
    engine.setDisposition(ca.turn.id, ca.token, { kind: "wait", reason: "needs b", forTask: b.id });
    engine.setDisposition(cb.turn.id, cb.token, { kind: "wait", reason: "needs a", forTask: a.id }); // neither is parked yet
    engine.endTurn(ca.turn.id, { exit: "ok" });
    engine.endTurn(cb.turn.id, { exit: "ok" });
    expect(engine.activeWait(a.id)!.kind).toBe("task");
    expect(engine.activeWait(b.id)!).toMatchObject({ kind: "human", reason: expect.stringContaining("itself waiting") });
  });

  it("hands back a child that waits for the parent that waits for its children", () => {
    const { engine, create } = setup();
    const parent = create("parent", { workspace: "p" });
    const cp = engine.claimNext()!;
    const child = engine.createChildTask(cp.turn.id, cp.token, { goal: "child", workspace: join(parent.workspace, "..") });
    engine.setDisposition(cp.turn.id, cp.token, { kind: "wait", reason: "children", forChildren: true });
    engine.endTurn(cp.turn.id, { exit: "ok" });
    const cc = engine.claimNext()!;
    expect(() => engine.setDisposition(cc.turn.id, cc.token, { kind: "wait", reason: "parent first", forTask: parent.id })).toThrow(/itself waiting/);
    expect(child.parentId).toBe(parent.id);
  });

  it("rejects a wait without exactly one target", () => {
    const { engine, create } = setup();
    create();
    const c = engine.claimNext()!;
    expect(() => engine.setDisposition(c.turn.id, c.token, { kind: "wait", reason: "hm" })).toThrow(/exactly one/);
  });
});

describe("idempotency and events", () => {
  it("creates a task once per request id", () => {
    const { engine, create } = setup();
    const a = create("same", { requestId: "r1" });
    const b = create("same", { requestId: "r1" });
    expect(b.id).toBe(a.id);
    expect(engine.listTasks()).toHaveLength(1);
  });

  it("delivers committed events to listeners and by cursor", () => {
    const { engine, create } = setup();
    const seen: string[] = [];
    engine.onEvent((e) => seen.push(e.kind));
    const task = create();
    const c = engine.claimNext()!;
    engine.setDisposition(c.turn.id, c.token, { kind: "done", result: "ok" });
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(seen).toEqual(["task.created", "turn.started", "turn.disposition", "turn.ended", "task.done", "task.moved"]);
    const firstTwo = engine.events({ taskId: task.id, limit: 2 });
    expect(engine.events({ after: firstTwo[1]!.id }).map((e) => e.kind)).toEqual(["turn.disposition", "turn.ended", "task.done", "task.moved"]);
  });
});

describe("board stages", () => {
  const finish = (engine: Engine, result = "shipped") => {
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    return claim.task.id;
  };

  it("keeps a new task in backlog until it is moved to in progress", () => {
    const { engine, create } = setup();
    const task = create("plan it", { stage: undefined });
    expect(task.stage).toBe("backlog");
    expect(engine.claimNext()).toBeNull();
    expect(engine.move(task.id, "in_progress").stage).toBe("in_progress");
    expect(engine.claimNext()!.task.id).toBe(task.id);
  });

  it("moves a top-level task to review when its agent says done, and a child straight to done", () => {
    const { engine, create } = setup();
    const parent = create("parent", { workspace: "p" });
    const child = create("child", { workspace: "c", parentId: parent.id });
    finish(engine);
    finish(engine);
    expect(engine.getTask(parent.id)).toMatchObject({ state: "done", stage: "review" });
    expect(engine.getTask(child.id)).toMatchObject({ state: "done", stage: "done" });
  });

  it("starts a QA child on testing, whose done moves the card to done", () => {
    const { engine, create } = setup();
    const task = create("build the export");
    finish(engine, "export works");
    const moved = engine.move(task.id, "testing", "check the CSV header too");
    expect(moved.stage).toBe("testing");
    const qa = engine.getTask(moved.qaTaskId!);
    expect(qa).toMatchObject({ parentId: task.id, stage: "in_progress", state: "queued", agent: "fake" });
    expect(qa.goal).toContain("build the export");
    expect(qa.goal).toContain("export works");
    expect(qa.goal).toContain("check the CSV header too");
    expect(finish(engine, "all good")).toBe(qa.id);
    expect(engine.getTask(task.id).stage).toBe("done");
    expect(engine.getTask(qa.id).stage).toBe("done");
  });

  it("leaves the card in testing when QA hands back", () => {
    const { engine, create } = setup();
    const task = create();
    finish(engine);
    const qa = engine.move(task.id, "testing").qaTaskId!;
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "handback", reason: "the button does nothing" });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    expect(engine.getTask(task.id).stage).toBe("testing");
    expect(engine.getTask(qa).state).toBe("waiting");
  });

  it("reopens a finished card dragged back to in progress, with the note as instructions", () => {
    const { engine, create } = setup();
    const task = create();
    finish(engine);
    expect(() => engine.move(task.id, "in_progress")).toThrow(/needs a note/);
    const back = engine.move(task.id, "in_progress", "the title is wrong");
    expect(back).toMatchObject({ stage: "in_progress", state: "queued", result: null });
    const claim = engine.claimNext()!;
    expect(engine.buildBrief(claim.turn.id)).toContain("the title is wrong");
  });

  it("parks a queued QA child when its card leaves testing by hand", () => {
    const { engine, create } = setup();
    const task = create();
    finish(engine);
    const qa = engine.move(task.id, "testing").qaTaskId!;
    engine.move(task.id, "review");
    expect(engine.getTask(qa).stage).toBe("backlog");
    expect(engine.claimNext()).toBeNull();
  });

  it("refuses moves that do not fit the task's state", () => {
    const { engine, create } = setup();
    const task = create();
    expect(() => engine.move(task.id, "review")).toThrow(/has not finished/);
    engine.claimNext();
    expect(() => engine.move(task.id, "backlog")).toThrow(/running/);
    expect(() => engine.move(task.id, "nowhere" as never)).toThrow(/unknown stage/);
  });

  it("uses the configured QA agent", () => {
    const db = openDb(":memory:");
    const engine = new Engine(db, { qaAgent: "tester" });
    const dir = mkdtempSync(join(tmpdir(), "tjorch-qa-"));
    const task = engine.createTask({ goal: "x", agent: "fake", workspace: dir, stage: "in_progress" });
    finish(engine);
    expect(engine.getTask(engine.move(task.id, "testing").qaTaskId!).agent).toBe("tester");
  });

  it("puts automation and agent-created tasks straight into in progress", () => {
    const { engine, create, ws } = setup();
    const a = engine.createAutomation({ schedule: "* * * * *", goal: "nightly", agent: "fake", workspace: ws("auto") });
    expect(engine.runAutomation(a.id).stage).toBe("in_progress");
    create("parent", { workspace: "p2" });
    const claim = engine.claimNext()!;
    expect(engine.createChildTask(claim.turn.id, claim.token, { goal: "sub" }).stage).toBe("in_progress");
  });
});

describe("board migration", () => {
  it("puts existing finished tasks in done and everything else in progress", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tjorch-mig-")), "t.db");
    const raw = new DatabaseSync(path);
    raw.exec(MIGRATION_1);
    raw.exec("pragma user_version = 1");
    raw.exec(`insert into tasks (title, goal, workspace, agent, state, created_by, created_at, updated_at) values
      ('a','a','/tmp','fake','done','x','t','t'), ('b','b','/tmp','fake','waiting','x','t','t'), ('c','c','/tmp','fake','queued','x','t','t')`);
    raw.close();
    const engine = new Engine(openDb(path));
    expect(engine.listTasks().sort((x, y) => x.id - y.id).map((t) => t.stage)).toEqual(["done", "in_progress", "in_progress"]);
  });
});

describe("attachments", () => {
  function withFiles(options: { maxAttachmentBytes?: number } = {}) {
    const root = mkdtempSync(join(tmpdir(), "tjorch-attach-"));
    mkdirSync(join(root, "ws"));
    const engine = new Engine(openDb(":memory:"), { attachmentsDir: join(root, "attachments"), ...options });
    const task = engine.createTask({ goal: "fix the layout", agent: "fake", workspace: join(root, "ws"), stage: "in_progress" });
    return { engine, task, root };
  }
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  it("stores the file on disk and lists its path in the next brief, marked new once", () => {
    const { engine, task } = withFiles();
    const a = engine.addAttachment(task.id, { name: "broken.png", mime: "image/png", data: png });
    expect(readFileSync(a.path)).toEqual(Buffer.from(png));
    expect(a).toMatchObject({ taskId: task.id, name: "broken.png", mime: "image/png", size: png.length, createdBy: "local" });
    expect(engine.events({ taskId: task.id }).at(-1)).toMatchObject({ kind: "attachment.added", payload: { attachmentId: a.id, name: "broken.png" } });
    expect(engine.getTask(task.id).state).toBe("queued"); // attaching alone changes nothing

    const first = engine.claimNext()!;
    const brief = engine.buildBrief(first.turn.id);
    expect(brief).toContain("## Attachments from the human");
    expect(brief).toContain(`- ${a.path} (image/png, 7 B) — new`);
    engine.setDisposition(first.turn.id, first.token, { kind: "next", handover: "looked" });
    engine.endTurn(first.turn.id, { exit: "ok" });

    // Still listed on later turns (the agent remembers nothing), but no longer new.
    const second = engine.claimNext()!;
    expect(engine.buildBrief(second.turn.id)).toContain(`- ${a.path} (image/png, 7 B)\n`);
    expect(engine.buildBrief(second.turn.id)).not.toContain("— new");
  });

  it("delivers a file sent with a message in the same turn as the message", () => {
    const { engine, task } = withFiles();
    const first = engine.claimNext()!;
    engine.setDisposition(first.turn.id, first.token, { kind: "handback", reason: "show me" });
    engine.endTurn(first.turn.id, { exit: "ok" });
    const a = engine.addAttachment(task.id, { name: "evidence.jpg", mime: "image/jpeg", data: png });
    engine.message(task.id, "see the screenshot");
    const second = engine.claimNext()!;
    const brief = engine.buildBrief(second.turn.id);
    expect(brief).toContain("- see the screenshot");
    expect(brief).toContain(`${a.path} (image/jpeg, 7 B) — new`);
  });

  it("keeps names to one safe path segment and refuses empty, oversized or missing targets", () => {
    const { engine, task, root } = withFiles({ maxAttachmentBytes: 10 });
    const a = engine.addAttachment(task.id, { name: "../../etc/.passwd", mime: "text/html; charset=x", data: png });
    expect(a.name).toBe("passwd");
    expect(a.mime).toBe("application/octet-stream");
    expect(a.path.startsWith(join(root, "attachments", String(task.id)) + "/")).toBe(true);
    expect(engine.addAttachment(task.id, { name: "", data: png }).name).toBe("file");
    expect(() => engine.addAttachment(task.id, { name: "x", data: new Uint8Array() })).toThrow(/empty/);
    expect(() => engine.addAttachment(task.id, { name: "x", data: new Uint8Array(11) })).toThrow(/larger/);
    expect(() => engine.addAttachment(999, { name: "x", data: png })).toThrow(CommandError);
    expect(engine.listAttachments(task.id)).toHaveLength(2);
  });

  it("refuses attachments when the engine has nowhere to keep them", () => {
    const { engine, create } = setup();
    expect(() => engine.addAttachment(create().id, { name: "x.png", data: png })).toThrow(/no attachments/);
  });

  it("hands the attachments of a task to its QA agent", () => {
    const { engine, task } = withFiles();
    const a = engine.addAttachment(task.id, { name: "expected.png", mime: "image/png", data: png });
    const claim = engine.claimNext()!;
    engine.setDisposition(claim.turn.id, claim.token, { kind: "done", result: "fixed" });
    engine.endTurn(claim.turn.id, { exit: "ok" });
    const qa = engine.getTask(engine.move(task.id, "testing").qaTaskId!);
    expect(qa.goal).toContain(`## Attachments of task ${task.id}\n- ${a.path} (image/png)`);
  });
});
