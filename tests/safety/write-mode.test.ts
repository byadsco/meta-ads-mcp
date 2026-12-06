import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  currentWriteMode,
  PAUSED_ONLY_INSTRUCTIONS,
  PAUSED_ONLY_WRITE_TOOLS,
  pausedOnlyRefusal,
  runAsTool,
  runWithWriteMode,
  writeModeFromHeader,
  withStatusPaused,
  writeModeMiddleware,
} from "../../src/safety/write-mode.js";
import { MetaApiClient } from "../../src/meta/client.js";
import { setupTestToken, cleanupTestToken, mockFetchResponse } from "../setup.js";
import { tokenManager } from "../../src/auth/token-manager.js";

const form = (params: Record<string, string>) => new URLSearchParams(params).toString();

describe("writeModeFromHeader", () => {
  it("is normal without the header and paused-only with it, whatever it says", () => {
    expect(writeModeFromHeader(undefined)).toBe("normal");
    // Sent blank, it was still asked for.
    expect(writeModeFromHeader("")).toBe("paused-only");
    expect(writeModeFromHeader("   ")).toBe("paused-only");
    expect(writeModeFromHeader("paused-only")).toBe("paused-only");
    expect(writeModeFromHeader("PAUSED-ONLY")).toBe("paused-only");
    // A value it does not know is not a way out: a typo still keeps things paused.
    expect(writeModeFromHeader("paused_only")).toBe("paused-only");
    expect(writeModeFromHeader(["paused-only"])).toBe("paused-only");
  });

  it("holds for what runs inside, and is normal outside", async () => {
    expect(currentWriteMode()).toBe("normal");
    await runWithWriteMode("paused-only", async () => {
      await Promise.resolve();
      expect(currentWriteMode()).toBe("paused-only");
    });
    expect(currentWriteMode()).toBe("normal");
  });
});

describe("pausedOnlyRefusal", () => {
  it.each([
    ["/act_1/campaigns", form({ name: "Launch", status: "PAUSED" })],
    ["/act_1/adsets", form({ name: "Set", status: "PAUSED" })],
    ["/act_1/ads", form({ name: "Ad", status: "PAUSED" })],
    ["/123/copies", form({ status_option: "PAUSED" })],
    ["/123", form({ status: "PAUSED" })],
    ["/123", form({ daily_budget: "5000" })],
    ["/act_1/adrules_library", form({ name: "Stop", execution_spec: JSON.stringify({ execution_type: "PAUSE" }) })],
    ["/act_1/adcreatives", JSON.stringify({ name: "Creative", object_story_spec: {} })],
    ["/act_1/adimages", undefined],
  ])("lets %s through", (path, body) => {
    expect(pausedOnlyRefusal(path, body)).toBeNull();
  });

  it.each([
    ["/act_1/campaigns", form({ name: "Launch", status: "ACTIVE" }), /ACTIVE/],
    ["/act_1/campaigns", form({ name: "Launch" }), /created PAUSED/],
    ["/act_1/adsets", form({ name: "Set" }), /created PAUSED/],
    ["act_1/ads", form({ name: "Ad", status: "active" }), /status active is not sent/],
    ["/v26.0/act_1/ads", form({ name: "Ad" }), /created PAUSED/],
    ["/123", form({ status: "ACTIVE" }), /ACTIVE/],
    ["/123", JSON.stringify({ status: "ACTIVE" }), /ACTIVE/],
    ["/123/copies", form({ status_option: "INHERITED_FROM_SOURCE" }), /status_option PAUSED/],
    ["/123/copies", form({ status_option: "ACTIVE" }), /status_option PAUSED/],
    ["/123/copies", form({}), /status_option PAUSED/],
    ["/act_1/adrules_library", form({ execution_spec: JSON.stringify({ execution_type: "UNPAUSE" }) }), /only pause or notify/],
    ["/act_1/adrules_library", form({ execution_spec: JSON.stringify({ execution_type: "CHANGE_BUDGET" }) }), /only pause or notify/],
    ["/act_1/adrules_library", form({ name: "No action" }), /only pause or notify/],
    ["/456", JSON.stringify({ execution_spec: { execution_type: "unpause" } }), /only pause or notify/],
    // A rule that already unpauses, enabled again.
    ["/456", form({ status: "ENABLED" }), /ENABLED/],
    // A batch inside the generic updater: each of its writes would go unchecked.
    ["/111", form({ batch: JSON.stringify([{ method: "POST", relative_url: "222", body: "status=ACTIVE" }]) }), /batch/],
    ["/111", JSON.stringify({ Batch: [] }), /batch/],
    ["/", form({ batch: "[]" }), /root/],
    // Status under another spelling, nested, or not a word.
    ["/111", form({ Status: "ACTIVE" }), /ACTIVE/],
    ["/111", JSON.stringify({ status: ["ACTIVE"] }), /only ever PAUSED/],
    ["/111", form({ spec: JSON.stringify({ inner: { configured_status: "ACTIVE" } }) }), /ACTIVE/],
    // Nothing is deleted, archived or disabled: sent to a rule's id, each of these removes the rule.
    ["/9001", form({ status: "DELETED" }), /only ever PAUSED/],
    ["/9001", form({ status: "ARCHIVED" }), /only ever PAUSED/],
    ["/9001", form({ status: "DISABLED" }), /only ever PAUSED/],
    // A method carried in the body.
    ["/9001", form({ method: "DELETE" }), /overrides its method/],
  ])("refuses %s", (path, body, message) => {
    expect(pausedOnlyRefusal(path, body)).toMatch(message);
  });

  it("reads a multipart form's text fields too", () => {
    const data = new FormData();
    data.set("status", "ACTIVE");
    expect(pausedOnlyRefusal("/123", data)).toMatch(/ACTIVE/);
    const upload = new FormData();
    upload.set("source", new Blob([new Uint8Array([1, 2, 3])]), "clip.mp4");
    expect(pausedOnlyRefusal("/act_1/advideos", upload)).toBeNull();
  });
});

