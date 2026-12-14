const USER_KEY = "ow.sandboxUser";

export const getSandboxUser = () => localStorage.getItem(USER_KEY);
export const setSandboxUser = (id: string) => localStorage.setItem(USER_KEY, id);

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details: unknown,
  ) {
    super(message);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const u = getSandboxUser();
  if (u) headers["x-ow-user"] = u;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"), headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data?.details);
  return data as T;
}

/** Fetches a PDF with the session header and opens it (preview) or saves it (download). */
export async function openPdf(path: string, download: boolean) {
  const headers: Record<string, string> = {};
  const u = getSandboxUser();
  if (u) headers["x-ow-user"] = u;
  const res = await fetch(`${path}${path.includes("?") ? "&" : "?"}download=${download ? 1 : 0}`, { headers });
  if (!res.ok) {
    const d = await res.json().catch(() => null);
    throw new ApiError(res.status, d?.error ?? "Could not generate the PDF", null);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "document.pdf";
  if (download) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
  } else {
    window.open(url, "_blank", "noopener");
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
