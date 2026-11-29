import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * A connection's write mode, from its `X-Ads-Write-Mode` header. In `paused-only` nothing the server writes starts or
 * adds to delivery: campaigns, ad sets and ads are created PAUSED, copies are made PAUSED, nothing is set ACTIVE or
 * enabled, a rule may only pause or notify, an object that is not paused is only ever paused, archived or deleted,
 * and the tools that change spend on what already runs (the account's spend cap, A/B tests) do not exist. Activating
 * is left to a person in Ads Manager.
 *
 * Two layers, both by construction: the tool registry (restrictToPausedOnly) registers only the write tools this
 * table names, so a new tool is absent until it is classified; and the Graph client (src/meta/client.ts), where every
 * write passes, refuses a body that would start delivery and, for the tools that edit delivery objects, a target that
 * is not paused.
 */
export type WriteMode = "normal" | "paused-only";

export const WRITE_MODE_HEADER = "x-ads-write-mode";

/**
 * What each write tool may do on a paused-only connection:
 * - allow: it runs; the client still refuses any body that would start delivery.
 * - paused-target: it edits campaigns, ad sets or ads (their schedule, budget, creative or anything else), so the object
 *   it writes to must be paused already, or the same write must pause, archive or delete it.
 * - excluded: it changes spend on what already runs; on such a connection it is not registered at all.
 */
export type PausedOnlyRule = "allow" | "paused-target" | "excluded";

export const PAUSED_ONLY_WRITE_TOOLS: Readonly<Record<string, PausedOnlyRule>> = {
  ads_create_campaign: "allow",
  ads_update_campaign: "paused-target",
  ads_delete_campaign: "allow",
  ads_clone_ad_set_bundle: "allow",
  ads_create_ad_set: "allow",
  ads_update_ad_set: "paused-target",
  ads_delete_ad_set: "allow",
  ads_create_ad: "allow",
  ads_update_ad: "paused-target",
  ads_update_ad_url_tags: "paused-target",
  ads_delete_ad: "allow",
  ads_create_ad_creative: "allow",
  ads_update_ad_creative: "allow",
  ads_upload_ad_image: "allow",
  ads_upload_ad_video: "allow",
  ads_delete_ad_creative: "allow",
  ads_update_entity: "paused-target",
  ads_activate_entity: "allow",
  ads_create_budget_schedule: "paused-target",
  ads_update_budget_schedule: "paused-target",
  ads_delete_budget_schedule: "allow",
  ads_create_lead_form: "allow",
  ads_update_lead_form: "allow",
  ads_create_test_lead: "allow",
  ads_delete_test_lead: "allow",
  ads_create_custom_audience: "allow",
  ads_create_lookalike_audience: "allow",
  ads_share_custom_audience: "allow",
  ads_unshare_custom_audience: "allow",
  ads_delete_custom_audience: "allow",
  ads_update_custom_audience: "allow",
  ads_update_custom_audience_users: "allow",
  ads_create_custom_conversion: "allow",
  ads_hide_comment: "allow",
  ads_reply_comment: "allow",
  ads_delete_comment: "allow",
  ads_create_ad_rule: "allow",
  ads_update_ad_rule: "allow",
  ads_delete_ad_rule: "allow",
  ads_create_ad_study: "excluded",
  ads_experiment_abtest_update_test: "excluded",
  ads_create_async_report: "allow",
  ads_run_report_and_wait: "allow",
  ads_update_spend_cap: "excluded",
  ads_assign_user_to_asset: "allow",
  ads_remove_user_from_asset: "allow",
  ads_bulk_create_video_ads: "allow",
  ads_update_ad_content: "paused-target",
  ads_duplicate_ad: "allow",
  ads_boost_ig_post: "allow",
  whatsapp_register_phone: "allow",
  whatsapp_deregister_phone: "allow",
  whatsapp_request_verification_code: "allow",
  whatsapp_verify_code: "allow",
  whatsapp_update_business_profile: "allow",
  whatsapp_create_template: "allow",
  whatsapp_update_template: "allow",
  whatsapp_delete_template: "allow",
  whatsapp_create_flow: "allow",
  whatsapp_update_flow: "allow",
  whatsapp_publish_flow: "allow",
  whatsapp_deprecate_flow: "allow",
  whatsapp_delete_flow: "allow",
  whatsapp_create_qr_code: "allow",
  whatsapp_update_qr_code: "allow",
  whatsapp_delete_qr_code: "allow",
  whatsapp_subscribe_webhook: "allow",
  whatsapp_unsubscribe_webhook: "allow",
  ads_library_register_apify_token: "allow",
  ads_library_delete_apify_token: "allow",
  ads_library_scrape: "allow",
  ads_library_abort_run: "allow",
  ads_register_gemini_key: "allow",
  ads_delete_gemini_key: "allow",
  ads_set_active_token: "allow",
  ads_register_token: "allow",
  ads_delete_token: "allow",
};

const modeStorage = new AsyncLocalStorage<WriteMode>();

/** The tool a request runs for, its rule, and the objects already seen paused in it. */
export interface PausedOnlyToolContext {
  tool: string;
  rule: Exclude<PausedOnlyRule, "excluded"> | "read";
  paused: Set<string>;
}
const toolStorage = new AsyncLocalStorage<PausedOnlyToolContext>();

/** Without the header, normal. With it, paused-only whatever it says: a misspelt value never lets a write through. */
export function writeModeFromHeader(value: string | string[] | undefined): WriteMode {
  const text = Array.isArray(value) ? value.join(",") : (value ?? "");
  return text.trim() ? "paused-only" : "normal";
}

export function runWithWriteMode<T>(mode: WriteMode, fn: () => T): T {
  return modeStorage.run(mode, fn);
}

/** Express middleware for /mcp: what follows runs in the mode the request's header asks for. */
export function writeModeMiddleware(req: { headers: Record<string, string | string[] | undefined> }, _res: unknown, next: () => void): void {
  runWithWriteMode(writeModeFromHeader(req.headers[WRITE_MODE_HEADER]), next);
}

/** The mode of the request this runs for; normal outside one (stdio). */
export function currentWriteMode(): WriteMode {
  return modeStorage.getStore() ?? "normal";
}

export function currentPausedOnlyTool(): PausedOnlyToolContext | undefined {
  return toolStorage.getStore();
}

/** Tests only: run `fn` as the tool `tool` with `rule`. */
export function runAsTool<T>(tool: string, rule: PausedOnlyToolContext["rule"], fn: () => T): T {
  return toolStorage.run({ tool, rule, paused: new Set() }, fn);
}

/**
 * On a paused-only server: a write tool the table does not allow is not registered (absent from tools/list), and every
 * tool's handler runs knowing its rule, which the Graph client reads.
 */
export function restrictToPausedOnly(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: (...args: unknown[]) => unknown) => {
    const rule = config?.annotations?.readOnlyHint === true ? "read" : PAUSED_ONLY_WRITE_TOOLS[name];
    if (!rule || rule === "excluded") return undefined;
    return register(name, config, (...args: unknown[]) => runAsTool(name, rule, () => handler(...args)));
  };
}

