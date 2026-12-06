import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Engine, openDb } from "@tjorch/core";
import { ApiError } from "./client.js";
import { dataDir } from "./config.js";

type Row = Record<string, string | number | null>;

const all = (db: DatabaseSync, sql: string, ...args: (string | number)[]): Row[] => db.prepare(sql).all(...args) as Row[];

/** Paperclip statuses that were finished work: they import closed. Everything else stays open. */
const CLOSED = new Set(["done", "cancelled"]);

const REDACTED = "[redacted-secret]";

/** Literal secrets that must never reach a bundle: the live operator token and this process's API key. */
function literalSecrets(): string[] {
  const secrets: string[] = [];
  for (const dir of new Set([dataDir(), join(homedir(), ".tjorch")])) {
    const file = join(dir, "operator-token");
    if (existsSync(file)) secrets.push(readFileSync(file, "utf8").trim());
  }
  if (process.env.PAPERCLIP_API_KEY) secrets.push(process.env.PAPERCLIP_API_KEY);
  return secrets.filter((s) => s.length >= 12);
}

/** Replaces credential-shaped text. Placeholders such as `<token>` or `$TOKEN` are documentation, not secrets, and stay. */
export function scrub(text: string, literals: string[] = literalSecrets()): string {
  let out = text;
  for (const secret of literals) out = out.replaceAll(secret, REDACTED);
  return out
    .replace(/([?#&]token=)(?!<|\$|\{)[^\s&"')`>]+/g, `$1${REDACTED}`)
    .replace(/(Bearer\s+)(?![<$"{])[A-Za-z0-9._~+/=-]{20,}/g, `$1${REDACTED}`)
    .replace(/(\btokens?\s*:\s*\n+\s*(?:```[a-z]*\n\s*)?)(?![<$"{])[A-Za-z0-9_-]{24,}\b/gi, `$1${REDACTED}`)
    .replace(/\bpcp_[A-Za-z0-9_]{8,}/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED);
}

const agentName = (db: DatabaseSync, id: string | number | null | undefined): string => {
  if (!id) return "unassigned";
  const [agent] = all(db, "SELECT name FROM agents WHERE id = ?", id as string);
  return agent ? String(agent.name) : `agent:${id}`;
};

const authorOf = (db: DatabaseSync, c: Row): string => (c.author_agent_id ? agentName(db, c.author_agent_id) : c.author_user_id ? "board" : "system");

const identifierOf = (db: DatabaseSync, id: string | number | null | undefined): string => {
  const [row] = all(db, "SELECT identifier FROM issues WHERE id = ?", id as string);
  return row ? String(row.identifier) : `unknown:${id}`;
};

const bundleDir = (root: string, identifier: string): string => join(root, "bundles", identifier);

function issueMarkdown(db: DatabaseSync, issue: Row): string {
  const lines = [`# ${issue.identifier} ${issue.title}`, ""];
  lines.push(`- status: ${issue.status}`, `- priority: ${issue.priority ?? "none"}`, `- assignee: ${agentName(db, issue.assignee_agent_id)}`);
  lines.push(`- created: ${issue.created_at}`, `- completed: ${issue.completed_at ?? issue.cancelled_at ?? "no"}`);
  const parent = issue.parent_id ? identifierOf(db, issue.parent_id) : null;
  if (parent) lines.push(`- parent: ${parent}`);
  const children = all(db, "SELECT identifier, status, title FROM issues WHERE parent_id = ? ORDER BY created_at", issue.id as string);
  for (const c of children) lines.push(`- child: ${c.identifier} [${c.status}] ${c.title}`);
  for (const r of all(db, "SELECT issue_id FROM issue_relations WHERE related_issue_id = ? AND type = 'blocks'", issue.id as string)) lines.push(`- blocked by: ${identifierOf(db, r.issue_id)}`);
  for (const r of all(db, "SELECT related_issue_id FROM issue_relations WHERE issue_id = ? AND type = 'blocks'", issue.id as string)) lines.push(`- blocks: ${identifierOf(db, r.related_issue_id)}`);
  for (const p of all(db, "SELECT type, provider, title, url, status FROM issue_work_products WHERE issue_id = ? ORDER BY created_at", issue.id as string)) {
    lines.push(`- work product: ${p.type}/${p.provider} [${p.status}] ${p.title ?? ""} ${p.url ?? ""}`.trimEnd());
  }
  lines.push("", "## Description", "", String(issue.description ?? "(no description)"));
  return lines.join("\n") + "\n";
}

function commentsMarkdown(db: DatabaseSync, issue: Row): { text: string; count: number } {
  const comments = all(db, "SELECT * FROM issue_comments WHERE issue_id = ? AND deleted_at IS NULL ORDER BY created_at, id", issue.id as string);
  const text = comments.map((c) => `--- ${c.created_at} ${authorOf(db, c)}\n${c.body}\n`).join("\n");
  return { text: comments.length ? text : "(no comments)\n", count: comments.length };
}

/** Safe file name for a document key or attachment name. */
const fileSafe = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_") || "unnamed";

function writeDocuments(db: DatabaseSync, issue: Row, dir: string): string[] {
  const docs = all(
    db,
    "SELECT d.key, x.id AS document_id, x.title, x.latest_revision_number AS rev, x.latest_body AS body FROM issue_documents d JOIN documents x ON x.id = d.document_id WHERE d.issue_id = ? ORDER BY d.key",
    issue.id as string,
  );
  if (!docs.length) return [];
  mkdirSync(join(dir, "documents"), { recursive: true });
  for (const d of docs) {
    const base = fileSafe(String(d.key));
    writeFileSync(join(dir, "documents", `${base}.md`), scrub(String(d.body ?? "")));
    const revisions = all(db, "SELECT revision_number, change_summary, created_at, created_by_agent_id, created_by_user_id FROM document_revisions WHERE document_id = ? ORDER BY revision_number", d.document_id as string);
    const list = revisions.map((r) => `- rev ${r.revision_number} ${r.created_at} ${r.created_by_agent_id ? agentName(db, r.created_by_agent_id) : r.created_by_user_id ? "board" : "system"}${r.change_summary ? `: ${r.change_summary}` : ""}`);
    writeFileSync(join(dir, "documents", `${base}.revisions.md`), scrub(`# ${d.key} "${d.title ?? ""}" (latest rev ${d.rev})\n\n${list.join("\n")}\n`));
  }
  return docs.map((d) => String(d.key));
}

const SECRET_FILE_NAME = /\.(p8|pem|key|p12|pfx|jks|keystore)$|google-services|service[-_]?account|credentials|\.env/i;
const SECRET_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|"private_key"\s*:|"(?:current_key|api_key|client_secret|private_key_id)"\s*:|AKIA[0-9A-Z]{16}/;
const SECRET_SCAN_MAX_BYTES = 1_000_000;

/** An attachment that carries credentials is withheld from the bundle: by file name, or by content for small text-like blobs. */
function carriesSecret(name: string, blob: string): boolean {
  if (SECRET_FILE_NAME.test(name)) return true;
  const bytes = readFileSync(blob);
  if (bytes.length > SECRET_SCAN_MAX_BYTES) return false;
  const text = bytes.toString("latin1");
  return SECRET_CONTENT.test(text) || scrub(text) !== text;
}

/** Hard-links each attachment blob into the bundle; copies when the bundle sits on another filesystem. Returns names written and names whose blob is gone. */
function linkAttachments(db: DatabaseSync, issue: Row, dir: string, root: string): { linked: string[]; missing: string[]; withheld: string[] } {
  const files = all(db, "SELECT ref_id, sha256, original_name, missing FROM legacy_blob_refs WHERE kind = 'asset' AND issue_id = ? ORDER BY ref_id", issue.id as string);
  const linked: string[] = [];
  const missing: string[] = [];
  const withheld: string[] = [];
  if (!files.length) return { linked, missing, withheld };
  mkdirSync(join(dir, "attachments"), { recursive: true });
  for (const f of files) {
    const name = fileSafe(String(f.original_name ?? f.ref_id));
    const blob = join(root, "blobs", String(f.sha256));
    if (f.missing || !f.sha256 || !existsSync(blob)) {
      missing.push(name);
      continue;
    }
    if (carriesSecret(name, blob)) {
      withheld.push(name);
      continue;
    }
    const target = join(dir, "attachments", `${String(f.ref_id).slice(0, 8)}-${basename(name)}`);
    if (existsSync(target)) rmSync(target);
    try {
      linkSync(blob, target);
    } catch {
      copyFileSync(blob, target);
    }
    linked.push(name);
  }
  if (withheld.length) writeFileSync(join(dir, "attachments", "WITHHELD.md"), `Withheld from this bundle because they carry credentials (still in the legacy blob store):\n\n${withheld.map((n) => `- ${n}`).join("\n")}\n`);
  return { linked, missing, withheld };
}

const RUNS_INDEX = new WeakMap<DatabaseSync, Map<string, Row[]>>();

/** One pass over heartbeat_runs: the per-issue json_extract scan took ~10 minutes over 10k runs. */
function runsByIssue(db: DatabaseSync): Map<string, Row[]> {
  const cached = RUNS_INDEX.get(db);
  if (cached) return cached;
  const index = new Map<string, Row[]>();
  const rows = all(
    db,
    "SELECT id, agent_id, status, invocation_source, started_at, finished_at, error, exit_code, json_extract(context_snapshot, '$.issueId') AS issue_id FROM heartbeat_runs ORDER BY COALESCE(started_at, created_at), id",
  );
  for (const row of rows) {
    if (typeof row.issue_id !== "string") continue;
    const list = index.get(row.issue_id) ?? [];
    list.push(row);
    index.set(row.issue_id, list);
  }
  RUNS_INDEX.set(db, index);
  return index;
}

function runsMarkdown(db: DatabaseSync, issue: Row): { text: string; count: number } {
  const runs = runsByIssue(db).get(issue.id as string) ?? [];
  if (!runs.length) return { text: "(no runs)\n", count: 0 };
  const lines = runs.map((r) => `- ${r.started_at ?? "never started"} → ${r.finished_at ?? "unfinished"} ${agentName(db, r.agent_id)} [${r.status}] via ${r.invocation_source ?? "?"}${r.exit_code !== null && r.exit_code !== 0 ? ` exit ${r.exit_code}` : ""}${r.error ? ` error: ${String(r.error).replace(/\s+/g, " ").slice(0, 300)}` : ""} (run ${r.id})`);
  return { text: `# Runs for ${issue.identifier}\n\n${lines.join("\n")}\n`, count: runs.length };
}

export interface ImportSummary {
  created: number;
  updated: number;
  unchanged: number;
  open: number;
  closed: number;
}

export interface ImportOptions {
  workspace: string;
  /** Limit to these identifiers (testing and spot repairs); default is every issue. */
  only?: string[];
  /** The legacy store directory holding paperclip.db, blobs/ and bundles/. */
  root: string;
}

/** Writes one issue's bundle. Rebuilt from scratch each run so a re-run converges and never leaves stale files. */
function writeBundle(db: DatabaseSync, issue: Row, root: string): Record<string, unknown> {
  const dir = bundleDir(root, String(issue.identifier));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "issue.md"), scrub(issueMarkdown(db, issue)));
  const comments = commentsMarkdown(db, issue);
  writeFileSync(join(dir, "comments.md"), scrub(comments.text));
  const documentKeys = writeDocuments(db, issue, dir);
  const attachments = linkAttachments(db, issue, dir, root);
  const runs = runsMarkdown(db, issue);
  writeFileSync(join(dir, "runs.md"), scrub(runs.text));
  return { comments: comments.count, documentKeys, attachments: attachments.linked.length, attachmentsMissing: attachments.missing, attachmentsWithheld: attachments.withheld, runs: runs.count };
}

function goalFor(issue: Row, bundle: string, status: string): string {
  const intro = CLOSED.has(status) ? `Archived Paperclip issue ${issue.identifier} (${status}). Nothing to do; read it for context.` : `Open Paperclip issue ${issue.identifier} (${status}) imported for triage.`;
  return [
    intro,
    "",
    `Bundle: ${bundle}`,
    `Files: issue.md (description and links), comments.md (full thread), documents/, attachments/, runs.md`,
    `Read it with: tjorch legacy show ${issue.identifier}`,
    "",
    "## Description",
    "",
    scrub(String(issue.description ?? "(no description)")),
  ].join("\n");
}

export function importAll(options: ImportOptions): ImportSummary {
  const { root } = options;
  const source = join(root, "paperclip.db");
  if (!existsSync(source)) throw new ApiError(`no legacy store at ${source} (run scripts/legacy-export.mjs)`);
  const legacy = new DatabaseSync(source, { readOnly: true });
  const target = openDb(join(dataDir(), "tjorch.db"));
  try {
    const engine = new Engine(target);
    const issues = all(legacy, "SELECT * FROM issues ORDER BY created_at, identifier");
    const summary: ImportSummary = { created: 0, updated: 0, unchanged: 0, open: 0, closed: 0 };
    for (const issue of issues) {
      if (options.only && !options.only.includes(String(issue.identifier))) continue;
      const status = String(issue.status);
      const closed = CLOSED.has(status);
      const stats = writeBundle(legacy, issue, root);
      const change = engine.importLegacy({
        key: String(issue.identifier),
        title: scrub(`[${issue.identifier}] ${issue.title}`),
        goal: goalFor(issue, bundleDir(root, String(issue.identifier)), status),
        workspace: options.workspace,
        agent: "claude",
        state: closed ? "done" : "waiting",
        result: closed ? `Imported from Paperclip as ${status}.` : null,
        waitReason: `Imported from Paperclip (${status}); no agent starts until someone resumes it.`,
        meta: { paperclipStatus: status, priority: issue.priority, assignee: agentName(legacy, issue.assignee_agent_id), parent: issue.parent_id ? identifierOf(legacy, issue.parent_id) : null, ...stats },
        createdAt: String(issue.created_at),
      });
      summary[change] += 1;
      summary[closed ? "closed" : "open"] += 1;
    }
    return summary;
  } finally {
    target.close();
    legacy.close();
  }
}
