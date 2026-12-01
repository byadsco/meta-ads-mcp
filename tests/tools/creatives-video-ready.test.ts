import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/utils/safe-download.js", () => ({
  downloadSafePublicImage: vi.fn(),
}));
vi.mock("../../src/utils/url-guard.js", async (original) => ({
  ...(await original<typeof import("../../src/utils/url-guard.js")>()),
  // The test's hosts do not resolve: the address check itself has its own tests.
  assertSafePublicUrl: vi.fn(async () => undefined),
}));

import { AD_IMAGE_MAX_BYTES, registerCreativeTools, videoWaitSeam, VIDEO_READY_WAIT_MS } from "../../src/tools/creatives.js";
import { downloadSafePublicImage } from "../../src/utils/safe-download.js";
import { withVideoRates, withVideoRateFields } from "../../src/tools/insights.js";
import { createMockMcpServer, setupTestToken, cleanupTestToken, mockFetchResponse } from "../setup.js";

const realSleep = videoWaitSeam.sleep;
const realNow = videoWaitSeam.now;

function tool(name: string) {
  const server = createMockMcpServer();
  registerCreativeTools(server as never);
  return server._registeredTools.find((t) => t.name === name)!.handler;
}

describe("ads_upload_ad_video waits for Meta to process the video", () => {
  let clock = 0;
  beforeEach(() => {
    setupTestToken();
    clock = 0;
    videoWaitSeam.sleep = async (ms: number) => {
      clock += ms;
    };
    videoWaitSeam.now = () => clock;
  });
  afterEach(() => {
    cleanupTestToken();
    videoWaitSeam.sleep = realSleep;
    videoWaitSeam.now = realNow;
    vi.restoreAllMocks();
  });

  function meta(states: unknown[]) {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? mockFetchResponse({ id: "777" }) : mockFetchResponse(states[Math.min(reads++, states.length - 1)])));
  }

  it("says ready with the thumbnail Meta prefers", async () => {
    meta([
      { status: { video_status: "processing", processing_progress: 40 } },
      { status: { video_status: "ready" }, thumbnails: { data: [{ uri: "https://scontent.example/t.jpg", is_preferred: true }] } },
    ]);
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: true })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).toMatch(/Status: ready\nThumbnail: https:\/\/scontent\.example\/t\.jpg/);
  });

  it("stops waiting at its bound and says the video is still processing", async () => {
    meta([{ status: { video_status: "processing", processing_progress: 10 } }]);
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: true })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).toMatch(/still processing after 60 s/);
    expect(clock).toBeLessThanOrEqual(VIDEO_READY_WAIT_MS);
  });

  it("does not wait when asked not to", async () => {
    meta([{ status: { video_status: "processing" } }]);
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: false })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).not.toMatch(/Status:/);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("ads_upload_ad_image takes several images, each up to 30 MB", () => {
  beforeEach(() => setupTestToken());
  afterEach(() => {
    cleanupTestToken();
    vi.restoreAllMocks();
  });

  it("uploads each, says which failed, and downloads with Meta's 30 MB limit", async () => {
    vi.mocked(downloadSafePublicImage).mockImplementation(async (url: string) => {
      if (url.includes("bad")) throw new Error("not an image");
      return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), contentType: "image/png", extension: ".png", finalUrl: new URL(url) };
    });
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => mockFetchResponse({ images: { x: { hash: `h${++n}`, url: `https://u/${n}` } } })));
    const out = (await tool("ads_upload_ad_image")({ account_id: "123", image_urls: ["https://cdn.example.com/a.png", "https://cdn.example.com/bad.png", "https://cdn.example.com/c.png"] })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(out.content[0].text).toMatch(/^2 of 3 images uploaded/);
    expect(out.content[0].text).toMatch(/2\. Not uploaded: not an image/);
    expect(out.isError).toBeUndefined();
    expect(vi.mocked(downloadSafePublicImage).mock.calls[0][1]).toEqual({ maxBytes: AD_IMAGE_MAX_BYTES });
    expect(AD_IMAGE_MAX_BYTES).toBe(30 * 1024 * 1024);
  });

  it("takes image_url or image_urls, one of them", async () => {
    await expect(tool("ads_upload_ad_image")({ account_id: "123" })).rejects.toThrow(/one of them/);
    await expect(tool("ads_upload_ad_image")({ account_id: "123", image_url: "https://a/x.png", image_urls: ["https://a/y.png"] })).rejects.toThrow(/one of them/);
  });
});

describe("hook rate and hold rate", () => {
  it("are 3-second plays over impressions and ThruPlays over 3-second plays, in %", () => {
    const row = withVideoRates({
      impressions: "10000",
      actions: [{ action_type: "link_click", value: "50" }, { action_type: "video_view", value: "2500" }],
      video_thruplay_watched_actions: [{ action_type: "video_view", value: "500" }],
    });
    expect(row.hook_rate).toBe(25);
    expect(row.hold_rate).toBe(20);
  });

  it("are null without a base, never NaN", () => {
    expect(withVideoRates({ impressions: "0", actions: [{ action_type: "video_view", value: "3" }] })).toMatchObject({ hook_rate: null, hold_rate: null });
    expect(withVideoRates({ impressions: "100" })).toMatchObject({ hook_rate: null, hold_rate: null });
  });

  it("asks Meta for what they need, once", () => {
    expect(withVideoRateFields("spend,impressions")).toBe("spend,impressions,actions,video_thruplay_watched_actions");
  });
});
