import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { dataDir } from "./config.js";

/** A failed API call, with the server's explanation. */
export class ApiError extends Error {}

/** Where the server is: `$TJORCH_URL` (set for agents), else what the running server wrote down. */
export function serverUrl(): string {
  if (process.env.TJORCH_URL) return process.env.TJORCH_URL;
  const file = join(dataDir(), "url");
  if (!existsSync(file)) throw new ApiError("tjorch is not running. Start it with: tjorch serve");
  return readFileSync(file, "utf8").trim();
}

function operatorToken(): string {
  const file = join(dataDir(), "operator-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

export async function api<T = any>(method: "GET" | "POST", path: string, body?: unknown, raw = false, file?: { data: Buffer; type: string }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(serverUrl() + path, {
      method,
      // An agent's CLI never sends the operator token: inside a turn only the turn token counts.
      headers: { authorization: `Bearer ${process.env.TJORCH_TURN ? "" : operatorToken()}`, "content-type": file ? file.type : "application/json", "x-tjorch-actor": process.env.USER ?? "local" },
      body: file ? new Uint8Array(file.data) : body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(`cannot reach tjorch at ${serverUrl()}. Is \`tjorch serve\` running?`);
  }
  if (raw && res.ok) return (await res.text()) as T;
  const data = (await res.json()) as any;
  if (!res.ok) throw new ApiError(data.error ?? `request failed (${res.status})`);
  return data as T;
}

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

/** Uploads a local file as an attachment of a task. Checks the file before anything is sent. */
export async function attachFile<T = any>(taskId: number, path: string): Promise<T> {
  let data: Buffer;
  try {
    if (!statSync(path).isFile()) throw new Error();
    data = readFileSync(path);
  } catch {
    throw new ApiError(`cannot read file "${path}"`);
  }
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  return api<T>("POST", `/api/tasks/${taskId}/attachments?name=${encodeURIComponent(basename(path))}`, undefined, false, { data, type });
}

/** Fails early when one of the files given with --attach cannot be read, so nothing half-happens. */
export function checkFiles(paths: string[]): void {
  for (const path of paths) {
    try {
      if (!statSync(path).isFile()) throw new Error();
    } catch {
      throw new ApiError(`cannot read file "${path}"`);
    }
  }
}
