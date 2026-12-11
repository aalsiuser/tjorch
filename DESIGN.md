# tjorch — design

tjorch runs coding agents on tasks. One server process, one SQLite file, any agent CLI.

## Principles

1. **Task-based, simple agent runs.** A task has a goal. An agent runs a turn on it. Every turn
   ends with exactly one explicit *disposition*. Nothing else decides what the agent does next;
   the human decides where the card sits on the board (see "Board").
2. **No workarounds for small cases.** A failure is recorded and handed to the human. The core
   never guesses, never infers progress from prose, and never retries side-effecting work on its own.
3. **One way to do each thing.** One store, one dispatcher, one runner, one set of commands used by
   the CLI, the UI, plugins and agents alike.
4. **Small core, extension by plugin.** The core has no company, host, provider or chat-app
   knowledge. Plugins import `@tjorch/plugin-api` only, so the core can change freely.
5. **Zero-setup start.** `tjorch serve` in a fresh install, with one agent CLI on the PATH, works.

## Task model

| Record | Fields |
|---|---|
| Task | id, title, goal, workspace, agent, agentOptions, parentId, state, stage, qaTaskId, handover, result, createdBy, timestamps, revision |
| Turn | id, taskId, seq, agent, startedAt, endedAt, exit (ok / failed / stopped / interrupted), disposition, diagnostic, reminder |
| Wait | id, taskId, kind (decision / time / task / children / human), reason, wakeAt, forTask, question, options, answer — at most one open per task |
| Attachment | id, taskId, eventId, name, mime, size, sha256, path, createdBy, createdAt — a file the human gave the task |
| Event | increasing id, taskId, turnId, actor, kind, payload — audit log and plugin feed |
| Receipt | actor, requestId, result — makes task creation idempotent |
| Automation | id, title, schedule, goal, agent, workspace, enabled, lastSlot |

States: `queued → running → (queued | waiting | done)`, `waiting → queued`, `done → queued` (reopen).
All changes go through `Engine` commands, each one transaction, each leaving events.

## Board

`state` says what the agent is doing; `stage` says where the human has put the work. They are two
columns on purpose: a task can be `done` (the agent finished) and still be in Review or Testing.

| Stage | Meaning | Who moves it there |
|---|---|---|
| `backlog` | not started; the dispatcher never runs it | default for a new task from the CLI, UI or a plugin |
| `in_progress` | the only stage the dispatcher runs | the human; agent-created children, automation tasks and QA tasks start here |
| `review` | the agent said done; the human looks at it | the engine, when a top-level task's agent runs `turn done` |
| `testing` | a QA agent checks the work | the human; this starts a QA child |
| `done` | accepted | the human, or the engine when the QA child says done |

Rules (`Engine.move`, `POST /api/tasks/:id/stage`, `tjorch task move`):

- Review, Testing and Done need the agent to have finished (`state = done`). Backlog refuses a
  running or finished task.
- A finished task moved back to In progress is reopened. That needs a note, which reaches the agent
  as instructions in its next brief.
- A child task goes straight to Done when its agent says done. Its parent's card is what the human
  reviews, and a parent's `wait --for-children` must not depend on someone dragging children.
- Moving to Testing creates a child task in In progress for `qaAgent` (config; default the task's
  own agent) in the same workspace, with the goal, the agent's result and the optional note. The
  QA agent passes with `turn done`, which moves the card to Done. When it fails it hands back, so
  the human sees why and drags the card back to In progress with a note. tjorch never moves a card
  backwards by itself.
- A card leaving Testing by hand stops its QA child (a running turn gets a stop, a queued one goes
  to Backlog). A QA child finishing after that changes nothing.
- Every move leaves a `task.moved` event (`from`, `to`, `note`); a QA start also leaves
  `task.qa_started`.

Upgrading moves existing tasks to Done when they are finished and to In progress otherwise. Backlog
would have stopped every task already in flight.

## Dispositions — the only way a turn ends

The agent ends its turn by running the `tjorch` CLI. Its environment carries `TJORCH_URL`,
`TJORCH_TASK`, `TJORCH_TURN` and `TJORCH_TOKEN`, a secret valid for this turn only.

| Command | Meaning | Next state |
|---|---|---|
| `tjorch turn next "<handover>"` | more work, run another turn | queued |
| `tjorch turn ask "<question>" [--option …]` | need a decision from the human | waiting (decision) |
| `tjorch turn wait "<reason>" --until <time> \| --for-task <id> \| --for-children` | park until time or other work | waiting |
| `tjorch turn handback "<reason>"` | the human owns the next move | waiting (human) |
| `tjorch turn done "<result>"` | finished | done |

**Start hook.** The core builds the turn brief from stored state only: goal, handover, the answer to
the last decision, human messages since the previous brief, the task's attachments, how the
previous turn ended, and the protocol above. A task never depends on what the agent remembers.

