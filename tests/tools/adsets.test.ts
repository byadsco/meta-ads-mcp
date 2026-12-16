import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { metaApiClient } from "../../src/meta/client.js";
import { optimizationGoalEnum, registerAdSetTools } from "../../src/tools/adsets.js";
import { resetCloneBundleStoreForTests } from "../../src/store/clone-bundle-store.js";
import { resetAccountCurrencyCacheForTests } from "../../src/meta/account-currency.js";
import {
  cleanupTestToken,
  createMockMcpServer,
  fetchCallSummary,
  mockFetchResponse,
  setupTestToken,
  stubWriteAndCurrencyLookup,
} from "../setup.js";

describe("registerAdSetTools", () => {
  beforeEach(() => {
    setupTestToken();
    metaApiClient.resetForTests();
    resetCloneBundleStoreForTests();
    resetAccountCurrencyCacheForTests();
  });

  afterEach(() => {
    cleanupTestToken();
    metaApiClient.resetForTests();
    resetCloneBundleStoreForTests();
    vi.restoreAllMocks();
  });

  it("registers exactly 6 tools", () => {
    const server = createMockMcpServer();
    registerAdSetTools(server as never);
    expect(server.registerTool).toHaveBeenCalledTimes(6);
  });

  it("registers tools with expected names", () => {
    const server = createMockMcpServer();
    registerAdSetTools(server as never);

    const names = server._registeredTools.map((tool) => tool.name);
    expect(names).toEqual([
      "ads_get_ad_sets",
      "ads_get_ad_set_details",
      "ads_clone_ad_set_bundle",
      "ads_create_ad_set",
      "ads_update_ad_set",
      "ads_delete_ad_set",
    ]);
  });

  describe("ads_get_ad_set_details handler", () => {
    it("forces identity fields and never renders undefined with partial field requests", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({
        id: "2001",
        name: "Honduras - Mujeres",
        campaign_id: "1001",
        status: "PAUSED",
        effective_status: "PAUSED",
        promoted_object: { pixel_id: "px_1" },
      })));

      const handler = server._registeredTools[1].handler;
      const result = await handler({
        ad_set_id: "2001",
        fields: ["promoted_object"],
      }) as { content: Array<{ type: string; text: string }> };

      const url = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
      const fields = url.searchParams.get("fields")?.split(",") ?? [];

      expect(fields).toEqual(expect.arrayContaining([
        "id",
        "name",
        "campaign_id",
        "status",
        "effective_status",
        "promoted_object",
      ]));
      expect(result.content[0].text).not.toContain("undefined");
      expect(result.content[0].text).toContain("Optimization: N/A");
      expect(result.content[0].text).toContain("Targeting: N/A");
    });
  });

  describe("ads_clone_ad_set_bundle handler", () => {
    // NOTE: these are unit tests with a mocked fetch. They assert request SHAPE
    // and control flow, NOT that Meta accepts the fields (the effective_link_url
    // #100 bug slipped past mocks for exactly this reason). The /copies semantics
    // and status_option enum must be confirmed against the live API.

    const sourceAdSet = (overrides: Record<string, unknown> = {}) => ({
      id: "2099",
      name: "Source",
      campaign_id: "1001",
      status: "ACTIVE",
      effective_status: "ACTIVE",
      daily_budget: "500",
      optimization_goal: "OFFSITE_CONVERSIONS",
      billing_event: "IMPRESSIONS",
      targeting: { geo_locations: { countries: ["CL"] } },
      destination_type: "WEBSITE",
      ...overrides,
    });

    const oneAd = (creativeId = "4001") => ({
      data: [{
        id: "3001", name: "Source__a1", adset_id: "2099", campaign_id: "1001",
        status: "ACTIVE", effective_status: "ACTIVE", creative: { id: creativeId },
        created_time: "2026-01-01T00:00:00-0000", updated_time: "2026-01-01T00:00:00-0000",
      }],
    });

    it("dry-run plans a native copy per ad without mutating (no creative read without an override)", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({ name: "Honduras - Mujeres" })))
        .mockResolvedValueOnce(mockFetchResponse({
          data: [{
            id: "3001", name: "Honduras - Mujeres__flyer_1", adset_id: "2099", campaign_id: "1001",
            status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "4001" },
            created_time: "2026-03-01T00:00:00-0500", updated_time: "2026-03-01T00:00:00-0500",
          }],
        })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Chile - Mujeres", geo_override: { countries: ["CL"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: true,
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as {
        dry_run: boolean;
        new_ad_set: { name: string; planned?: boolean };
        created_creatives: unknown[];
        created_ads: Array<{ name: string; planned?: boolean }>;
      };

      expect(payload.dry_run).toBe(true);
      expect(payload.new_ad_set.name).toBe("Chile - Mujeres");
      expect(payload.new_ad_set.planned).toBe(true);
      expect(payload.created_ads).toHaveLength(1);
      expect(payload.created_ads[0]?.name).toBe("Chile - Mujeres__flyer_1");
      expect(payload.created_ads[0]?.planned).toBe(true);
      // No override → no creative read, no separately planned creative.
      expect(payload.created_creatives).toHaveLength(0);

      const methods = vi.mocked(fetch).mock.calls.map((call) => call[1]?.method ?? "GET");
      expect(methods).toEqual(["GET", "GET"]);
    });

    it("dry-run reads the creative and plans a swap when an override is present", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({ name: "Honduras - Mujeres" })))
        .mockResolvedValueOnce(mockFetchResponse({
          data: [{
            id: "3001", name: "Honduras - Mujeres__flyer_1", adset_id: "2099", campaign_id: "1001",
            status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "4001" },
            created_time: "2026-03-01T00:00:00-0500", updated_time: "2026-03-01T00:00:00-0500",
          }],
        }))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "Creative HN",
          object_story_spec: { page_id: "6001", link_data: { link: "https://ugc.byads.co/", image_hash: "h1" } },
        })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Chile - Mujeres", geo_override: { countries: ["CL"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", headline: "Headline Chile", description: "Desc Chile" }],
        dry_run: true,
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as {
        created_creatives: Array<{ planned?: boolean }>;
        created_ads: unknown[];
      };
      expect(payload.created_ads).toHaveLength(1);
      expect(payload.created_creatives).toHaveLength(1);
      expect(payload.created_creatives[0]?.planned).toBe(true);

      const methods = vi.mocked(fetch).mock.calls.map((call) => call[1]?.method ?? "GET");
      expect(methods).toEqual(["GET", "GET", "GET"]);
    });

    it("dry-run warns about the settings a swapped creative cannot carry", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({ name: "Honduras - Mujeres" })))
        .mockResolvedValueOnce(mockFetchResponse({
          data: [{
            id: "3001", name: "Honduras - Mujeres__flyer_1", adset_id: "2099", campaign_id: "1001",
            status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "4001" },
            created_time: "2026-03-01T00:00:00-0500", updated_time: "2026-03-01T00:00:00-0500",
          }],
        }))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "Creative HN",
          object_story_spec: { page_id: "6001", link_data: { link: "https://ugc.byads.co/", image_hash: "h1" } },
          degrees_of_freedom_spec: { creative_features_spec: { image_background_gen: { enroll_status: "OPT_IN" } } },
        })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Chile - Mujeres", geo_override: { countries: ["CL"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", headline: "Headline Chile" }],
        dry_run: true,
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as { warnings: string[] };
      expect(payload.warnings.join(" ")).toMatch(/image_background_gen.*catalog/);
    });

    it("copies each ad natively into the new ad set, forcing PAUSED", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))            // POST ad set
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" })) // POST /3001/copies
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));        // POST rename

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-copy-1",
      }) as { content: Array<{ type: string; text: string }> };

      const calls = vi.mocked(fetch).mock.calls;
      // Call 2 = POST /act_123/adsets, Call 3 = POST /3001/copies.
      const copyCall = calls[3];
      expect(copyCall[1]?.method).toBe("POST");
      expect(new URL(copyCall[0] as string).pathname).toContain("/3001/copies");
      const copyParams = new URLSearchParams(copyCall[1]?.body as string);
      expect(copyParams.get("adset_id")).toBe("20001");
      expect(copyParams.get("status_option")).toBe("PAUSED");
      expect(JSON.parse(copyParams.get("rename_options") ?? "{}")).toEqual({ rename_strategy: "NO_RENAME" });

      // Rename to the source→target name transform.
      const renameCall = calls[4];
      expect(new URL(renameCall[0] as string).pathname).toContain("/30001");
      expect(new URLSearchParams(renameCall[1]?.body as string).get("name")).toBe("Target__a1");

      // No creative reconstruction — Meta duplicates it server-side.
      const adcreativePosts = calls.filter((c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"));
      expect(adcreativePosts).toHaveLength(0);

      const payload = JSON.parse(result.content[1].text) as { created_ads: Array<{ id?: string }> };
      expect(payload.created_ads[0]?.id).toBe("30001");
    });

    it("copies a dynamic (asset_feed_spec) ad natively instead of skipping it", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      // No override → the creative is never read; native copy handles the
      // dynamic creative server-side regardless of its shape.
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-dyn-1",
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as {
        created_ads: Array<{ id?: string }>;
        skipped: unknown[];
      };
      expect(payload.created_ads).toHaveLength(1);
      expect(payload.created_ads[0]?.id).toBe("30001");
      expect(payload.skipped).toHaveLength(0);
    });

    it("copies but reports (does not silently change) an override on a dynamic creative", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "C1",
          asset_feed_spec: { bodies: [{ text: "x" }] },
          object_story_spec: { page_id: "6001", link_data: { link: "https://x.com/" } },
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", headline: "New" }],
        dry_run: false,
        idempotency_key: "k-dynover-1",
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as {
        created_ads: Array<{ id?: string }>;
        created_creatives: unknown[];
        warnings: string[];
      };
      // Ad still copied...
      expect(payload.created_ads[0]?.id).toBe("30001");
      // ...but no creative was swapped and a warning was raised.
      expect(payload.created_creatives).toHaveLength(0);
      expect(payload.warnings.some((w) => /asset_feed_spec/.test(w))).toBe(true);

      // No adcreatives POST — we never patch a dynamic creative.
      const adcreativePosts = vi.mocked(fetch).mock.calls.filter(
        (c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"),
      );
      expect(adcreativePosts).toHaveLength(0);
    });

    it("copies but does not rebuild a creative Meta marks political that does not declare it", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "C1", effective_authorization_category: "POLITICAL",
          object_story_spec: { page_id: "6001", link_data: { link: "https://x.com/" } },
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", headline: "New" }],
        dry_run: false,
        idempotency_key: "k-political-1",
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as { created_ads: Array<{ id?: string }>; created_creatives: unknown[]; warnings: string[] };
      expect(payload.created_ads[0]?.id).toBe("30001");
      expect(payload.created_creatives).toHaveLength(0);
      expect(payload.warnings.join(" ")).toMatch(/creative 4001 .*politics/);
      expect(vi.mocked(fetch).mock.calls.filter((c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"))).toHaveLength(0);
    });

    it("applies an override by swapping a patched creative onto the copied ad", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "C1",
          object_story_spec: {
            page_id: "6001",
            link_data: {
              link: "https://x.com/", image_hash: "h1",
              name: "Old headline", message: "Old message", description: "Old desc",
              call_to_action: { type: "LEARN_MORE" },
            },
          },
          destination_spec: { destination_type: "WEBSITE_AND_SHOP_OPT_OUT" },
          wamo_whatsapp_identity_spec: { wamo_whatsapp_identity_id: "7001", whatsapp_phone_number: "+15550000000" },
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))           // POST ad set
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" })) // POST /3001/copies
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))         // POST rename
        .mockResolvedValueOnce(mockFetchResponse({ id: "41001" }))           // POST /adcreatives
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));       // POST swap

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [{
          source_ad_id: "3001", headline: "New headline", description: "New desc", call_to_action_type: "SHOP_NOW",
        }],
        dry_run: false,
        idempotency_key: "k-swap-1",
      }) as { content: Array<{ type: string; text: string }> };

      const calls = vi.mocked(fetch).mock.calls;
      const creativeCall = calls.find((c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"))!;
      const oss = JSON.parse(
        new URLSearchParams(creativeCall[1]?.body as string).get("object_story_spec") ?? "{}",
      ) as { link_data?: Record<string, unknown> };
      // Patched fields applied, real media reused.
      expect(oss.link_data?.name).toBe("New headline");
      expect(oss.link_data?.description).toBe("New desc");
      expect(oss.link_data?.image_hash).toBe("h1");
      expect((oss.link_data?.call_to_action as Record<string, unknown>)?.type).toBe("SHOP_NOW");

      // Marketing API v26.0 defaults new creatives of shop advertisers to Website
      // and Shop, so the patched creative has to carry the source's setting.
      const creativeRead = calls.find((c) => new URL(c[0] as string).pathname.endsWith("/4001"))!;
      const creativeReadFields = new URL(creativeRead[0] as string).searchParams.get("fields")?.split(",");
      expect(creativeReadFields).toContain("destination_spec");
      expect(creativeReadFields).toContain("wamo_whatsapp_identity_spec");
      const creativeBody = new URLSearchParams(creativeCall[1]?.body as string);
      expect(JSON.parse(creativeBody.get("destination_spec") ?? "{}")).toEqual({ destination_type: "WEBSITE_AND_SHOP_OPT_OUT" });
      // v26.0 stopped defaulting the WhatsApp identity for third-party callers.
      expect(JSON.parse(creativeBody.get("wamo_whatsapp_identity_spec") ?? "{}")).toEqual({
        wamo_whatsapp_identity_id: "7001",
        whatsapp_phone_number: "+15550000000",
      });

      // Swap onto the copied ad (the POST to /30001 after the creative was made).
      const creativeIdx = calls.indexOf(creativeCall);
      const swapCall = calls.find((c, i) => i > creativeIdx && new URL(c[0] as string).pathname.endsWith("/30001"))!;
      expect(JSON.parse(new URLSearchParams(swapCall[1]?.body as string).get("creative") ?? "{}")).toEqual({ creative_id: "41001" });

      const payload = JSON.parse(result.content[1].text) as {
        created_creatives: Array<{ id?: string }>;
        created_ads: Array<{ creative_id?: string }>;
      };
      expect(payload.created_creatives[0]?.id).toBe("41001");
      expect(payload.created_ads[0]?.creative_id).toBe("41001");
    });

    it("keeps the source's UTM tags, Advantage+ settings and labels on a swapped creative", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "C1",
          object_story_spec: { page_id: "6001", link_data: { link: "https://x.com/", image_hash: "h1", message: "Old" } },
          url_tags: "utm_source=meta&utm_campaign=x",
          degrees_of_freedom_spec: {
            creative_features_spec: {
              standard_enhancements: { enroll_status: "OPT_IN" },
              image_touchups: { enroll_status: "OPT_OUT" },
            },
          },
          contextual_multi_ads: { enroll_status: "OPT_OUT" },
          adlabels: [{ id: "900", name: "Label" }],
          platform_customizations: { instagram: { image_hash: "h-ig" } },
          authorization_category: "POLITICAL",
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "41001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", message: "New" }],
        dry_run: false,
        idempotency_key: "k-swap-carry",
      }) as { content: Array<{ type: string; text: string }> };

      const calls = vi.mocked(fetch).mock.calls;
      const creativeRead = calls.find((c) => new URL(c[0] as string).pathname.endsWith("/4001"))!;
      const readFields = new URL(creativeRead[0] as string).searchParams.get("fields")?.split(",");
      expect(readFields).toEqual(expect.arrayContaining(["degrees_of_freedom_spec", "adlabels", "contextual_multi_ads", "url_tags", "platform_customizations", "authorization_category", "effective_authorization_category"]));

      const creativeCall = calls.find((c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"))!;
      const body = new URLSearchParams(creativeCall[1]?.body as string);
      expect(body.get("url_tags")).toBe("utm_source=meta&utm_campaign=x");
      expect(JSON.parse(body.get("degrees_of_freedom_spec") ?? "{}")).toEqual({
        creative_features_spec: { image_touchups: { enroll_status: "OPT_OUT" } },
      });
      expect(JSON.parse(body.get("contextual_multi_ads") ?? "{}")).toEqual({ enroll_status: "OPT_OUT" });
      expect(JSON.parse(body.get("adlabels") ?? "[]")).toEqual([{ id: "900" }]);
      expect(JSON.parse(body.get("platform_customizations") ?? "{}")).toEqual({ instagram: { image_hash: "h-ig" } });
      expect(body.get("authorization_category")).toBe("POLITICAL");
      expect(JSON.parse(result.content[1].text).warnings.join(" ")).toMatch(/Dropped standard_enhancements/);
    });

    it("lets a link override replace the source's creative-level link_url on the swapped creative", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({
          id: "4001", name: "C1",
          object_story_spec: { page_id: "6001", link_data: { link: "https://x.com/old", image_hash: "h1" } },
          link_url: "https://x.com/old",
          instagram_user_id: "17841400000000009",
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "41001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [{ source_ad_id: "3001", link_url: "https://x.com/new" }],
        dry_run: false,
        idempotency_key: "k-swap-link",
      });

      // The identity can only be carried if the source read asks for it.
      const creativeRead = vi.mocked(fetch).mock.calls.find((c) => new URL(c[0] as string).pathname.endsWith("/4001"))!;
      expect(new URL(creativeRead[0] as string).searchParams.get("fields")?.split(",")).toContain("instagram_user_id");

      const creativeCall = vi.mocked(fetch).mock.calls.find((c) => new URL(c[0] as string).pathname.endsWith("/adcreatives"))!;
      const body = new URLSearchParams(creativeCall[1]?.body as string);
      expect(body.get("link_url")).toBe("https://x.com/new");
      const spec = JSON.parse(body.get("object_story_spec") ?? "{}");
      expect(spec.link_data.link).toBe("https://x.com/new");
      expect(spec.instagram_user_id).toBe("17841400000000009");
    });

    it("skips a single failed ad copy and continues with the rest", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse({
          data: [
            { id: "3001", name: "Source__a1", adset_id: "2099", campaign_id: "1001",
              status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "4001" },
              created_time: "2026-01-01T00:00:00-0000", updated_time: "2026-01-01T00:00:00-0000" },
            { id: "3002", name: "Source__a2", adset_id: "2099", campaign_id: "1001",
              status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "4002" },
              created_time: "2026-01-01T00:00:00-0000", updated_time: "2026-01-01T00:00:00-0000" },
          ],
        }))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))           // POST ad set
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" })) // POST /3001/copies OK
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))         // POST rename 30001
        .mockResolvedValueOnce(mockFetchResponse({                           // POST /3002/copies FAILS
          error: { message: "Bad copy", type: "OAuthException", code: 100 },
        })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-skip-1",
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as {
        created_ads: Array<{ id?: string }>;
        skipped: Array<{ source_ad_id?: string; reason: string }>;
        warnings: string[];
      };
      expect(payload.created_ads).toHaveLength(1);
      expect(payload.created_ads[0]?.id).toBe("30001");
      expect(payload.skipped).toHaveLength(1);
      expect(payload.skipped[0]?.source_ad_id).toBe("3002");
      expect(payload.warnings.length).toBeGreaterThan(0);
    });

    it("throws with partial state when every ad copy fails (ad set left empty)", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))   // POST ad set OK
        .mockResolvedValueOnce(mockFetchResponse({                   // POST /3001/copies FAILS
          error: { message: "Bad copy", type: "OAuthException", code: 100 },
        })));

      const handler = server._registeredTools[2].handler;
      await expect(handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-allfail-1",
      })).rejects.toThrow(/partial state.*ad_set=20001.*ads=\[\]/);
    });

    it("throws when the source ad set has no ads to copy (no empty ad set created)", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse({ data: [] })));

      const handler = server._registeredTools[2].handler;
      await expect(handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-noads-1",
      })).rejects.toThrow(/no ads to copy/);

      const posts = vi.mocked(fetch).mock.calls.filter((c) => c[1]?.method === "POST");
      expect(posts).toHaveLength(0);
    });

    it("never duplicates destination_type in the source GET fields list", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse(sourceAdSet({ name: "X" }))));

      const handler = server._registeredTools[2].handler;
      await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Y", geo_override: { countries: ["CL"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: true,
      }).catch(() => undefined);

      const firstUrl = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
      const fields = firstUrl.searchParams.get("fields")?.split(",") ?? [];
      expect(fields.filter((f) => f === "destination_type")).toHaveLength(1);
    });

    it("create: strips read-only targeting fields and replaces geo_locations", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({
          targeting: {
            geo_locations: { countries: ["CL"], cities: [{ key: "santiago" }] },
            targeting_relaxation_types: { lookalike: 1 },
            targeting_optimization: "expansion_all",
            is_whatsapp_destination_ad: false,
            genders: [2],
          },
          promoted_object: { pixel_id: "px_1" },
        })))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const handler = server._registeredTools[2].handler;
      await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-strip-1",
      });

      // 3rd fetch call = POST /act_123/adsets
      const adsetPost = vi.mocked(fetch).mock.calls[2];
      expect(adsetPost[1]?.method).toBe("POST");
      expect(new URL(adsetPost[0] as string).pathname).toContain("/act_123/adsets");
      const sentTargeting = JSON.parse(
        new URLSearchParams(adsetPost[1]?.body as string).get("targeting") ?? "{}",
      ) as Record<string, unknown>;
      expect(sentTargeting.geo_locations).toEqual({ countries: ["CO"] });
      expect(sentTargeting.genders).toEqual([2]);
      expect(sentTargeting.targeting_relaxation_types).toBeUndefined();
      expect(sentTargeting.targeting_optimization).toBeUndefined();
      expect(sentTargeting.is_whatsapp_destination_ad).toBeUndefined();
    });

    // Ad sets created before the Graph API bump can carry placements Meta has
    // since removed (video_feeds in v24.0, explore and Messenger story in v26.0)
    // and no Advantage+ audience flag, which v23.0+ requires explicitly for
    // non-default targeting. Copying them verbatim makes the create call fail.
    const cloneOnce = async (targeting: Record<string, unknown>, dryRun = false) => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({ targeting })))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: dryRun,
        idempotency_key: dryRun ? undefined : "k-compat-1",
      }) as { content: Array<{ type: string; text: string }> };

      const calls = vi.mocked(fetch).mock.calls;
      const adSetPost = calls.find((call) =>
        call[1]?.method === "POST" && new URL(call[0] as string).pathname.endsWith("/act_123/adsets"));
      const sentTargeting = adSetPost
        ? JSON.parse(new URLSearchParams(adSetPost[1]?.body as string).get("targeting") ?? "{}") as Record<string, unknown>
        : undefined;
      const payload = JSON.parse(result.content[1].text) as { warnings: string[] };
      return { sentTargeting, warnings: payload.warnings, methods: calls.map((call) => call[1]?.method ?? "GET") };
    };

    it("create: drops placements Meta removed and keeps every other copied placement", async () => {
      const { sentTargeting, warnings } = await cloneOnce({
        geo_locations: { countries: ["CL"] },
        publisher_platforms: ["facebook", "instagram", "messenger"],
        facebook_positions: ["feed", "video_feeds"],
        instagram_positions: ["stream", "explore", "explore_home"],
        messenger_positions: ["story"],
        targeting_automation: { advantage_audience: 1, individual_setting: { age: 1 } },
      });

      expect(sentTargeting?.publisher_platforms).toEqual(["facebook", "instagram"]);
      expect(sentTargeting?.facebook_positions).toEqual(["feed"]);
      expect(sentTargeting?.instagram_positions).toEqual(["stream", "explore_home"]);
      expect(sentTargeting).not.toHaveProperty("messenger_positions");
      expect(sentTargeting?.targeting_automation).toEqual({ advantage_audience: 1, individual_setting: { age: 1 } });
      expect(warnings).toHaveLength(3);
      expect(warnings).toEqual(expect.arrayContaining([
        expect.stringContaining("video_feeds"),
        expect.stringContaining("explore"),
        expect.stringContaining("messenger_positions"),
      ]));
    });

    it("create: opts out of Advantage+ audience explicitly when the source ad set has no setting", async () => {
      const { sentTargeting, warnings } = await cloneOnce({
        geo_locations: { countries: ["CL"] },
        age_min: 25,
        age_max: 45,
        genders: [1],
      });

      expect(sentTargeting?.targeting_automation).toEqual({ advantage_audience: 0 });
      expect(sentTargeting?.age_min).toBe(25);
      expect(warnings).toEqual([expect.stringContaining("advantage_audience")]);
    });

    it("dry-run reports the adjustments it will make to the copied targeting", async () => {
      const { warnings, methods } = await cloneOnce({
        geo_locations: { countries: ["CL"] },
        instagram_positions: ["stream", "explore"],
        targeting_automation: { advantage_audience: 0 },
      }, true);

      expect(methods).toEqual(["GET", "GET"]);
      expect(warnings).toEqual([expect.stringContaining("explore")]);
    });

    it("refuses to clone, before creating anything, when every placement of the source was removed", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({
          targeting: {
            geo_locations: { countries: ["CL"] },
            publisher_platforms: ["messenger"],
            messenger_positions: ["story"],
          },
        })))
        .mockResolvedValueOnce(mockFetchResponse(oneAd())));

      await expect(server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-compat-empty",
      })).rejects.toThrow(/no placements left/i);

      const methods = vi.mocked(fetch).mock.calls.map((call) => call[1]?.method ?? "GET");
      expect(methods).toEqual(["GET", "GET"]);
    });

    it("keeps the placements that the client's API version still supports (META_API_VERSION override)", async () => {
      const original = metaApiClient.apiVersion;
      (metaApiClient as { apiVersion: string }).apiVersion = "v25.0";
      try {
        const { sentTargeting, warnings } = await cloneOnce({
          geo_locations: { countries: ["CL"] },
          publisher_platforms: ["facebook", "instagram", "messenger"],
          facebook_positions: ["feed", "video_feeds"],
          instagram_positions: ["stream", "explore"],
          messenger_positions: ["story"],
          targeting_automation: { advantage_audience: 1 },
        });

        const adSetPost = vi.mocked(fetch).mock.calls.find((call) => call[1]?.method === "POST")!;
        expect(new URL(adSetPost[0] as string).pathname).toBe("/v25.0/act_123/adsets");
        expect(sentTargeting?.facebook_positions).toEqual(["feed"]);
        expect(sentTargeting?.instagram_positions).toEqual(["stream", "explore"]);
        expect(sentTargeting?.messenger_positions).toEqual(["story"]);
        expect(warnings).toEqual([expect.stringContaining("video_feeds")]);
      } finally {
        (metaApiClient as { apiVersion: string }).apiVersion = original;
      }
    });

    it("user-provided daily_budget wins over source lifetime_budget", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({
          daily_budget: undefined,
          lifetime_budget: "100000",
          end_time: "2026-12-31T23:59:59-0000",
        })))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ currency: "COP" })));

      const handler = server._registeredTools[2].handler;
      await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED", daily_budget: 500 },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-budget-1",
      });

      const params = new URLSearchParams(vi.mocked(fetch).mock.calls[2][1]?.body as string);
      expect(params.get("daily_budget")).toBe("500");
      expect(params.get("lifetime_budget")).toBeNull();
      expect(params.get("end_time")).toBeNull();
    });

    it("states a budget override in the account currency, and reads the currency only after every write", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ currency: "COP" })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED", daily_budget: 60000 },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-budget-line",
      }) as { content: Array<{ type: string; text: string }> };

      expect(result.content[0].text).toContain("Bundle cloned!");
      expect(result.content[0].text.split("\n")).toContain("Daily budget: COP 60,000 (account currency COP)");
      expect(fetchCallSummary().at(-1)).toBe("GET /act_123");
      expect(fetchCallSummary().filter((call) => call.startsWith("POST"))).toHaveLength(3);
    });

    // The audit's input: the schema accepts both budgets, the POST carries
    // only the lifetime one, and the result confirmed a daily budget too.
    it("states only the budget that was sent when the caller passes a daily and a lifetime budget", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ currency: "COP" })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: {
          name: "Target",
          geo_override: { countries: ["CO"] },
          status: "PAUSED",
          daily_budget: 50000,
          lifetime_budget: 900000,
          end_time: "2026-12-01T00:00:00Z",
        },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-both-budgets",
      }) as { content: Array<{ type: string; text: string }> };

      const sent = new URLSearchParams(vi.mocked(fetch).mock.calls[2][1]?.body as string);
      expect(sent.get("lifetime_budget")).toBe("900000");
      expect(sent.has("daily_budget")).toBe(false);
      const lines = result.content[0].text.split("\n");
      expect(lines).toContain("Lifetime budget: COP 900,000 (account currency COP)");
      expect(lines.filter((line) => line.startsWith("Daily budget"))).toEqual([]);
    });

    it("does not restate a bid or a budget the clone inherited, even next to one the caller passed", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet({ bid_amount: 700 })))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true }))
        .mockResolvedValueOnce(mockFetchResponse({ currency: "COP" })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED", daily_budget: 60000 },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-inherited-bid",
      }) as { content: Array<{ type: string; text: string }> };

      const sent = new URLSearchParams(vi.mocked(fetch).mock.calls[2][1]?.body as string);
      expect(sent.get("bid_amount")).toBe("700");
      const amountLines = result.content[0].text.split("\n").filter((line) => /^(Daily budget|Lifetime budget|Bid amount):/.test(line));
      expect(amountLines).toEqual(["Daily budget: COP 60,000 (account currency COP)"]);
    });

    it("does not read the currency when the budget is copied from the source ad set", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const result = await server._registeredTools[2].handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-budget-inherited",
      }) as { content: Array<{ type: string; text: string }> };

      expect(fetch).toHaveBeenCalledTimes(5);
      expect(result.content[0].text).not.toContain("budget:");
    });

    it("reuses the cached result when called twice with the same idempotency key", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20001" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30001" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const handler = server._registeredTools[2].handler;
      const input = {
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "clone-key-1",
      };

      const first = await handler(input) as { content: Array<{ type: string; text: string }> };
      const firstPayload = JSON.parse(first.content[1].text) as { new_ad_set: { id?: string }; created_ads: Array<{ id?: string }> };
      expect(firstPayload.new_ad_set.id).toBe("20001");
      expect(firstPayload.created_ads[0]?.id).toBe("30001");
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(5);

      const second = await handler(input) as { content: Array<{ type: string; text: string }> };
      expect(second.content[0].text).toContain("reused cached result");
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(5);
    });

    it("reclaims a stale in_progress lock instead of blocking retries forever", async () => {
      const { getCloneBundleStore, STALE_IN_PROGRESS_MS } = await import("../../src/store/clone-bundle-store.js");
      const store = getCloneBundleStore();
      const staleKey = "k-stale-1:act_123:2099:Target";
      await store.claim(staleKey, JSON.stringify({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
      }));
      await store.update(staleKey, { startedAt: Date.now() - STALE_IN_PROGRESS_MS - 1000 });

      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(mockFetchResponse(sourceAdSet()))
        .mockResolvedValueOnce(mockFetchResponse(oneAd()))
        .mockResolvedValueOnce(mockFetchResponse({ id: "20002" }))
        .mockResolvedValueOnce(mockFetchResponse({ copied_ad_id: "30002" }))
        .mockResolvedValueOnce(mockFetchResponse({ success: true })));

      const handler = server._registeredTools[2].handler;
      const result = await handler({
        account_id: "act_123",
        source_ad_set_id: "2099",
        target_ad_set: { name: "Target", geo_override: { countries: ["CO"] }, status: "PAUSED" },
        creative_overrides: [],
        dry_run: false,
        idempotency_key: "k-stale-1",
      }) as { content: Array<{ type: string; text: string }> };

      const payload = JSON.parse(result.content[1].text) as { new_ad_set: { id?: string } };
      expect(payload.new_ad_set.id).toBe("20002");
    });
  });

  describe("ads_create_ad_set handler", () => {
    it("does not send an ad-set budget when both optional budget fields are omitted", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({ id: "2001" })));

      const tool = server._registeredTools.find((t) => t.name === "ads_create_ad_set");
      expect(tool).toBeDefined();

      await tool!.handler({
        account_id: "act_123",
        campaign_id: "1001",
        name: "Campaign-budget ad set",
        destination_type: "WEBSITE",
        status: "PAUSED",
        optimization_goal: "LINK_CLICKS",
        billing_event: "IMPRESSIONS",
        targeting: { geo_locations: { countries: ["MX"] } },
      });

      const call = vi.mocked(fetch).mock.calls[0];
      const params = new URLSearchParams(call[1]?.body as string);
      expect(params.has("daily_budget")).toBe(false);
      expect(params.has("lifetime_budget")).toBe(false);
    });

    it("creates a dynamic-creative ad set only when asked", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({ id: "2001" })));
      const tool = server._registeredTools.find((t) => t.name === "ads_create_ad_set")!;
      const args = {
        account_id: "act_123", campaign_id: "1001", name: "Dyn", destination_type: "WEBSITE", status: "PAUSED",
        optimization_goal: "LINK_CLICKS", billing_event: "IMPRESSIONS", targeting: { geo_locations: { countries: ["MX"] } },
      };

      await tool.handler({ ...args, is_dynamic_creative: true });
      await tool.handler(args);

      const sent = (i: number) => new URLSearchParams(vi.mocked(fetch).mock.calls[i][1]?.body as string);
      expect(sent(0).get("is_dynamic_creative")).toBe("true");
      expect(sent(1).has("is_dynamic_creative")).toBe(false);
    });

    it("sends the EU ad transparency names, the attribution windows and a frequency cap", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({ id: "2001" })));

      await server._registeredTools.find((t) => t.name === "ads_create_ad_set")!.handler({
        account_id: "act_123", campaign_id: "1001", name: "EU", destination_type: "WEBSITE", status: "PAUSED",
        optimization_goal: "REACH", billing_event: "IMPRESSIONS", targeting: { geo_locations: { countries: ["ES"] } },
        dsa_beneficiary: "Brand SL", dsa_payor: "Agency SL",
        attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 7 }, { event_type: "VIEW_THROUGH", window_days: 1 }],
        frequency_control_specs: [{ event: "IMPRESSIONS", interval_days: 7, max_frequency: 2 }],
      });

      const sent = new URLSearchParams(vi.mocked(fetch).mock.calls[0][1]?.body as string);
      expect(sent.get("dsa_beneficiary")).toBe("Brand SL");
      expect(sent.get("dsa_payor")).toBe("Agency SL");
      expect(JSON.parse(sent.get("attribution_spec")!)).toEqual([{ event_type: "CLICK_THROUGH", window_days: 7 }, { event_type: "VIEW_THROUGH", window_days: 1 }]);
      expect(JSON.parse(sent.get("frequency_control_specs")!)).toEqual([{ event: "IMPRESSIONS", interval_days: 7, max_frequency: 2 }]);
    });
  });

  describe("ads_update_ad_set handler", () => {
    it("issues POST /<ad_set_id> with only the budget field and confirms success", async () => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({ success: true })));

      const tool = server._registeredTools.find((t) => t.name === "ads_update_ad_set");
      expect(tool).toBeDefined();

      const result = await tool!.handler({
        ad_set_id: "2001",
        daily_budget: 5000,
      }) as { content: Array<{ type: string; text: string }> };

      const call = vi.mocked(fetch).mock.calls[0];
      const url = new URL(call[0] as string);
      expect(url.pathname).toMatch(/\/2001$/);
      expect(call[1]?.method).toBe("POST");

      const body = call[1]?.body as string;
      expect(body).toContain("daily_budget=5000");
      expect(body).not.toContain("name=");
      expect(body).not.toContain("status=");
      expect(body).not.toContain("targeting=");

      expect(result.content[0].text).toContain("Ad set 2001 updated successfully");
      expect(result.content[0].text).toContain("daily_budget");
    });
  });

  describe("budget and bid stated in the account currency", () => {
    type TextResult = { content: Array<{ type: string; text: string }> };

    const create = async (extra: Record<string, unknown>) => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);
      const tool = server._registeredTools.find((t) => t.name === "ads_create_ad_set");
      const result = await tool!.handler({
        account_id: "act_123",
        campaign_id: "1001",
        name: "Budgeted ad set",
        destination_type: "WEBSITE",
        status: "PAUSED",
        optimization_goal: "LINK_CLICKS",
        billing_event: "IMPRESSIONS",
        targeting: { geo_locations: { countries: ["CO"] } },
        ...extra,
      }) as TextResult;
      return result.content[0].text;
    };

    const update = async (changes: Record<string, unknown>) => {
      const server = createMockMcpServer();
      registerAdSetTools(server as never);
      const tool = server._registeredTools.find((t) => t.name === "ads_update_ad_set");
      const result = await tool!.handler({ ad_set_id: "2001", ...changes }) as TextResult;
      return result.content[0].text;
    };

    it("create: a COP account's daily budget is whole pesos", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2100" }, account: { currency: "COP" } });

      const text = await create({ daily_budget: 50000 });

      expect(text).toContain("Ad set created successfully!");
      expect(text.split("\n")).toContain("Daily budget: COP 50,000 (account currency COP)");
    });

    it("create: a USD account's daily budget is hundredths of a dollar", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2101" }, account: { currency: "USD" } });

      const text = await create({ daily_budget: 2000 });

      expect(text.split("\n")).toContain("Daily budget: USD 20.00 (account currency USD)");
    });

    it("create: states the lifetime budget and the bid as well", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2102" }, account: { currency: "COP" } });

      const lines = (await create({
        lifetime_budget: 3000000,
        bid_amount: 1500,
        end_time: "2026-12-31T23:59:59-0500",
      })).split("\n");

      expect(lines).toContain("Lifetime budget: COP 3,000,000 (account currency COP)");
      expect(lines).toContain("Bid amount: COP 1,500 (account currency COP)");
    });

    it("create: still succeeds when the currency lookup throws, and says only what it knows", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2103" } });

      const text = await create({ daily_budget: 50000 });

      expect(text).toContain("Ad set created successfully!");
      expect(text).toContain("ID: 2103");
      expect(text.split("\n")).toContain(
        "Daily budget: 50000 in the account currency's minor unit (currency not confirmed; check ads_get_account_info)",
      );
    });

    it("create: writes once, and reads the currency only after the write", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2104" }, account: { currency: "COP" } });

      await create({ daily_budget: 50000 });

      expect(fetchCallSummary()).toEqual(["POST /act_123/adsets", "GET /act_123"]);
      const params = new URLSearchParams(vi.mocked(fetch).mock.calls[0][1]?.body as string);
      expect(params.get("daily_budget")).toBe("50000");
    });

    it("create: does not read the currency for an ad set without a budget or a bid", async () => {
      stubWriteAndCurrencyLookup({ write: { id: "2105" }, account: { currency: "COP" } });

      const text = await create({});

      expect(fetchCallSummary()).toEqual(["POST /act_123/adsets"]);
      expect(text).not.toContain("budget:");
    });

    it("update: finds the ad set's account and states the new budget in its currency", async () => {
      stubWriteAndCurrencyLookup({
        write: { success: true },
        entity: { account_id: "123", id: "2001" },
        account: { currency: "COP" },
      });

      const text = await update({ daily_budget: 75000, bid_amount: 900 });

      expect(text).toContain("Ad set 2001 updated successfully.");
      expect(text.split("\n")).toContain("Daily budget: COP 75,000 (account currency COP)");
      expect(text.split("\n")).toContain("Bid amount: COP 900 (account currency COP)");
      expect(fetchCallSummary()).toEqual(["POST /2001", "GET /2001", "GET /act_123"]);
    });

    it("update: still succeeds when the currency lookup throws", async () => {
      stubWriteAndCurrencyLookup({ write: { success: true } });

      const text = await update({ daily_budget: 75000 });

      expect(text).toContain("Ad set 2001 updated successfully.");
      expect(text.split("\n")).toContain(
        "Daily budget: 75000 in the account currency's minor unit (currency not confirmed; check ads_get_account_info)",
      );
    });

    it("update: does not read anything when neither a budget nor a bid changes", async () => {
      stubWriteAndCurrencyLookup({ write: { success: true }, account: { currency: "COP" } });

      await update({ status: "PAUSED" });

      expect(fetchCallSummary()).toEqual(["POST /2001"]);
    });
  });
});

// Meta's profile visit ad sets (documented; PROFILE_VISIT is read back on one made in Ads Manager, 2026-12-16).
describe("optimizationGoalEnum", () => {
  it.each(["PROFILE_VISIT", "PROFILE_AND_PAGE_ENGAGEMENT"])("takes %s", (goal) => {
    expect(optimizationGoalEnum.safeParse(goal).success).toBe(true);
  });
});
