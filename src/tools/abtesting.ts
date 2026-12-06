import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accountCurrency } from "../meta/account-currency.js";
import { metaApiClient, settleBy } from "../meta/client.js";
import { amountLine, MINOR_UNIT_NOTE } from "../meta/currency.js";
import { wasRefused } from "../meta/errors.js";
import { readList, scrubbed } from "../meta/read-list.js";
import { STUDY_DEFAULT_FIELDS } from "../meta/types/study.js";
import type { AdStudy, AdStudyCell } from "../meta/types/index.js";
import { normalizeAccountId, validateNumericId } from "../utils/format.js";
import { ADVERTISER_CONTENT_CLOSE, ADVERTISER_CONTENT_OPEN, singleLine } from "../utils/single-line.js";
import { metaTimeSeconds, unixSeconds } from "../utils/time.js";
import { READ, CREATE, DELETE, WRITE_WARNING } from "./_register.js";
import { resolveTenantId } from "../auth/tenant.js";
import { getCreativeTestRepo, type CreativeTestEntry } from "../store/creative-test-repo.js";
import { logger } from "../utils/logger.js";

// Measured on v26.0 against a test account:
// - studies are created on a Business Manager (POST /{business_id}/ad_studies);
//   POST /act_{id}/ad_studies is "Unsupported post request";
// - times are Unix seconds ("Param end_time must be a number" for ISO text);
// - a lift study needs cooldown_start_time and observation_end_time;
// - execution_options validate_only is ignored: the study is created;
// - neither the account's nor the Business Manager's ad_studies list showed a
//   study made through the API; the campaigns and ad sets in its cells do;
// - a study that has not started can be deleted (DELETE /{study_id}).
// Creative tests (SPLIT_TEST_V2), measured 2026-12-06:
// - 2 to 7 cells (subcode 5024028), each `{ name, treatment_percentage, ads }`,
//   all ads in one ad set (5024020); accepted on a paused campaign;
// - cooldown_start_time and observation_end_time are required (1840009);
// - the level that holds the budget (the campaign, else the ad set) must bid
//   LOWEST_COST_WITHOUT_CAP (5024022); creative_test_config takes daily_budget
//   from a daily budget, at most that budget (5024016), or
//   lifetime_budget_percentage of a lifetime budget (5024025 for the other);
// - an ad already in a test is refused (1840001, naming the test); an ad set
//   already in an A/B test is not;
// - listed nowhere (the server records the ones it creates, see
//   readRecordedTests): not by the business, /me or account edges, nor by the ad
//   set's or campaign's ad_studies; cells do not give their ads, and
//   creative_test_config cannot be read;
// - Meta adds a primary objective itself; its results answer code 2000000
//   until the test has run 3 days;
// - a later end_time needs observation_end_time moved with it (1840009).
const FIELDS = STUDY_DEFAULT_FIELDS.join(",");
const CELL_FIELDS = "cells{id,name,treatment_percentage,control_percentage,adsets{id},campaigns{id}}";
const OBJECTIVE_FIELDS = "objectives{id,name,type,is_primary}";
const NESTED_LIMIT = 25;
// Entities whose studies run past the expansion, read one by one.
const MAX_FOLLOWED = 20;
// Meta's documented limits for a study.
const MAX_CELLS = 150;
const MAX_PER_CELL = 100;
// Each entity costs two reads in the eligibility check.
const MAX_CHECKED = 30;
const CREATIVE_TEST = "SPLIT_TEST_V2";
const MIN_TEST_ADS = 2;
const MAX_TEST_ADS = 7;
// Meta suggests a creative test takes at most this share of the campaign budget.
const SUGGESTED_TEST_SHARE = 20;
// The create tool takes at most 10 objectives.
const MAX_RESULT_READS = 10;
const MAX_RECORDED_READS = 25;
// The user's newest records looked at per listing, across accounts: a bounded Firestore read.
const MAX_RECORDED_SCAN = 200;
// Firestore's SDK retries for minutes; the record is a convenience and never holds back an answer from Meta.
const REGISTRY_DEADLINE_MS = 5_000;
const inTime = <T,>(work: Promise<T>) =>
  settleBy(work, Date.now() + REGISTRY_DEADLINE_MS, () => new Error(`the record did not answer within ${REGISTRY_DEADLINE_MS / 1000} s`));

const STUDY_TYPES = ["SPLIT_TEST", "LIFT"] as const;
const LISTED_TYPES = [
  "SPLIT_TEST", "SPLIT_TEST_V2", "LIFT", "CONTINUOUS_LIFT_CONFIG", "GEO_LIFT", "BACKEND_AB_TESTING",
  "CREATIVE_SPEND_ENFORCEMENT", "PORTFOLIO_OPTIMIZER", "VERSION_CONTROL",
] as const;
const OBJECTIVE_TYPES = ["CONVERSIONS", "SALES", "NONSALES", "MAE", "TELCO", "FTL", "MAI", "PARTNER", "BRANDLIFT", "BRAND", "MPC_CONVERSION"] as const;

const timeInput = (what: string) =>
  z.string().describe(`${what}: a day (2026-11-04, UTC) or a time with its offset (2026-11-04T09:00:00-05:00). Sent to Meta as Unix seconds.`);

const cellInput = z.object({
  name: z.string().min(1).max(100).describe("Cell name"),
  treatment_percentage: z.number().gt(0).max(100).describe("Share of the audience in this cell (%)"),
  control_percentage: z.number().gt(0).max(100).optional().describe("Lift studies only: the share held back as the control group (%)"),
  ad_sets: z.array(z.string()).min(1).max(MAX_PER_CELL).optional().describe("Ad set IDs in this cell. Give ad_sets or campaigns."),
  campaigns: z.array(z.string()).min(1).max(MAX_PER_CELL).optional().describe("Campaign IDs in this cell. Give ad_sets or campaigns."),
});
type CellInput = z.infer<typeof cellInput>;
type StudyType = (typeof STUDY_TYPES)[number];
type Kind = "ad set" | "campaign" | "ad";

interface PlannedCell {
  name: string;
  treatment_percentage: number;
  control_percentage?: number;
  adsets?: string[];
  campaigns?: string[];
}

/**
 * The cells as Meta takes them, and every problem with their shape that
 * Meta documents or was measured refusing. Problems are returned, not
 * thrown, so the eligibility check can list them all.
 */