/** Added to the server instructions on a paused-only connection. */
export const PAUSED_ONLY_INSTRUCTIONS = `This connection is paused-only (X-Ads-Write-Mode): campaigns, ad sets, ads and copies are created PAUSED; nothing is set ACTIVE or enabled; a rule may only pause or notify; and a campaign, ad set or ad that is not paused can only be paused, archived or deleted. Requests that would do otherwise are refused, and the spend cap and A/B test tools are not offered. A person activates what you build in Ads Manager. Creating paused objects needs no confirmation; deleting still does.`;

const SAFE_STATUS = new Set(["PAUSED", "ARCHIVED", "DELETED", "DISABLED"]);
const PAUSING_STATUS = new Set(["PAUSED", "ARCHIVED", "DELETED"]);
const SAFE_RULE_ACTIONS = new Set(["PAUSE", "NOTIFICATION"]);
const MAX_DEPTH = 8;

/** A field name as Meta might read it: letters only, lower case ("Status", "status_option", "status option"). */
const canonical = (key: string): string => key.toLowerCase().replace(/[^a-z]/g, "");
const upper = (value: unknown): string | null => (typeof value === "string" ? value.trim().toUpperCase() : null);

/** A JSON text a field may carry, parsed; the value itself otherwise. */
function parsedText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return value;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

