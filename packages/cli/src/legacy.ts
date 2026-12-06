import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApiError } from "./client.js";
import { importAll } from "./legacy-import.js";

type Row = Record<string, string | number | null>;

export const legacyDir = (): string => process.env.TJORCH_LEGACY_DIR ?? join(homedir(), ".tjorch", "legacy");

function open(): DatabaseSync {
  const file = join(legacyDir(), "paperclip.db");
  if (!existsSync(file)) throw new ApiError(`no legacy store at ${file} (run scripts/legacy-export.mjs)`);
  return new DatabaseSync(file, { readOnly: true });
}

const all = (db: DatabaseSync, sql: string, ...args: (string | number)[]): Row[] => db.prepare(sql).all(...args) as Row[];

function issueByIdentifier(db: DatabaseSync, ref: string | undefined): Row {
  const identifier = (ref ?? "").trim().toUpperCase();
  if (!/^[A-Z]+-\d+$/.test(identifier)) throw new ApiError("expected an issue identifier like MIT-123");
  const [issue] = all(db, "SELECT * FROM issues WHERE identifier = ?", identifier);
  if (!issue) throw new ApiError(`no legacy issue ${identifier}`);
  return issue;
}

const authorOf = (db: DatabaseSync, c: Row): string => {
  if (c.author_agent_id) {
    const [agent] = all(db, "SELECT name FROM agents WHERE id = ?", c.author_agent_id as string);
    return agent ? String(agent.name) : `agent:${c.author_agent_id}`;
  }
  return c.author_user_id ? "board" : "system";
};

function printComments(db: DatabaseSync, issueId: string): number {
  const comments = all(db, "SELECT * FROM issue_comments WHERE issue_id = ? AND deleted_at IS NULL ORDER BY created_at, id", issueId);
  for (const c of comments) process.stdout.write(`--- ${c.created_at} ${authorOf(db, c)}\n${c.body}\n`);
  return comments.length;
}

function show(db: DatabaseSync, ref: string | undefined): void {
  const issue = issueByIdentifier(db, ref);
  const id = issue.id as string;
  const out = process.stdout;
  out.write(`${issue.identifier}  ${issue.title}\n`);
  out.write(`status ${issue.status}  priority ${issue.priority}  created ${issue.created_at}  completed ${issue.completed_at ?? "-"}\n`);
  if (issue.assignee_agent_id) out.write(`assignee ${authorOf(db, { author_agent_id: issue.assignee_agent_id })}\n`);
  if (issue.parent_id) {
    const [parent] = all(db, "SELECT identifier FROM issues WHERE id = ?", issue.parent_id as string);
    if (parent) out.write(`parent ${parent.identifier}\n`);
  }
  const children = all(db, "SELECT identifier, title, status FROM issues WHERE parent_id = ? ORDER BY issue_number", id);
  for (const c of children) out.write(`child ${c.identifier} [${c.status}] ${c.title}\n`);
  out.write(`\n${issue.description ?? "(no description)"}\n`);

  const docs = all(
    db,
    "SELECT d.key, x.title, x.latest_revision_number AS rev, length(x.latest_body) AS chars FROM issue_documents d JOIN documents x ON x.id = d.document_id WHERE d.issue_id = ? ORDER BY d.key",
    id,
  );
  if (docs.length) out.write(`\ndocuments (${docs.length})\n`);
  for (const d of docs) out.write(`  ${d.key}  "${d.title ?? ""}"  rev ${d.rev}  ${d.chars} chars\n`);

  const products = all(db, "SELECT type, provider, title, url, status FROM issue_work_products WHERE issue_id = ? ORDER BY created_at", id);
  if (products.length) out.write(`\nwork products (${products.length})\n`);
  for (const p of products) out.write(`  ${p.type}/${p.provider} [${p.status}] ${p.title ?? ""} ${p.url ?? ""}\n`);

  const files = all(db, "SELECT original_name, content_type, sha256, missing FROM legacy_blob_refs WHERE kind = 'asset' AND issue_id = ?", id);
  if (files.length) out.write(`\nattachments (${files.length})  blobs in ${join(legacyDir(), "blobs")}\n`);
  for (const f of files) out.write(`  ${f.original_name ?? "(unnamed)"}  ${f.content_type ?? ""}  ${f.missing ? "MISSING" : f.sha256}\n`);

  const n = (all(db, "SELECT count(*) AS n FROM issue_comments WHERE issue_id = ? AND deleted_at IS NULL", id)[0]?.n as number) ?? 0;
  out.write(`\n${n} comments (tjorch legacy comments ${issue.identifier})\n`);
}

function search(db: DatabaseSync, text: string | undefined, limit: number): void {
  if (!text?.trim()) throw new ApiError("expected search text");
  const query = text.trim().split(/\s+/).map((w) => `"${w.replaceAll('"', '""')}"`).join(" ");
  const hits = all(
    db,
    "SELECT kind, identifier, title, snippet(legacy_fts, 4, '[', ']', '…', 12) AS snip FROM legacy_fts WHERE legacy_fts MATCH ? ORDER BY rank LIMIT ?",
    query,
    limit,
  );
  for (const h of hits) process.stdout.write(`${h.identifier}  ${h.kind}  ${h.title ?? ""}\n    ${String(h.snip).replace(/\s+/g, " ")}\n`);
  if (!hits.length) process.stdout.write("no matches\n");
}

function runImport(args: string[]): void {
  const at = args.indexOf("--workspace");
  const workspace = at >= 0 ? (args[at + 1] ?? process.cwd()) : process.cwd();
  const only = args.filter((a, i) => /^MIT-\d+$/.test(a) && args[i - 1] !== "--workspace");
  const s = importAll({ root: legacyDir(), workspace, only: only.length ? only : undefined });
  process.stdout.write(`created ${s.created}  updated ${s.updated}  unchanged ${s.unchanged}  (open ${s.open}, closed ${s.closed})\nbundles in ${join(legacyDir(), "bundles")}\n`);
}

export async function legacyCommand(command: string, args: string[]): Promise<number> {
  if (command === "import") {
    runImport(args);
    return 0;
  }
  const db = open();
  try {
    if (command === "show") show(db, args[0]);
    else if (command === "comments") {
      const issue = issueByIdentifier(db, args[0]);
      if (printComments(db, issue.id as string) === 0) process.stdout.write("no comments\n");
    } else if (command === "search") {
      const limitAt = args.indexOf("--limit");
      const limit = limitAt >= 0 ? Number(args[limitAt + 1]) || 20 : 20;
      const words = limitAt >= 0 ? args.slice(0, limitAt).concat(args.slice(limitAt + 2)) : args;
      search(db, words.join(" "), limit);
    } else throw new ApiError(`unknown legacy command "${command}" (show, search, comments, import)`);
    return 0;
  } finally {
    db.close();
  }
}