function planCells(type: StudyType, cells: CellInput[]): { cells: PlannedCell[]; entities: Array<{ id: string; kind: Kind }>; problems: string[] } {
  const problems: string[] = [];
  if (type === "SPLIT_TEST" && cells.length < 2) problems.push("An A/B test needs at least two cells to compare.");
  if (cells.length > MAX_CELLS) problems.push(`Meta takes at most ${MAX_CELLS} cells in a study.`);
  const seen = new Set<string>();
  const entities: Array<{ id: string; kind: Kind }> = [];
  const planned = cells.map((cell, i) => {
    const label = `cell ${i + 1}`;
    if (Boolean(cell.ad_sets?.length) === Boolean(cell.campaigns?.length)) problems.push(`${label} needs ad_sets or campaigns, one of the two.`);
    if (type === "SPLIT_TEST" && cell.control_percentage !== undefined) {
      problems.push(`${label}: control_percentage is for lift studies; an A/B test compares its cells with each other.`);
    }
    if (type === "LIFT" && cell.control_percentage === undefined) {
      problems.push(`${label}: a lift study needs control_percentage, the share held back to measure against.`);
    }
    const kind: Kind = cell.ad_sets?.length ? "ad set" : "campaign";
    const ids: string[] = [];
    for (const id of (kind === "ad set" ? cell.ad_sets : cell.campaigns) ?? []) {
      if (!/^\d{1,30}$/.test(id)) {
        problems.push(`${label}: ${kind} id ${JSON.stringify(id).slice(0, 40)} is not a Meta id.`);
        continue;
      }
      if (seen.has(id)) problems.push(`${kind} ${id} is in more than one cell.`);
      else {
        seen.add(id);
        entities.push({ id, kind });
      }
      ids.push(id);
    }
    return {
      name: cell.name,
      treatment_percentage: cell.treatment_percentage,
      ...(cell.control_percentage !== undefined ? { control_percentage: cell.control_percentage } : {}),
      ...(kind === "ad set" ? { adsets: ids } : { campaigns: ids }),
    };
  });
  return { cells: planned, entities, problems };
}

interface CreativeTestArgs {
  ads: string[];
  cell_percentages?: number[];
  daily_budget?: number;
  lifetime_budget_percentage?: number;
}
interface CreativeTestPlan {
  cells: Array<{ name: string; treatment_percentage: number; ads: [string] }>;
  config?: { daily_budget: number } | { lifetime_budget_percentage: number };
  problems: string[];
}

/** A creative test's cells (one ad each) and test budget as Meta takes them, and every problem with them. Never throws. */
function planCreativeTest({ ads: givenAds, cell_percentages, daily_budget, lifetime_budget_percentage }: CreativeTestArgs): CreativeTestPlan {
  const problems: string[] = [];
  // The handler can be reached without the schema, so the shapes are checked here too.
  const ads = Array.isArray(givenAds) ? givenAds : [];
  if (ads.length < MIN_TEST_ADS || ads.length > MAX_TEST_ADS) {
    problems.push(`A creative test compares ${MIN_TEST_ADS} to ${MAX_TEST_ADS} ads, one per cell; ${ads.length} were given.`);
  }
  const seen = new Set<string>();
  for (const id of ads) {
    if (typeof id !== "string" || !/^\d{1,30}$/.test(id)) problems.push(`ad ${String(JSON.stringify(id)).slice(0, 40)} is not a Meta id.`);
    else if (seen.has(id)) problems.push(`ad ${id} is given more than once; each cell holds a different ad.`);
    seen.add(id);
  }

  let split: number[];
  if (cell_percentages === undefined) {
    split = ads.map((_, i) => Math.floor(100 / ads.length) + (i < 100 % ads.length ? 1 : 0));
  } else {
    split = Array.isArray(cell_percentages) ? cell_percentages : [];
    if (split.length !== ads.length) problems.push(`Give one percentage per ad: ${ads.length} ads, ${split.length} percentages.`);
    if (split.some((p) => !Number.isInteger(p))) problems.push("cell_percentages must be whole numbers.");
    if (split.some((p) => p < 1)) problems.push("Each cell's percentage must be at least 1.");
    const total = split.reduce((a, b) => a + b, 0);
    if (total !== 100) problems.push(`cell_percentages must add up to 100; they add up to ${total}.`);
  }

  let config: CreativeTestPlan["config"];
  if ((daily_budget === undefined) === (lifetime_budget_percentage === undefined)) {
    problems.push(daily_budget === undefined
      ? "Give the test budget: daily_budget or lifetime_budget_percentage."
      : "Give daily_budget or lifetime_budget_percentage, not both: Meta takes one test budget.");
  } else if (daily_budget !== undefined) {
    if (!Number.isSafeInteger(daily_budget) || daily_budget <= 0) problems.push("daily_budget must be a whole number above 0, in the account currency's minor unit.");
    else config = { daily_budget };
  } else if (lifetime_budget_percentage !== undefined) {
    if (!Number.isInteger(lifetime_budget_percentage) || lifetime_budget_percentage < 1 || lifetime_budget_percentage > 100) {
      problems.push("lifetime_budget_percentage must be a whole number from 1 to 100.");
    } else config = { lifetime_budget_percentage };
  }

  return {
    cells: ads.map((id, i) => ({ name: `Ad ${id}`, treatment_percentage: split[i], ads: [id] })),
    config,
    problems,
  };
}

function planTimes(startTime: string, endTime: string): { start: number; end: number } {
  const start = unixSeconds(startTime, "start_time");
  const end = unixSeconds(endTime, "end_time", true);
  if (end <= start) throw new Error("end_time must be after start_time (Meta refuses it, subcode 1840010).");
  return { start, end };
}

type State = "canceled" | "scheduled" | "running" | "ended" | "of unknown state";

function stateOf(study: AdStudy, at = Math.floor(Date.now() / 1000)): State {
  if (study.canceled_time) return "canceled";
  const start = metaTimeSeconds(study.start_time);
  const end = metaTimeSeconds(study.end_time);
  if (start === undefined || end === undefined) return "of unknown state";
  if (start > at) return "scheduled";
  return end > at ? "running" : "ended";
}

const when = (value: string | undefined) => singleLine(value, 30) || "?";
const fence = (lines: string[]) => [ADVERTISER_CONTENT_OPEN, ...lines, ADVERTISER_CONTENT_CLOSE];
const why = (err: unknown) => singleLine(err instanceof Error ? err.message : String(err), 240);
const plural = (n: number) => `${n} stud${n === 1 ? "y" : "ies"}`;

function studyLine(study: AdStudy): string {
  return `• ${singleLine(study.name, 100) || "(unnamed)"} — study_id ${singleLine(study.id, 30)} — ${singleLine(study.type, 40) || "?"} — ${stateOf(study)} — ${when(study.start_time)} → ${when(study.end_time)}`;
}