**Attachments.** A human (CLI, UI or plugin) can give a task files at any time — screenshots as
visual evidence, logs, PDFs. The bytes go to `attachments/<task>/<sha256 prefix>/<name>` in the data
directory; the row and an `attachment.added` event are written in one transaction. Attaching
changes nothing about the task's state: clients upload first, then send the message, answer,
reopen or move it belongs to, so one turn sees both. A new task with files is created in Backlog
and moved to In progress after the upload, so its first turn sees them. Every brief lists the
absolute path of every attachment (the agent remembers nothing) and marks the ones added since the
last delivered brief `— new`; the agent opens them with its own tools, so any CLI that can read a
file can look at a screenshot. A QA child gets the paths of the tested task's attachments in its
goal. Agents cannot attach: their turn token only ends their turn and creates children.

**Stop hook.** When the agent's process group is gone, the core decides once:

| Process exit | Disposition | Result |
|---|---|---|
| clean | chosen | apply it |
| clean | none, first time | one reminder turn that only asks for the next action |
| clean | none, again | waiting (human) |
| failed, timed out, stopped, server restarted | any | waiting (human), with the diagnostic and what the agent had chosen |

The first disposition of a turn stands: repeating it is harmless, changing it is refused. A turn
budget per task (default 50) hands back to the human when used up and is refilled when the human
sends the task back to work. It never completes a task.

Only one agent runs in a workspace at a time. Agent processes left behind by a crashed server are
killed at startup before their turns are recovered.

## Hierarchy and waits

A task may have a parent; a task created from inside a turn becomes a child of that turn's task.
`wait --for-children` and `wait --for-task` resolve when the other tasks are `done` — a child that
needs the human already shows up for the human. Waits are checked the moment a turn ends and on
every dispatcher tick. A wait on a task that itself waits for the waiter is refused. There are no
other relationship mechanisms: no dependency graph, no text conventions, no inherited settings.

## Agents — one generic adapter

An agent is configuration, not code:

```toml
[agents.claude]
command = "claude"
args = ["-p", "--dangerously-skip-permissions"]
timeoutMinutes = 120
```

The runner starts the program in the task's workspace, without a shell, in its own process group.
The brief goes to stdin, or replaces `{prompt}` in an argument. Output is appended to the turn log.
Because dispositions go through the `tjorch` CLI, **no output is parsed** — any CLI that can run a
shell command can be an agent. Every turn starts fresh from the brief; resuming an agent's own
session is deliberately not part of the first version.

## Automations

An automation is a schedule that creates ordinary tasks: a five-field cron expression (server local
time), a goal, an agent and a workspace. Each scheduled minute creates at most one task, also
across restarts; minutes the server was down are skipped. The task then runs like any other.

## Server, CLI, UI

- `tjorch serve` — HTTP API, dispatcher (first in first out, `maxParallel`), automations, plugins.
- `tjorch task …`, `tjorch automation …` — thin API client for humans and scripts.
- Web UI (static files, no build step) — a board with the five stages and drag and drop (top-level
  tasks only; anything that needs the human, children included, is listed above it), a plain list,
  task detail with stage buttons, turn log, answer, message, stop, resume, new task, automations.
  Every text the human sends (new task, message, answer, reopen) can carry files: picked, pasted
  from the clipboard, or dropped. Attachments show as a gallery on the task page. Downloads need the
  operator token (the UI fetches them into blob URLs); only images, plain text and PDF are served
  inline, everything else as a sandboxed download, so an uploaded HTML file never runs on the UI's
  origin. One upload is at most 25 MB.
- **No login system.** The server binds to `127.0.0.1` and checks the `Host` header. Every request
  needs the operator token, a random secret created in the data directory (`operator-token`, mode
  600) that the CLI reads by itself. Operators who expose tjorch put their own authentication in
  front. An agent's turn token can only create child tasks of its
  own task and end its own turn; its CLI never sends the operator token. Only one server may run per
  data directory.

## Plugin API

A plugin is an ES module whose default export is `{ name, apiVersion: 1, register(api) }`, listed
under `plugins` in `config.toml`. It depends on `@tjorch/plugin-api` only.

- `api.onEvent(handler)` — every committed event, in order, from the plugin's own durable cursor;
  at-least-once, so a failed handler sees the event again.
- `api.tasks` — the same commands the CLI uses (`create`, `message`, `attach`, `answer`, `resume`,
  `stop`, `reopen`, `move`, `get`, `list`, `wait`), acting as `plugin:<name>`.
- `api.config` — the plugin's `[plugin.<name>]` table. `api.log`.

That covers notifications, chat bridges, exporters and producers of tasks (webhooks, forge events).
Code adapters, HTTP routes, launch hooks and UI panels are added when a real plugin needs them.
The plugin API has its own version; the server refuses a plugin built for another one.

## Packages

```
packages/
  core/        task model, state machine, SQLite store, dispatcher, runner, cron
  server/      HTTP API, web UI, plugin loader, the serve() entry point
  cli/         the `tjorch` binary
  plugin-api/  the plugin contract (types only)
```

## Explicitly not in the core

Chat apps, usage and billing dashboards, time tracking, provider account rotation and fallback
chains, model reservations and inherited pins, AI pre-checks of decisions, decision policies, PR
review workflows, terminal attach, offline UI, Git as a second task store, spaces. Each can be a
plugin on the API above.