/** A body as the client sends it (JSON, a form, or a multipart form's text fields) as its fields; null when unreadable. */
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
    const parsed = parsedText(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** The first field, at any depth (JSON texts inside fields included), whose value would start delivery; null if none. */
function unsafeField(value: unknown, depth = 0): string | null {
  if (depth > MAX_DEPTH) return "The request nests too deep to be checked.";
  const parsed = parsedText(value);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = unsafeField(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  for (const [key, field] of Object.entries(parsed as Record<string, unknown>)) {
    const name = canonical(key);
    if (name === "batch") return "A batch request is not sent: each of its writes would go unchecked.";
    if (name === "status" || name === "configuredstatus" || name === "effectivestatus") {
      const status = upper(field);
      if (!status || !SAFE_STATUS.has(status)) {
        return `Setting ${key} ${typeof field === "string" ? field.trim() : "to that value"} could start delivery: only PAUSED, ARCHIVED, DELETED or DISABLED are sent.`;
      }
    }
    if (name === "statusoption" && upper(field) !== "PAUSED") return "A copy must be made with status_option PAUSED.";
    if (name === "executiontype" && !SAFE_RULE_ACTIONS.has(upper(field) ?? "")) {
      return "An automated rule here may only pause or notify (execution_type PAUSE or NOTIFICATION).";
    }
    const nested = unsafeField(field, depth + 1);
    if (nested) return nested;
  }
  return null;
}

const CREATES = /^(?:act_)?\d+\/(campaigns|adsets|ads)$/;
const COPIES = /^\d+\/copies$/;
const RULES = /^(?:act_)?\d+\/adrules_library$/;
/** A write to a node itself (an update), or to its budget schedules: the node is a campaign, ad set or ad for the paused-target tools. */
const NODE_WRITE = /^(\d+)(?:\/budget_schedules)?$/;
const NOUN: Record<string, string> = { campaigns: "campaign", adsets: "ad set", ads: "ad" };

/** A Graph path as Meta reads it: no leading slash, API version or query, lower case. */
export function graphPath(path: string): string {
  return path.split("?")[0]!.replace(/^\/+/, "").replace(/^v\d+\.\d+\//, "").replace(/\/+$/, "").toLowerCase();
}

export function pausedOnlyMessage(why: string): string {
  return `Not sent: this connection is paused-only (X-Ads-Write-Mode), so nothing it writes starts delivery. ${why} A person activates it in Meta Ads Manager.`;
}

/**
 * Why a POST to `path` with `body` would start delivery, or null when its body would not. A body that cannot be read
 * is refused: what it would do is unknown. What a paused-target tool writes to is checked apart (pausedTargetOf).
 */
export function pausedOnlyRefusal(path: string, body: unknown): string | null {
  const fields = fieldsOf(body);
  if (!fields) return pausedOnlyMessage("The request could not be read to check it.");
  const where = graphPath(path);
  if (!where) return pausedOnlyMessage("A request to the Graph root (a batch) is not sent.");
  const unsafe = unsafeField(fields);
  if (unsafe) return pausedOnlyMessage(unsafe);
  const created = CREATES.exec(where);
  if (created && upper(fields.status) !== "PAUSED") return pausedOnlyMessage(`A new ${NOUN[created[1]!]} must be created PAUSED (status PAUSED).`);
  if (COPIES.test(where) && upper(fields.status_option) !== "PAUSED") return pausedOnlyMessage("A copy must be made with status_option PAUSED.");
  if (RULES.test(where)) {
    const spec = parsedText(fields.execution_spec);
    const action = spec && typeof spec === "object" && !Array.isArray(spec) ? upper((spec as Record<string, unknown>).execution_type) : null;
    if (!action || !SAFE_RULE_ACTIONS.has(action)) return pausedOnlyMessage("An automated rule here may only pause or notify (execution_type PAUSE or NOTIFICATION).");
  }
  return null;
}

/**
 * The campaign, ad set or ad a POST writes to that must be paused for it to be sent, or null when none must: only
 * for a paused-target tool, and not when the write itself pauses, archives or deletes it.
 */
export function pausedTargetOf(path: string, body: unknown, rule: PausedOnlyToolContext["rule"]): string | null {
  if (rule !== "paused-target") return null;
  const node = NODE_WRITE.exec(graphPath(path));
  if (!node) return null;
  const fields = fieldsOf(body);
  if (fields && !graphPath(path).endsWith("budget_schedules") && PAUSING_STATUS.has(upper(fields.status) ?? "")) return null;
  return node[1]!;
}

/** Whether a configured_status read from Meta is one that does not deliver. */
export function isPausedStatus(status: unknown): boolean {
  return PAUSING_STATUS.has(upper(status) ?? "");
}

/** Whether a URL carries a method override (`method=post` on a GET makes it a write). */
export function hasMethodOverride(url: string): boolean {
  try {
    return [...new URL(url).searchParams.keys()].some((key) => canonical(key) === "method");
  } catch {
    return true;
  }
}