describe("withStatusPaused", () => {
  it("sets status PAUSED in a form, a JSON body or a multipart form, and drops any other spelling of status", () => {
    expect(new URLSearchParams(withStatusPaused(form({ name: "x", Status: "PAUSED" })) as string).toString()).toBe("name=x&status=PAUSED");
    expect(JSON.parse(withStatusPaused(JSON.stringify({ daily_budget: 5, status_: "PAUSED" })) as string)).toEqual({ daily_budget: 5, status: "PAUSED" });
    const data = new FormData();
    data.set("name", "x");
    data.set("source", new Blob([new Uint8Array([1])]), "a.mp4");
    const sent = withStatusPaused(data) as FormData;
    expect(sent.get("status")).toBe("PAUSED");
    expect(sent.get("name")).toBe("x");
    expect(sent.get("source")).toBeInstanceOf(Blob);
  });

  it("is null for a body it cannot read", () => {
    expect(withStatusPaused(undefined)).toBeNull();
    expect(withStatusPaused(new Uint8Array([1]))).toBeNull();
    expect(withStatusPaused("{not json")).toBeNull();
  });
});

describe("the write tools on a paused-only connection", () => {
  const toolsOf = async (mode: "normal" | "paused-only") => {
    const { createServer } = await import("../../src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = runWithWriteMode(mode, () => createServer());
    const client = new Client({ name: "t", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      return (await client.listTools()).tools;
    } finally {
      await client.close();
      await server.close();
    }
  };

  it("are all classified, so a new one is absent until someone decides what it may do", async () => {
    const writes = (await toolsOf("normal")).filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(writes).toEqual(Object.keys(PAUSED_ONLY_WRITE_TOOLS).sort());
  });

  // Written here, not read from PAUSED_ONLY_WRITE_TOOLS: a tool moved to "allow" there turns this red.
  const EXPECTED_EXCLUDED = [
    "ads_update_ad_creative", "ads_update_entity", "ads_create_budget_schedule", "ads_update_budget_schedule",
    "ads_delete_budget_schedule", "ads_update_lead_form", "ads_share_custom_audience", "ads_unshare_custom_audience",
    "ads_delete_custom_audience", "ads_update_custom_audience", "ads_update_custom_audience_users", "ads_create_ad_rule",
    "ads_update_ad_rule", "ads_delete_ad_rule", "ads_create_ad_study", "ads_experiment_abtest_update_test", "ads_experiment_creative_create_test",
    "ads_update_spend_cap", "ads_assign_user_to_asset", "ads_remove_user_from_asset", "ads_update_ad_content",
    "ads_delete_campaign", "ads_delete_ad_set", "ads_delete_ad", "ads_delete_ad_creative", "ads_delete_test_lead",
    "ads_delete_comment", "whatsapp_delete_template", "whatsapp_delete_flow", "whatsapp_delete_qr_code",
    "whatsapp_deregister_phone", "whatsapp_deprecate_flow", "whatsapp_unsubscribe_webhook",
  ].sort();
  const EXPECTED_PAUSED_TARGET = ["ads_activate_entity", "ads_update_ad", "ads_update_ad_set", "ads_update_ad_url_tags", "ads_update_campaign"];

  it("leave out exactly the tools named here, and edit delivery objects only through the ones named here", async () => {
    const offered = new Set((await toolsOf("paused-only")).map((t) => t.name));
    const writes = (await toolsOf("normal")).filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writes.filter((name) => !offered.has(name)).sort()).toEqual(EXPECTED_EXCLUDED);
    expect(Object.entries(PAUSED_ONLY_WRITE_TOOLS).filter(([, rule]) => rule === "paused-target").map(([name]) => name).sort()).toEqual(EXPECTED_PAUSED_TARGET);
  });

  it("leave out what changes spend on what already runs, and keep the rest", async () => {
    const names = new Set((await toolsOf("paused-only")).map((t) => t.name));
    for (const [tool, rule] of Object.entries(PAUSED_ONLY_WRITE_TOOLS)) expect(names.has(tool), tool).toBe(rule !== "excluded");
    expect(names.has("ads_get_campaigns")).toBe(true);
    expect(names.has("ads_update_spend_cap")).toBe(false);
  });
});

describe("the Graph client in paused-only mode", () => {
  let client: MetaApiClient;
  beforeEach(() => {
    setupTestToken();
    tokenManager.resetForTests();
    client = new MetaApiClient({ apiVersion: "v26.0", baseUrl: "https://graph.facebook.com", timeout: 5000, maxRetries: 0 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockFetchResponse({ id: "1" })));
  });
  afterEach(() => {
    cleanupTestToken();
    tokenManager.resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const pausedOnly = <T>(fn: () => Promise<T>) => runWithWriteMode("paused-only", fn);

  it("never sends a write that would start delivery, and says why", async () => {
    await pausedOnly(() =>
      runAsTool("ads_create_campaign", "allow", async () => {
        await expect(client.postForm("/act_1/campaigns", { name: "Launch", status: "ACTIVE" })).rejects.toThrow(McpError);
        await expect(client.post("/123", { status: "ACTIVE" })).rejects.toThrow(/paused-only/);
      }),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends paused writes and reads as usual", async () => {
    await pausedOnly(() =>
      runAsTool("ads_create_campaign", "allow", async () => {
        await client.postForm("/act_1/campaigns", { name: "Launch", status: "PAUSED" });
        await client.get("/act_1/campaigns");
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never sends a write no tool makes, nor a read that overrides its method", async () => {
    await pausedOnly(async () => {
      await expect(client.postForm("/act_1/campaigns", { name: "Launch", status: "PAUSED" })).rejects.toThrow(/no tool/);
      await expect(client.get("/123", { method: "post", status: "ACTIVE" })).rejects.toThrow(/overrides its method/);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("a tool that edits campaigns, ad sets or ads", () => {
    const status = (configured_status: string) => mockFetchResponse({ id: "444", configured_status });
    const updateAdSet = (body: Record<string, string>) =>
      pausedOnly(() => runAsTool("ads_update_ad_set", "paused-target", () => client.postForm("/444", body)));

    it("leaves one that runs as it is: extending its end would resume it", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("ACTIVE"));
      await expect(updateAdSet({ end_time: "2027-01-01T00:00:00-05:00" })).rejects.toThrow(/444 is ACTIVE/);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(new URL(vi.mocked(fetch).mock.calls[0]![0] as string).searchParams.get("fields")).toBe("configured_status");
    });

    it("changes one that is paused, and the same write pauses it: someone may activate it after the read", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("PAUSED"));
      await updateAdSet({ daily_budget: "1000000" });
      expect(fetch).toHaveBeenCalledTimes(2);
      const sent = new URLSearchParams(String(vi.mocked(fetch).mock.calls[1]![1]!.body));
      expect(sent.get("daily_budget")).toBe("1000000");
      expect(sent.get("status")).toBe("PAUSED");
    });

    it("pauses again with every write, even one that does not read again", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("PAUSED"));
      await pausedOnly(() =>
        runAsTool("ads_update_ad_set", "paused-target", async () => {
          await client.postForm("/444", { name: "one" });
          await client.post("/444", { daily_budget: 5000 });
        }),
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(new URLSearchParams(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).get("status")).toBe("PAUSED");
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[2]![1]!.body))).toMatchObject({ daily_budget: 5000, status: "PAUSED" });
    });

    it("pauses one that runs, after reading that it is an ad set", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("ACTIVE"));
      await updateAdSet({ status: "PAUSED", end_time: "2027-01-01T00:00:00-05:00" });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("sends nothing to an id that is no campaign, ad set or ad, even a pause: it could be a rule", async () => {
      // An ad rule has no configured_status: Meta answers the read with an error.
      vi.mocked(fetch).mockResolvedValueOnce(mockFetchResponse({ error: { message: "nonexisting field (configured_status)", code: 100 } }, { status: 400 }));
      await expect(
        pausedOnly(() => runAsTool("ads_update_campaign", "paused-target", () => client.postForm("/9001", { status: "PAUSED" }))),
      ).rejects.toThrow(/Could not confirm/);
      // An object that answers the read without one.
      vi.mocked(fetch).mockResolvedValueOnce(mockFetchResponse({ id: "9001" }));
      await expect(
        pausedOnly(() => runAsTool("ads_activate_entity", "paused-target", () => client.postForm("/9001", { status: "PAUSED" }))),
      ).rejects.toThrow(/not a campaign, ad set or ad/);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("sends nothing when it cannot confirm the object is paused", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(mockFetchResponse({ error: { message: "boom", code: 1 } }, { status: 500 }));
      await expect(updateAdSet({ daily_budget: "5000" })).rejects.toThrow(/Could not confirm/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("writes nowhere but a campaign, ad set or ad by its numeric id, or the creative it clones", async () => {
      const asEditor = (path: string) => pausedOnly(() => runAsTool("ads_update_ad_set", "paused-target", () => client.postForm(path, { name: "x" })));
      await expect(asEditor("/444/budget_schedules")).rejects.toThrow(/numeric id/);
      await expect(asEditor("/123_456")).rejects.toThrow(/numeric id/);
      await expect(asEditor("/act_1")).rejects.toThrow(/ad account itself/);
      expect(fetch).not.toHaveBeenCalled();
      await asEditor("/act_1/adcreatives");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("never deletes, whatever the tool and the id", async () => {
      await expect(pausedOnly(() => runAsTool("ads_create_campaign", "allow", () => client.delete("/9001")))).rejects.toThrow(/Nothing is deleted/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("never writes to the ad account itself, whatever the tool", async () => {
      await expect(
        pausedOnly(() => runAsTool("ads_create_campaign", "allow", () => client.postForm("/act_123", { spend_cap_action: "delete" }))),
      ).rejects.toThrow(/ad account itself/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("lets another tool write to its own object, which has no configured_status", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        mockFetchResponse({ error: { message: "(#100) Tried accessing nonexisting field (configured_status) on node type (Comment)", code: 100, type: "OAuthException" } }, { status: 400 }),
      );
      await pausedOnly(() => runAsTool("ads_hide_comment", "allow", () => client.postForm("/555", { is_hidden: "true" })));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(new URLSearchParams(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).get("status")).toBeNull();
    });

    it("treats another tool's write to a campaign, ad set or ad as an edit of one: refused when it runs", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("ACTIVE"));
      await expect(
        pausedOnly(() => runAsTool("whatsapp_update_flow", "allow", () => client.post("/444", { name: "renamed" }))),
      ).rejects.toThrow(/444 is ACTIVE/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("sends nothing from another tool when it cannot tell what the node is", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(mockFetchResponse({ error: { message: "boom", code: 1 } }, { status: 500 }));
      await expect(pausedOnly(() => runAsTool("ads_hide_comment", "allow", () => client.postForm("/555", { is_hidden: "true" })))).rejects.toThrow(/Could not confirm/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves a connection without the header as it was", async () => {
    await client.postForm("/act_1/campaigns", { name: "Launch", status: "ACTIVE" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("the /mcp middleware and the instructions", () => {
  it("runs the request in the mode its header asks for", () => {
    const seen: string[] = [];
    writeModeMiddleware({ headers: { "x-ads-write-mode": "paused-only" } }, {}, () => seen.push(currentWriteMode()));
    writeModeMiddleware({ headers: {} }, {}, () => seen.push(currentWriteMode()));
    expect(seen).toEqual(["paused-only", "normal"]);
  });

  it("tells a paused-only connection what that means, and only it", async () => {
    const { createServer } = await import("../../src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const instructionsOf = async (server: ReturnType<typeof createServer>) => {
      const client = new Client({ name: "t", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(b), client.connect(a)]);
      try {
        return client.getInstructions() ?? "";
      } finally {
        await client.close();
        await server.close();
      }
    };
    const paused = await instructionsOf(runWithWriteMode("paused-only", () => createServer()));
    const normal = await instructionsOf(createServer());
    expect(paused).toContain(PAUSED_ONLY_INSTRUCTIONS);
    expect(normal).not.toContain("paused-only");
    expect(paused.length).toBeLessThan(3000);
  });
});
