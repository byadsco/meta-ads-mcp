import { metaApiClient } from "./client.js";
import { normalizeAccountId, validateMetaId } from "../utils/format.js";
import { DEPRECATED_FEATURES } from "./creative-spec.js";
import { singleLine } from "../utils/single-line.js";
import type { Ad, AdCreative } from "./types/index.js";

// Meta creatives are immutable except for name/status/adlabels, so changing
// anything else means minting a replacement creative and pointing the ad at it.
// The ad keeps its ID and history, and goes back through review.

export const CREATIVE_REBUILD_FIELDS =
  "id,name,object_story_spec,asset_feed_spec,effective_object_story_id,url_tags,instagram_user_id,source_instagram_media_id,effective_instagram_media_id,link_url,degrees_of_freedom_spec,destination_spec,wamo_whatsapp_identity_spec,call_to_action_type,adlabels,contextual_multi_ads,platform_customizations,authorization_category,effective_authorization_category";

// asset_feed_spec keys that hold ad content. A feed with none of them (some
// carousels report only promotional_metadata) does not change what the ad
// shows, so the creative can be rebuilt as if it had no feed.
const FEED_CONTENT_KEYS = [
  "bodies", "titles", "descriptions", "images", "videos", "link_urls", "call_to_action_types",
  "call_to_actions", "ad_formats", "carousels", "audios", "optimization_type", "asset_customization_rules",
] as const;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function hasFeedContent(creative: AdCreative): boolean {
  const feed = asRecord(creative.asset_feed_spec);
  return Boolean(feed && FEED_CONTENT_KEYS.some((key) => key in feed));
}

export function resolveInstagramUserId(creative: AdCreative): string | undefined {
  if (creative.instagram_user_id) return creative.instagram_user_id;
  const embedded = asRecord(creative.object_story_spec)?.["instagram_user_id"];
  return typeof embedded === "string" ? embedded : undefined;
}

// Some creatives keep the Instagram identity beside the spec rather than in
// it; a replacement built from the spec alone would lose the Instagram account.
export function withInstagramIdentity(spec: Record<string, unknown>, creative: AdCreative): Record<string, unknown> {
  const instagramUserId = resolveInstagramUserId(creative);
  if (!instagramUserId || spec.instagram_user_id !== undefined) return spec;
  return { ...spec, instagram_user_id: instagramUserId };
}

// Turned on, Meta takes it only with a catalog (subcode 3858293, measured
// 2026-11-19), which a rebuilt creative does not carry; source creatives can
// still report it on.
const CATALOG_ONLY_FEATURES = ["image_background_gen"];

// Creatives built before v22.0 still report standard_enhancements, which Meta
// now rejects in any form (subcode 3858504), so a replacement must drop it,
// along with catalog-only features turned on.
export function cleanDegreesOfFreedomSpec(
  spec: Record<string, unknown> | undefined,
): { spec?: Record<string, unknown>; dropped: string[] } {
  if (!spec) return { dropped: [] };
  const features = asRecord(spec.creative_features_spec);
  if (!features) return { spec, dropped: [] };
  const dropped = Object.keys(features).filter((name) =>
    (DEPRECATED_FEATURES as readonly string[]).includes(name) ||
    (CATALOG_ONLY_FEATURES.includes(name) && asRecord(features[name])?.["enroll_status"] === "OPT_IN"));
  if (dropped.length === 0) return { spec, dropped };
  const kept = Object.fromEntries(Object.entries(features).filter(([name]) => !dropped.includes(name)));
  return { spec: { ...spec, creative_features_spec: kept }, dropped };
}

