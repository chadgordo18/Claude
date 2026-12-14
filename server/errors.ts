export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = "Not found") => new HttpError(404, what);
export const forbidden = (what = "You do not have permission to do that.") => new HttpError(403, what);
export const conflict = (what: string, details?: unknown) => new HttpError(409, what, details);
export const unprocessable = (what: string, details?: unknown) => new HttpError(422, what, details);

/** Turns a Postgres error from a guard trigger or RLS into a clean HTTP error. */
export function fromDbError(e: unknown): HttpError | null {
  const err = e as { code?: string; message?: string };
  if (err?.code === "P0001") return conflict(err.message ?? "Record is locked");
  if (err?.code === "42501") return forbidden();
  if (err?.code === "23505") return conflict("That would create a duplicate.");
  if (err?.code === "23503") return conflict("That record is referenced elsewhere.");
  if (err?.code === "23514") return unprocessable(err.message ?? "Invalid value");
  return null;
}
