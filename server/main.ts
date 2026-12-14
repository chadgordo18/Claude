import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { buildApi } from "./api";
import { migrate, openPglite, openPostgres, ROOT } from "./db";
import { errorResponse, readBody, send, verifySupabaseJwt, type Ctx } from "./http";
import { seedSandbox } from "./sandbox";
import { runAutomations } from "./intelligence";
import { localFileStore } from "./work";

const PORT = Number(process.env.PORT ?? 8787);
// Sandbox mode: demo identities chosen with the x-ow-user header. Never enable in production.
const SANDBOX = process.env.OW_SANDBOX !== "0";
const JWT_SECRET = process.env.SUPABASE_JWT_SECRET ?? "";

if (!SANDBOX && !JWT_SECRET) {
  console.error("Refusing to start: production mode needs SUPABASE_JWT_SECRET.");
  process.exit(1);
}

const db = process.env.DATABASE_URL
  ? await openPostgres(process.env.DATABASE_URL)
  : await openPglite(path.join(ROOT, ".data/pglite"));
const applied = await migrate(db, { local: !process.env.DATABASE_URL });
if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
if (SANDBOX) {
  const seeded = await seedSandbox(db);
  if (seeded) console.log("Seeded sandbox organization and sample project.");
}

// Local file storage for receipts and attachments (swap for object storage in production).
const api = buildApi(db, { sandbox: SANDBOX, files: localFileStore(process.env.FILE_STORAGE_DIR ?? path.join(ROOT, ".data/files")) });
const WEB = path.join(ROOT, "dist/web");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

function resolveUser(req: http.IncomingMessage): string | null {
  if (SANDBOX) {
    const h = req.headers["x-ow-user"];
    return typeof h === "string" && h ? h : null;
  }
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  return verifySupabaseJwt(auth.slice(7), JWT_SECRET);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    const match = api.match(req.method ?? "GET", url.pathname);
    if (!match) return send(res, 404, { error: "Not found" });
    if (req.method !== "GET" && req.method !== "DELETE" && !String(req.headers["content-type"] ?? "").includes("application/json")) {
      return send(res, 415, { error: "Send JSON" });
    }
    const ctx: Ctx = {
      req,
      res,
      params: match.params,
      query: url.searchParams,
      body: (maxBytes?: number) => readBody(req, maxBytes),
      userId: resolveUser(req),
      ip: req.socket.remoteAddress ?? null,
    };
    try {
      const out = await match.route.handler(ctx);
      send(res, 200, out);
    } catch (e) {
      errorResponse(res, e);
    }
    return;
  }
  // Static client (production build). SPA fallback to index.html.
  const file = path.normalize(path.join(WEB, url.pathname));
  const target = file.startsWith(WEB) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(WEB, "index.html");
  if (!fs.existsSync(target)) return send(res, 404, { error: "Run `npm run build` to serve the web app, or use `npm run dev`." });
  res.writeHead(200, { "content-type": TYPES[path.extname(target)] ?? "application/octet-stream" });
  fs.createReadStream(target).pipe(res);
});

server.listen(PORT, () => console.log(`Otherwell Studio OS API on http://localhost:${PORT}${SANDBOX ? " (SANDBOX MODE)" : ""}`));

// Automations run hourly. Every rule is off until the owner turns it on, and no rule sends anything outside the studio.
const runAutomationsSafely = () => runAutomations(db).catch((e) => console.error("automation run failed:", e instanceof Error ? e.message : e));
const automationTimer = setInterval(runAutomationsSafely, 60 * 60 * 1000);
automationTimer.unref();
setTimeout(runAutomationsSafely, 30_000).unref();
process.on("SIGINT", async () => {
  server.close();
  await db.close();
  process.exit(0);
});