// Fields that live beside the story/spec rather than inside it, carried onto
// every replacement so a rebuild changes only what was asked.
// A mark only Meta applied (effective_authorization_category) cannot go on a
// replacement: carrying it declares it for the advertiser, and dropping it loses
// it. A political campaign never holds such a creative: Meta refuses an
// undeclared one there (2446466).
export function undeclaredPoliticalMark(creative: AdCreative): string | undefined {
  const declared = creative.authorization_category;
  const applied = creative.effective_authorization_category;
  if ((declared && declared !== "NONE") || !applied || applied === "NONE") return undefined;
  return `Meta treats creative ${creative.id} as about social issues, elections or politics (${applied}), but it does not declare it, ` +
    "so it is not rebuilt: a copy would either drop the mark or declare it for the advertiser. " +
    "Make a new creative with authorization_category if the ad is political, and put it on the ad.";
}

export function carryOverFields(creative: AdCreative): { body: Record<string, string>; warnings: string[] } {
  const political = undeclaredPoliticalMark(creative);
  if (political) throw new Error(political);
  const body: Record<string, string> = {};
  const warnings: string[] = [];

  // link_url is a creatable destination override, and dropping
  // degrees_of_freedom_spec would silently reset the ad's Advantage+ creative
  // settings.
  if (creative.link_url) body.link_url = creative.link_url;
  const dof = cleanDegreesOfFreedomSpec(creative.degrees_of_freedom_spec);
  if (dof.spec) body.degrees_of_freedom_spec = JSON.stringify(dof.spec);
  for (const name of dof.dropped) {
    const reason = CATALOG_ONLY_FEATURES.includes(name)
      ? "Meta takes it turned on only with a catalog (subcode 3858293), which a rebuilt creative does not carry"
      : "Meta rejects it since v22.0";
    warnings.push(`Dropped ${name} from creative ${creative.id}'s Advantage+ settings: ${reason}. Its other feature settings are kept.`);
  }
  // Since Marketing API v26.0 a creative created without destination_spec
  // defaults to Website and Shop for advertisers with a shop. Ads Manager's
  // own setting reads back as native_commerce_experience, which Meta refuses
  // from an app with #3 (measured 2026-11-19); its opt-out is written as
  // destination_type instead, which Meta accepts and reads back.
  const destination = asRecord(creative.destination_spec);
  if (destination) {
    const { native_commerce_experience: shop, ...writable } = destination;
    if (shop !== undefined && writable.destination_type === undefined) {
      const { product_browsing: browsing, ...others } = asRecord(shop) ?? {};
      if (asRecord(browsing)?.["enroll_status"] === "OPT_OUT") {
        writable.destination_type = "WEBSITE_AND_SHOP_OPT_OUT";
        if (Object.keys(others).length > 0) {
          warnings.push(`Dropped ${Object.keys(others).join(", ")} from creative ${creative.id}'s Ads Manager shop setting (native_commerce_experience): Meta refuses it from apps. Its shop opt-out is kept.`);
        }
      } else {
        warnings.push(`Dropped creative ${creative.id}'s Ads Manager shop setting (native_commerce_experience): Meta refuses it from apps, so the replacement follows Meta's default destination.`);
      }
    }
    if (Object.keys(writable).length > 0) body.destination_spec = JSON.stringify(writable);
  }
  // Since v26.0 Meta no longer defaults the WhatsApp identity for third-party
  // callers, so a replacement without it leaves WhatsApp Status delivery.
  if (creative.wamo_whatsapp_identity_spec) {
    body.wamo_whatsapp_identity_spec = JSON.stringify(creative.wamo_whatsapp_identity_spec);
  }
  const extra = creative as AdCreative & { contextual_multi_ads?: unknown; platform_customizations?: unknown };
  const multiAdvertiser = asRecord(extra.contextual_multi_ads);
  if (multiAdvertiser) body.contextual_multi_ads = JSON.stringify(multiAdvertiser);
  // Per-platform media (e.g. a different image on Instagram). If Meta refuses
  // it on the replacement, creating the replacement fails and no ad changes.
  const platformCustomizations = asRecord(extra.platform_customizations);
  if (platformCustomizations) body.platform_customizations = JSON.stringify(platformCustomizations);
  // Agencies key reporting and automations off ad labels; a replacement without
  // them drops out of those views silently.
  const adlabels = (creative.adlabels ?? [])
    .map((label) => (label.id ? { id: label.id } : label.name ? { name: label.name } : undefined))
    .filter((label): label is { id: string } | { name: string } => label !== undefined);
  if (adlabels.length > 0) body.adlabels = JSON.stringify(adlabels);
  // A replacement left unmarked is refused in a political campaign (2446466).
  const mark = creative.authorization_category;
  if (mark && mark !== "NONE") body.authorization_category = mark;

  return { body, warnings };
}

