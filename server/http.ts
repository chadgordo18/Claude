import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ZodError } from "zod";
import { fromDbError, HttpError } from "./errors";

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: (maxBytes?: number) => Promise<unknown>;
  userId: string | null;
  ip: string | null;
}

export type Handler = (ctx: Ctx) => Promise<unknown>;

interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  on(method: string, path: string, handler: Handler) {
    const keys: string[] = [];
    const re = new RegExp(`^${path.replace(/:([a-zA-Z]+)/g, (_, k) => (keys.push(k), "([^/]+)"))}$`);
    this.routes.push({ method, re, keys, handler });
    return this;
  }
  get = (p: string, h: Handler) => this.on("GET", p, h);
  post = (p: string, h: Handler) => this.on("POST", p, h);
  put = (p: string, h: Handler) => this.on("PUT", p, h);
  patch = (p: string, h: Handler) => this.on("PATCH", p, h);
  delete = (p: string, h: Handler) => this.on("DELETE", p, h);

  match(method: string, path: string) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(path);
      if (m) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)])) };
    }
    return null;
  }
}

/** A raw binary response (PDF). */
export class FileResponse {
  constructor(
    public bytes: Uint8Array,
    public contentType: string,
    public filename: string,
    public download: boolean,
  ) {}
}

const MAX_BODY = 2 * 1024 * 1024;

export function readBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "Request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "Body must be JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function send(res: ServerResponse, status: number, data: unknown) {
  if (data instanceof FileResponse) {
    res.writeHead(status, {
      "content-type": data.contentType,
      "content-length": data.bytes.length,
      "content-disposition": `${data.download ? "attachment" : "inline"}; filename="${data.filename.replace(/[^\w.-]/g, "_")}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(Buffer.from(data.bytes));
    return;
  }
  const body = JSON.stringify(data ?? null);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

export function errorResponse(res: ServerResponse, e: unknown) {
  if (e instanceof HttpError) return send(res, e.status, { error: e.message, details: e.details ?? null });
  if (e instanceof ZodError) {
    return send(res, 422, { error: "Some values are invalid.", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  }
  const db = fromDbError(e);
  if (db) return send(res, db.status, { error: db.message, details: null });
  console.error(e);
  send(res, 500, { error: "Something went wrong. Nothing was saved." });
}

/**
 * Verifies a Supabase access token (HS256, project JWT secret) and returns the user id.
 * Projects using asymmetric JWT signing keys should verify against the JWKS instead.
 */
export function verifySupabaseJwt(token: string, secret: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    if (header.alg !== "HS256") return null;
    const expected = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest();
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
    if (payload.role !== "authenticated" || typeof payload.sub !== "string") return null;
    return payload.sub;
  } catch {
    return null;
  }
}
