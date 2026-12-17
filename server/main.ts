import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { buildApi } from "./api";
import { migrate, openPglite, openPostgres, ROOT } from "./db";
import { errorResponse, readBody, send, verifySupabaseJwt, type Ctx } from "./http";
import { seedSandbox } from "./sandbox";
import { runAutomations } from "./intelligence";
import { localFileStore } from "./work";
import { isLocalHost, LOCAL_OWNER, setupLocalStudio } from "./local";

const PORT = Number(process.env.PORT ?? 8787);
// Local mode: a private app on one computer, for the owner only. It listens on this computer alone.
const LOCAL = process.env.OW_MODE === "local";
// Sandbox mode: demo identities chosen with the x-ow-user header. Never enable in production.
const SANDBOX = !LOCAL && process.env.OW_SANDBOX !== "0";
const DATA_DIR = process.env.OW_DATA_DIR ? path.resolve(process.env.OW_DATA_DIR) : path.join(ROOT, ".data");
const JWT_SECRET = process.env.SUPABASE_JWT_SECRET ?? "";

if (!SANDBOX && !LOCAL && !JWT_SECRET) {
  console.error("Refusing to start: production mode needs SUPABASE_JWT_SECRET.");
  process.exit(1);
}

const db = process.env.DATABASE_URL
  ? await openPostgres(process.env.DATABASE_URL)
  : await openPglite(path.join(DATA_DIR, "pglite"));
const applied = await migrate(db, { local: !process.env.DATABASE_URL });
if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
if (LOCAL && (await setupLocalStudio(db))) console.log("Created your studio.");
if (SANDBOX) {
  const seeded = await seedSandbox(db);
  if (seeded) console.log("Seeded sandbox organization and sample project.");
}

// Local file storage for receipts and attachments (swap for object storage in production).
const api = buildApi(db, { sandbox: SANDBOX, local: LOCAL, onQuit: () => void shutdown(), files: localFileStore(process.env.FILE_STORAGE_DIR ?? path.join(DATA_DIR, "files")) });
const WEB = path.join(ROOT, "dist/web");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

function resolveUser(req: http.IncomingMessage): string | null {
  if (LOCAL) return LOCAL_OWNER.id;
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
  if (LOCAL && !isLocalHost(req.headers.host, PORT)) return send(res, 421, { error: "This app only answers on this computer." });
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, app: "otherwell-studio-os" });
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

// Local mode listens on this computer only; nothing else on the network can connect.
const HOST = LOCAL ? "127.0.0.1" : undefined;
server.listen(PORT, HOST, () => console.log(`Otherwell Studio OS on http://localhost:${PORT}${SANDBOX ? " (SANDBOX MODE)" : LOCAL ? " (private, this computer only)" : ""}`));

// Automations run hourly. Every rule is off until the owner turns it on, and no rule sends anything outside the studio.
const runAutomationsSafely = () => runAutomations(db).catch((e) => console.error("automation run failed:", e instanceof Error ? e.message : e));
const automationTimer = setInterval(runAutomationsSafely, 60 * 60 * 1000);
automationTimer.unref();
setTimeout(runAutomationsSafely, 30_000).unref();
// Close the database cleanly when the window is closed or the computer shuts down.
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  server.close();
  await db.close().catch(() => {});
  process.exit(0);
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, shutdown);
