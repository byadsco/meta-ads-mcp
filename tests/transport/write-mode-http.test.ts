import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import net from "node:net";
import { once } from "node:events";
import type { Server } from "node:http";
import { startHttpTransport } from "../../src/transport/http.js";
import { createServer } from "../../src/server.js";
import { PAUSED_ONLY_INSTRUCTIONS } from "../../src/safety/write-mode.js";

/**
 * The header through the real /mcp route: the middleware that reads it is mounted there, and two requests at once
 * each get their own mode. Only initialize and tools/list are asked, so nothing reaches Meta.
 */
const KEY = "write-mode-http-test-key-0123456789";
let server: Server;
let base: string;

async function freePort(): Promise<number> {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

beforeAll(async () => {
  vi.stubEnv("MCP_API_KEY", KEY);
  vi.stubEnv("NODE_ENV", "test");
  const port = await freePort();
  server = await startHttpTransport(createServer, port);
  if (!server.listening) await once(server, "listening");
  base = `http://127.0.0.1:${port}`;
}, 30_000);

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  vi.unstubAllEnvs();
});

async function rpc(method: string, params: Record<string, unknown>, paused: boolean): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-api-key": KEY,
      "x-meta-token": "header-token",
      ...(paused ? { "x-ads-write-mode": "paused-only" } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((line) => line.startsWith("data:")) ?? "").slice(5);
  const parsed = JSON.parse(json) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
  return parsed.result ?? { error: parsed.error };
}

const initialize = (paused: boolean) =>
  rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, paused);

/** Meta, faked: an ad set that is ACTIVE. Every call to Graph is recorded; any other request goes out as usual. */
const graphCalls: Array<{ method: string; path: string }> = [];
const realFetch = globalThis.fetch;
function fakeGraph(): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "graph.facebook.com") return realFetch(input, init);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    graphCalls.push({ method, path });
    const body = method === "GET" ? { id: "444", configured_status: "ACTIVE", status: "ACTIVE" } : { success: true };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
}

