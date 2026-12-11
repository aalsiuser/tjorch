import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { CommandError, turnLogFile, type Disposition, type Engine, type TaskStage } from "@tjorch/core";

export interface ApiOptions {
  engine: Engine;
  dataDir: string;
  /** Secret for everything a human or client may do. Agents never get it. */
  operatorToken: string;
  /** Host names the API answers to, e.g. ["127.0.0.1:4580", "localhost:4580"]. Others are refused. */
  allowedHosts: string[];
  /** Names of the configured agents, for the "new task" form. */
  agents: string[];
  defaultAgent?: string;
}

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "../ui");
const UI_FILES: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

type Handler = (ctx: { params: Record<string, string>; query: URLSearchParams; body: any; res: ServerResponse; actor: string; headers: IncomingMessage["headers"] }) => unknown;

/** Largest upload: one attachment. JSON bodies stay at 1 MB. */
const MAX_UPLOAD = 25 * 1024 * 1024;
/** Shown in the browser; anything else is downloaded, never rendered on the UI's origin. */
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "application/pdf"]);

const same = (a: string, b: string) => {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
};

/**
 * The HTTP API. Two kinds of caller:
 * - operators (CLI, UI, plugins) present the operator token and may use every route;
 * - a running agent presents its turn token and may only end its own turn (`/api/turn/*`).
 */