function cellLine(cell: AdStudyCell): string {
  const ids = (list: AdStudyCell["adsets"]) => (list?.data ?? []).map((e) => singleLine(e.id, 30)).join(", ");
  return [
    `• ${singleLine(cell.name, 100) || "(unnamed)"} — cell_id ${singleLine(cell.id, 30)} — ${cell.treatment_percentage ?? "?"}%` +
      (cell.control_percentage !== undefined ? ` (control ${cell.control_percentage}%)` : ""),
    ...(ids(cell.adsets) ? [`ad sets ${ids(cell.adsets)}`] : []),
    ...(ids(cell.campaigns) ? [`campaigns ${ids(cell.campaigns)}`] : []),
  ].join(" — ");
}

// Meta documents an objective's results as a list of strings; each is read
// as JSON when it parses, and shown as text otherwise.
function resultParts(raw: unknown): string[] {
  const parse = (v: unknown) => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v) as unknown;
    } catch {
      return v;
    }
  };
  const top = parse(raw);
  const parts: string[] = [];
  for (const item of (Array.isArray(top) ? top : [top]).map(parse)) {
    if (item === null || item === undefined || item === "") continue;
    if (typeof item !== "object" || Array.isArray(item)) {
      parts.push(JSON.stringify(item));
      continue;
    }
    for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (value === null || value === undefined) continue;
      if (key === "high_performer_ids" && Array.isArray(value)) {
        parts.push(value.length ? `High performers: ${value.map((id) => `ad ${String(id)}`).join(", ")}` : "High performers: none");
      } else if (key === "confidence_by_ad_object_id" && typeof value === "object" && !Array.isArray(value)) {
        parts.push(`Confidence by ad: ${Object.entries(value as Record<string, unknown>).map(([ad, c]) => `${ad} ${String(c)}`).join(", ")}`);
      } else {
        parts.push(`${key} ${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
      }
    }
  }
  return parts;
}

async function accountBusiness(account: string): Promise<string> {
  const node = await metaApiClient.get<{ business?: { id?: string } }>(`/${account}`, { fields: "business{id}" });
  const id = node.business?.id;
  if (!id || !/^\d{1,30}$/.test(id)) {
    throw new Error(`${account} has no Business Manager Meta shows this token, and Meta creates studies on one. Pass business_id.`);
  }
  return id;
}

/**
 * Adds a problem for every study of the object that is running or scheduled
 * (Meta refuses an ad object in two tests active at once, subcode 1840001).
 * A test is called eligible only when every study was read and its state is
 * known, so anything less goes to unconfirmed.
 */
async function activeStudiesOf(id: string, kind: Kind, problems: string[], unconfirmed: string[]): Promise<void> {
  try {
    const { items, complete } = await readList<AdStudy>(`/${id}/ad_studies`, { fields: FIELDS, limit: 100 }, 500);
    if (!complete) unconfirmed.push(`the studies of ${kind} ${id} could not all be read`);
    for (const s of items) {
      const state = stateOf(s);
      if (state === "running" || state === "scheduled") {
        problems.push(`${kind} ${id} is already in study ${singleLine(s.id, 30)} (${state}): Meta refuses an ad object in two tests active at once.`);
      } else if (state === "of unknown state") {
        unconfirmed.push(`${kind} ${id} is in study ${singleLine(s.id, 30)}, whose times Meta did not give, so whether it is still active is unknown`);
      }
    }
  } catch (err) {
    unconfirmed.push(`the studies of ${kind} ${id} could not be read (${why(err)})`);
  }
}

const HIGHEST_VOLUME = "LOWEST_COST_WITHOUT_CAP";
const BUDGET_FIELDS = "id,daily_budget,lifetime_budget,bid_strategy";
interface BudgetNode {
  id?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  bid_strategy?: string;
}

// Meta reads back an unset budget as "0" (measured on an ad set).
const hasBudget = (amount: string | undefined) => Number(amount) > 0;

interface CheckedTestAds {
  campaign?: BudgetNode;
  adset?: BudgetNode;
  // The campaign when it holds the budget, otherwise the ad set.
  holder?: { kind: Kind; node: BudgetNode };
  problems: string[];
  unconfirmed: string[];
}

/**
 * What Meta needs of a creative test's ads that can be read beforehand
 * (measured): each ad is the account's, all are in one ad set, the level
 * that holds the budget bids for Highest volume and has the kind of budget
 * the test budget takes from. Studies are not read: Meta lists a creative
 * test nowhere, accepts one in an ad set already in an A/B test, and refuses
 * an ad already in a test itself, with nothing written (subcode 1840001).
 */
async function checkTestAds(account: string, ads: string[], config?: CreativeTestPlan["config"]): Promise<CheckedTestAds> {
  const problems: string[] = [];
  const unconfirmed: string[] = [];
  const campaigns = new Map<string, BudgetNode>();
  const adsets = new Map<string, BudgetNode>();
  for (const id of ads) {
    let node: { account_id?: string; adset?: BudgetNode; campaign?: BudgetNode };
    try {
      node = await metaApiClient.get(`/${id}`, { fields: `account_id,adset{${BUDGET_FIELDS}},campaign{${BUDGET_FIELDS}}` });
    } catch (err) {
      problems.push(`ad ${id} could not be read (${why(err)}).`);
      continue;
    }
    const owner = node.account_id && /^(act_)?\d{1,30}$/.test(node.account_id) ? normalizeAccountId(node.account_id) : undefined;
    if (owner !== account) {
      problems.push(`ad ${id} belongs to ${owner ?? "an account Meta did not name"}, not ${account}.`);
      continue;
    }
    const campaignId = node.campaign?.id;
    const adsetId = node.adset?.id;
    if (!campaignId || !/^\d{1,30}$/.test(campaignId) || !adsetId || !/^\d{1,30}$/.test(adsetId)) {
      problems.push(`Meta did not name the campaign and ad set of ad ${id}.`);
      continue;
    }
    campaigns.set(campaignId, node.campaign!);
    adsets.set(adsetId, node.adset!);
  }

  if (adsets.size > 1) {
    problems.push(`A creative test compares ads of one ad set; these are in ${adsets.size} ad sets (${[...adsets.keys()].join(", ")}). Meta refuses that (subcode 5024020).`);
  }
  if (adsets.size !== 1) return { problems, unconfirmed };
  const [adset] = [...adsets.values()];
  const [campaign] = [...campaigns.values()];
  const holder = hasBudget(campaign.daily_budget) || hasBudget(campaign.lifetime_budget)
    ? { kind: "campaign" as const, node: campaign }
    : { kind: "ad set" as const, node: adset };
  const where = `${holder.kind} ${holder.node.id}`;

  if (!hasBudget(holder.node.daily_budget) && !hasBudget(holder.node.lifetime_budget)) unconfirmed.push(`Meta did not give the budget of ${where}`);
  if (!holder.node.bid_strategy) unconfirmed.push(`Meta did not give the bid strategy of ${where}`);
  else if (holder.node.bid_strategy !== HIGHEST_VOLUME) {
    problems.push(`A creative test needs Highest volume bidding (${HIGHEST_VOLUME}) where the budget is; ${where} uses ${singleLine(holder.node.bid_strategy, 40)}. Meta refuses that (subcode 5024022).`);
  }
  if (config) budgetFits(where, holder.node, config, problems);
  return { campaign, adset, holder, problems, unconfirmed };
}

/** The test budget takes from the holder's own kind of budget, and a daily one fits inside it (measured). */
function budgetFits(where: string, holder: BudgetNode, config: NonNullable<CreativeTestPlan["config"]>, problems: string[]): void {
  if (hasBudget(holder.daily_budget)) {
    if ("lifetime_budget_percentage" in config) {
      problems.push(`${where} has a daily budget, so its creative test takes daily_budget, not a share of a lifetime budget (Meta refuses that, subcode 5024025).`);
    } else if (config.daily_budget > Number(holder.daily_budget)) {
      problems.push(`The test budget a day (${config.daily_budget}) is above ${where}'s daily budget (${singleLine(holder.daily_budget, 20)}); Meta refuses that (subcode 5024016).`);
    }
  } else if (hasBudget(holder.lifetime_budget) && "daily_budget" in config) {
    problems.push(`${where} has a lifetime budget, so its creative test takes lifetime_budget_percentage, not daily_budget (Meta refuses that, subcode 5024025).`);
  }
}

