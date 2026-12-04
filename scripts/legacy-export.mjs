#!/usr/bin/env node
// Export a restored Paperclip Postgres into ~/.tjorch/legacy/paperclip.db (SQLite) plus a
// content-addressed blob store. Idempotent: rows are INSERT OR IGNORE on the primary key and
// blobs are keyed by sha256, so a re-run only adds what is new. Needs Node >= 24 (node:sqlite).
//
//   node scripts/legacy-export.mjs [--container pg-legacy-2088] [--db paperclip]
//     [--out ~/.tjorch/legacy] [--paperclip-data ~/.paperclip/instances/default/data]
//     [--report <file>] [--no-blobs]
import { DatabaseSync } from "node:sqlite";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash, randomInt } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, chmodSync, copyFileSync, statSync, writeFileSync, renameSync, rmSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({
  options: {
    container: { type: "string", default: "pg-legacy-2088" },
    db: { type: "string", default: "paperclip" },
    out: { type: "string", default: join(homedir(), ".tjorch", "legacy") },
    "paperclip-data": { type: "string", default: join(homedir(), ".paperclip", "instances", "default", "data") },
    report: { type: "string" },
    "no-blobs": { type: "boolean", default: false },
  },
});

// Whole tables that hold credentials, sessions or key material. Never imported.
const SECRET_TABLES = new Set([
  "agent_api_keys", "board_api_keys", "agent_identity_keys", "company_secrets", "company_secret_versions",
  "company_secret_bindings", "company_secret_provider_configs", "company_secret_proposals", "secret_access_events",
  "user_secret_definitions", "user_secret_declarations", "adapter_auth_sessions", "tool_gateway_sessions",
  "connection_token_issuances", "tool_mcp_gateway_tokens", "tool_oauth_states", "muse_credentials", "session",
  "account", "verification", "agent_task_sessions", "agent_session_goal_actions", "browser_use_sessions",
  "chat_voice_sessions", "environment_custom_image_setup_sessions", "cli_auth_challenges", "invites",
]);
const isSecretTable = (t) => SECRET_TABLES.has(t) || t.startsWith("mcp_oauth_");
// Credential-looking columns inside otherwise kept tables are dropped (token *counts* are kept).
const SECRET_COLUMN =
  /(password|(^|_)token$|token_hash|token_sha256|(^|_)secret$|secret_hash|key_hash|private_key|^credential_key$|credential_fingerprint|pending_key_hash|challenge_hash|ticket_hash|pairing_code_hash|^external_credential$|refresh_token|access_token|^upload_token$|^lease_token$|^public_share_token$|secret_ids?$|secret_refs$|api_key_id$|private_state$|authority_digest$|(^|_)token_id$|pending_token_url$|credential_refs$)/i;
// JSON values under credential-looking keys are redacted unless they are secret references.
const SECRET_JSON_KEY = /(api[_-]?key|password|secret|authorization|bearer|private[_-]?key|(^|_)token$)/i;

const out = opt.out;
const blobDir = join(out, "blobs");
mkdirSync(blobDir, { recursive: true, mode: 0o700 });
chmodSync(out, 0o700);
chmodSync(blobDir, 0o700);

const psqlArgs = ["exec", "-i", opt.container, "psql", "-U", "postgres", "-d", opt.db, "-At", "-v", "ON_ERROR_STOP=1"];
const pgQuery = (sql) => execFileSync("docker", [...psqlArgs, "-c", sql], { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const q = (id) => `"${id.replace(/"/g, '""')}"`;

const dbPath = join(out, "paperclip.db");
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
chmodSync(dbPath, 0o600);

const affinity = (dt) =>
  ["integer", "bigint", "smallint", "boolean"].includes(dt) ? "INTEGER" : ["numeric", "double precision", "real"].includes(dt) ? "REAL" : "TEXT";

// ---- schema from information_schema ----
const cols = new Map(); // table -> [{name, dt}]
for (const line of pgQuery(
  `select c.table_name||E'\\t'||c.column_name||E'\\t'||c.data_type from information_schema.columns c join information_schema.tables t on t.table_schema=c.table_schema and t.table_name=c.table_name where c.table_schema='public' and t.table_type='BASE TABLE' order by c.table_name, c.ordinal_position`,
).split("\n")) {
  const [t, name, dt] = line.split("\t");
  if (!cols.has(t)) cols.set(t, []);
  cols.get(t).push({ name, dt });
}
const pks = new Map();
for (const line of pgQuery(
  `select tc.table_name||E'\\t'||string_agg(kcu.column_name, ',' order by kcu.ordinal_position) from information_schema.table_constraints tc join information_schema.key_column_usage kcu on kcu.constraint_name=tc.constraint_name and kcu.table_schema=tc.table_schema where tc.table_schema='public' and tc.constraint_type='PRIMARY KEY' group by tc.table_name, tc.constraint_name`,
).split("\n")) {
  const [t, k] = line.split("\t");
  pks.set(t, k.split(","));
}

const report = { exportedAt: new Date().toISOString(), excludedTables: [], droppedColumns: [], tables: [], redactedJsonValues: 0, blobs: {}, problems: [] };
const redact = (v) => {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_JSON_KEY.test(k) && typeof x === "string" && x.length > 0) {
        report.redactedJsonValues++;
        o[k] = "[redacted]";
      } else o[k] = redact(x);
    }
    return o;
  }
  return v;
};
const toCell = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "object") return JSON.stringify(redact(v));
  return v;
};

