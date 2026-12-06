import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "@tjorch/core";
import { beforeAll, describe, expect, it } from "vitest";
import { importAll, scrub } from "../src/legacy-import.js";

let legacy: string;
let home: string;
let workspace: string;
const OPERATOR = "Dgjev2Z4sOperatorTokenValue123456";

const tasks = () => {
  const db = openDb(join(home, "tjorch.db"));
  try {
    return db.prepare("select legacy_key k, title, state, goal, legacy_meta m from tasks order by legacy_key").all() as { k: string; title: string; state: string; goal: string; m: string }[];
  } finally {
    db.close();
  }
};
const bundle = (id: string, file: string) => readFileSync(join(legacy, "bundles", id, file), "utf8");

describe("legacy import", () => {
  beforeAll(() => {
    legacy = mkdtempSync(join(tmpdir(), "legacy-imp-"));
    home = mkdtempSync(join(tmpdir(), "home-imp-"));
    workspace = mkdtempSync(join(tmpdir(), "ws-imp-"));
    process.env.TJORCH_HOME = home;
    writeFileSync(join(home, "operator-token"), OPERATOR);
    mkdirSync(join(legacy, "blobs"));
    writeFileSync(join(legacy, "blobs", "abc123"), "png-bytes");
    writeFileSync(join(legacy, "blobs", "key1"), "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----\n");
    writeFileSync(join(legacy, "blobs", "svc1"), '{"type":"service_account","private_key":"x"}');
    writeFileSync(join(legacy, "blobs", "p8"), "harmless");
    const db = new DatabaseSync(join(legacy, "paperclip.db"));
    db.exec(`
      CREATE TABLE agents (id TEXT, name TEXT);
      CREATE TABLE issues (id TEXT, identifier TEXT, title TEXT, description TEXT, status TEXT, priority TEXT, assignee_agent_id TEXT, parent_id TEXT, created_at TEXT, completed_at TEXT, cancelled_at TEXT);
      CREATE TABLE issue_comments (id TEXT, issue_id TEXT, author_agent_id TEXT, author_user_id TEXT, body TEXT, created_at TEXT, deleted_at TEXT);
      CREATE TABLE documents (id TEXT, title TEXT, latest_revision_number INT, latest_body TEXT);
      CREATE TABLE document_revisions (document_id TEXT, revision_number INT, change_summary TEXT, created_at TEXT, created_by_agent_id TEXT, created_by_user_id TEXT);
      CREATE TABLE issue_documents (issue_id TEXT, document_id TEXT, key TEXT);
      CREATE TABLE issue_relations (issue_id TEXT, related_issue_id TEXT, type TEXT);
      CREATE TABLE issue_work_products (issue_id TEXT, type TEXT, provider TEXT, title TEXT, url TEXT, status TEXT, created_at TEXT);
      CREATE TABLE heartbeat_runs (id TEXT, agent_id TEXT, status TEXT, invocation_source TEXT, started_at TEXT, finished_at TEXT, error TEXT, exit_code INT, created_at TEXT, context_snapshot TEXT);
      CREATE TABLE legacy_blob_refs (kind TEXT, ref_id TEXT, sha256 TEXT, original_name TEXT, content_type TEXT, issue_id TEXT, comment_id TEXT, missing INT);
      INSERT INTO agents VALUES ('a1', 'Backend Agent');
      INSERT INTO issues VALUES ('i1', 'MIT-1', 'Parent', 'root', 'done', 'high', NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-02', NULL);
      INSERT INTO issues VALUES ('i2', 'MIT-2', 'Open work', 'Decide the thing', 'blocked', 'high', 'a1', 'i1', '2026-01-02T00:00:00Z', NULL, NULL);
      INSERT INTO issues VALUES ('i3', 'MIT-3', 'Dropped', 'nope', 'cancelled', 'low', NULL, NULL, '2026-01-03T00:00:00Z', NULL, '2026-01-04');
      INSERT INTO issues VALUES ('i4', 'MIT-4', 'Later', 'someday', 'backlog', 'low', NULL, NULL, '2026-01-04T00:00:00Z', NULL, NULL);
      INSERT INTO issue_relations VALUES ('i3', 'i2', 'blocks');
      INSERT INTO issue_comments VALUES ('c1', 'i2', 'a1', NULL, 'first, use https://x/#token=${OPERATOR} to sign in', '2026-01-02T10', NULL);
      INSERT INTO issue_comments VALUES ('c2', 'i2', NULL, 'u1', 'second', '2026-01-02T11', NULL);
      INSERT INTO issue_comments VALUES ('c3', 'i2', NULL, 'u1', 'removed', '2026-01-02T12', '2026-01-03');
      INSERT INTO documents VALUES ('d1', 'Plan', 2, 'plan body, header Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123');
      INSERT INTO document_revisions VALUES ('d1', 1, 'first', '2026-01-02', 'a1', NULL);
      INSERT INTO document_revisions VALUES ('d1', 2, 'second', '2026-01-03', NULL, 'u1');
      INSERT INTO issue_documents VALUES ('i2', 'd1', 'plan');
      INSERT INTO legacy_blob_refs VALUES ('asset', 'asset-1', 'abc123', 'shot.png', 'image/png', 'i2', NULL, 0);
      INSERT INTO legacy_blob_refs VALUES ('asset', 'asset-2', 'key1', 'notes.txt', 'text/plain', 'i2', NULL, 0);
      INSERT INTO legacy_blob_refs VALUES ('asset', 'asset-3', 'svc1', 'app.json', 'application/json', 'i2', NULL, 0);
      INSERT INTO legacy_blob_refs VALUES ('asset', 'asset-4', 'p8', 'AuthKey_X.p8', 'application/octet-stream', 'i2', NULL, 0);
      INSERT INTO heartbeat_runs VALUES ('r1', 'a1', 'succeeded', 'assignment', '2026-01-02T09', '2026-01-02T10', NULL, 0, '2026-01-02', '{"issueId":"i2"}');
    `);
    db.close();
  });

  it("imports every issue, mapping closed and open states, and writes bundles", () => {
    const s = importAll({ root: legacy, workspace });
    expect(s).toMatchObject({ created: 4, updated: 0, unchanged: 0, open: 2, closed: 2 });
    const t = tasks();
    expect(t.map((x) => [x.k, x.state])).toEqual([["MIT-1", "done"], ["MIT-2", "waiting"], ["MIT-3", "done"], ["MIT-4", "waiting"]]);
    expect(t[1]?.title).toBe("[MIT-2] Open work");
    expect(t[1]?.goal).toContain("tjorch legacy show MIT-2");
    expect(JSON.parse(t[1]?.m ?? "{}")).toMatchObject({ paperclipStatus: "blocked", assignee: "Backend Agent", parent: "MIT-1", comments: 2, documentKeys: ["plan"] });
    expect(JSON.parse(t[2]?.m ?? "{}")).toMatchObject({ paperclipStatus: "cancelled" });
  });

  it("writes issue, comments, documents, attachments and runs", () => {
    expect(bundle("MIT-2", "issue.md")).toContain("blocked by: MIT-3");
    expect(bundle("MIT-2", "issue.md")).toContain("parent: MIT-1");
    const comments = bundle("MIT-2", "comments.md");
    expect(comments.indexOf("first")).toBeLessThan(comments.indexOf("second"));
    expect(comments).toContain("Backend Agent");
    expect(comments).not.toContain("removed");
    expect(bundle("MIT-2", "documents/plan.md")).toContain("plan body");
    expect(bundle("MIT-2", "documents/plan.revisions.md")).toContain("rev 2");
    expect(statSync(join(legacy, "bundles/MIT-2/attachments/asset-1-shot.png")).ino).toBe(statSync(join(legacy, "blobs/abc123")).ino);
    expect(bundle("MIT-2", "runs.md")).toContain("[succeeded]");
    expect(existsSync(join(legacy, "bundles/MIT-1/documents"))).toBe(false);
  });

  it("never lets a token reach a bundle", () => {
    expect(bundle("MIT-2", "comments.md")).not.toContain(OPERATOR);
    expect(bundle("MIT-2", "comments.md")).toContain("#token=[redacted-secret]");
    expect(bundle("MIT-2", "documents/plan.md")).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(scrub("run with ?token=<token> and Bearer $KEY", [])).toBe("run with ?token=<token> and Bearer $KEY");
    expect(scrub("pcp_cli_auth_abcdefghijklmnopqrstuvwx", [])).toBe("[redacted-secret]");
    expect(scrub("PAPERCLIP_API_KEY=pcp_439df4da... owned", [])).toBe("PAPERCLIP_API_KEY=[redacted-secret]... owned");
    expect(scrub("Token:\n\n```\nDgjev2Z4qMmtrwOewFk_6POCBIrcSTEj\n```\n", [])).toBe("Token:\n\n```\n[redacted-secret]\n```\n");
    expect(scrub("Token:\n<token>", [])).toBe("Token:\n<token>");
  });

  it("withholds attachments that carry credentials", () => {
    const dir = join(legacy, "bundles/MIT-2/attachments");
    expect(existsSync(join(dir, "asset-1-shot.png"))).toBe(true);
    expect(existsSync(join(dir, "asset-2-notes.txt"))).toBe(false);
    expect(existsSync(join(dir, "asset-3-app.json"))).toBe(false);
    expect(existsSync(join(dir, "asset-4-AuthKey_X.p8"))).toBe(false);
    expect(bundle("MIT-2", "attachments/WITHHELD.md")).toContain("AuthKey_X.p8");
  });

  it("is a no-op the second time", () => {
    const s = importAll({ root: legacy, workspace });
    expect(s).toMatchObject({ created: 0, updated: 0, unchanged: 4 });
  });

  it("updates in place when Paperclip changes, including reopening and closing", () => {
    const db = new DatabaseSync(join(legacy, "paperclip.db"));
    db.exec("UPDATE issues SET status = 'done', title = 'Open work renamed' WHERE id = 'i2'; UPDATE issues SET status = 'todo' WHERE id = 'i3'");
    db.close();
    const s = importAll({ root: legacy, workspace });
    expect(s).toMatchObject({ created: 0, updated: 2, unchanged: 2 });
    const t = tasks();
    expect(t).toHaveLength(4);
    expect(t[1]).toMatchObject({ title: "[MIT-2] Open work renamed", state: "done" });
    expect(t[2]?.state).toBe("waiting");
  });
});