/** Creates a study. Meta's answer can be lost after it wrote, so the caller is told where to look instead of a retry. */
async function postStudy(owner: string, body: Record<string, string | number>, lookFor: string): Promise<{ id: string }> {
  try {
    return await metaApiClient.postForm<{ id: string }>(`/${owner}/ad_studies`, body);
  } catch (err) {
    if (wasRefused(err)) throw err;
    throw new Error(`Meta's answer was lost (${why(err)}), so the study may or may not exist. ${lookFor}`);
  }
}

/** The signed-in user whose creative tests are recorded; none on an API-key connection to a multi-tenant server. */
function creativeTestTenant(): string | undefined {
  try {
    return resolveTenantId({ feature: "creative test" });
  } catch {
    return undefined;
  }
}

/** Never throws: the test exists by now, and its ID must reach the person whatever happens here. */
async function recordCreativeTest(entry: CreativeTestEntry): Promise<string> {
  const tenant = creativeTestTenant();
  if (!tenant) return "Keep its ID: this connection has no signed-in user, so the test is not recorded and ads_get_ad_studies will not list it.";
  try {
    await inTime(getCreativeTestRepo().record(tenant, entry));
    return "ads_get_ad_studies lists it for this signed-in user (Meta lists creative tests nowhere, so the server keeps its ID).";
  } catch (err) {
    logger.warn({ event: "creative_test_record_failed", err: why(err) }, "Could not record a creative test");
    return "Keep its ID: it could not be recorded, so ads_get_ad_studies will not list it.";
  }
}

async function forgetCreativeTest(studyId: string): Promise<void> {
  const tenant = creativeTestTenant();
  if (!tenant) return;
  try {
    await inTime(getCreativeTestRepo().remove(tenant, studyId));
  } catch (err) {
    logger.warn({ event: "creative_test_forget_failed", err: why(err) }, "Could not forget a canceled creative test");
  }
}

/** The creative tests this server recorded for the caller on the account (or one of its campaigns or ad sets), read back from Meta. */
async function readRecordedTests(account: string, entity: string | undefined): Promise<{ studies: AdStudy[]; notes: string[] }> {
  const tenant = creativeTestTenant();
  if (!tenant) return { studies: [], notes: ["Creative tests are not listed for this connection: it has no signed-in user, and Meta lists them nowhere."] };
  let entries: CreativeTestEntry[];
  try {
    entries = await inTime(getCreativeTestRepo().newest(tenant, MAX_RECORDED_SCAN + 1));
  } catch (err) {
    logger.warn({ event: "creative_test_list_failed", err: why(err) }, "Could not read the recorded creative tests");
    return { studies: [], notes: ["The creative tests recorded by this server could not be read, so they are missing here."] };
  }
  const wanted = entries
    .slice(0, MAX_RECORDED_SCAN)
    .filter((e) => e.accountId === account && (entity === undefined || e.campaignId === entity || e.adSetId === entity));
  const studies: AdStudy[] = [];
  let unreadable = 0;
  for (const entry of wanted.slice(0, MAX_RECORDED_READS)) {
    try {
      studies.push(scrubbed(await metaApiClient.get<AdStudy>(`/${validateNumericId(entry.studyId, "study_id")}`, { fields: FIELDS })));
    } catch {
      unreadable += 1;
    }
  }
  const notes: string[] = [];
  if (unreadable) {
    notes.push(
      `${unreadable} creative test${unreadable === 1 ? "" : "s"} recorded by this server could not be read ` +
        "(deleted in Ads Manager, out of this connection's reach, or Meta did not answer).",
    );
  }
  if (wanted.length > MAX_RECORDED_READS) notes.push(`Only the newest ${MAX_RECORDED_READS} recorded creative tests were read.`);
  if (entries.length > MAX_RECORDED_SCAN) notes.push(`Only the newest ${MAX_RECORDED_SCAN} creative tests recorded for this user were looked at.`);
  return { studies, notes };
}