export interface CreativeGroup {
  creative_id: string;
  account_id: string;
  ad_ids: string[];
}

export interface FailedAd {
  ad_id: string;
  error: string;
  new_creative_id?: string;
  code?: "changed_meanwhile" | "repoint_refused" | "stopped" | "stopped_unconfirmed" | "stopped_after_move" | "unconfirmed_after_move";
}

export interface UpdatedAd {
  ad_id: string;
  old_creative_id: string;
  new_creative_id: string;
}

// Reads each ad's creative and groups ads that share one, so each shared
// creative gets a single replacement.
export async function groupAdsByCreative(
  adIds: string[],
): Promise<{ groups: CreativeGroup[]; failed: FailedAd[] }> {
  const groups = new Map<string, CreativeGroup>();
  const failed: FailedAd[] = [];
  for (const rawAdId of new Set(adIds)) {
    try {
      const adId = validateMetaId(rawAdId, "ad");
      const ad = await metaApiClient.get<Ad & { account_id?: string }>(`/${adId}`, {
        fields: "account_id,creative{id}",
      });
      if (!ad.creative?.id) {
        failed.push({ ad_id: rawAdId, error: "Ad has no creative to rebuild." });
        continue;
      }
      if (!ad.account_id) {
        failed.push({ ad_id: rawAdId, error: "Ad did not report an account_id." });
        continue;
      }
      const group = groups.get(ad.creative.id);
      if (group) group.ad_ids.push(adId);
      else groups.set(ad.creative.id, { creative_id: ad.creative.id, account_id: ad.account_id, ad_ids: [adId] });
    } catch (err) {
      failed.push({ ad_id: rawAdId, error: errorMessage(err) });
    }
  }
  return { groups: [...groups.values()], failed };
}

export async function readCreativeForRebuild(creativeId: string, extraFields: string[] = []): Promise<AdCreative> {
  return metaApiClient.get<AdCreative>(`/${validateMetaId(creativeId, "creative")}`, {
    fields: [CREATIVE_REBUILD_FIELDS, ...extraFields].join(","),
  });
}

export async function createReplacementCreative(accountId: string, body: Record<string, string>): Promise<string> {
  const created = await metaApiClient.postForm<{ id: string }>(`/${normalizeAccountId(accountId)}/adcreatives`, body);
  return created.id;
}

// Best effort: an unused replacement changes no ad, so failing to delete it
// only leaves clutter in the account's creative library.
export async function deleteCreative(creativeId: string): Promise<boolean> {
  try {
    await metaApiClient.delete(`/${validateMetaId(creativeId, "creative")}`);
    return true;
  } catch {
    return false;
  }
}

async function readCreativeIdAfterFailedRepoint(adId: string): Promise<string | undefined> {
  try {
    const ad = await metaApiClient.get<Ad>(`/${adId}`, { fields: "creative{id}" });
    return ad.creative?.id;
  } catch {
    return undefined;
  }
}

// Points every ad of a group at the replacement. A write may reach Meta with
// only its response lost, so a failed repoint is read back before the ad is
// reported as untouched. With verifyUnchanged, each ad is read right before
// its repoint and left alone if someone moved it to another creative since
// the plan was made: the replacement was built from the old one and would
// undo their change. Meta has no conditional update, so this narrows the
// window rather than closing it.
/** Why a checked move stops; unconfirmed when the check could not read what it checks. */
export interface CheckStop {
  reason: string;
  unconfirmed?: boolean;
}

