import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const bin = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "packages/cli/bin/tjorch");
const run = promisify(execFile);

let dir: string;
const tjorch = async (...args: string[]) => {
  try {
    const r = await run(bin, args, { env: { ...process.env, TJORCH_LEGACY_DIR: dir } });
    return { code: 0, out: r.stdout };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, out: err.stdout + err.stderr };
  }
};

describe("tjorch legacy", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "legacy-"));
    mkdirSync(join(dir, "blobs"));
    const db = new DatabaseSync(join(dir, "paperclip.db"));
    db.exec(`
      CREATE TABLE agents (id TEXT, name TEXT);
      CREATE TABLE issues (id TEXT, identifier TEXT, issue_number INT, title TEXT, description TEXT, status TEXT, priority TEXT, assignee_agent_id TEXT, parent_id TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE issue_comments (id TEXT, issue_id TEXT, author_agent_id TEXT, author_user_id TEXT, body TEXT, created_at TEXT, deleted_at TEXT);
      CREATE TABLE documents (id TEXT, title TEXT, latest_revision_number INT, latest_body TEXT);
      CREATE TABLE issue_documents (issue_id TEXT, document_id TEXT, key TEXT);
      CREATE TABLE issue_work_products (issue_id TEXT, type TEXT, provider TEXT, title TEXT, url TEXT, status TEXT, created_at TEXT);
      CREATE TABLE legacy_blob_refs (kind TEXT, ref_id TEXT, sha256 TEXT, original_name TEXT, content_type TEXT, issue_id TEXT, comment_id TEXT, missing INT);
      CREATE VIRTUAL TABLE legacy_fts USING fts5(kind, identifier, ref_id, title, body);
      INSERT INTO agents VALUES ('a1', 'Backend Agent');
      INSERT INTO issues VALUES ('i1', 'MIT-1', 1, 'Parent', 'root', 'done', 'high', NULL, NULL, '2026-01-01', NULL);
      INSERT INTO issues VALUES ('i2', 'MIT-2', 2, 'Flyer sync', 'Fix the watchdog', 'done', 'high', 'a1', 'i1', '2026-01-02', '2026-01-03');
      INSERT INTO issue_comments VALUES ('c1', 'i2', 'a1', NULL, 'first comment', '2026-01-02T10', NULL);
      INSERT INTO issue_comments VALUES ('c2', 'i2', NULL, 'u1', 'second about hung worker', '2026-01-02T11', NULL);
      INSERT INTO documents VALUES ('d1', 'Plan', 3, 'plan body');
      INSERT INTO issue_documents VALUES ('i2', 'd1', 'plan');
      INSERT INTO legacy_blob_refs VALUES ('asset', 'x', 'abc123', 'shot.png', 'image/png', 'i2', NULL, 0);
      INSERT INTO legacy_fts VALUES ('issue', 'MIT-2', 'i2', 'Flyer sync', 'Fix the watchdog');
      INSERT INTO legacy_fts VALUES ('comment', 'MIT-2', 'c2', 'Flyer sync', 'second about hung worker');
    `);
    db.close();
  });

  it("shows an issue with its documents and attachments", async () => {
    const { code, out } = await tjorch("legacy", "show", "mit-2");
    expect(code).toBe(0);
    expect(out).toContain("MIT-2  Flyer sync");
    expect(out).toContain("assignee Backend Agent");
    expect(out).toContain("parent MIT-1");
    expect(out).toContain("plan  \"Plan\"  rev 3");
    expect(out).toContain("shot.png  image/png  abc123");
    expect(out).toContain("2 comments");
  });

  it("prints comments in order and searches full text", async () => {
    const comments = await tjorch("legacy", "comments", "MIT-2");
    expect(comments.out.indexOf("first comment")).toBeLessThan(comments.out.indexOf("second about"));
    expect(comments.out).toContain("Backend Agent");
    const hits = await tjorch("legacy", "search", "hung worker");
    expect(hits.out).toContain("MIT-2  comment");
    expect((await tjorch("legacy", "search", "nothing-here")).out).toContain("no matches");
  });

  it("fails clearly on an unknown issue", async () => {
    const r = await tjorch("legacy", "show", "MIT-99");
    expect(r.code).toBe(1);
    expect(r.out).toContain("no legacy issue MIT-99");
  });
});
