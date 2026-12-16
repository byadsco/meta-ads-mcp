import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { metaApiClient } from "../meta/client.js";
import { normalizeAccountId, validateMetaId, validateNumericId } from "../utils/format.js";
import { readList } from "../meta/read-list.js";
import { ADVERTISER_CONTENT_CLOSE, ADVERTISER_CONTENT_OPEN, singleLine } from "../utils/single-line.js";
import { buildFieldsParam } from "../utils/validation.js";
import {
  CREATIVE_DEFAULT_FIELDS,
  EFFECTIVE_LINK_URL_SOURCE_FIELDS,
  SYNTHETIC_CREATIVE_FIELDS,
} from "../meta/types/creative.js";
import { IMAGE_DEFAULT_FIELDS } from "../meta/types/image.js";
import { VIDEO_DEFAULT_FIELDS, VIDEO_DETAIL_FIELDS } from "../meta/types/video.js";
import type { AdCreative, AdImage, AdVideo, MetaApiResponse } from "../meta/types/index.js";
import { logger } from "../utils/logger.js";
import { assertSafePublicUrl, UnsafeUrlError } from "../utils/url-guard.js";
import { downloadSafePublicImage } from "../utils/safe-download.js";
import { READ, CREATE, UPDATE, DELETE, UPLOAD, WRITE_WARNING } from "./_register.js";
import { errorMessage } from "../meta/creative-rebuild.js";
import {
  ADVANTAGE_CREATIVE_FEATURES,
  AUTHORIZATION_CATEGORIES,
  CTA_TYPES,
  FEATURE_NAME_PATTERN,
  MAX_HEADLINE_LENGTH,
  PHONE_NUMBER_PATTERN,
  buildFeatureSpec,
  buildStorySpec,
  type CardInput,
  type Destination,
} from "../meta/creative-spec.js";
import { buildDynamicFeed, buildLanguageFeed, buildPlacementFeed, buildSiteLinks } from "../meta/asset-feed.js";
import { normalizeUrlTags } from "../utils/validation.js";
import { effectiveLinkUrl } from "../meta/effective-link.js";

export const ctaEnum = z.enum(CTA_TYPES);

// An ad set with destination INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE needs both
// profile buttons in the creative; without them Meta asks for a website URL
// (2061015). Measured 2026-12-16 on a creative promoting an Instagram reel,
// made apart and inline in POST /ads.
export async function profileVisitFeed(pageId: string, instagramUserId: string): Promise<Record<string, unknown>> {
  const profile = await metaApiClient.get<{ username?: string; ig_id?: number | string }>(`/${instagramUserId}`, { fields: "username,ig_id" });
  // Both go into the buttons' links: a username of dots would point at Instagram's home,
  // and an id past 2^53 has already lost digits when the JSON was read.
  const username = typeof profile.username === "string" && /^(?!\.+$)[A-Za-z0-9._]{1,30}$/.test(profile.username) ? profile.username : undefined;
  const legacyId = typeof profile.ig_id === "number"
    ? (Number.isSafeInteger(profile.ig_id) && profile.ig_id > 0 ? String(profile.ig_id) : undefined)
    : (typeof profile.ig_id === "string" && /^(?!0+$)\d{1,20}$/.test(profile.ig_id) ? profile.ig_id : undefined);
  if (!username || !legacyId) {
    throw new Error(`Meta did not return a usable username and ig_id for Instagram account ${instagramUserId}, which the profile buttons link to; nothing was created.`);
  }
  return {
    call_to_actions: [
      {
        type: "VIEW_INSTAGRAM_PROFILE",
        value: { link: `http://instagram.com/${username}`, app_link: `instagram://user?username=${username}&userid=${legacyId}` },
      },
      { type: "VISIT_PROFILE", value: { link: `http://fb.com/${pageId}` } },
    ],
    optimization_type: "UNIFIED_PROFILE_VISIT_DESTINATION",
  };
}

export const authorizationCategory = z.enum(AUTHORIZATION_CATEGORIES).optional().describe(
  "Mark the ad as about social issues, elections or politics, like Ads Manager's checkbox. Required in a campaign whose " +
    "special_ad_categories include ISSUES_ELECTIONS_POLITICS: Meta refuses an unmarked ad there (subcode 2446466). " +
    "POLITICAL_WITH_DIGITALLY_CREATED_MEDIA when the media was digitally created or altered to look real. Ask the person " +
    "which applies. The mark cannot be changed once the creative exists. Meta checks that the ad account is authorized for " +
    "the Page (subcode 2708042); the 'Paid for by' disclaimer is checked in Ads Manager.",
);

export const MAX_TEXT_OPTIONS = 5;
export { MAX_HEADLINE_LENGTH };

const cardSchema = z.object({
  image_hash: z.string().optional().describe("Image hash from ads_upload_ad_image"),
  image_url: z.string().optional().describe("Image URL (alternative to image_hash)"),
  video_id: z.string().optional().describe("Video ID; needs image_hash or image_url as its thumbnail"),
  link_url: z.string().optional().describe("Where this card leads. Defaults to the ad's link_url"),
  headline: z.string().max(MAX_HEADLINE_LENGTH).optional().describe("Card headline"),
  description: z.string().optional().describe("Card description"),
  call_to_action_type: ctaEnum.optional().describe("Card button. Defaults to the ad's call_to_action_type"),
});

const destinationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("website") }),
  z.object({ type: z.literal("lead_form"), lead_form_id: z.string().describe("Lead form ID, from ads_get_lead_forms or ads_create_lead_form") }),
  z.object({
    type: z.literal("messenger"),
    welcome_message: z.string().min(1).optional().describe("First message people see in the chat"),
    ice_breakers: z.array(z.object({ question: z.string().min(1), response: z.string().min(1) })).max(4).optional()
      .describe("Questions people can tap, each with the answer they get. Needs welcome_message"),
  }),
  z.object({ type: z.literal("whatsapp") }),
  z.object({ type: z.literal("instagram_direct") }),
  z.object({
    type: z.literal("call"),
    phone_number: z.string().regex(PHONE_NUMBER_PATTERN).describe("International format: + and the country code, digits only, e.g. +573001234567"),
  }),
]);

function toDestination(input: z.infer<typeof destinationSchema>): Destination {
  switch (input.type) {
    case "lead_form": return { type: "lead_form", leadFormId: validateMetaId(input.lead_form_id, "lead_form") };
    case "messenger": return { type: "messenger", welcomeMessage: input.welcome_message, iceBreakers: input.ice_breakers };
    case "call": return { type: "call", phoneNumber: input.phone_number };
    default: return { type: input.type };
  }
}

// Top-level creative fields Meta's POST /adcreatives takes and this tool does
// not build, for partnership ads, deep-link behaviour, crops and the like.
// None of them is a field the tool sets itself, so one cannot override the
// creative it builds.
export const ADVANCED_CREATIVE_FIELDS = [
  "applink_treatment", "branded_content", "facebook_branded_content", "instagram_branded_content",
  "image_crops", "interactive_components_spec", "portrait_customizations", "product_set_id",
  "template_url_spec", "categorization_criteria",
] as const;
const ADVANCED_MAX_BYTES = 16_384;

function advancedFields(fields: Record<string, unknown> | undefined): Record<string, string> {
  if (!fields) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === "authorization_category") {
      throw new Error("Pass authorization_category with the tool's own authorization_category parameter, not in advanced_creative_fields.");
    }
    if (!(ADVANCED_CREATIVE_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`advanced_creative_fields takes only ${ADVANCED_CREATIVE_FIELDS.join(", ")}; ${JSON.stringify(key.slice(0, 64))} is not one of them.`);
    }
    if (value === undefined || value === null) continue;
    out[key] = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  if (Buffer.byteLength(JSON.stringify(out)) > ADVANCED_MAX_BYTES) throw new Error("advanced_creative_fields are capped at 16 KB in all.");
  return out;
}

const positions = z.array(z.string().regex(/^[a-z_]+$/)).min(1);
const placementsSchema = z.object({
  publisher_platforms: z.array(z.enum(["facebook", "instagram", "messenger", "audience_network", "threads"])).min(1),
  facebook_positions: positions.optional().describe("e.g. feed, story, marketplace, search, right_hand_column, instream_video"),
  instagram_positions: positions.optional().describe("e.g. stream, story, reels, profile_feed, explore_home, ig_search"),
  messenger_positions: positions.optional(),
  audience_network_positions: positions.optional(),
  threads_positions: positions.optional(),
});