describe("X-Ads-Write-Mode on the real /mcp route", () => {
  it("lets a normal connection extend an active ad set, and a paused-only one not, at the same time", async () => {
    fakeGraph();
    try {
      const call = (paused: boolean) =>
        rpc("tools/call", { name: "ads_update_ad_set", arguments: { ad_set_id: "444", end_time: "2027-01-01T00:00:00-05:00" } }, paused);
      const [paused, normal] = await Promise.all([call(true), call(false)]);
      expect(JSON.stringify(paused)).toMatch(/444 is ACTIVE/);
      expect(normal.isError ?? false).toBe(false);
      const posts = graphCalls.filter((c) => c.method === "POST" && c.path === "/444");
      expect(posts).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pauses an ad set again in the very write that changes it, so an activation between the read and the write does not keep it running", async () => {
    graphCalls.length = 0;
    const bodies: string[] = [];
    let configured = "PAUSED";
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "graph.facebook.com") return realFetch(input, init);
      const method = init?.method ?? "GET";
      if (method === "GET") {
        const answer = { id: "444", configured_status: configured };
        // Another connection activates it right after this read.
        configured = "ACTIVE";
        return Response.json(answer);
      }
      bodies.push(String(init?.body));
      return Response.json({ success: true });
    });
    try {
      const result = await rpc("tools/call", { name: "ads_update_ad_set", arguments: { ad_set_id: "444", daily_budget: 1000000 } }, true);
      expect(result.isError ?? false).toBe(false);
      expect(bodies).toHaveLength(1);
      const sent = bodies[0]!.trim().startsWith("{") ? (JSON.parse(bodies[0]!) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(bodies[0]!));
      expect(sent.status).toBe("PAUSED");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never lets a tool reach Graph to remove anything: the delete tools are not there, and a status DELETED is not sent", async () => {
    graphCalls.length = 0;
    fakeGraph();
    try {
      // Listed here on purpose, not read from the table: each would remove rule 9001 if it reached Graph.
      // These are not registered on the connection: the answer is that the tool does not exist.
      const absent: Array<[string, Record<string, unknown>]> = [
        ["ads_delete_comment", { comment_id: "9001" }],
        ["whatsapp_delete_flow", { flow_id: "9001" }],
        ["ads_delete_campaign", { campaign_id: "9001" }],
        ["ads_delete_ad_rule", { rule_id: "9001" }],
        ["ads_update_ad_rule", { rule_id: "9001", status: "DISABLED" }],
        ["ads_update_spend_cap", { account_id: "act_1", spend_cap: 0 }],
      ];
      for (const [name, args] of absent) {
        const result = await rpc("tools/call", { name, arguments: args }, true);
        expect(JSON.stringify(result), name).toMatch(new RegExp(`Tool ${name} not found`));
      }
      // These are registered, with valid arguments: the Graph client refuses the write itself.
      const refused: Array<[string, Record<string, unknown>]> = [
        ["ads_update_campaign", { campaign_id: "9001", status: "DELETED" }],
        ["ads_activate_entity", { entity_type: "campaign", entity_id: "9001", status: "ARCHIVED" }],
      ];
      for (const [name, args] of refused) {
        const result = await rpc("tools/call", { name, arguments: args }, true);
        expect(result.isError, name).toBe(true);
        expect(JSON.stringify(result), name).toMatch(/paused-only[^"]*only ever PAUSED/);
      }
      expect(graphCalls.filter((c) => c.method !== "GET")).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      graphCalls.length = 0;
    }
  });

  it("never writes to a running ad set, whichever registered write tool is given its id", async () => {
    const listed = (await rpc("tools/list", {}, true)).tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
      inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] };
    }>;
    const writes = listed.filter((t) => t.annotations?.readOnlyHint !== true);
    expect(writes.length).toBeGreaterThan(40);
    /** The required arguments, naming ad set 444 wherever an id goes and a plain value elsewhere. */
    const argsFor = (schema: { properties?: Record<string, Record<string, unknown>>; required?: string[] }) =>
      Object.fromEntries(
        Object.entries(schema.properties ?? {}).filter(([name]) => (schema.required ?? []).includes(name)).map(([name, prop]) => {
          if (Array.isArray(prop.enum)) return [name, prop.enum[0]];
          if (prop.type === "number" || prop.type === "integer") return [name, 1];
          if (prop.type === "boolean") return [name, false];
          if (prop.type === "array") return [name, [/id/.test(name) ? "444" : "x"]];
          if (prop.type === "object") return [name, {}];
          return [name, /id$|_id|ids?$/.test(name) ? "444" : "renamed"];
        }),
      );
    graphCalls.length = 0;
    fakeGraph();
    try {
      // The tools whose own objects share the id space, with arguments their schemas take.
      const named: Record<string, Record<string, unknown>> = {
        whatsapp_update_flow: { flow_id: "444", name: "renamed" },
        whatsapp_update_template: { template_id: "444", category: "MARKETING" },
        ads_hide_comment: { comment_id: "444", is_hidden: true },
      };
      const reached: string[] = [];
      for (const tool of writes) {
        const before = graphCalls.length;
        await rpc("tools/call", { name: tool.name, arguments: named[tool.name] ?? argsFor(tool.inputSchema) }, true);
        if (graphCalls.slice(before).some((c) => c.method === "GET" && c.path === "/444")) reached.push(tool.name);
      }
      expect(graphCalls.filter((c) => c.method !== "GET" && c.path === "/444")).toEqual([]);
      // Each of them reached the guard: it read 444, found it running, and sent nothing.
      for (const name of Object.keys(named)) expect(reached, name).toContain(name);
    } finally {
      vi.unstubAllGlobals();
      graphCalls.length = 0;
    }
  });

  it("makes the connection paused-only, and only that one, even at the same time", async () => {
    const [paused, normal] = await Promise.all([initialize(true), initialize(false)]);
    expect(String(paused.instructions)).toContain(PAUSED_ONLY_INSTRUCTIONS);
    expect(String(normal.instructions)).not.toContain("paused-only");
  });

  it("leaves out the tools that change spend on what already runs", async () => {
    const [paused, normal] = await Promise.all([rpc("tools/list", {}, true), rpc("tools/list", {}, false)]);
    const names = (result: Record<string, unknown>) => (result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names(paused)).not.toContain("ads_update_spend_cap");
    expect(names(normal)).toContain("ads_update_spend_cap");
  });
});
