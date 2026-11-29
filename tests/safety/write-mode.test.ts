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
  writeModeMiddleware,
} from "../../src/safety/write-mode.js";
import { MetaApiClient } from "../../src/meta/client.js";
import { setupTestToken, cleanupTestToken, mockFetchResponse } from "../setup.js";
import { tokenManager } from "../../src/auth/token-manager.js";

const form = (params: Record<string, string>) => new URLSearchParams(params).toString();

describe("writeModeFromHeader", () => {
  it("is normal without the header and paused-only with it, whatever it says", () => {
    expect(writeModeFromHeader(undefined)).toBe("normal");
    expect(writeModeFromHeader("")).toBe("normal");
    expect(writeModeFromHeader("   ")).toBe("normal");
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
    ["/123", form({ status: "ARCHIVED" })],
    ["/123", form({ status: "DELETED" })],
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
    ["act_1/ads", form({ name: "Ad", status: "active" }), /status active could start delivery/],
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
    ["/111", JSON.stringify({ status: ["ACTIVE"] }), /could start delivery/],
    ["/111", form({ spec: JSON.stringify({ inner: { configured_status: "ACTIVE" } }) }), /ACTIVE/],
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

    it("changes one that is paused", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(status("PAUSED"));
      await updateAdSet({ end_time: "2027-01-01T00:00:00-05:00" });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("pauses one that runs without asking first", async () => {
      await updateAdSet({ status: "PAUSED", end_time: "2027-01-01T00:00:00-05:00" });
      expect(fetch).toHaveBeenCalledTimes(1);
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

    it("never writes to the ad account itself, whatever the tool", async () => {
      await expect(
        pausedOnly(() => runAsTool("ads_create_campaign", "allow", () => client.postForm("/act_123", { spend_cap_action: "delete" }))),
      ).rejects.toThrow(/ad account itself/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("is the only kind that asks: other tools write to their own objects", async () => {
      await pausedOnly(() => runAsTool("ads_hide_comment", "allow", () => client.postForm("/555", { is_hidden: "true" })));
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
