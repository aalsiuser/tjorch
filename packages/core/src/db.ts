import { DatabaseSync } from "node:sqlite";

/** Schema versions, applied in order. Never edit a published entry; append a new one. */
export const MIGRATIONS: string[] = [
  `
  create table tasks (
    id integer primary key autoincrement,
    title text not null,
    goal text not null,
    workspace text not null,
    agent text not null,
    agent_options text not null default '{}',
    parent_id integer references tasks(id),
    state text not null check (state in ('queued','running','waiting','done')),
    handover text,
    result text,
    created_by text not null,
    created_at text not null,
    updated_at text not null,
    queued_at text,
    budget_from_seq integer not null default 0,
    revision integer not null default 1
  );
  create index tasks_state on tasks(state, queued_at);
  create index tasks_parent on tasks(parent_id);

  create table turns (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    seq integer not null,
    agent text not null,
    token_hash text not null,
    started_at text not null,
    ended_at text,
    exit text check (exit in ('ok','failed','stopped','interrupted')),
    disposition text,
    diagnostic text,
    reminder integer not null default 0,
    stop_requested integer not null default 0,
    brief_through integer not null default 0,
    pid integer,
    pid_started text,
    unique (task_id, seq)
  );
  create unique index turns_one_active on turns(task_id) where ended_at is null;

  create table waits (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    kind text not null check (kind in ('decision','time','task','children','human')),
    reason text not null,
    wake_at text,
    for_task integer references tasks(id),
    question text,
    options text,
    answer text,
    created_at text not null,
    closed_at text
  );
  create unique index waits_one_active on waits(task_id) where closed_at is null;

  create table events (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    turn_id integer references turns(id),
    actor text not null,
    kind text not null,
    payload text not null default '{}',
    at text not null
  );
  create index events_task on events(task_id, id);

  create table receipts (
    actor text not null,
    request_id text not null,
    result text not null,
    at text not null,
    primary key (actor, request_id)
  );

  create table automations (
    id integer primary key autoincrement,
    title text not null,
    schedule text not null,
    goal text not null,
    agent text not null,
    workspace text not null,
    enabled integer not null default 1,
    last_slot text,
    created_at text not null
  );

  create table plugin_cursors (
    plugin text primary key,
    last_event_id integer not null
  );
  `,
  // Board stages. Existing work keeps running: finished tasks go to Done, everything else to In
  // progress. Putting them in Backlog would stop every task already in flight.
  `
  alter table tasks add column stage text not null default 'backlog'
    check (stage in ('backlog','in_progress','review','testing','done'));
  alter table tasks add column qa_task_id integer references tasks(id);
  update tasks set stage = case when state = 'done' then 'done' else 'in_progress' end;
  create index tasks_stage on tasks(stage, state, queued_at);
  `,
  // Attachments: files the human hands a task. The bytes live on disk, under the data directory.
  `
  create table attachments (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    -- the attachment.added event, set in the same transaction
    event_id integer references events(id),
    name text not null,
    mime text not null,
    size integer not null,
    sha256 text not null,
    path text not null,
    created_by text not null,
    created_at text not null
  );
  create index attachments_task on attachments(task_id, id);
  `,
];

/** Opens (and migrates) a tjorch database. Use ":memory:" in tests. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = WAL; pragma foreign_keys = ON; pragma busy_timeout = 5000;");
  const row = db.prepare("pragma user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec("begin immediate");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`pragma user_version = ${v + 1}`);
      db.exec("commit");
    } catch (err) {
      db.exec("rollback");
      throw err;
    }
  }
  return db;
}