export async function repointGroup(
  group: CreativeGroup,
  newCreativeId: string,
  // check runs right before each ad moves and again once it moved: Meta has
  // no atomic check, and the client may wait (rate limits) between the check
  // and the send. A stop it returns ends the rest of the group; after a move,
  // the ad is reported as having landed while it held, or as unconfirmed when
  // the check could not read what it checks.
  options: { verifyUnchanged?: boolean; check?: () => Promise<CheckStop | undefined> } = {},
): Promise<{ updated: UpdatedAd[]; failed: FailedAd[]; warnings: string[]; stopped?: CheckStop }> {
  const updated: UpdatedAd[] = [];
  const failed: FailedAd[] = [];
  const warnings: string[] = [];
  const stopAt = (index: number, stop: CheckStop) => {
    for (const left of group.ad_ids.slice(index)) {
      failed.push({ ad_id: left, error: `Not moved: ${stop.reason}`, new_creative_id: newCreativeId, code: stop.unconfirmed ? "stopped_unconfirmed" : "stopped" });
    }
    return { updated, failed, warnings, stopped: stop };
  };
  for (const [index, adId] of group.ad_ids.entries()) {
    if (options.verifyUnchanged) {
      const now = await readCreativeIdAfterFailedRepoint(adId);
      if (now !== group.creative_id) {
        failed.push({
          ad_id: adId,
          error: now === undefined
            ? "Left untouched: its current creative could not be read to confirm nobody changed it."
            : `Left untouched: it moved to creative ${now} after the plan was made, and the replacement would undo that change. Run the edit again to plan from its current creative.`,
          new_creative_id: newCreativeId,
          code: "changed_meanwhile",
        });
        continue;
      }
    }
    const before = options.check ? await options.check() : undefined;
    if (before) return stopAt(index, before);
    let moved = false;
    try {
      await metaApiClient.postForm<{ success: boolean }>(
        `/${adId}`,
        { creative: JSON.stringify({ creative_id: newCreativeId }) },
        // A checked move is sent once: a retry after the client's backoff
        // would land without the check, and a doubtful answer is read back below.
        { accountId: normalizeAccountId(group.account_id), noRetry: options.check !== undefined },
      );
      updated.push({ ad_id: adId, old_creative_id: group.creative_id, new_creative_id: newCreativeId });
      moved = true;
    } catch (err) {
      const outcome = await readCreativeIdAfterFailedRepoint(adId);
      if (outcome === newCreativeId) {
        updated.push({ ad_id: adId, old_creative_id: group.creative_id, new_creative_id: newCreativeId });
        warnings.push(`Ad ${adId} reported an error (${errorMessage(err)}) but is confirmed to point at creative ${newCreativeId}.`);
        moved = true;
      } else {
        const state = outcome === undefined
          ? "the ad's creative could not be read back, so its state is unknown"
          : `the ad still points at ${outcome}`;
        failed.push({
          ad_id: adId,
          // Meta's text is bounded so the retry advice, and what a caller
          // appends to it, fits a summary line.
          error: `Creative ${newCreativeId} was created but ${state}: ${singleLine(errorMessage(err), 80)}. Retry with ads_update_ad { ad_id: "${adId}", creative_id: "${newCreativeId}" }.`,
          new_creative_id: newCreativeId,
          code: "repoint_refused",
        });
      }
    }
    if (moved && options.check) {
      const after = await options.check();
      if (after) {
        failed.push({
          ad_id: adId,
          error: after.unconfirmed
            ? `Moved, but ${after.reason} right after, so it could not be confirmed that the form is still active: check it with ads_get_lead_form_details, and if it is not, point the ad back at creative ${group.creative_id} with ads_update_ad.`
            : `Moved, but ${after.reason} right after: the ad now opens that form. Point it back at creative ${group.creative_id} with ads_update_ad, or at a creative with an active form.`,
          new_creative_id: newCreativeId,
          code: after.unconfirmed ? "unconfirmed_after_move" : "stopped_after_move",
        });
        return stopAt(index + 1, after);
      }
    }
  }
  return { updated, failed, warnings };
}
