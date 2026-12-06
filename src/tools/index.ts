import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAccountTools } from "./accounts.js";
import { registerCampaignTools } from "./campaigns.js";
import { registerAdSetTools } from "./adsets.js";
import { registerAdTools } from "./ads.js";
import { registerCreativeTools } from "./creatives.js";
import { registerCreativeMediaTools } from "./creative-media.js";
import { registerVideoMediaTools } from "./video-media.js";
import { registerVideoAnalysisTools } from "./video-analysis.js";
import { registerAdDossierTools } from "./ad-dossier.js";
import { registerGeminiKeyTools } from "./gemini-keys.js";
import { registerInsightsTools } from "./insights.js";
import { registerInsightsViewTools } from "./insights-views.js";
import { registerTargetingTools } from "./targeting.js";
import { registerBudgetTools } from "./budget.js";
import { registerLeadTools } from "./leads.js";
import { registerAudienceTools } from "./audiences.js";
import { registerPreviewTools } from "./previews.js";
import { registerPixelTools } from "./pixels.js";
import { registerCommentTools } from "./comments.js";
import { registerRuleTools } from "./rules.js";
import { registerABTestingTools } from "./abtesting.js";
import { registerReportTools } from "./reports.js";
import { registerBillingTools } from "./billing.js";
import { registerTokenTools } from "./tokens.js";
import { registerInstagramTools } from "./instagram.js";
import { registerAdsLibraryTools } from "./ads-library.js";
import { registerAdLibrarySearchTools } from "./ad-library-search.js";
import { registerActivityLogTools } from "./activity-logs.js";
import { registerRateStatusTools } from "./rate-status.js";
import { registerEntityTools } from "./entities.js";
import { registerFieldContextTools } from "./field-context.js";
import { registerDiagnosticTools } from "./diagnostics.js";
import { registerHelpTools } from "./help.js";
import { registerMacroTools } from "./macros.js";
import { registerBulkAdTools } from "./bulk-ads.js";
import { registerAdContentTools } from "./ad-content.js";
import { registerSocialProofTools } from "./social-proof.js";
import { registerBusinessAccessTools } from "./business-access.js";
import { registerWhatsAppTools } from "./whatsapp.js";
import { registerWhatsAppTemplateTools } from "./whatsapp-templates.js";
import { registerWhatsAppFlowTools } from "./whatsapp-flows.js";
import { registerWhatsAppConfigTools } from "./whatsapp-config.js";

/**
 * Register all Meta Ads tools on the MCP server.
 *
 * v3.0.0 alignment with Meta's official MCP vocabulary:
 *   - all tools prefixed `ads_*` (no more `meta_ads_*`)
 *   - `ad_set` (with underscore) replaces `adset`
 *   - all tools annotated with ToolAnnotations (readOnlyHint / destructiveHint)
 *   - 5 named insight views + diagnostic + help + agency macro-tools added
 */
