import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { currentWriteMode, PAUSED_ONLY_INSTRUCTIONS, pausedOnlyRefusal, runWithWriteMode, writeModeFromHeader, writeModeMiddleware } from "../../src/safety/write-mode.js";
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
    ["act_1/ads", form({ name: "Ad", status: "active" }), /ACTIVE/],
    ["/v26.0/act_1/ads", form({ name: "Ad" }), /created PAUSED/],
    ["/123", form({ status: "ACTIVE" }), /ACTIVE/],
    ["/123", JSON.stringify({ status: "ACTIVE" }), /ACTIVE/],
    ["/123/copies", form({ status_option: "INHERITED_FROM_SOURCE" }), /status_option PAUSED/],
    ["/123/copies", form({ status_option: "ACTIVE" }), /status_option PAUSED/],
    ["/123/copies", form({}), /status_option PAUSED/],
    ["/act_1/adrules_library", form({ execution_spec: JSON.stringify({ execution_type: "UNPAUSE" }) }), /unpauses/],
    ["/456", JSON.stringify({ execution_spec: { execution_type: "unpause" } }), /unpauses/],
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

  it("never sends a write that would start delivery, and says why", async () => {
    await runWithWriteMode("paused-only", async () => {
      await expect(client.postForm("/act_1/campaigns", { name: "Launch", status: "ACTIVE" })).rejects.toThrow(McpError);
      await expect(client.post("/123", { status: "ACTIVE" })).rejects.toThrow(/paused-only/);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends paused writes and reads as usual", async () => {
    await runWithWriteMode("paused-only", async () => {
      await client.postForm("/act_1/campaigns", { name: "Launch", status: "PAUSED" });
      await client.get("/act_1/campaigns");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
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
