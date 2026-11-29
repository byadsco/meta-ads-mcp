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
  return (JSON.parse(json) as { result: Record<string, unknown> }).result;
}

const initialize = (paused: boolean) =>
  rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, paused);

describe("X-Ads-Write-Mode on the real /mcp route", () => {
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
