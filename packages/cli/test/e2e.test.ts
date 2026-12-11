import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serve, type Running } from "@tjorch/server";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binDir = join(root, "packages/cli/bin");
const run = promisify(execFile);

/**
 * A stand-in agent: a shell script that reads the brief and reports back only through the real
 * `tjorch` CLI, exactly as Claude Code or Codex would.
 */
const AGENT = `#!/bin/sh
brief=$(cat)
echo "--- brief ---"; echo "$brief"
case "$brief" in
  *"FORGET"*"ended without a next action"*) tjorch turn done "remembered on the second try" ;;
  *"FORGET"*) echo "(agent stops without saying what is next)" ;;
  *"Answer: blue"*) tjorch turn done "painted it blue" ;;
  *"ASK"*) tjorch turn ask "Which colour?" --option red --option blue ;;
  *"children work"*) tjorch turn done "both children finished" ;;
  *"SNOOP"*) tjorch task list; echo "list exit: $?"; tjorch task stop 1; echo "stop exit: $?"; tjorch turn done "tried" ;;
  *"PARENT"*)
    tjorch task new "CHILD one"
    tjorch task new "CHILD two"
    tjorch turn wait "children work" --for-children ;;
  *"CRASH"*) tjorch turn done "said done, then crashed"; exit 7 ;;
  *"LOOK"*"see the new one"*)
    file=$(echo "$brief" | grep "(text/plain" | grep -- "— new" | head -1 | cut -d" " -f2)
    tjorch turn done "second look: $(cat "$file")" ;;
  *"LOOK"*)
    file=$(echo "$brief" | grep "(text/plain" | head -1 | cut -d" " -f2)
    tjorch turn handback "saw: $(cat "$file")" ;;
  *) tjorch turn done "did: $TJORCH_TASK" ;;
esac
`;

let server: Running;
let home: string;
let workspace: string;

beforeAll(async () => {
  await run("npx", ["tsc", "-b"], { cwd: root });
}, 120_000);

const PLUGIN = `
import { appendFileSync } from "node:fs";
let failedOnce = false;
export default {
  name: "recorder",
  apiVersion: 1,
  register(api) {
    api.onEvent((event) => {
      if (event.kind === "task.done" && !failedOnce) { failedOnce = true; throw new Error("flaky network"); }
      appendFileSync(api.config.file, event.id + " " + event.kind + "\\n");
      if (event.kind === "task.waiting" && event.payload.kind === "decision") {
        const wait = api.tasks.wait(event.taskId);
        api.tasks.answer(event.taskId, wait.id, "blue");
      }
    });
  },
};
`;

async function start(withPlugin = false) {
  home = mkdtempSync(join(tmpdir(), "tjorch-e2e-home-"));
  if (withPlugin) writeFileSync(join(home, "recorder.mjs"), PLUGIN);
  workspace = mkdtempSync(join(tmpdir(), "tjorch-e2e-ws-"));
  const agent = join(home, "fake-agent.sh");
  writeFileSync(agent, AGENT);
  chmodSync(agent, 0o755);
  server = await serve({
    dataDir: home,
    port: 0,
    binDir,
    agents: { fake: { command: agent } },
    maxParallel: 3,
    tickMs: 25,
    run: { pollMs: 25, killGraceMs: 200 },
    plugins: withPlugin ? ["./recorder.mjs"] : [],
    plugin: { recorder: { file: join(home, "events.log") } },
    pluginRetryMs: 50,
    log: () => {},
  });
}
afterEach(async () => {
  await server?.close();
});

const tjorch = async (...args: string[]) => (await run(join(binDir, "tjorch"), args, { cwd: workspace, env: { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "", TJORCH_TOKEN: "" } })).stdout;
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}
const state = (id: number) => server.engine.getTask(id).state;