export function registerABTestingTools(server: McpServer): void {
  // ─── List studies ─────────────────────────────────────────────
  server.registerTool(
    "ads_get_ad_studies",
    {
      description:
        "List the A/B tests and lift studies on an ad account, or on one campaign or ad set (entity_id), optionally of one type, " +
        "with their state (scheduled, running, ended, canceled). Meta does not list API-made studies on the account itself, so the " +
        "account's campaigns and ad sets are read with their studies (measured). Meta lists creative tests (SPLIT_TEST_V2) nowhere, not " +
        "even on their ads' ad set or campaign (measured), so the ones this signed-in user created through this server are listed from the " +
        "server's own record and read back from Meta; one made in Ads Manager or by another user is read only by its ID " +
        "(ads_get_study_details). Study names come inside an untrusted-content fence.",
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        entity_id: z.string().optional().describe("Only the studies of this campaign or ad set"),
        type: z.enum(LISTED_TYPES).optional().describe("Only studies of this type"),
        limit: z.number().int().min(1).max(100).default(25),
      },
      annotations: { ...READ },
    },
    async ({ account_id, entity_id, type, limit }) => {
      const account = normalizeAccountId(account_id);
      const studies = new Map<string, AdStudy>();
      let complete = true;
      const add = (list: AdStudy[] | undefined) => {
        for (const s of list ?? []) if (s.id && !studies.has(s.id)) studies.set(s.id, s);
      };

      let scope: string = account;
      if (entity_id !== undefined) {
        scope = validateNumericId(entity_id, "entity_id");
        const read = await readList<AdStudy>(`/${scope}/ad_studies`, { fields: FIELDS, limit: 100 }, 500);
        add(read.items);
        complete = read.complete;
      } else {
        const nested = `id,ad_studies.limit(${NESTED_LIMIT}){${FIELDS}}`;
        // An entity with more studies than the expansion holds has its own
        // list read to the end.
        const cutShort: string[] = [];
        for (const edge of ["campaigns", "adsets"]) {
          const read = await readList<{ id?: string; ad_studies?: { data?: AdStudy[]; paging?: { next?: string } } }>(
            `/${account}/${edge}`,
            { fields: nested, limit: 100 },
            2000,
          );
          for (const item of read.items) {
            add(item.ad_studies?.data);
            if (item.ad_studies?.paging?.next && item.id && /^\d{1,30}$/.test(item.id)) cutShort.push(item.id);
          }
          complete &&= read.complete;
        }
        for (const entity of cutShort.slice(0, MAX_FOLLOWED)) {
          const read = await readList<AdStudy>(`/${entity}/ad_studies`, { fields: FIELDS, limit: 100 }, 500);
          add(read.items);
          complete &&= read.complete;
        }
        if (cutShort.length > MAX_FOLLOWED) complete = false;
        const direct = await readList<AdStudy>(`/${account}/ad_studies`, { fields: FIELDS, limit: 100 }, 500);
        add(direct.items);
        complete &&= direct.complete;
      }

      const recorded = !type || type === CREATIVE_TEST
        ? await readRecordedTests(account, entity_id === undefined ? undefined : scope)
        : { studies: [], notes: [] };
      add(recorded.studies);

      const matching = [...studies.values()]
        .filter((s) => !type || s.type === type)
        .sort((a, b) => (metaTimeSeconds(b.start_time) ?? 0) - (metaTimeSeconds(a.start_time) ?? 0));
      const shown = matching.slice(0, limit);
      const lines = [
        `${plural(shown.length)} on ${scope}${type ? ` of type ${type}` : ""}${matching.length > limit ? ` (of ${matching.length}; raise limit to see more)` : ""}.`,
        ...(complete ? [] : ["The account's campaigns or ad sets could not all be read, so there may be more studies."]),
        ...recorded.notes,
        ...(shown.length ? fence(shown.map(studyLine)) : []),
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ─── Create a study ───────────────────────────────────────────
  server.registerTool(
    "ads_create_ad_study",
    {
      description:
        `${WRITE_WARNING}Create an A/B test (SPLIT_TEST: cells of ad sets or campaigns compared with each other) or a lift study ` +
        "(LIFT: a held-back control group per cell, measured on objectives such as purchases on a pixel). Meta creates it on the " +
        "account's Business Manager (or business_id) and runs it between start_time and end_time. Check it first with " +
        "ads_experiment_check_eligibility: Meta has no dry run. Until it starts, ads_experiment_abtest_update_test can edit or cancel it.",
      inputSchema: {
        account_id: z.string().describe("Ad account the cells' campaigns or ad sets belong to"),
        business_id: z.string().optional().describe("Business Manager to create the study on; by default the account's own"),
        name: z.string().min(1).max(400).describe("Study name"),
        description: z.string().max(1000).optional(),
        type: z.enum(STUDY_TYPES).default("SPLIT_TEST"),
        start_time: timeInput("When the study starts"),
        end_time: timeInput("When it ends (a day means the end of that day)"),
        cells: z.array(cellInput).min(1).max(MAX_CELLS).describe("The cells: ad sets or campaigns, and each one's share"),
        objectives: z
          .array(z.object({
            name: z.string().min(1).max(100),
            type: z.enum(OBJECTIVE_TYPES).default("CONVERSIONS"),
            is_primary: z.boolean().default(false),
            pixel_id: z.string().optional().describe("Pixel whose events the objective counts"),
            event_names: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/)).min(1).max(20).optional().describe("e.g. [\"fb_pixel_purchase\"]"),
          }))
          .min(1)
          .max(10)
          .optional()
          .describe("What the study measures. Required for a lift study."),
        confidence_level: z.number().min(80).max(99).optional().describe("Confidence level for the study's report (%)"),
      },
      annotations: { ...CREATE },
    },
    async ({ account_id, business_id, name, description, type, start_time, end_time, cells, objectives, confidence_level }) => {
      const account = normalizeAccountId(account_id);
      const business = business_id === undefined ? undefined : validateNumericId(business_id, "business_id");
      const { start, end } = planTimes(start_time, end_time);
      const plan = planCells(type, cells);
      if (plan.problems.length) throw new Error(plan.problems.join(" "));
      if (type === "LIFT" && !objectives?.length) {
        throw new Error("A lift study needs objectives: what it measures, such as purchases on a pixel.");
      }
      const objectiveBody = objectives?.map((o) => ({
        name: o.name,
        type: o.type,
        is_primary: o.is_primary,
        ...(o.pixel_id !== undefined ? { adspixels: [{ id: validateNumericId(o.pixel_id, "pixel_id"), ...(o.event_names ? { event_names: o.event_names } : {}) }] } : {}),
      }));

      const owner = business ?? await accountBusiness(account);
      const body: Record<string, string | number> = {
        name,
        type,
        start_time: start,
        end_time: end,
        cells: JSON.stringify(plan.cells),
      };
      if (type === "LIFT") {
        body.cooldown_start_time = start;
        body.observation_end_time = end;
      }
      if (description) body.description = description;
      if (confidence_level !== undefined) body.confidence_level = confidence_level;
      if (objectiveBody) body.objectives = JSON.stringify(objectiveBody);

      const created = await postStudy(owner, body, `Look for it with ads_get_ad_studies with entity_id ${plan.entities[0].id} before creating it again.`);
      return {
        content: [{
          type: "text",
          text: `Study ${created.id} created (${type}) on Business Manager ${owner}: ${cells.length} cells, ` +
            `from ${new Date(start * 1000).toISOString()} to ${new Date(end * 1000).toISOString()}. ` +
            "Until it starts, ads_experiment_abtest_update_test can edit or cancel it.",
        }],
      };
    },
  );

  // ─── Create a creative test ───────────────────────────────────
  server.registerTool(
    "ads_experiment_creative_create_test",
    {
      description:
        `${WRITE_WARNING}Create a creative test (Meta's SPLIT_TEST_V2): 2 to 7 ads of one ad set compared with each other, one ad per cell, ` +
        "with a test budget set aside from the budget of the campaign or, without one, of the ad set (daily_budget when that budget is daily, " +
        "lifetime_budget_percentage when it is a lifetime budget; Meta suggests at most 20%). First create the ads to test in one ad set " +
        "(ads_create_ad or ads_duplicate_ad), then create the test. The level that holds the budget must bid for Highest volume " +
        `(${HIGHEST_VOLUME}). Before writing, every ad is read: it must be this account's, all in one ad set, with that bidding and a test ` +
        "budget that fits. An ad already in another test is refused by Meta itself (subcode 1840001), with nothing written. " +
        "Meta has no dry run, so check first with ads_experiment_check_eligibility. When the test has run, Meta marks the high performers " +
        "(ads_get_study_details with include_results); it names no single winner and pauses or changes nothing when it ends. Until it starts, " +
        "ads_experiment_abtest_update_test can edit or cancel it. Confirm with the human first.",
      inputSchema: {
        account_id: z.string().describe("Ad account the ads belong to"),
        business_id: z.string().optional().describe("Business Manager to create the test on; by default the account's own"),
        name: z.string().min(1).max(400).describe("Test name"),
        description: z.string().max(1000).optional(),
        ads: z.array(z.string()).min(MIN_TEST_ADS).max(MAX_TEST_ADS).describe("The ads to compare, all in one ad set; each gets its own cell"),
        cell_percentages: z
          .array(z.number().int().min(1).max(100))
          .min(MIN_TEST_ADS)
          .max(MAX_TEST_ADS)
          .optional()
          .describe("Each ad's share of the test (%), in the order of ads, adding up to 100. By default an even split (3 ads: 34/33/33)."),
        daily_budget: z.number().int().positive().optional().describe(`Test budget per day ${MINOR_UNIT_NOTE}. Give this or lifetime_budget_percentage, not both.`),
        lifetime_budget_percentage: z.number().int().min(1).max(100).optional().describe("Test budget as a share (%) of the campaign's lifetime budget. Give this or daily_budget."),
        start_time: timeInput("When the test starts"),
        end_time: timeInput("When it ends (a day means the end of that day)"),
      },
      annotations: { ...CREATE },
    },
    async ({ account_id, business_id, name, description, ads, cell_percentages, daily_budget, lifetime_budget_percentage, start_time, end_time }) => {
      const account = normalizeAccountId(account_id);
      const business = business_id === undefined ? undefined : validateNumericId(business_id, "business_id");
      const { start, end } = planTimes(start_time, end_time);
      const plan = planCreativeTest({ ads, cell_percentages, daily_budget, lifetime_budget_percentage });
      if (plan.problems.length || !plan.config) throw new Error(plan.problems.join(" "));

      const checked = await checkTestAds(account, ads, plan.config);
      if (checked.problems.length) throw new Error(`Not created: ${checked.problems.join(" ")}`);
      if (checked.unconfirmed.length || !checked.campaign?.id || !checked.adset?.id || !checked.holder) {
        throw new Error(`Not created: could not confirm that Meta would take it, so nothing was written: ${checked.unconfirmed.join("; ")}.`);
      }
      const { campaign, adset, holder } = checked;

      const owner = business ?? await accountBusiness(account);
      const body: Record<string, string | number> = {
        name,
        type: CREATIVE_TEST,
        start_time: start,
        end_time: end,
        // Meta refuses a creative test without both (subcode 1840009, measured).
        cooldown_start_time: start,
        observation_end_time: end,
        cells: JSON.stringify(plan.cells),
        creative_test_config: JSON.stringify(plan.config),
      };
      if (description) body.description = description;
      const created = await postStudy(
        owner,
        body,
        "Do not create it again: Meta lists creative tests nowhere through the API, and a second try would make a new test if the first " +
          "was made and then canceled. Tell the person, and let them check the account's tests in Ads Manager first.",
      );

      const lines = [
        `Creative test ${created.id} created on Business Manager ${owner} in campaign ${campaign.id}: ` +
          `${plan.cells.map((c) => `ad ${c.ads[0]} ${c.treatment_percentage}%`).join(", ")}, ` +
          `from ${new Date(start * 1000).toISOString()} to ${new Date(end * 1000).toISOString()}.`,
      ];
      const holderDaily = Number(holder.node.daily_budget);
      if ("daily_budget" in plan.config) {
        lines.push(amountLine("Test budget a day", plan.config.daily_budget, await accountCurrency(account)));
        if (Number.isSafeInteger(holderDaily) && holderDaily > 0) {
          const share = Math.round((plan.config.daily_budget / holderDaily) * 100);
          if (share > SUGGESTED_TEST_SHARE) lines.push(`Note: that is ${share}% of the ${holder.kind}'s daily budget; Meta suggests at most ${SUGGESTED_TEST_SHARE}%.`);
        }
      } else {
        lines.push(`Test budget: ${plan.config.lifetime_budget_percentage}% of the ${holder.kind}'s lifetime budget.`);
        if (plan.config.lifetime_budget_percentage > SUGGESTED_TEST_SHARE) lines.push(`Note: Meta suggests at most ${SUGGESTED_TEST_SHARE}%.`);
      }
      lines.push(
        "When the test has run, Meta marks the high performers (read them with ads_get_study_details, include_results). " +
          "It names no single winner and changes nothing when the test ends: the ads keep running on the campaign's budget. " +
          "Until it starts, ads_experiment_abtest_update_test can edit or cancel it.",
        await recordCreativeTest({
          studyId: created.id, accountId: account, campaignId: campaign.id!, adSetId: adset.id!, createdAt: Math.floor(Date.now() / 1000),
        }),
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ─── Study details ────────────────────────────────────────────
  server.registerTool(
    "ads_get_study_details",
    {
      description:
        "Get one A/B test, lift study or creative test: its type, state, times, cells (each with its share and its ad sets or campaigns; " +
        "Meta does not give a creative test's ads per cell, so ads_experiment_creative_create_test names each cell \"Ad <id>\") and " +
        "objectives. include_results also reads each objective's results: for a creative test, the ads Meta marks as high performers " +
        "and its confidence for each ad (Meta names no single winner there); for other studies, the results as Meta gives them. Meta " +
        "gives no results until a test has run for 3 days. " +
        "Names, descriptions and results come inside an untrusted-content fence.",
      inputSchema: {
        study_id: z.string().describe("Study ID"),
        include_results: z.boolean().default(false).describe("Also read each objective's results (one more read per objective)"),
      },
      annotations: { ...READ },
    },
    async ({ study_id, include_results }) => {
      const id = validateNumericId(study_id, "study_id");
      const study = scrubbed(await metaApiClient.get<AdStudy>(`/${id}`, { fields: `${FIELDS},${CELL_FIELDS},${OBJECTIVE_FIELDS}` }));
      const cells = study.cells?.data ?? [];
      const objectives = study.objectives?.data ?? [];
      const results: string[] = [];
      if (include_results) {
        for (const o of objectives.slice(0, MAX_RESULT_READS)) {
          const label = `• Results of ${singleLine(o.name, 100) || "(unnamed)"}`;
          try {
            const read = scrubbed(await metaApiClient.get<{ results?: unknown }>(`/${validateNumericId(o.id ?? "", "objective id")}`, { fields: "results" }));
            const parts = resultParts(read.results);
            results.push(singleLine(`${label}: ${parts.length ? parts.join(" — ") : "no results yet"}`, 2000));
          } catch (err) {
            results.push(`${label}: results could not be read (${why(err)})`);
          }
        }
        if (objectives.length > MAX_RESULT_READS) results.push(`Results were read for the first ${MAX_RESULT_READS} of ${objectives.length} objectives.`);
      }
      const lines = [
        `Study ${id}: ${singleLine(study.type, 40) || "?"}, ${stateOf(study)}, ${when(study.start_time)} → ${when(study.end_time)}.`,
        ...(study.cooldown_start_time || study.observation_end_time
          ? [`Cooldown from ${when(study.cooldown_start_time)}; observed until ${when(study.observation_end_time)}.`]
          : []),
        ...(study.results_first_available_date ? [`Results first available ${when(study.results_first_available_date)}.`] : []),
        `${cells.length} cell${cells.length === 1 ? "" : "s"}, ${objectives.length} objective${objectives.length === 1 ? "" : "s"}.`,
        ...fence([
          `Name: ${singleLine(study.name, 200) || "(unnamed)"}`,
          ...(study.description ? [`Description: ${singleLine(study.description, 400)}`] : []),
          ...cells.map(cellLine),
          ...objectives.map((o) => `• ${singleLine(o.name, 100) || "(unnamed)"} — ${singleLine(o.type, 40) || "?"}${o.is_primary ? " — primary" : ""}`),
          ...results,
        ]),
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ─── Check eligibility (official name) ────────────────────────
  server.registerTool(
    "ads_experiment_check_eligibility",
    {
      description:
        "Check whether an A/B test, lift study or creative test can be created before creating it: the account's Business Manager, the " +
        "shape of the cells (or of a creative test's ads, split and test budget), that each campaign, ad set or ad exists and belongs to the " +
        "account, that no campaign or ad set of an A/B test or lift study is already in a test that is running or scheduled (Meta refuses " +
        "that, subcode 1840001), that a creative test's ads are in one ad set whose budget level bids for Highest volume and takes that test " +
        "budget, and that the times are in order. Meta lists creative tests nowhere, so an ad already in one is found only when Meta refuses " +
        "the new test. Meta has no dry run for studies, so these are the checks that can be made beforehand; Meta may still refuse at " +
        "creation. Reads only.",
      inputSchema: {
        account_id: z.string().describe("Ad account the campaigns, ad sets or ads belong to"),
        business_id: z.string().optional().describe("Business Manager the study would be created on; by default the account's own"),
        type: z.enum([...STUDY_TYPES, CREATIVE_TEST]).default("SPLIT_TEST").describe("SPLIT_TEST (A/B test), LIFT, or SPLIT_TEST_V2 (creative test)"),
        cells: z.array(cellInput).min(1).max(MAX_CELLS).optional().describe("A/B test or lift study: its cells"),
        ads: z.array(z.string()).min(1).max(MAX_TEST_ADS + 1).optional().describe("Creative test: the ads to compare, one per cell"),
        cell_percentages: z.array(z.number()).optional().describe("Creative test: each ad's share (%), in the order of ads"),
        daily_budget: z.number().optional().describe(`Creative test: test budget per day ${MINOR_UNIT_NOTE}. Give this or lifetime_budget_percentage.`),
        lifetime_budget_percentage: z.number().optional().describe("Creative test: test budget as a share (%) of the campaign's lifetime budget"),
        start_time: timeInput("When the study would start").optional(),
        end_time: timeInput("When it would end").optional(),
      },
      annotations: { ...READ },
    },
    async ({ account_id, business_id, type, cells, ads, cell_percentages, daily_budget, lifetime_budget_percentage, start_time, end_time }) => {
      const account = normalizeAccountId(account_id);
      const problems: string[] = [];
      const unconfirmed: string[] = [];
      const notes: string[] = [];
      let plan: ReturnType<typeof planCells> | undefined;
      let creativePlan: CreativeTestPlan | undefined;
      if (type === CREATIVE_TEST) {
        if (cells !== undefined) problems.push("A creative test takes ads, not cells: give ads, one per cell.");
        creativePlan = planCreativeTest({ ads: ads ?? [], cell_percentages, daily_budget, lifetime_budget_percentage });
        problems.push(...creativePlan.problems);
      } else {
        if ([ads, cell_percentages, daily_budget, lifetime_budget_percentage].some((v) => v !== undefined)) {
          problems.push("ads, cell_percentages and a test budget are for a creative test (type SPLIT_TEST_V2).");
        }
        if (!cells?.length) problems.push(`${type === "LIFT" ? "A lift study" : "An A/B test"} needs cells.`);
        else {
          plan = planCells(type, cells);
          problems.push(...plan.problems);
        }
      }

      if (start_time !== undefined && end_time !== undefined) {
        try {
          planTimes(start_time, end_time);
        } catch (err) {
          problems.push(why(err));
        }
      } else {
        notes.push("Times were not checked: give start_time and end_time to check them.");
      }

      if (business_id !== undefined) {
        validateNumericId(business_id, "business_id");
      } else {
        try {
          await accountBusiness(account);
        } catch (err) {
          problems.push(why(err));
        }
      }

      if (type === CREATIVE_TEST) {
        const ids = [...new Set((Array.isArray(ads) ? ads : []).filter((id) => typeof id === "string" && /^\d{1,30}$/.test(id)))];
        if (ids.length && ids.length <= MAX_TEST_ADS) {
          const checked = await checkTestAds(account, ids, creativePlan?.config);
          problems.push(...checked.problems);
          unconfirmed.push(...checked.unconfirmed);
        }
      } else if (plan && plan.entities.length > MAX_CHECKED) {
        problems.push(`This check reads at most ${MAX_CHECKED} campaigns or ad sets; the cells hold ${plan.entities.length}.`);
      } else if (plan) {
        for (const { id, kind } of plan.entities) {
          try {
            const node = await metaApiClient.get<{ account_id?: string }>(`/${id}`, { fields: "id,account_id,effective_status" });
            const owner = node.account_id && /^(act_)?\d{1,30}$/.test(node.account_id) ? normalizeAccountId(node.account_id) : undefined;
            if (owner !== account) problems.push(`${kind} ${id} belongs to ${owner ?? "an account Meta did not name"}, not ${account}.`);
          } catch (err) {
            problems.push(`${kind} ${id} could not be read (${why(err)}).`);
            continue;
          }
          await activeStudiesOf(id, kind, problems, unconfirmed);
        }
      }

      const lines = [
        problems.length > 0
          ? `Not eligible: ${problems.length} problem${problems.length === 1 ? "" : "s"}.`
          : unconfirmed.length > 0
            ? "Not confirmed: nothing found that Meta would refuse, but some checks could not be completed."
            : "Eligible: nothing found that Meta would refuse.",
        ...problems.map((p) => `• ${p}`),
        ...unconfirmed.map((u) => `• Not checked: ${u}.`),
        ...notes.map((n) => `Note: ${n}`),
        "Meta has no dry run for studies (validate_only creates the study, measured), so these are the checks that can be made before creating one.",
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ─── Edit or cancel a test (official name) ────────────────────
  server.registerTool(
    "ads_experiment_abtest_update_test",
    {
      description:
        `${WRITE_WARNING}Edit or cancel an A/B test, lift study or creative test. ` +
        "edit: rename it, change its description, move its end (to a time still in the future), or, before it starts, change the cells' split " +
        "(every cell's percentage, since Meta sets them together). " +
        "cancel: a test that has not started is deleted and will not run. Meta does not cancel one that is running: move its end_time earlier instead. " +
        "Confirm with the human first.",
      inputSchema: {
        study_id: z.string().describe("Study ID"),
        action: z.enum(["edit", "cancel"]),
        name: z.string().min(1).max(400).optional(),
        description: z.string().max(1000).optional(),
        end_time: timeInput("New end").optional(),
        cell_percentages: z
          .array(z.object({ cell_id: z.string(), treatment_percentage: z.number().gt(0).max(100) }))
          .min(1)
          .max(MAX_CELLS)
          .optional()
          .describe("Before the start only: every cell's new share (cell_id from ads_get_study_details)"),
      },
      annotations: { ...DELETE },
    },
    async ({ study_id, action, name, description, end_time, cell_percentages }) => {
      const id = validateNumericId(study_id, "study_id");
      const study = scrubbed(await metaApiClient.get<AdStudy>(`/${id}`, { fields: FIELDS }));
      const state = stateOf(study);
      if (state === "canceled") throw new Error(`Study ${id} was already canceled.`);

      if (action === "cancel") {
        if (state === "running") {
          throw new Error(
            `Study ${id} is already running: Meta does not cancel a test once it has started. ` +
              "To end it sooner, edit its end_time to an earlier time that is still in the future.",
          );
        }
        if (state !== "scheduled") throw new Error(`Study ${id} is ${state}; there is nothing to cancel.`);
        try {
          await metaApiClient.delete(`/${id}`);
        } catch (err) {
          if (wasRefused(err)) throw err;
          throw new Error(`Meta's answer was lost (${why(err)}): study ${id} may or may not have been deleted. Read it with ads_get_study_details.`);
        }
        if (study.type === CREATIVE_TEST) await forgetCreativeTest(id);
        return { content: [{ type: "text", text: `Study ${id} was canceled before it started: Meta deleted it, so it will not run.` }] };
      }

      if (name === undefined && description === undefined && end_time === undefined && cell_percentages === undefined) {
        throw new Error("Nothing to change: give name, description, end_time or cell_percentages.");
      }
      const body: Record<string, string | number> = {};
      if (name !== undefined) body.name = name;
      if (description !== undefined) body.description = description;
      if (end_time !== undefined) {
        const end = unixSeconds(end_time, "end_time", true);
        const start = metaTimeSeconds(study.start_time);
        if (state === "ended") throw new Error(`Study ${id} has ended; Meta does not move the end of a study that is over.`);
        if (end <= Math.floor(Date.now() / 1000)) throw new Error("end_time must be in the future.");
        if (start !== undefined && end <= start) throw new Error("end_time must be after start_time (Meta refuses it, subcode 1840010).");
        body.end_time = end;
        // Meta refuses an end after the observation end (subcode 1840009, measured), so a later end moves it too.
        const observationEnd = metaTimeSeconds(study.observation_end_time);
        if (observationEnd !== undefined && end > observationEnd) body.observation_end_time = end;
      }
      if (cell_percentages !== undefined) {
        if (state !== "scheduled") throw new Error(`Study ${id} has started: Meta does not change the cells' split once a test runs.`);
        // Meta sets every cell's share together, so the split is sent only
        // when every cell was read.
        const cellsRead = await readList<{ id?: string }>(`/${id}/cells`, { fields: "id", limit: 100 }, MAX_CELLS);
        if (!cellsRead.complete) throw new Error(`The cells of study ${id} could not be read to the end, so no split was sent.`);
        const existing = cellsRead.items.map((c) => c.id).filter((c): c is string => typeof c === "string");
        const given = new Set(cell_percentages.map((c) => c.cell_id));
        const missing = existing.filter((c) => !given.has(c));
        const unknown = [...given].filter((c) => !existing.includes(c));
        if (missing.length) throw new Error(`Give every cell's percentage: Meta sets them together. Missing: ${missing.map((c) => singleLine(c, 30)).join(", ")}.`);
        if (unknown.length) throw new Error(`Study ${id} has no cell ${unknown.map((c) => JSON.stringify(c).slice(0, 40)).join(", ")}.`);
        body.cells = JSON.stringify(cell_percentages.map((c) => ({ id: c.cell_id, treatment_percentage: c.treatment_percentage })));
      }

      try {
        await metaApiClient.postForm<{ success?: boolean }>(`/${id}`, body);
      } catch (err) {
        if (wasRefused(err)) throw err;
        throw new Error(`Meta's answer was lost (${why(err)}): the change to study ${id} may or may not have gone through. Read it with ads_get_study_details.`);
      }
      const after = scrubbed(await metaApiClient.get<AdStudy>(`/${id}`, { fields: "name,end_time" }));
      return {
        content: [{
          type: "text",
          text: [`Study ${id} updated; it now ends ${when(after.end_time)}.`, ...fence([`Name: ${singleLine(after.name, 200) || "(unnamed)"}`])].join("\n"),
        }],
      };
    },
  );
}