async function exportTable(table) {
  const kept = cols.get(table).filter((c) => !SECRET_COLUMN.test(c.name));
  for (const c of cols.get(table)) if (SECRET_COLUMN.test(c.name)) report.droppedColumns.push(`${table}.${c.name}`);
  const pk = (pks.get(table) ?? []).filter((k) => kept.some((c) => c.name === k));
  const useHash = pk.length === 0;
  const defs = kept.map((c) => `${q(c.name)} ${affinity(c.dt)}`);
  if (useHash) defs.push("_rowhash TEXT PRIMARY KEY");
  else defs.push(`PRIMARY KEY (${pk.map(q).join(",")})`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${q(table)} (${defs.join(", ")})`);
  const names = kept.map((c) => c.name);
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO ${q(table)} (${names.map(q).join(",")}${useHash ? ",_rowhash" : ""}) VALUES (${names.map(() => "?").join(",")}${useHash ? ",?" : ""})`,
  );
  const sel = kept.map((c) => `${q(c.name)}`).join(",");
  const child = spawn("docker", [...psqlArgs, "-c", `select row_to_json(t) from (select ${sel} from public.${q(table)}) t`], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  let n = 0;
  db.exec("BEGIN");
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line) continue;
    const row = JSON.parse(line);
    const cells = names.map((k) => toCell(row[k]));
    if (useHash) cells.push(createHash("sha256").update(line).digest("hex"));
    stmt.run(...cells);
    n++;
  }
  db.exec("COMMIT");
  const code = await new Promise((r) => child.on("close", r));
  if (code !== 0) throw new Error(`psql failed for ${table}: ${stderr.slice(0, 300)}`);
  return n;
}

for (const table of [...cols.keys()].sort()) {
  if (isSecretTable(table)) {
    report.excludedTables.push(table);
    continue;
  }
  const rowsRead = await exportTable(table);
  const pgCount = Number(pgQuery(`select count(*) from public.${q(table)}`));
  const sqliteCount = db.prepare(`SELECT count(*) AS n FROM ${q(table)}`).get().n;
  report.tables.push({ table, postgres: pgCount, sqlite: sqliteCount, read: rowsRead, ok: pgCount === sqliteCount });
}

// ---- blobs ----
const sha256File = (p) =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(p).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });

db.exec(`CREATE TABLE IF NOT EXISTS legacy_blobs (sha256 TEXT PRIMARY KEY, bytes INTEGER NOT NULL, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS legacy_blob_refs (kind TEXT NOT NULL, ref_id TEXT NOT NULL, sha256 TEXT, original_name TEXT, content_type TEXT, issue_id TEXT, comment_id TEXT, missing INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, ref_id));`);

async function ingestBlob({ kind, refId, src, expectSha, name, type, issueId, commentId }) {
  const have = db.prepare("SELECT 1 FROM legacy_blob_refs WHERE kind=? AND ref_id=?").get(kind, refId);
  if (have) return "kept";
  const ins = (sha, missing) =>
    db.prepare("INSERT OR IGNORE INTO legacy_blob_refs (kind,ref_id,sha256,original_name,content_type,issue_id,comment_id,missing) VALUES (?,?,?,?,?,?,?,?)").run(kind, refId, sha, name ?? null, type ?? null, issueId ?? null, commentId ?? null, missing);
  if (!existsSync(src)) {
    ins(expectSha ?? null, 1);
    return "missing";
  }
  const sha = await sha256File(src);
  if (expectSha && sha !== expectSha) report.problems.push(`${kind} ${refId}: sha256 ${sha} != recorded ${expectSha}`);
  const dest = join(blobDir, sha);
  if (!existsSync(dest)) {
    const tmp = `${dest}.tmp`;
    copyFileSync(src, tmp, constants.COPYFILE_FICLONE);
    chmodSync(tmp, 0o600);
    renameSync(tmp, dest);
    db.prepare("INSERT OR IGNORE INTO legacy_blobs (sha256,bytes,kind) VALUES (?,?,?)").run(sha, statSync(dest).size, kind);
  }
  ins(sha, 0);
  return "added";
}