describe("tjorch end to end", () => {
  it("runs a task created from the CLI to done", async () => {
    await start();
    expect(await tjorch("task", "new", "write the changelog", "--agent", "fake", "--start")).toContain("task 1 created");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("did: 1");
    expect(await tjorch("task", "list")).toMatch(/1\s+review\s+done\s+write the changelog/);
    expect(await tjorch("task", "log", "1")).toContain("## Goal\nwrite the changelog");
  });

  it("walks a card across the board: backlog, in progress, review, testing with a QA agent, done", async () => {
    await start();
    expect(await tjorch("task", "new", "write the changelog", "--agent", "fake")).toContain("task 1 created in backlog");
    await new Promise((r) => setTimeout(r, 150));
    expect(state(1)).toBe("queued"); // the dispatcher leaves backlog alone
    await tjorch("task", "move", "1", "in_progress");
    await until(() => server.engine.getTask(1).stage === "review", "card in review");
    expect(await tjorch("task", "list", "--stage", "review")).toMatch(/1\s+review\s+done\s+write the changelog/);
    expect(await tjorch("task", "move", "1", "testing", "--note", "check the dates")).toContain("QA task 2 started");
    await until(() => server.engine.getTask(1).stage === "done", "QA passed, card done");
    expect(server.engine.getTask(2)).toMatchObject({ parentId: 1, state: "done", result: "did: 2" });
    await expect(tjorch("task", "move", "1", "in_progress")).rejects.toThrow(/needs a note/);
    await tjorch("task", "move", "1", "in_progress", "--note", "add the 1.1 entry");
    await until(() => server.engine.getTask(1).stage === "review", "back in review after the second pass");
  });

  it("asks the human, takes the answer and finishes", async () => {
    await start();
    await tjorch("task", "new", "ASK then paint", "--agent", "fake", "--start");
    await until(() => state(1) === "waiting", "decision");
    expect(await tjorch("task", "show", "1")).toContain("decision — Which colour? [red | blue]");
    await tjorch("task", "answer", "1", "blue");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.getTask(1).result).toBe("painted it blue");
  });

  it("reminds an agent that forgot to say what is next", async () => {
    await start();
    await tjorch("task", "new", "FORGET the protocol", "--agent", "fake", "--start");
    await until(() => state(1) === "done", "task done");
    expect(server.engine.listTurns(1).map((t) => [t.reminder, t.disposition?.kind ?? null])).toEqual([[false, null], [true, "done"]]);
  });

  it("lets a parent create children and resumes it when they are done", async () => {
    await start();
    await tjorch("task", "new", "PARENT job", "--agent", "fake", "--start", "--workspace", workspace);
    await until(() => state(1) === "done", "parent done");
    const children = server.engine.listTasks({ parentId: 1 });
    expect(children.map((c) => c.state)).toEqual(["done", "done"]);
    expect(server.engine.getTask(1).result).toBe("both children finished");
  });

  it("hands a crashed turn to the human, who can send it back to work", async () => {
    await start();
    await tjorch("task", "new", "CRASH please", "--agent", "fake", "--start");
    await until(() => state(1) === "waiting", "handed back");
    expect(await tjorch("task", "show", "1")).toContain('the turn failed: exit code 7');
    expect(await tjorch("task", "list", "--state", "waiting")).toContain("needs you");
  });

  it("manages automations from the CLI and runs one by hand", async () => {
    await start();
    expect(await tjorch("automation", "new", "nightly check", "--schedule", "0 3 * * *", "--agent", "fake")).toContain("automation 1 created");
    expect(await tjorch("automation", "list")).toMatch(/1\s+on\s+0 3 \* \* \*\s+nightly check/);
    await expect(tjorch("automation", "new", "x", "--schedule", "soon")).rejects.toThrow(/5 fields/);
    expect(await tjorch("automation", "run", "1")).toContain("task 1 created");
    await until(() => state(1) === "done", "automation task done");
  });

  it("feeds plugins every event in order, again after a failure, and lets them act", async () => {
    await start(true);
    await tjorch("task", "new", "ASK then paint", "--agent", "fake", "--start");
    await until(() => state(1) === "done", "the plugin answered and the task finished");
    // The handler failed once on task.done. Nothing else happens on the server; the retry must come by itself.
    const log = () => readFileSync(join(home, "events.log"), "utf8").trim().split("\n");
    await until(() => log().some((l) => l.endsWith("task.done")), "redelivery of the failed event");
    const lines = log();
    const ids = lines.map((l) => Number(l.split(" ")[0]));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(lines.filter((l) => l.endsWith("task.done"))).toHaveLength(1);
    expect(server.engine.getTask(1).result).toBe("painted it blue");
  });

  it("gives an agent no operator rights: it can end its turn and create children, nothing else", async () => {
    await start();
    await tjorch("task", "new", "SNOOP around", "--agent", "fake", "--start");
    await until(() => state(1) === "done", "task done");
    const log = await tjorch("task", "log", "1");
    expect(log).toContain('"task list" is for the human');
    expect(log).toContain("list exit: 1");
    expect(log).toContain("stop exit: 1");
    expect(server.engine.listTurns(1)[0]!.stopRequested).toBe(false);
    const res = await fetch(server.url + "/api/turn/tasks", { method: "POST", body: JSON.stringify({ turn: 1, token: "guess", task: { goal: "x" } }) });
    expect(res.status).toBe(403);
  });

  it("hands files from the human to the agent: with a new task and with a later message", async () => {
    await start();
    writeFileSync(join(workspace, "first.txt"), "the button is red");
    writeFileSync(join(workspace, "second.txt"), "now it is blue");
    expect(await tjorch("task", "new", "LOOK at the evidence", "--agent", "fake", "--start", "--attach", "first.txt")).toContain("task 1 created in in_progress: LOOK at the evidence (1 attachment)");
    await until(() => state(1) === "waiting", "handed back after looking");
    expect(server.engine.activeWait(1)!.reason).toBe("saw: the button is red");
    expect(await tjorch("task", "message", "1", "see the new one", "--attach", "second.txt")).toContain("message recorded with 1 attachment");
    await until(() => state(1) === "done", "done after the second look");
    expect(server.engine.getTask(1).result).toBe("second look: now it is blue");
    expect(await tjorch("task", "show", "1")).toMatch(/attachments:\n\s+1\s+first\.txt\s+text\/plain\s+\/.*first\.txt\n\s+2\s+second\.txt/);
    await expect(tjorch("task", "message", "1", "x", "--attach", "missing.png")).rejects.toThrow(/cannot read file "missing.png"/);
  });

  it("serves attachments only to the operator, and never as a page on the UI's origin", async () => {
    await start();
    await tjorch("task", "new", "keep files", "--agent", "fake");
    writeFileSync(join(workspace, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(workspace, "evil.html"), "<script>alert(1)</script>");
    expect(await tjorch("task", "attach", "1", "shot.png", "evil.html")).toMatch(/attached shot\.png \(image\/png\) as attachment 1\nattached evil\.html \(application\/octet-stream\) as attachment 2/);
    const auth = { authorization: `Bearer ${server.operatorToken}` };
    expect((await fetch(server.url + "/api/attachments/1/content")).status).toBe(401);
    const img = await fetch(server.url + "/api/attachments/1/content", { headers: auth });
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-disposition")).toMatch(/^inline/);
    expect(Buffer.from(await img.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // Even a file uploaded as text/html comes back as a download in a sandbox.
    const up = await fetch(server.url + "/api/tasks/1/attachments?name=page.html", { method: "POST", headers: { ...auth, "content-type": "text/html" }, body: "<script>alert(1)</script>" });
    const { attachment } = (await up.json()) as { attachment: { id: number } };
    const page = await fetch(server.url + `/api/attachments/${attachment.id}/content`, { headers: auth });
    expect(page.headers.get("content-type")).toBe("application/octet-stream");
    expect(page.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    const big = await fetch(server.url + "/api/tasks/1/attachments?name=big.bin", { method: "POST", headers: auth, body: new Uint8Array(26 * 1024 * 1024) });
    expect(big.status).toBe(400);
    const agentTry = await fetch(server.url + "/api/tasks/1/attachments?name=x.png", { method: "POST", body: "x" });
    expect(agentTry.status).toBe(401);
  });

  it("allows only one server per data directory", async () => {
    await start();
    writeFileSync(join(home, "server.lock"), String(process.ppid)); // as if another live process owned it
    await expect(serve({ dataDir: home, port: 0, agents: {} })).rejects.toThrow(/already running/);
    writeFileSync(join(home, "server.lock"), String(process.pid));
  });

  it("refuses API calls without the operator token and turn commands outside a turn", async () => {
    await start();
    const res = await fetch(server.url + "/api/tasks");
    expect(res.status).toBe(401);
    await expect(tjorch("turn", "done", "x")).rejects.toThrow(/only works inside a turn/);
  });
});