export function registerAllTools(server: McpServer): void {
  // ─── Core Ad Management ─────────────────────────────────
  registerAccountTools(server);      // 5 tools (+ ads_get_ad_account_pages, ads_get_user_pages)
  registerCampaignTools(server);     // 5 tools
  registerAdSetTools(server);        // 6 tools
  registerAdTools(server);           // 6 tools
  registerCreativeTools(server);     // 11 tools (+ ads_get_creative_ads, ads_delete_ad_creative)
  registerCreativeMediaTools(server); // 1 tool — creative media as inline image blocks
  registerVideoMediaTools(server);   // 1 tool — ads_get_video_media (keyframes / inline MP4 / urls)
  registerVideoAnalysisTools(server); // 1 tool — ads_analyze_video (Gemini video understanding)
  registerAdDossierTools(server);    // 1 tool — ads_get_ad_dossier (everything about one ad in one call)
  registerEntityTools(server);       // 3 tools — generic helpers (get_ad_entities, update_entity, activate_entity)
  registerFieldContextTools(server); // 1 tool — ads_get_field_context (types, levels, filters, values; no Meta call)
  registerInsightsTools(server);     // 1 tool  — power-tool ads_get_insights
  registerInsightsViewTools(server); // 5 tools — semantic insight views
  registerTargetingTools(server);    // 8 tools (+ ads_search_locales)
  registerBudgetTools(server);       // 4 tools — budget schedules: create, list, change (replace), delete

  // ─── Extended Features ──────────────────────────────────
  registerLeadTools(server);         // 10 tools — Instant forms, leads, test leads, lead access
  registerAudienceTools(server);     // 11 tools — Custom & lookalike audiences (+ share/unshare/get-shared-accounts, update, customer-list users, ad sets using one)
  registerPreviewTools(server);      // 2 tools — Ad preview links
  registerPixelTools(server);        // 5 tools — Pixel & events manager
  registerCommentTools(server);      // 4 tools — Ad comment moderation
  registerRuleTools(server);         // 5 tools — Automated rules
  registerABTestingTools(server);    // 6 tools — A/B tests, lift studies and creative tests (+ eligibility check, edit/cancel)
  registerReportTools(server);       // 4 tools — Async scheduled reports (+ run_and_wait)
  registerBillingTools(server);      // 4 tools — Billing, spend limits & invoices
  registerRateStatusTools(server);   // 1 tool — Rate-limit usage + circuit status
  registerBusinessAccessTools(server); // 4 tools — Business Manager members and their access to ad accounts, Pages, pixels

  // ─── Diagnostics & Help ─────────────────────────────────
  registerDiagnosticTools(server);   // 3 tools — opportunity_score, dataset_quality, errors
  registerHelpTools(server);         // 1 tool  — help_article search

  // ─── Agency Macros (cross-account) ──────────────────────
  registerMacroTools(server);        // 2 tools — diagnose_underperformance, portfolio_summary
  registerBulkAdTools(server);       // 1 tool  — ads_bulk_create_video_ads (upload → creative → ad)
  registerAdContentTools(server);    // 1 tool  — ads_update_ad_content (edit copy/link/media of live ads)
  registerSocialProofTools(server);  // 2 tools — ads_duplicate_ad (keeps the post) + ads_get_ad_social_proof

  // ─── Instagram ──────────────────────────────────────────
  registerInstagramTools(server);    // 3 tools — IG account & media lookup + ads_boost_ig_post

  // ─── WhatsApp Business ──────────────────────────────────
  registerWhatsAppTools(server);         // 8 tools — WABAs, phone numbers, business profile
  registerWhatsAppTemplateTools(server); // 6 tools — message templates + analytics
  registerWhatsAppFlowTools(server);     // 6 tools — WhatsApp Flows lifecycle
  registerWhatsAppConfigTools(server);   // 7 tools — QR deep links + webhook subscriptions

  // ─── Ad Library scraping (Apify) ─────────────────────────
  registerAdsLibraryTools(server);   // 9 tools — competitor ad research via Apify + token mgmt + ad details with media
  registerAdLibrarySearchTools(server); // 1 tool — ads_library_search (Meta's own Ad Library API, free)

  // ─── Account history ────────────────────────────────────
  registerActivityLogTools(server);  // 1 tool — ads_account_get_activity_logs

  // ─── Gemini video analysis ───────────────────────────────
  registerGeminiKeyTools(server);    // 3 tools — per-tenant Gemini key registration / status / delete

  // ─── Token Management ────────────────────────────────────
  registerTokenTools(server);        // 4 tools — list / set-active / register / delete

  // Total: 173 tools (79 renamed + 14 new in v3 + 3 audience-sharing + 1 invoices + 27 WhatsApp + 1 url-tags + 1 bulk video ads + 1 creative media + 9 Ad Library/Apify + 1 video media + 1 video analysis + 3 Gemini key mgmt + 1 ad dossier + 1 ad content editor + 2 social proof + 4 Business Manager access + 1 locale search + 7 official-parity tools + 2 experiment tools + 3 audience tools + 6 lead form tools + 3 budget schedule tools + 1 creative delete tool + 1 creative test tool)
}