const dynamicCreativeSchema = z.object({
  image_hashes: z.array(z.string().min(1)).max(10).default([]).describe("Up to 10 image hashes from ads_upload_ad_image"),
  videos: z.array(z.object({ video_id: z.string(), thumbnail_hash: z.string().min(1) })).max(10).default([]).describe("Up to 10 videos, each with a thumbnail image hash"),
  primary_texts: z.array(z.string()).max(5).default([]),
  headlines: z.array(z.string().max(MAX_HEADLINE_LENGTH)).max(5).default([]),
  descriptions: z.array(z.string().max(MAX_HEADLINE_LENGTH)).max(5).default([]),
  call_to_action_types: z.array(ctaEnum).min(1).max(5),
  links: z.array(z.object({ url: z.string(), display_url: z.string().optional() })).min(1).max(5),
  format: z.enum(["SINGLE_IMAGE", "SINGLE_VIDEO", "CAROUSEL", "AUTOMATIC_FORMAT"]).describe("AUTOMATIC_FORMAT lets Meta mix images and videos; CAROUSEL needs at least 2 images"),
});

const placementVariantSchema = z.object({
  placements: placementsSchema,
  image_hash: z.string().optional(),
  video_id: z.string().optional(),
  thumbnail_hash: z.string().optional().describe("Thumbnail of a video variant"),
});

const languageVariantSchema = z.object({
  locales: z.array(z.number().int().positive()).min(1).describe("Locale keys from ads_search_locales"),
  default: z.boolean().optional().describe("Exactly one variant is the default, shown outside the other variants' locales"),
  primary_text: z.string().min(1),
  headline: z.string().min(1).max(MAX_HEADLINE_LENGTH),
  description: z.string().min(1).describe("Meta refuses a language without one"),
  link_url: z.string().optional().describe("Defaults to the ad's link_url"),
});

const siteLinkSchema = z.object({
  title: z.string().min(1),
  url: z.string().min(1),
  image_hash: z.string().optional(),
});

type VariantArgs = Record<string, unknown> & {
  dynamic_creative?: z.infer<typeof dynamicCreativeSchema>;
  placement_variants?: Array<z.infer<typeof placementVariantSchema>>;
  language_variants?: Array<z.infer<typeof languageVariantSchema>>;
};

const MEDIA_FIELDS = ["image_hash", "image_url", "video_id"];
const COPY_LISTS = ["primary_texts", "headlines", "descriptions"];
// They shape a carousel built from cards; a feed layout has no place for them.
const CAROUSEL_SETTINGS = ["multi_share_optimized", "multi_share_end_card"];

function refuseFields(mode: string, args: Record<string, unknown>, fields: string[], what: string): void {
  const given = fields.filter((field) => args[field] !== undefined);
  if (given.length > 0) throw new Error(`${mode} carries its own ${what}: leave out ${given.join(", ")}.`);
}

function numericVideo(value: string, where: string): string {
  if (!/^\d+$/.test(value)) throw new Error(`${where} is not a video ID: video IDs are numeric.`);
  return value;
}

// The asset feed of a dynamic creative or of per-placement / per-language
// versions, after refusing every ad-level field the layout replaces.
function variantFeed(args: VariantArgs): { feed: Record<string, unknown>; summary: string } {
  const destination = args.destination as { type?: string } | undefined;
  const websiteOnly = (mode: string) => {
    if (destination && destination.type !== "website") throw new Error(`${mode} takes a website destination.`);
  };
  if (args.dynamic_creative) {
    refuseFields("dynamic_creative", args, [...MEDIA_FIELDS, "link_url", "message", "headline", "description", ...COPY_LISTS, "call_to_action_type", "destination", "display_link", "music", "site_links", ...CAROUSEL_SETTINGS], "media, texts, links and buttons");
    const d = args.dynamic_creative;
    const feed = buildDynamicFeed({
      images: d.image_hashes ?? [],
      videos: (d.videos ?? []).map((v, i) => ({ videoId: numericVideo(v.video_id, `dynamic_creative.videos[${i}].video_id`), thumbnailHash: v.thumbnail_hash })),
      primaryTexts: d.primary_texts ?? [],
      headlines: d.headlines ?? [],
      descriptions: d.descriptions ?? [],
      callToActionTypes: d.call_to_action_types,
      links: d.links.map((link) => ({ url: link.url, displayUrl: link.display_url })),
      format: d.format,
    });
    return {
      feed,
      summary: `Dynamic creative (${d.format}): ${(d.image_hashes ?? []).length} images, ${(d.videos ?? []).length} videos, ${(d.primary_texts ?? []).length} primary texts, ${(d.headlines ?? []).length} headlines, ${(d.descriptions ?? []).length} descriptions, ${d.call_to_action_types.length} buttons, ${d.links.length} links. Put it in an ad set created with is_dynamic_creative: true, which takes this one ad.`,
    };
  }
  if (args.placement_variants) {
    refuseFields("placement_variants", args, [...MEDIA_FIELDS, ...COPY_LISTS, "display_link", "music", "site_links", ...CAROUSEL_SETTINGS], "media per placement and one text of each kind");
    websiteOnly("placement_variants");
    const feed = buildPlacementFeed({
      variants: args.placement_variants.map((v, i) => ({
        placements: {
          publisherPlatforms: v.placements.publisher_platforms,
          facebookPositions: v.placements.facebook_positions,
          instagramPositions: v.placements.instagram_positions,
          messengerPositions: v.placements.messenger_positions,
          audienceNetworkPositions: v.placements.audience_network_positions,
          threadsPositions: v.placements.threads_positions,
        },
        imageHash: v.image_hash,
        videoId: v.video_id === undefined ? undefined : numericVideo(v.video_id, `placement_variants[${i}].video_id`),
        thumbnailHash: v.thumbnail_hash,
      })),
      primaryText: args.message as string | undefined,
      headline: args.headline as string | undefined,
      description: args.description as string | undefined,
      linkUrl: (args.link_url as string | undefined) ?? "",
      callToActionType: (args.call_to_action_type as string | undefined) ?? "LEARN_MORE",
    });
    return { feed, summary: `Placement versions: ${args.placement_variants.length}, each variant's media on its placements.` };
  }
  const variants = args.language_variants!;
  refuseFields("language_variants", args, ["image_url", "message", "headline", "description", ...COPY_LISTS, "display_link", "music", "site_links", ...CAROUSEL_SETTINGS], "texts per language");
  websiteOnly("language_variants");
  const videoId = args.video_id === undefined ? undefined : numericVideo(args.video_id as string, "video_id");
  const feed = buildLanguageFeed({
    variants: variants.map((v) => ({ locales: v.locales, isDefault: v.default, primaryText: v.primary_text, headline: v.headline, description: v.description, linkUrl: v.link_url })),
    imageHash: videoId ? undefined : (args.image_hash as string | undefined),
    videoId,
    thumbnailHash: videoId ? (args.image_hash as string | undefined) : undefined,
    linkUrl: (args.link_url as string | undefined) ?? "",
    callToActionType: (args.call_to_action_type as string | undefined) ?? "LEARN_MORE",
  });
  return { feed, summary: `Language versions: ${variants.length}; the default one shows outside the other variants' locales.` };
}

const DESTINATION_LABELS: Record<Destination["type"], string> = {
  website: "website",
  lead_form: "lead form",
  messenger: "Messenger",
  whatsapp: "WhatsApp",
  instagram_direct: "Instagram Direct",
  call: "phone call",
};

const notBlank = (text: string) => text.trim() !== "";
export const textOptions = () =>
  z.array(z.string().refine(notBlank, "must not be blank")).min(1).max(MAX_TEXT_OPTIONS).optional();
export const headlineOptions = () =>
  z.array(z.string().max(MAX_HEADLINE_LENGTH).refine(notBlank, "must not be blank"))
    .min(1).max(MAX_TEXT_OPTIONS).optional();

const AD_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"];
const AD_IMAGE_FILE_NAME_MAX = 100;

/** Meta names an ad image after the multipart file name, not after the `name` field. */
export function adImageFileName(name: string | undefined, extension: string): string {
  const fallback = `image${extension}`;
  if (!name) return fallback;

  let base = name
    .split(/[/\\]/)
    .pop()!
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f"<>:|?*]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();
  if (!base) return fallback;

  const same = (a: string, b: string) => {
    const norm = (e: string) => (e === ".jpeg" ? ".jpg" : e);
    return norm(a.toLowerCase()) === norm(b.toLowerCase());
  };
  const dot = base.lastIndexOf(".");
  const current = dot > 0 ? base.slice(dot) : "";
  let ext = extension;
  if (current && same(current, extension)) {
    ext = current;
    base = base.slice(0, dot);
  } else if (current && AD_IMAGE_EXTENSIONS.includes(current.toLowerCase())) {
    base = base.slice(0, dot);
  }

  base = Array.from(base).slice(0, Math.max(0, AD_IMAGE_FILE_NAME_MAX - ext.length)).join("").trimEnd();
  return base ? `${base}${ext}` : fallback;
}