if (!opt["no-blobs"]) {
  const data = opt["paperclip-data"];
  const tally = { assets: { added: 0, kept: 0, missing: 0 }, run_logs: { added: 0, kept: 0, missing: 0 } };
  const assets = pgQuery(
    `select row_to_json(t) from (select a.id, a.object_key, a.sha256, a.original_filename, a.content_type, ia.issue_id, ia.issue_comment_id from assets a left join issue_attachments ia on ia.asset_id=a.id) t`,
  ).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const a of assets) {
    const r = await ingestBlob({ kind: "asset", refId: a.id, src: join(data, "storage", a.object_key), expectSha: a.sha256, name: a.original_filename, type: a.content_type, issueId: a.issue_id, commentId: a.issue_comment_id });
    tally.assets[r]++;
  }
  const runs = pgQuery(`select row_to_json(t) from (select id, log_ref, log_sha256 from heartbeat_runs where log_store='local_file' and log_ref is not null) t`)
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const r of runs) {
    const res = await ingestBlob({ kind: "run_log", refId: r.id, src: join(data, "run-logs", r.log_ref), expectSha: r.log_sha256 });
    tally.run_logs[res]++;
  }
  report.blobs = {
    assetsInPostgres: Number(pgQuery("select count(*) from assets")),
    runLogsInPostgres: Number(pgQuery("select count(*) from heartbeat_runs where log_store='local_file' and log_ref is not null")),
    tally,
    blobFiles: db.prepare("SELECT count(*) AS n FROM legacy_blobs").get().n,
    refsMissingSource: db.prepare("SELECT count(*) AS n FROM legacy_blob_refs WHERE missing=1").get().n,
  };
  // spot-check: re-hash 25 random stored blobs against their file name
  const all = db.prepare("SELECT sha256 FROM legacy_blobs").all().map((r) => r.sha256);
  const picks = new Set();
  while (picks.size < Math.min(25, all.length)) picks.add(all[randomInt(all.length)]);
  let bad = 0;
  for (const sha of picks) if ((await sha256File(join(blobDir, sha))) !== sha) bad++;
  report.blobs.spotChecked = picks.size;
  report.blobs.spotCheckMismatches = bad;
}

// ---- full-text index (rebuilt each run; ~20k rows) ----
db.exec(`DROP TABLE IF EXISTS legacy_fts;
CREATE VIRTUAL TABLE legacy_fts USING fts5(kind UNINDEXED, identifier UNINDEXED, ref_id UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2');
INSERT INTO legacy_fts SELECT 'issue', identifier, id, title, coalesce(description,'') FROM issues;
INSERT INTO legacy_fts SELECT 'comment', i.identifier, c.id, i.title, c.body FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE c.deleted_at IS NULL;
INSERT INTO legacy_fts SELECT 'document', i.identifier, d.id, d.title||' ['||id2.key||']', coalesce(d.latest_body,'') FROM issue_documents id2 JOIN documents d ON d.id=id2.document_id JOIN issues i ON i.id=id2.issue_id;
CREATE INDEX IF NOT EXISTS legacy_issues_identifier ON issues(identifier);
CREATE INDEX IF NOT EXISTS legacy_comments_issue ON issue_comments(issue_id, created_at);`);
report.fts = db.prepare("SELECT kind, count(*) AS n FROM legacy_fts GROUP BY kind").all().map((r) => ({ ...r }));

db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();

const bad = report.tables.filter((t) => !t.ok);
report.clean = bad.length === 0 && report.problems.length === 0 && (report.blobs.spotCheckMismatches ?? 0) === 0;
const md = [
  `# Legacy export reconciliation (${report.exportedAt})`,
  `Result: ${report.clean ? "CLEAN" : "NOT CLEAN"}`,
  `Tables exported: ${report.tables.length}; excluded as secrets: ${report.excludedTables.length} (${report.excludedTables.join(", ")})`,
  `Row-count mismatches: ${bad.length}${bad.length ? " " + bad.map((t) => `${t.table} pg=${t.postgres} sqlite=${t.sqlite}`).join("; ") : ""}`,
  `Total rows: ${report.tables.reduce((s, t) => s + t.sqlite, 0)}`,
  `Dropped credential columns (${report.droppedColumns.length}): ${report.droppedColumns.join(", ")}`,
  `Redacted JSON string values under credential-looking keys: ${report.redactedJsonValues}`,
  `Blobs: ${JSON.stringify(report.blobs)}`,
  `Problems: ${report.problems.length ? report.problems.slice(0, 20).join("; ") : "none"}`,
  `FTS rows: ${JSON.stringify(report.fts)}`,
  "",
  "## Per-table row counts (non-empty tables)",
  "table | postgres | sqlite",
  "--- | --- | ---",
  ...report.tables.filter((t) => t.postgres > 0).map((t) => `${t.table} | ${t.postgres} | ${t.sqlite}`),
  `Empty tables: ${report.tables.filter((t) => t.postgres === 0).length}`,
].join("\n");
if (opt.report) writeFileSync(opt.report, md + "\n");
console.log(md.split("\n").slice(0, 9).join("\n"));
process.exit(report.clean ? 0 : 1);