export function createApi(options: ApiOptions): Server {
  const { engine } = options;
  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler; agent?: boolean; raw?: boolean }> = [];
  const route = (method: string, path: string, handler: Handler, agent = false, raw = false) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "(\\d+)")) + "$");
    routes.push({ method, pattern, keys, handler, agent, raw });
  };
  const id = (params: Record<string, string>, key = "id") => Number(params[key]);

  // ---- operator routes
  route("GET", "/api/meta", () => ({ agents: options.agents, defaultAgent: options.defaultAgent ?? options.agents[0] ?? null }));
  route("GET", "/api/tasks", ({ query }) => {
    const state = query.get("state") ?? undefined;
    const stage = query.get("stage") ?? undefined;
    const parent = query.get("parent");
    const tasks = engine.listTasks({ state: state as never, stage: stage as never, parentId: parent ? Number(parent) : undefined });
    return { tasks: tasks.map((t) => ({ ...t, wait: t.state === "waiting" ? engine.activeWait(t.id) : null })) };
  });
  route("POST", "/api/tasks", ({ body, actor }) => ({ task: engine.createTask({ ...body, createdBy: actor }) }));
  route("GET", "/api/tasks/:id", ({ params }) => {
    const task = engine.getTask(id(params));
    return {
      task,
      wait: engine.activeWait(task.id),
      turns: engine.listTurns(task.id),
      children: engine.listTasks({ parentId: task.id }),
      attachments: engine.listAttachments(task.id),
      events: engine.events({ taskId: task.id, limit: 2000 }),
    };
  });
  route("POST", "/api/tasks/:id/message", ({ params, body, actor }) => ({ task: engine.message(id(params), String(body.text ?? ""), actor) }));
  route("POST", "/api/tasks/:id/answer", ({ params, body, actor }) => ({ task: engine.answer(id(params), Number(body.waitId), String(body.answer ?? ""), actor) }));
  route("POST", "/api/tasks/:id/resume", ({ params, actor }) => ({ task: engine.resume(id(params), actor) }));
  route("POST", "/api/tasks/:id/stop", ({ params, actor }) => ({ task: engine.stop(id(params), actor) }));
  route("POST", "/api/tasks/:id/stage", ({ params, body, actor }) => ({ task: engine.move(id(params), String(body.stage ?? "") as TaskStage, body.note === undefined ? undefined : String(body.note), actor) }));
  route("POST", "/api/tasks/:id/reopen", ({ params, body, actor }) => ({ task: engine.reopen(id(params), String(body.instructions ?? ""), actor) }));
  // The body is the file itself; `?name=` is its file name, Content-Type its type.
  route(
    "POST",
    "/api/tasks/:id/attachments",
    ({ params, query, body, headers, actor }) => ({
      attachment: engine.addAttachment(id(params), { name: query.get("name") ?? "file", mime: String(headers["content-type"] ?? ""), data: body as Buffer }, actor),
    }),
    false,
    true,
  );
  route("GET", "/api/attachments/:id/content", ({ params, res }) => {
    const a = engine.getAttachment(id(params));
    if (!existsSync(a.path)) throw new CommandError("not_found", `the file of attachment ${a.id} is gone`);
    const inline = INLINE_TYPES.has(a.mime);
    res.writeHead(200, {
      "content-type": inline ? a.mime : "application/octet-stream",
      "content-length": a.size,
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.name)}`,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=86400",
    });
    createReadStream(a.path).pipe(res);
    return undefined;
  });
  route("GET", "/api/events", ({ query }) => ({ events: engine.events({ after: Number(query.get("after") ?? 0), limit: 500 }) }));
  route("GET", "/api/turns/:id/log", ({ params, res }) => {
    engine.getTurn(id(params));
    const file = turnLogFile(options.dataDir, id(params));
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    if (!existsSync(file)) return void res.end("");
    createReadStream(file).pipe(res);
    return undefined;
  });

  route("GET", "/api/automations", () => ({ automations: engine.listAutomations() }));
  route("POST", "/api/automations", ({ body }) => ({ automation: engine.createAutomation(body) }));
  route("POST", "/api/automations/:id/enable", ({ params }) => ({ automation: engine.setAutomationEnabled(id(params), true) }));
  route("POST", "/api/automations/:id/disable", ({ params }) => ({ automation: engine.setAutomationEnabled(id(params), false) }));
  route("POST", "/api/automations/:id/run", ({ params, actor }) => ({ task: engine.runAutomation(id(params), actor) }));
  route("POST", "/api/automations/:id/remove", ({ params }) => (engine.removeAutomation(id(params)), { ok: true }));

  // ---- agent routes: all a running turn may do is create a child task and choose its next action
  route("POST", "/api/turn/tasks", ({ body }) => ({ task: engine.createChildTask(Number(body.turn), String(body.token ?? ""), body.task ?? {}) }), true);
  route(
    "POST",
    "/api/turn/disposition",
    ({ body }) => {
      engine.setDisposition(Number(body.turn), String(body.token ?? ""), body.disposition as Disposition);
      return { ok: true };
    },
    true,
  );

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://local");
      // A browser page on another site can reach 127.0.0.1; the Host check stops DNS rebinding.
      if (!options.allowedHosts.includes(req.headers.host ?? "")) return send(res, 403, { error: "host not allowed" });
      // The UI itself is static and holds no data; everything it shows comes from the API below.
      const ui = req.method === "GET" ? UI_FILES[url.pathname] : undefined;
      if (ui) {
        res.writeHead(200, { "content-type": ui[1], "cache-control": "no-cache", "content-security-policy": "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'", "x-content-type-options": "nosniff" });
        return void createReadStream(join(UI_DIR, ui[0])).pipe(res);
      }
      const match = routes.map((r) => ({ r, m: r.method === req.method ? r.pattern.exec(url.pathname) : null })).find((x) => x.m);
      if (!match) return send(res, 404, { error: "not found" });
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!match.r.agent && !same(bearer, options.operatorToken)) return send(res, 401, { error: "operator token required" });
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, match.m![i + 1]!]));
      const body = req.method !== "POST" ? {} : match.r.raw ? await readBody(req, MAX_UPLOAD) : await readJson(req);
      const result = match.r.handler({ params, query: url.searchParams, body, res, headers: req.headers, actor: String(req.headers["x-tjorch-actor"] ?? "local") });
      if (result !== undefined) send(res, 200, result);
    } catch (err) {
      if (err instanceof CommandError) {
        const status = { not_found: 404, invalid_state: 409, invalid_input: 400, forbidden: 403 }[err.code];
        return send(res, status, { error: err.message, code: err.code });
      }
      if (err instanceof SyntaxError) return send(res, 400, { error: "invalid JSON body" });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"] ?? 0) > limit) throw new CommandError("invalid_input", "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new CommandError("invalid_input", "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const text = (await readBody(req, 1_000_000)).toString("utf8");
  return text ? JSON.parse(text) : {};
}
