import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A connection's write mode, from its `X-Ads-Write-Mode` header. In `paused-only` the server never sends Meta a
 * write that would start delivery: nothing is set ACTIVE, every campaign, ad set and ad is created PAUSED, a copy is
 * made PAUSED, and no automated rule unpauses. Activating is left to a person in Ads Manager.
 *
 * It is enforced in the Graph client (src/meta/client.ts), where every write passes, so a tool cannot skip it.
 */
export type WriteMode = "normal" | "paused-only";

export const WRITE_MODE_HEADER = "x-ads-write-mode";

const storage = new AsyncLocalStorage<WriteMode>();

/** Without the header, normal. With it, paused-only whatever it says: a misspelt value never lets a write through. */
export function writeModeFromHeader(value: string | string[] | undefined): WriteMode {
  const text = Array.isArray(value) ? value.join(",") : (value ?? "");
  return text.trim() ? "paused-only" : "normal";
}

export function runWithWriteMode<T>(mode: WriteMode, fn: () => T): T {
  return storage.run(mode, fn);
}

/** Express middleware for /mcp: what follows runs in the mode the request's header asks for. */
export function writeModeMiddleware(req: { headers: Record<string, string | string[] | undefined> }, _res: unknown, next: () => void): void {
  runWithWriteMode(writeModeFromHeader(req.headers[WRITE_MODE_HEADER]), next);
}

/** Added to the server instructions on a paused-only connection. */
export const PAUSED_ONLY_INSTRUCTIONS = `This connection is paused-only (X-Ads-Write-Mode): campaigns, ad sets, ads and copies are created PAUSED, and nothing is set ACTIVE or unpaused by a rule; those requests are refused. A person activates them in Ads Manager. Creating paused objects needs no confirmation; deleting, and changing budgets or anything already running, still do.`;

/** The mode of the request this runs for; normal outside one (stdio). */
export function currentWriteMode(): WriteMode {
  return storage.getStore() ?? "normal";
}

/** A body as the client sends it (JSON, a form, or a multipart form) as its fields; null when it cannot be read. */
function fieldsOf(body: unknown): Record<string, unknown> | null {
  if (body === undefined || body === null) return {};
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const fields: Record<string, unknown> = {};
    for (const [key, value] of body.entries()) if (typeof value === "string") fields[key] = value;
    return fields;
  }
  if (typeof body !== "string") return null;
  const text = body.trim();
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

const upper = (value: unknown): string | null => (typeof value === "string" ? value.trim().toUpperCase() : null);

/** A field Meta takes as JSON, as an object, whether it came as one or as its text. */
function jsonField(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const CREATES = /^(?:act_)?\d+\/(campaigns|adsets|ads)$/;
const COPIES = /^\d+\/copies$/;
const NOUN: Record<string, string> = { campaigns: "campaign", adsets: "ad set", ads: "ad" };

/**
 * Why a POST to `path` with `body` would start delivery, or null when it would not. Paths are Graph paths, with or
 * without their leading slash and API version. A body that cannot be read is refused: what it would do is unknown.
 */
export function pausedOnlyRefusal(path: string, body: unknown): string | null {
  const refuse = (why: string) =>
    `Not sent: this connection is paused-only (X-Ads-Write-Mode), so nothing it writes starts delivery. ${why} A person activates it in Meta Ads Manager.`;
  const fields = fieldsOf(body);
  if (!fields) return refuse("The request could not be read to check it.");
  const where = path.split("?")[0]!.replace(/^\/+/, "").replace(/^v\d+\.\d+\//, "").replace(/\/+$/, "").toLowerCase();

  if (upper(fields.status) === "ACTIVE") return refuse("Setting status ACTIVE would start delivery: leave it PAUSED.");
  const created = CREATES.exec(where);
  if (created && upper(fields.status) !== "PAUSED") return refuse(`A new ${NOUN[created[1]!]} must be created PAUSED (status PAUSED).`);
  if (COPIES.test(where) && upper(fields.status_option) !== "PAUSED") return refuse("A copy must be made with status_option PAUSED.");
  if (upper(jsonField(fields.execution_spec)?.execution_type) === "UNPAUSE") return refuse("An automated rule that unpauses would start delivery.");
  return null;
}