export function resolveTextOptions(
  single: string | undefined,
  options: string[] | undefined,
  singleName: string,
  optionsName: string,
): string[] {
  if (single !== undefined && options !== undefined) {
    throw new Error(`Pass either ${singleName} or ${optionsName}, not both.`);
  }
  if (options) return options;
  return single ? [single] : [];
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

export function getString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function getNestedString(record: Record<string, unknown> | undefined, path: string[]): string | undefined {
  let current: unknown = record;
  for (const key of path) {
    if (typeof current !== "object" || current === null || !(key in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }

  return typeof current === "string" && current.length > 0 ? current : undefined;
}

// Callers sometimes pass Graph-style comma-joined lists as a single array
// entry. Split those so a synthetic field hidden inside one cannot slip
// through, but only on top-level commas: the ones inside a nested selector
// like `object_story_spec{link_data,name}` are part of the expression.
function splitFieldEntry(entry: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";

  for (const char of entry) {
    if (char === "{") depth++;
    else if (char === "}") depth = Math.max(0, depth - 1);

    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);

  return parts;
}

// Clients read effective_link_url off our responses and echo it back in `fields`.
// It is derived here, not stored by Meta, so forwarding it would fail with #100:
// strip it and request the fields it is derived from instead.
function buildCreativeFieldsParam(fields?: string[]): string {
  if (!fields || fields.length === 0) {
    return buildFieldsParam(undefined, [...CREATIVE_DEFAULT_FIELDS]);
  }

  const tokens = fields.flatMap(splitFieldEntry).map((field) => field.trim()).filter(Boolean);
  const synthetic = new Set<string>(SYNTHETIC_CREATIVE_FIELDS);
  const requested = tokens.filter((field) => !synthetic.has(field));

  const expanded = tokens.includes("effective_link_url")
    ? [...new Set([...requested, ...EFFECTIVE_LINK_URL_SOURCE_FIELDS])]
    : requested;

  return buildFieldsParam(expanded, [...CREATIVE_DEFAULT_FIELDS]);
}

export function withDerivedEffectiveLinkUrl(creative: AdCreative): AdCreative {
  const effectiveLink = effectiveLinkUrl(creative);
  return effectiveLink && !creative.effective_link_url
    ? { ...creative, effective_link_url: effectiveLink }
    : creative;
}

export function registerCreativeTools(server: McpServer): void {
  // ─── Get Ad Creatives ────────────────────────────────────────
  server.registerTool(
    "ads_get_ad_creatives",
    {
      description: "Get creative details for an ad or list creatives for an ad account. Returns url_tags (UTM parameters) by default, so a single call can audit tracking across an account.",
      inputSchema: {
        ad_id: z.string().optional().describe("Ad ID to get creatives for"),
        account_id: z.string().optional().describe("Account ID to list all creatives"),
        limit: z.number().min(1).max(100).default(25),
        fields: z
          .array(z.string())
          .optional()
          .describe("Creative fields to request. 'effective_link_url' is a virtual field derived by this server (never sent to Meta) — requesting it fetches link_url, object_story_spec and asset_feed_spec instead."),
      },
      annotations: { ...READ },
    },
    async ({ ad_id, account_id, limit, fields }) => {
      const fieldsParam = buildCreativeFieldsParam(fields);

      let path: string;
      if (ad_id) {
        path = `/${validateMetaId(ad_id, "ad")}/adcreatives`;
      } else if (account_id) {
        path = `/${normalizeAccountId(account_id)}/adcreatives`;
      } else {
        throw new Error("Either ad_id or account_id is required.");
      }

      const response = await metaApiClient.get<MetaApiResponse<AdCreative>>(
        path,
        { fields: fieldsParam, limit },
      );
      const creatives = (response.data ?? []).map(withDerivedEffectiveLinkUrl);

      const text =
        creatives.length === 0
          ? "No creatives found."
          : creatives
              .map(
                (c) =>
                  `• ${c.name ?? "Unnamed"} (${c.id}) — CTA: ${c.call_to_action_type ?? "N/A"} — Image: ${c.image_url ? "Yes" : "No"} — UTMs: ${c.url_tags ?? "N/A"}`,
              )
              .join("\n");

      return {
        content: [
          { type: "text", text: `Found ${creatives.length} creative(s):\n\n${text}` },
          { type: "text", text: JSON.stringify(creatives, null, 2) },
        ],
      };
    },
  );

  // ─── Get Creative Details ────────────────────────────────────
  server.registerTool(
    "ads_get_creative_details",
    {
      description: "Get detailed information about a specific creative. 'effective_link_url' is a virtual field this server derives from link_url / object_story_spec / asset_feed_spec — it is accepted in `fields` but never forwarded to Meta.",
      inputSchema: {
        creative_id: z.string().describe("Creative ID"),
        fields: z
          .array(z.string())
          .optional()
          .describe("Creative fields to request. 'effective_link_url' is a virtual field derived by this server (never sent to Meta) — requesting it fetches link_url, object_story_spec and asset_feed_spec instead."),
      },
      annotations: { ...READ },
    },
    async ({ creative_id, fields }) => {
      const id = validateMetaId(creative_id, "creative");
      const fieldsParam = fields && fields.length > 0
        ? buildCreativeFieldsParam(fields)
        : buildFieldsParam(undefined, [...CREATIVE_DEFAULT_FIELDS, "authorization_category", "effective_authorization_category"]);
      const creative = await metaApiClient.get<AdCreative>(`/${id}`, {
        fields: fieldsParam,
      });
      const responseCreative = withDerivedEffectiveLinkUrl(creative);

      const lines: string[] = [
        `Creative: ${creative.name ?? "Unnamed"} (${creative.id})`,
        `Status: ${creative.status ?? "N/A"}`,
        `CTA: ${creative.call_to_action_type ?? "N/A"}`,
        `Link URL: ${responseCreative.effective_link_url ?? "N/A"}`,
        `UTMs (url_tags): ${creative.url_tags ?? "N/A"}`,
        `Post ID: ${creative.effective_object_story_id ?? "N/A"}`,
      ];
      const marks = [creative.authorization_category, creative.effective_authorization_category];
      if (marks.some((mark) => mark && mark !== "NONE")) {
        lines.push(`Social issues, elections or politics: declared ${marks[0] ?? "N/A"}, applied by Meta ${marks[1] ?? "N/A"}`);
      }

      return {
        content: [
          { type: "text", text: lines.join("\n") },
          { type: "text", text: JSON.stringify(responseCreative, null, 2) },
        ],
      };
    },
  );

  // ─── Create Ad Creative ──────────────────────────────────────
  server.registerTool(
    "ads_create_ad_creative",
    {
      description: `${WRITE_WARNING}Create a new ad creative. Three modes: (1) Build from scratch with image/video + text via object_story_spec, (2) Promote an existing Facebook Page post via object_story_id ('Boost Post'), (3) Promote an existing Instagram post via source_instagram_media_id. The creative can then be used when creating ads. Built from scratch, it accepts up to ${MAX_TEXT_OPTIONS} primary texts, headlines and descriptions (primary_texts / headlines / descriptions), like Ads Manager's text options: Meta shows each person the combination likely to perform best. Pass either the single field (message / headline / description) or its list, not both. A video creative built from scratch takes image_hash or image_url as its thumbnail; without either, the video's own thumbnail (the one Meta prefers) is used once Meta has made it. Meta creates the ad's post only once an ad uses the creative, a few minutes later.`,
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        name: z.string().min(1).describe("Creative name"),
        page_id: z.string().optional().describe("Facebook Page ID (required for object_story_spec mode, not needed for object_story_id or source_instagram_media_id)"),
        object_story_id: z.string().optional().describe("Existing Facebook Page post ID to promote as an ad ('Boost Post' flow). Format: {page_id}_{post_id}. When provided, object_story_spec is NOT built — the existing post is used as-is."),
        instagram_actor_id: z.string().optional().describe("Instagram account ID (from ads_get_instagram_account). Required when promoting IG posts."),
        source_instagram_media_id: z.string().optional().describe("Instagram media ID to create a creative from an existing IG post (from ads_get_instagram_media). When provided, image_hash/image_url/video_id are ignored."),
        image_hash: z.string().optional().describe("Image hash from ads_upload_ad_image"),
        image_url: z.string().optional().describe("Image URL (alternative to image_hash)"),
        video_id: z.string().optional().describe("Video ID"),
        link_url: z.string().optional().describe("Destination URL"),
        message: z.string().optional().describe("Primary text / body copy"),
        headline: z.string().max(MAX_HEADLINE_LENGTH).optional().describe("Headline text"),
        description: z.string().optional().describe("Description text (shown below headline)"),
        primary_texts: textOptions().describe(`Up to ${MAX_TEXT_OPTIONS} primary texts for the same ad. Use instead of message.`),
        headlines: headlineOptions().describe(`Up to ${MAX_TEXT_OPTIONS} headlines (max ${MAX_HEADLINE_LENGTH} characters each). Use instead of headline.`),
        descriptions: textOptions().describe(`Up to ${MAX_TEXT_OPTIONS} descriptions. Use instead of description.`),
        call_to_action_type: ctaEnum.optional().describe("Call-to-action button type"),
        destination: destinationSchema.optional().describe("Where the button takes people: website (default), lead_form, messenger, whatsapp, instagram_direct or call. Each sets the link and button value Meta expects; lead forms and messaging use Meta's own link, so link_url does not apply to them. The ad set's destination must match"),
        cards: z.array(cardSchema).min(2).max(10).optional().describe("Carousel: 2 to 10 cards, each with its own image or video, headline, description, link and button. The ad's link_url is the link of cards without their own. Media, headlines and descriptions then go on the cards; primary texts stay on the ad"),
        display_link: z.string().optional().describe("Link text shown under the media (e.g. 'example.com'). Image and carousel ads"),
        multi_share_optimized: z.boolean().optional().describe("Carousel: let Meta order the cards by performance"),
        multi_share_end_card: z.boolean().optional().describe("Carousel: add an end card with the Page's profile picture"),
        dynamic_creative: dynamicCreativeSchema.optional().describe("Dynamic creative: up to 10 images or videos and up to 5 primary texts, headlines, descriptions, buttons and links, which Meta mixes per person. It has its own media, texts, links and buttons, and goes in an ad set created with is_dynamic_creative: true (one ad per such ad set)"),
        placement_variants: z.array(placementVariantSchema).min(2).max(10).optional().describe("A different image or video per placement (e.g. square for Feed, vertical for Stories), all images or all videos. The ad's message, headline, description, link_url and call_to_action_type apply to all"),
        language_variants: z.array(languageVariantSchema).min(2).max(49).optional().describe("The copy and link per language, with exactly one default. The ad's image_hash (or video_id with image_hash as thumbnail), link_url and call_to_action_type apply to all. Locale keys from ads_search_locales"),
        music: z.boolean().optional().describe("Let Meta add a music track it picks, on an image or carousel ad"),
        site_links: z.array(siteLinkSchema).min(1).max(10).optional().describe("Extra links shown under the ad in Facebook Feed, each with a title, URL and optional image hash. Single image or video ads that lead to a website, with one text of each kind"),
        url_tags: z.string().optional().describe("Query string params appended to URLs clicked from the ad (e.g. 'utm_source=meta&utm_medium=paid'). A leading '?' is stripped."),
        advantage_creative: z
          .record(z.string().regex(FEATURE_NAME_PATTERN), z.enum(["OPT_IN", "OPT_OUT"]))
          .optional()
          .describe(`Advantage+ creative features to turn on, e.g. { "text_optimizations": "OPT_IN" }. Every feature is OPT_OUT unless listed here, so Meta does not rewrite copy or edit media on its own. Known features: ${ADVANTAGE_CREATIVE_FEATURES.join(", ")}.`),
        multi_advertiser_ads: z
          .boolean()
          .optional()
          .describe("Let Meta show this ad alongside other advertisers' ads (multi-advertiser ads). Off unless true."),
        advanced_creative_fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(`Creative fields this tool does not model, sent as they are (text as is, objects as JSON), for what Ads Manager can do and the fields above cannot. Only these top-level fields: ${ADVANCED_CREATIVE_FIELDS.join(", ")}. Up to 16 KB in all. Meta validates them.`),
        authorization_category: authorizationCategory,
        profile_visit: z.boolean().optional().describe(
          "For an ad set whose destination is INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE (profile visits): adds the Instagram profile and " +
            "Facebook Page buttons Meta requires there; without them it refuses the ad asking for a website URL. Works with " +
            "source_instagram_media_id and needs page_id and instagram_actor_id; the server sets the buttons, so leave out " +
            "call_to_action_type. For an ad set that sends people only to the Instagram profile, Meta documents call_to_action_type " +
            "VIEW_INSTAGRAM_PROFILE with link_url https://www.instagram.com/<username> instead.",
        ),
      },
      annotations: { ...CREATE },
    },
    async ({
      account_id, name, page_id, object_story_id, instagram_actor_id, source_instagram_media_id,
      image_hash, image_url, video_id, link_url, message, headline, description,
      primary_texts, headlines, descriptions, call_to_action_type, url_tags,
      advantage_creative, multi_advertiser_ads,
      destination, cards, display_link, multi_share_optimized, multi_share_end_card,
      dynamic_creative, placement_variants, language_variants, music, site_links,
      advanced_creative_fields, authorization_category, profile_visit,
    }) => {
      if (profile_visit) {
        const missing = [
          source_instagram_media_id ? "" : "source_instagram_media_id", page_id ? "" : "page_id", instagram_actor_id ? "" : "instagram_actor_id",
        ].filter(Boolean);
        if (missing.length > 0) throw new Error(`profile_visit needs ${missing.join(", ")}: it promotes an Instagram post and links the buttons to that account and Page.`);
        if (call_to_action_type) throw new Error("profile_visit sets the profile buttons itself: leave out call_to_action_type.");
        // The Page goes into a link, so a composite or account id is refused here.
        validateNumericId(page_id as string, "page_id");
        validateNumericId(instagram_actor_id as string, "instagram_actor_id");
        validateNumericId(source_instagram_media_id as string, "source_instagram_media_id");
      }
      const advanced = advancedFields(advanced_creative_fields);
      if (site_links && advantage_creative?.site_extensions === "OPT_OUT") {
        throw new Error("site_links need the site_extensions feature on: drop site_extensions: OPT_OUT from advantage_creative.");
      }
      const featureSpec = buildFeatureSpec(site_links ? { ...advantage_creative, site_extensions: "OPT_IN" } : advantage_creative, multi_advertiser_ads === true);
      const primaryTexts = resolveTextOptions(message, primary_texts, "message", "primary_texts");
      const headlineOptions = resolveTextOptions(headline, headlines, "headline", "headlines");
      const descriptionOptions = resolveTextOptions(description, descriptions, "description", "descriptions");
      const warnings: string[] = [];
      const accountPath = normalizeAccountId(account_id);
      const pageIdValidated = page_id ? validateMetaId(page_id, "page") : undefined;
      const objectStoryIdValidated = object_story_id
        ? validateMetaId(object_story_id, "post")
        : undefined;
      const instagramActorIdValidated = instagram_actor_id
        ? validateMetaId(instagram_actor_id, "instagram_actor")
        : undefined;
      const sourceInstagramMediaIdValidated = source_instagram_media_id
        ? validateMetaId(source_instagram_media_id, "instagram_media")
        : undefined;
      const videoIdValidated = video_id
        ? validateMetaId(video_id, "video")
        : undefined;

      const body: Record<string, string | number | boolean> = { name };
      const usesExistingPost = Boolean(sourceInstagramMediaIdValidated || objectStoryIdValidated);
      const scratchOnly = { destination, cards, display_link, multi_share_optimized, multi_share_end_card, dynamic_creative, placement_variants, language_variants, music, site_links };
      const misplaced = Object.entries(scratchOnly).filter(([, value]) => value !== undefined).map(([key]) => key);
      if (usesExistingPost && misplaced.length > 0) {
        throw new Error(`${misplaced.join(", ")} apply to a creative built from scratch, not to one promoting an existing post.`);
      }
      const layouts = Object.entries({ cards, dynamic_creative, placement_variants, language_variants })
        .filter(([, value]) => value !== undefined).map(([key]) => key);
      if (layouts.length > 1) throw new Error(`Use one of ${layouts.join(", ")} at a time: each is a different layout of the ad.`);
      const variantArgs: VariantArgs = {
        image_hash, image_url, video_id, link_url, message, headline, description, primary_texts, headlines, descriptions,
        call_to_action_type, destination, display_link, music, site_links, dynamic_creative, placement_variants, language_variants,
        multi_share_optimized, multi_share_end_card,
      };
      const variants = dynamic_creative || placement_variants || language_variants ? variantFeed(variantArgs) : undefined;
      const destinationValidated = destination ? toDestination(destination) : undefined;
      const cardInputs: CardInput[] | undefined = cards?.map((card, i) => {
        if (card.video_id !== undefined && !/^\d+$/.test(card.video_id)) throw new Error(`cards[${i}].video_id is not a video ID: video IDs are numeric.`);
        return {
          imageHash: card.image_hash,
          imageUrl: card.image_url,
          videoId: card.video_id,
          linkUrl: card.link_url,
          headline: card.headline,
          description: card.description,
          callToActionType: card.call_to_action_type,
        };
      });
      const copyGiven = primaryTexts.length + headlineOptions.length + descriptionOptions.length > 0;
      if (usesExistingPost && copyGiven) {
        warnings.push("Ignored the ad copy: a creative that promotes an existing post shows that post's own text.");
      }
      let textOptionCounts: { primary: number; headlines: number; descriptions: number } | undefined;
      let effectiveCta = call_to_action_type as string | undefined;

      if (sourceInstagramMediaIdValidated) {
        body.source_instagram_media_id = sourceInstagramMediaIdValidated;
        if (pageIdValidated) body.object_id = pageIdValidated;
        if (instagramActorIdValidated) body.instagram_user_id = instagramActorIdValidated;
        if (call_to_action_type) {
          body.call_to_action = JSON.stringify({
            type: call_to_action_type,
            value: link_url ? { link: link_url } : undefined,
          });
        }
        if (profile_visit && pageIdValidated && instagramActorIdValidated) {
          body.asset_feed_spec = JSON.stringify(await profileVisitFeed(pageIdValidated, instagramActorIdValidated));
          effectiveCta = "VIEW_INSTAGRAM_PROFILE";
        }
      } else if (objectStoryIdValidated) {
        body.object_story_id = objectStoryIdValidated;
        if (instagramActorIdValidated) body.instagram_user_id = instagramActorIdValidated;
      } else {
        if (!pageIdValidated) {
          throw new Error("page_id is required when building a creative from scratch (no object_story_id or source_instagram_media_id provided).");
        }
        // Meta fetches image URLs itself, so each one has to be a public address.
        const imageUrls: Array<[string, string]> = [];
        if (image_url && !image_hash) imageUrls.push(["image_url", image_url]);
        (cards ?? []).forEach((card, i) => {
          if (card.image_url && !card.image_hash) imageUrls.push([`cards[${i}].image_url`, card.image_url]);
        });
        for (const [field, url] of imageUrls) {
          try {
            await assertSafePublicUrl(url);
          } catch (err) {
            if (err instanceof UnsafeUrlError) {
              throw new Error(`Refusing to forward ${field} to Meta: ${err.message}`);
            }
            throw err;
          }
        }
        if (variants) {
          // The feed carries the media and copy; the spec only says who posts it.
          body.object_story_spec = JSON.stringify(instagramActorIdValidated
            ? { page_id: pageIdValidated, instagram_user_id: instagramActorIdValidated }
            : { page_id: pageIdValidated });
          body.asset_feed_spec = JSON.stringify(variants.feed);
          effectiveCta = (variants.feed.call_to_action_types as string[]).join(", ");
        } else {
          // A video with no thumbnail given takes the one Meta made for it (the preferred one), as Ads Manager does.
          const thumbnailUrl = videoIdValidated && !image_hash && !image_url ? await videoThumbnail(videoIdValidated) : undefined;
          if (thumbnailUrl) warnings.push(`No thumbnail was given: the video's own (the one Meta prefers) is used.`);
          const story = buildStorySpec({
            pageId: pageIdValidated,
            instagramUserId: instagramActorIdValidated,
            imageHash: image_hash,
            imageUrl: image_url ?? thumbnailUrl,
            videoId: videoIdValidated,
            linkUrl: link_url,
            primaryTexts,
            headlines: headlineOptions,
            descriptions: descriptionOptions,
            callToActionType: call_to_action_type,
            destination: destinationValidated,
            displayLink: display_link,
            cards: cardInputs,
            multiShareOptimized: multi_share_optimized,
            multiShareEndCard: multi_share_end_card,
          });
          warnings.push(...story.warnings);
          const built = asRecord(story.objectStorySpec.link_data) ?? asRecord(story.objectStorySpec.video_data);
          effectiveCta = asRecord(built?.["call_to_action"])?.["type"] as string | undefined;
          body.object_story_spec = JSON.stringify(story.objectStorySpec);
          let feed = story.assetFeedSpec;
          if (feed) {
            textOptionCounts = {
              primary: (feed.bodies as unknown[] | undefined)?.length ?? 0,
              headlines: (feed.titles as unknown[] | undefined)?.length ?? 0,
              descriptions: (feed.descriptions as unknown[] | undefined)?.length ?? 0,
            };
          }
          if (music) {
            if (videoIdValidated) throw new Error("music applies to image and carousel ads; a video keeps its own sound.");
            // Music is the one Advantage+ feature that lives in the asset feed.
            feed = { ...(feed ?? {}), audios: [{ type: "random" }] };
          }
          if (site_links) {
            if (cardInputs || story.assetFeedSpec) {
              throw new Error("site_links apply to a single image or video ad with one text of each kind, not to a carousel or text options.");
            }
            if (destinationValidated && destinationValidated.type !== "website") throw new Error("site_links apply to ads that lead to a website.");
            body.creative_sourcing_spec = JSON.stringify(buildSiteLinks(site_links.map((link) => ({ title: link.title, url: link.url, imageHash: link.image_hash }))));
          }
          if (feed) body.asset_feed_spec = JSON.stringify(feed);
        }
      }

      const normalizedUrlTags = url_tags === undefined ? "" : normalizeUrlTags(url_tags);
      if (normalizedUrlTags) body.url_tags = normalizedUrlTags;
      body.degrees_of_freedom_spec = JSON.stringify(featureSpec.degrees_of_freedom_spec);
      body.contextual_multi_ads = JSON.stringify(featureSpec.contextual_multi_ads);
      Object.assign(body, advanced);
      if (authorization_category) body.authorization_category = authorization_category;

      const result = await metaApiClient.postForm<{ id: string }>(
        `/${accountPath}/adcreatives`,
        body,
      );

      let effectiveStoryId: string | undefined;
      let featuresOn: string[] | undefined;
      try {
        const created = await metaApiClient.get<Pick<AdCreative, "id" | "effective_object_story_id" | "degrees_of_freedom_spec">>(
          `/${validateMetaId(result.id, "creative")}`,
          { fields: "id,effective_object_story_id,degrees_of_freedom_spec" },
        );
        effectiveStoryId = created.effective_object_story_id;
        const reported = asRecord(asRecord(created.degrees_of_freedom_spec)?.["creative_features_spec"]);
        if (reported) {
          featuresOn = Object.entries(reported)
            .filter(([, value]) => asRecord(value)?.["enroll_status"] === "OPT_IN")
            .map(([feature]) => feature);
        }
      } catch {
        // Non-critical
      }

      const lines = [
        `Creative created successfully!\nID: ${result.id}\nName: ${name}${pageIdValidated ? `\nPage: ${pageIdValidated}` : ""}${objectStoryIdValidated ? `\nBoosted Post: ${objectStoryIdValidated}` : ""}${sourceInstagramMediaIdValidated ? `\nIG Post: ${sourceInstagramMediaIdValidated}` : ""}${effectiveStoryId ? `\nPost ID: ${effectiveStoryId}` : ""}\nCTA: ${effectiveCta ?? "N/A"}`,
      ];
      if (authorization_category) lines.push(`Social issues, elections or politics: ${authorization_category}.`);
      if (profile_visit) lines.push("Profile visit: Instagram profile and Facebook Page buttons.");
      if (cardInputs) lines.push(`Carousel: ${cardInputs.length} cards.`);
      if (variants) lines.push(variants.summary);
      if (music) lines.push("Music: Meta adds a track it picks.");
      if (site_links) lines.push(`Site links: ${site_links.length}, shown under the ad in Facebook Feed.`);
      if (destinationValidated && destinationValidated.type !== "website") {
        lines.push(`Destination: ${DESTINATION_LABELS[destinationValidated.type]}. The ad set's destination has to match it.`);
      }
      if (textOptionCounts) {
        lines.push(`Text options: ${textOptionCounts.primary} primary text(s), ${textOptionCounts.headlines} headline(s), ${textOptionCounts.descriptions} description(s). Meta shows each person the combination likely to perform best.`);
      }
      if (!effectiveStoryId && !usesExistingPost) {
        lines.push("Post ID: not created yet — Meta creates the ad's post a few minutes after an ad uses this creative.");
      }
      if (featuresOn) {
        lines.push(`Advantage+ creative features on: ${featuresOn.length > 0 ? featuresOn.join(", ") : "none"}.`);
      }
      lines.push(`Multi-advertiser ads: ${multi_advertiser_ads === true ? "on" : "off"}.`);
      if (warnings.length > 0) lines.push("", "Warnings:", ...warnings.map((w) => `• ${w}`));

      return {
        content: [
          { type: "text", text: lines.join("\n") },
        ],
      };
    },
  );

  // ─── Update Ad Creative ──────────────────────────────────────
  server.registerTool(
    "ads_update_ad_creative",
    {
      description: `${WRITE_WARNING}Update an existing creative's name. Every other creative field (content, links, url_tags) is immutable after creation — to change an ad's UTM parameters use ads_update_ad_url_tags, which clones the creative and repoints the ad.`,
      inputSchema: {
        creative_id: z.string().describe("Creative ID to update"),
        name: z.string().optional().describe("New name for the creative"),
      },
      annotations: { ...UPDATE },
    },
    async ({ creative_id, name }) => {
      if (name === undefined) {
        throw new Error(
          "Nothing to update: name is the only mutable creative field. Content, links and url_tags are immutable after creation — use ads_update_ad_url_tags to change UTM parameters (it clones the creative and repoints the ad).",
        );
      }

      const id = validateMetaId(creative_id, "creative");
      const body: Record<string, string | number | boolean> = {};
      if (name !== undefined) body.name = name;

      await metaApiClient.postForm<{ success: boolean }>(`/${id}`, body);

      return {
        content: [
          { type: "text", text: `Creative ${id} updated successfully.` },
        ],
      };
    },
  );

  // ─── Upload Ad Image ─────────────────────────────────────────
  server.registerTool(
    "ads_upload_ad_image",
    {
      description: `${WRITE_WARNING}Upload images to Meta for use in ad creatives: one image_url, or up to ${MAX_IMAGES_PER_UPLOAD} in image_urls. The server downloads each (up to ${AD_IMAGE_MAX_BYTES / 1024 / 1024} MB, Meta's limit) and uploads it. Returns an image hash per image for ads_create_ad_creative; one that fails does not stop the others.`,
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        image_url: z.string().optional().describe("URL of the image to upload"),
        image_urls: z.array(z.string()).min(1).max(MAX_IMAGES_PER_UPLOAD).optional().describe(`Up to ${MAX_IMAGES_PER_UPLOAD} image URLs, instead of image_url`),
        name: z.string().optional().describe("Optional name for the image (with several, each gets it with its number)"),
      },
      annotations: { ...UPLOAD },
    },
    async ({ account_id, image_url, image_urls, name }, extra) => {
      const id = normalizeAccountId(account_id);
      if ((image_url === undefined) === (image_urls === undefined)) throw new Error("Pass image_url or image_urls, one of them.");
      if (image_urls) {
        // One deadline for the whole call, inside an MCP client's budget: an image that would not fit is not started.
        const deadline = clockSeam.now() + CALL_BUDGET_MS;
        const lines: string[] = [];
        let ok = 0;
        for (const [i, url] of image_urls.entries()) {
          const left = deadline - clockSeam.now();
          if (extra?.signal?.aborted || left < IMAGE_MIN_MS) {
            lines.push(`${i + 1}. Not started: ${extra?.signal?.aborted ? "the call was cancelled" : "the call ran out of time"}. Upload it in another call.`);
            continue;
          }
          try {
            const uploaded = await uploadOneImage(id, url, name ? `${name} ${i + 1}` : undefined, { deadline, signal: extra?.signal });
            ok += 1;
            lines.push(`${i + 1}. Hash: ${uploaded.hash}\n   URL: ${uploaded.url}`);
          } catch (err) {
            lines.push(`${i + 1}. Not uploaded: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return {
          content: [{ type: "text", text: `${ok} of ${image_urls.length} images uploaded.\n${lines.join("\n")}\n\nUse each hash in ads_create_ad_creative.` }],
          ...(ok === 0 ? { isError: true } : {}),
        };
      }
      const uploaded = await uploadOneImage(id, image_url!, name);
      return {
        content: [
          {
            type: "text",
            text: `Image uploaded successfully!\nHash: ${uploaded.hash}\nURL: ${uploaded.url}\nName: ${uploaded.name ?? name ?? "N/A"}\n\nUse the hash "${uploaded.hash}" when creating a creative with ads_create_ad_creative.`,
          },
        ],
      };
    },
  );

  // ─── Get Ad Images ────────────────────────────────────────────
  server.registerTool(
    "ads_get_ad_images",
    {
      description:
        "List images uploaded to an ad account with their full URLs. Useful for previewing creative assets without opening Ads Manager.",
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        hashes: z.array(z.string()).optional().describe("Filter by specific image hashes"),
        limit: z.number().min(1).max(100).default(25),
        fields: z.array(z.string()).optional(),
      },
      annotations: { ...READ },
    },
    async ({ account_id, hashes, limit, fields }) => {
      const id = normalizeAccountId(account_id);
      const fieldsParam = buildFieldsParam(fields, [...IMAGE_DEFAULT_FIELDS]);

      const params: Record<string, string | number | boolean> = {
        fields: fieldsParam,
        limit,
      };

      if (hashes && hashes.length > 0) {
        params.hashes = JSON.stringify(hashes);
      }

      const response = await metaApiClient.get<MetaApiResponse<AdImage>>(
        `/${id}/adimages`,
        params,
      );
      const images = response.data ?? [];

      const text =
        images.length === 0
          ? "No images found."
          : images
              .map(
                (img) =>
                  `• ${img.name ?? "Unnamed"} — Hash: ${img.hash}\n  URL: ${img.url}\n  Size: ${img.width ?? "?"}x${img.height ?? "?"}`,
              )
              .join("\n\n");

      return {
        content: [
          { type: "text", text: `Found ${images.length} image(s):\n\n${text}` },
          { type: "text", text: JSON.stringify(images, null, 2) },
        ],
      };
    },
  );

  // ─── Get Ad Videos ────────────────────────────────────────────
  server.registerTool(
    "ads_get_ad_videos",
    {
      description:
        "List videos uploaded to an ad account with source URLs and thumbnails. Use this to preview video creatives directly.",
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        limit: z.number().min(1).max(100).default(25),
        fields: z.array(z.string()).optional(),
      },
      annotations: { ...READ },
    },
    async ({ account_id, limit, fields }) => {
      const id = normalizeAccountId(account_id);
      const fieldsParam = buildFieldsParam(fields, [...VIDEO_DEFAULT_FIELDS]);

      const response = await metaApiClient.get<MetaApiResponse<AdVideo>>(
        `/${id}/advideos`,
        { fields: fieldsParam, limit },
      );
      const videos = response.data ?? [];

      const text =
        videos.length === 0
          ? "No videos found."
          : videos
              .map(
                (v) =>
                  `• ${v.title ?? "Untitled"} (${v.id}) — Duration: ${v.length ? `${v.length}s` : "N/A"}\n  Source: ${v.source ?? "N/A"}\n  Thumbnail: ${v.picture ?? "N/A"}`,
              )
              .join("\n\n");

      return {
        content: [
          { type: "text", text: `Found ${videos.length} video(s):\n\n${text}` },
          { type: "text", text: JSON.stringify(videos, null, 2) },
        ],
      };
    },
  );

  // ─── Get Video Details ────────────────────────────────────────
  server.registerTool(
    "ads_get_video_details",
    {
      description:
        "Get detailed information about a specific video including source URL, thumbnails at different sizes, and processing status.",
      inputSchema: {
        video_id: z.string().describe("Video ID"),
        fields: z.array(z.string()).optional(),
      },
      annotations: { ...READ },
    },
    async ({ video_id, fields }) => {
      const id = validateMetaId(video_id, "video");
      const fieldsParam = buildFieldsParam(fields, [...VIDEO_DETAIL_FIELDS]);

      const video = await metaApiClient.get<AdVideo>(
        `/${id}`,
        { fields: fieldsParam },
      );

      const lines: string[] = [
        `Video: ${video.title ?? "Untitled"} (${video.id})`,
        `Duration: ${video.length ? `${video.length}s` : "N/A"}`,
        `Status: ${video.status?.video_status ?? "N/A"}`,
        `Source URL: ${video.source ?? "Not available"}`,
        `Thumbnail: ${video.picture ?? "Not available"}`,
      ];

      if (video.thumbnails?.data && video.thumbnails.data.length > 0) {
        lines.push(`\nThumbnails (${video.thumbnails.data.length}):`);
        for (const thumb of video.thumbnails.data) {
          lines.push(`  • ${thumb.width}x${thumb.height}: ${thumb.uri}`);
        }
      }

      return {
        content: [
          { type: "text", text: lines.join("\n") },
          { type: "text", text: JSON.stringify(video, null, 2) },
        ],
      };
    },
  );

  // ─── Upload Ad Video ────────────────────────────────────────
  server.registerTool(
    "ads_upload_ad_video",
    {
      description: `${WRITE_WARNING}Upload a video to Meta for use in ad creatives. Provide either a public video URL (file_url) or an Instagram media ID (source_instagram_media_id) to upload directly from IG. Returns a video_id for use in ads_create_ad_creative. Useful for promoting Instagram Reels. By default it then waits up to ${VIDEO_READY_WAIT_MS / 1000} s for Meta to process the video and says whether it is ready, with the thumbnail Meta made for it (ads_create_ad_creative uses it when no thumbnail is given). A video still processing is fine: check it later with ads_get_video_details before creating the ad.`,
      inputSchema: {
        account_id: z.string().describe("Ad account ID"),
        file_url: z.string().optional().describe("Public URL of the video file (MP4). Required unless source_instagram_media_id is provided. Can be an Instagram Reel media_url."),
        source_instagram_media_id: z.string().optional().describe("Instagram media ID (V2) to upload an IG video directly to the ad library. Alternative to file_url — simplifies the Reel promotion flow."),
        name: z.string().optional().describe("Name of the video in the ad library (for organization). Different from title."),
        title: z.string().optional().describe("Title for the video"),
        description: z.string().optional().describe("Description for the video"),
        wait_ready: z.boolean().default(true).describe(`Wait up to ${VIDEO_READY_WAIT_MS / 1000} s for Meta to process the video (default true)`),
      },
      annotations: { ...UPLOAD },
    },
    async ({ account_id, file_url, source_instagram_media_id, name, title, description, wait_ready }, extra) => {
      const callStart = clockSeam.now();
      const id = normalizeAccountId(account_id);

      const body: Record<string, string | number | boolean> = {};

      if (source_instagram_media_id) {
        body.source_instagram_media_id = source_instagram_media_id;
      } else if (file_url) {
        try {
          await assertSafePublicUrl(file_url);
        } catch (err) {
          if (err instanceof UnsafeUrlError) {
            throw new Error(`Refusing to forward file_url to Meta: ${err.message}`);
          }
          throw err;
        }
        body.file_url = file_url;
      } else {
        throw new Error("Either file_url or source_instagram_media_id is required.");
      }

      if (name) body.name = name;
      if (title) body.title = title;
      if (description) body.description = description;

      const result = await metaApiClient.postForm<{ id: string }>(
        `/${id}/advideos`,
        body,
      );

      const ready = wait_ready && /^\d+$/.test(result.id) ? await waitForVideo(result.id, callStart + CALL_BUDGET_MS, extra?.signal) : null;
      const state = ready
        ? ready.status === "ready"
          ? `\nStatus: ready${ready.thumbnailUrl ? `\nThumbnail: ${ready.thumbnailUrl}` : ""}`
          : ready.status === "error"
            ? "\nStatus: Meta could not process this video. Check it with ads_get_video_details; upload another file."
            : `\nStatus: ${ready.status}${ready.progress !== undefined ? ` (${ready.progress}%)` : ""}: not ready yet. Check it with ads_get_video_details before creating the ad.`
        : "";
      return {
        content: [
          {
            type: "text",
            text: `Video uploaded successfully!\nID: ${result.id}\nName: ${name ?? "N/A"}\nTitle: ${title ?? "N/A"}${state}\n\nUse this video_id "${result.id}" when creating a creative with ads_create_ad_creative (video_id parameter).`,
          },
        ],
      };
    },
  );

  // ─── Ads that use a creative (official name) ─────────────────
  server.registerTool(
    "ads_get_creative_ads",
    {
      description:
        "List the ads that use a specific creative: name, ad_id, status, ad set and campaign. " +
        `Meta has no filter for this, so the tool walks the ads of the creative's account (up to ${CREATIVE_ADS_SCAN} of them, deleted ones left out as Meta does) ` +
        "and says whether it read them all. Ad names come inside an untrusted-content fence.",
      inputSchema: {
        creative_id: z.string().describe("The creative whose ads to list"),
        limit: z.number().int().min(1).max(CREATIVE_ADS_MAX_LIMIT).default(25).describe("Most ads to list"),
      },
      annotations: { ...READ },
    },
    async ({ creative_id, limit }) => {
      const creative = validateNumericId(creative_id, "creative_id");
      const owner = await metaApiClient.get<{ account_id?: string }>(`/${creative}`, { fields: "account_id" });
      if (!owner.account_id) throw new Error(`Meta did not say which ad account creative ${creative} belongs to.`);
      const account = normalizeAccountId(owner.account_id);

      const { items, complete } = await readList<{
        id?: string; name?: string; effective_status?: string; adset_id?: string; campaign_id?: string; creative?: { id?: string };
      }>(`/${account}/ads`, { fields: "id,name,effective_status,adset_id,campaign_id,creative{id}", limit: 500 }, CREATIVE_ADS_SCAN, CREATIVE_ADS_PAGES);

      const using = items.filter((a) => a.creative?.id === creative);
      const shown = using.slice(0, limit);
      const scanned = `${items.length} ad${items.length === 1 ? "" : "s"}`;
      const header = shown.length === 0
        ? (complete
          ? `No ad of ${account} uses creative ${creative} (every ad Meta lists was read, ${scanned}).`
          : `No ad among the first ${scanned} of ${account} uses creative ${creative}.`)
        : `${shown.length} ad${shown.length === 1 ? " uses" : "s use"} creative ${creative}` +
          (complete ? ` (every ad of ${account} Meta lists was read (${items.length})).` : ` (among the first ${scanned} of ${account}).`);
      const lines = [
        header,
        ...(using.length > limit
          ? [`${using.length - limit} more ad${using.length - limit === 1 ? " uses" : "s use"} it` +
            (limit < CREATIVE_ADS_MAX_LIMIT ? "; raise limit to see them." : `; this tool lists at most ${CREATIVE_ADS_MAX_LIMIT}.`)]
          : []),
        ...(complete ? [] : [`The account's ads could not be read to the end, so more ads may use it.`]),
        ...(shown.length
          ? [
            ADVERTISER_CONTENT_OPEN,
            ...shown.map((a) =>
              `• ${singleLine(a.name, 100) || "(unnamed)"} — ad_id ${singleLine(a.id, 30)} — ${singleLine(a.effective_status, 30) || "status unknown"}` +
              ` — ad_set_id ${singleLine(a.adset_id, 30)} — campaign_id ${singleLine(a.campaign_id, 30)}`),
            ADVERTISER_CONTENT_CLOSE,
          ]
          : []),
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "ads_delete_ad_creative",
    {
      description: `${WRITE_WARNING}Delete an ad creative for good, e.g. test creatives or replacements no ad uses. It cannot be undone. The tool first confirms the ID is an ad creative and deletes nothing otherwise. Meta refuses to delete a creative an ad still uses: point that ad at another creative (ads_update_ad), or delete or archive the ad, first; right after such a move Meta may keep refusing for a minute. Images and videos stay in the account library.`,
      inputSchema: {
        creative_id: z.string().describe("ID of the ad creative to delete"),
      },
      annotations: { ...DELETE },
    },
    async ({ creative_id }) => {
      const id = validateMetaId(creative_id, "creative");
      // DELETE /{id} removes whatever object the id names, so the id is first
      // read with a field only a creative has: on an ad, campaign or post Meta
      // answers #100 and nothing is deleted.
      let creative: Pick<AdCreative, "id" | "name" | "status"> & { account_id?: string };
      try {
        creative = await metaApiClient.get(`/${id}`, { fields: "id,name,status,account_id,effective_object_story_id" });
      } catch (err) {
        throw new Error(`Creative ${id} was not deleted: it could not be read as an ad creative (${errorMessage(err)}).`);
      }
      const account = creative.account_id ? normalizeAccountId(creative.account_id) : undefined;
      const name = singleLine(creative.name, 100) || "(unnamed)";
      // A deleted creative stays readable as DELETED, and Meta accepts a
      // second DELETE on it, which would read as a fresh deletion.
      if (creative.status === "DELETED") {
        return { content: [{ type: "text", text: `Creative "${name}" (${id}) was already deleted; nothing was sent to Meta.` }] };
      }

      let confirmedByReadBack = false;
      try {
        const result = await metaApiClient.delete<{ success?: unknown }>(`/${id}`, undefined, { accountId: account, noRetry: true });
        if (result?.success !== true) throw new Error(`Meta did not confirm deleting creative ${id}.`);
      } catch (err) {
        // Only a read showing DELETED proves the delete: Meta keeps a deleted
        // creative readable that way, and answers 100/33 both for a missing
        // object and for one the token can no longer read.
        let status: string | undefined;
        try {
          status = (await metaApiClient.get<{ status?: string }>(`/${id}`, { fields: "id,status" })).status;
        } catch (readErr) {
          throw new Error(`Deleting creative ${id} is unconfirmed: Meta did not confirm the delete (${errorMessage(err)}) and reading it back failed (${errorMessage(readErr)}). Check it with ads_get_creative_details; deleting it again is safe.`);
        }
        if (status !== "DELETED") throw err;
        confirmedByReadBack = true;
      }

      return {
        content: [{
          type: "text",
          text: `Creative "${name}" (${id})${account ? ` of account ${account}` : ""} was deleted. This cannot be undone.` +
            (confirmedByReadBack ? " (confirmed by reading it back: Meta did not confirm the delete itself)" : ""),
        }],
      };
    },
  );
}

// Ads read per call to ads_get_creative_ads: 10 pages of Meta's maximum 500.
const CREATIVE_ADS_MAX_LIMIT = 100;
const CREATIVE_ADS_PAGES = 10;
const CREATIVE_ADS_SCAN = 5000;

// ─── Video processing and thumbnails ─────────────────────────

/** How long an upload waits at most for Meta to finish processing the video. */
export const VIDEO_READY_WAIT_MS = 60_000;
/**
 * What waits and batches may use of a call, counted from its start: the video wait and every image of a batch end by
 * then, inside a client's 100 s. The single video upload and a single image keep the client's own limits.
 */
export const CALL_BUDGET_MS = 80_000;
const VIDEO_READY_POLL_MS = 5_000;
/** The longest one status read may take; a read that cannot get at least MIN_READ_MS of the budget is not sent. */
export const VIDEO_READ_TIMEOUT_MS = 10_000;
const MIN_READ_MS = 2_000;
export const clockSeam = { sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now: () => Date.now() };

interface VideoState {
  status?: { video_status?: string; processing_progress?: number };
  thumbnails?: { data?: Array<{ uri?: string; is_preferred?: boolean }> };
}

async function readVideoState(videoId: string, timeoutMs?: number): Promise<VideoState> {
  return metaApiClient.get<VideoState>(`/${videoId}`, { fields: "status,thumbnails{uri,is_preferred}" }, timeoutMs === undefined ? undefined : { timeoutMs });
}

function preferredThumbnail(state: VideoState): string | undefined {
  const thumbs = (state.thumbnails?.data ?? []).filter((t) => typeof t.uri === "string" && t.uri.startsWith("https://"));
  return (thumbs.find((t) => t.is_preferred) ?? thumbs[0])?.uri;
}

/** The thumbnail Meta made for a video, or an error saying to wait for it. It is a URL Meta will fetch: checked like one the caller gives. */
async function videoThumbnail(videoId: string): Promise<string> {
  const uri = preferredThumbnail(await readVideoState(videoId));
  if (!uri) {
    throw new Error(`Meta has no thumbnail for video ${videoId} yet: it is still processing. Wait (ads_get_video_details shows its status) or pass image_hash or image_url.`);
  }
  try {
    await assertSafePublicUrl(uri);
  } catch (err) {
    if (err instanceof UnsafeUrlError) throw new Error(`The video's own thumbnail is not a public address (${err.message}): pass image_hash or image_url.`);
    throw err;
  }
  return uri;
}

/**
 * Waits for an uploaded video to be ready, up to VIDEO_READY_WAIT_MS and never past `deadline` (each read bounded by
 * what is left, never retried): its status ("ready", "processing", "error" or "unknown") and, when Meta made it, its
 * preferred thumbnail. A read that fails, a cancelled call or no time left ends the wait with the last status seen.
 */
export async function waitForVideo(
  videoId: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<{ status: string; progress?: number; thumbnailUrl?: string }> {
  const until = Math.min(clockSeam.now() + VIDEO_READY_WAIT_MS, deadline);
  let last: { status: string; progress?: number; thumbnailUrl?: string } = { status: "unknown" };
  for (;;) {
    const left = until - clockSeam.now();
    if (signal?.aborted || left < MIN_READ_MS) return last;
    let state: VideoState;
    try {
      state = await readVideoState(videoId, Math.min(VIDEO_READ_TIMEOUT_MS, left));
    } catch {
      return last;
    }
    last = { status: state.status?.video_status ?? "unknown", progress: state.status?.processing_progress, thumbnailUrl: preferredThumbnail(state) };
    if (last.status === "ready" || last.status === "error" || clockSeam.now() + VIDEO_READY_POLL_MS + MIN_READ_MS > until) return last;
    await clockSeam.sleep(VIDEO_READY_POLL_MS);
  }
}

// ─── Image upload ─────────────────────────────────────────────

/** Meta's own limit for an ad image. */
export const AD_IMAGE_MAX_BYTES = 30 * 1024 * 1024;
export const MAX_IMAGES_PER_UPLOAD = 10;
/** An image of a batch is started only with this much of the call's budget left. */
export const IMAGE_MIN_MS = 20_000;

/**
 * Downloads one public image (its host and every redirect checked) and uploads it to the account's ad images. In a
 * batch, both fit the call's deadline: the download gets at most half of what is left, the upload the rest, unretried.
 */
async function uploadOneImage(
  accountPath: string,
  imageUrl: string,
  name: string | undefined,
  bound?: { deadline: number; signal?: AbortSignal },
): Promise<{ hash: string; url: string; name?: string }> {
  let downloaded: Awaited<ReturnType<typeof downloadSafePublicImage>>;
  try {
    downloaded = await downloadSafePublicImage(imageUrl, {
      maxBytes: AD_IMAGE_MAX_BYTES,
      ...(bound ? { deadlineMs: Math.max(1, Math.min(20_000, Math.floor((bound.deadline - clockSeam.now()) / 2))), signal: bound.signal } : {}),
    });
  } catch (err) {
    if (err instanceof UnsafeUrlError) throw new Error(`Refusing to download image_url: ${err.message}`);
    throw err;
  }
  logger.info({ imageHost: downloaded.finalUrl.hostname, bytes: downloaded.buffer.length }, "Downloaded image for upload");
  const formData = new FormData();
  const imageBytes = new Uint8Array(downloaded.buffer.length);
  imageBytes.set(downloaded.buffer);
  formData.set("filename", new Blob([imageBytes], { type: downloaded.contentType }), adImageFileName(name, downloaded.extension));
  if (name) formData.set("name", name);
  const left = bound ? bound.deadline - clockSeam.now() : undefined;
  if (left !== undefined && left < MIN_READ_MS) throw new Error("not uploaded: the call ran out of time. Upload it in another call.");
  let result: { images: Record<string, { hash: string; url: string; name?: string }> };
  try {
    result = await metaApiClient.postMultipart(`/${accountPath}/adimages`, formData, left === undefined ? undefined : { timeoutMs: left });
  } catch (err) {
    // Meta names an image by its bytes: uploading the same one again gives the same hash, never a second image.
    if (left !== undefined && err instanceof Error && /timeout|timed out/i.test(err.message)) {
      throw new Error("the upload took too long and may have gone through: uploading it again gives the same hash.");
    }
    throw err;
  }
  const uploaded = Object.values(result.images ?? {})[0];
  if (!uploaded) throw new Error("Image upload failed — no image hash returned.");
  return uploaded;
}
