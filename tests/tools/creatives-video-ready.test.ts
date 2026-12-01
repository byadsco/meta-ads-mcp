import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/utils/safe-download.js", () => ({
  downloadSafePublicImage: vi.fn(),
}));
vi.mock("../../src/utils/url-guard.js", async (original) => ({
  ...(await original<typeof import("../../src/utils/url-guard.js")>()),
  // The test's hosts do not resolve: the address check itself has its own tests.
  assertSafePublicUrl: vi.fn(async () => undefined),
}));

import { AD_IMAGE_MAX_BYTES, CALL_BUDGET_MS, clockSeam, registerCreativeTools, VIDEO_READ_TIMEOUT_MS } from "../../src/tools/creatives.js";
import { downloadSafePublicImage } from "../../src/utils/safe-download.js";
import { assertSafePublicUrl, UnsafeUrlError } from "../../src/utils/url-guard.js";
import { metaApiClient } from "../../src/meta/client.js";
import { withVideoRates, withVideoRateFields } from "../../src/tools/insights.js";
import { createMockMcpServer, setupTestToken, cleanupTestToken, mockFetchResponse } from "../setup.js";

const realSleep = clockSeam.sleep;
const realNow = clockSeam.now;
let clock = 0;
function fakeClock() {
  clock = 0;
  clockSeam.sleep = async (ms: number) => {
    clock += ms;
  };
  clockSeam.now = () => clock;
}
function realClock() {
  clockSeam.sleep = realSleep;
  clockSeam.now = realNow;
}

function tool(name: string) {
  const server = createMockMcpServer();
  registerCreativeTools(server as never);
  return server._registeredTools.find((t) => t.name === name)!.handler;
}

describe("ads_upload_ad_video waits for Meta to process the video", () => {
  beforeEach(() => {
    setupTestToken();
    fakeClock();
  });
  afterEach(() => {
    cleanupTestToken();
    realClock();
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

  it("stops waiting at its bound and says the video is not ready yet", async () => {
    meta([{ status: { video_status: "processing", processing_progress: 10 } }]);
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: true })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).toMatch(/Status: processing \(10%\): not ready yet/);
    expect(clock).toBeLessThanOrEqual(CALL_BUDGET_MS);
  });

  it("counts the upload against the call's budget, and bounds every read by what is left", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      clock += 25_000; // the upload itself
      return mockFetchResponse({ id: "777" });
    }));
    const timeouts: number[] = [];
    // Each read takes all the time it is given.
    vi.spyOn(metaApiClient, "get").mockImplementation(async (_path, _params, scope) => {
      timeouts.push(scope?.timeoutMs ?? Infinity);
      clock += scope?.timeoutMs ?? 30_000;
      return { status: { video_status: "processing" } } as never;
    });
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: true })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).toMatch(/ID: 777/);
    expect(clock).toBeLessThanOrEqual(CALL_BUDGET_MS);
    expect(timeouts.length).toBeGreaterThan(0);
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(VIDEO_READ_TIMEOUT_MS);
  });

  it("does not wait for a cancelled call", async () => {
    meta([{ status: { video_status: "processing" } }]);
    const controller = new AbortController();
    controller.abort();
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: true }, { signal: controller.signal })) as {
      content: Array<{ text: string }>;
    };
    expect(out.content[0].text).toMatch(/ID: 777/);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("does not wait when asked not to", async () => {
    meta([{ status: { video_status: "processing" } }]);
    const out = (await tool("ads_upload_ad_video")({ account_id: "act_1", file_url: "https://cdn.example.com/v.mp4", wait_ready: false })) as { content: Array<{ text: string }> };
    expect(out.content[0].text).not.toMatch(/Status:/);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("ads_upload_ad_image takes several images, each up to 30 MB", () => {
  beforeEach(() => {
    setupTestToken();
    fakeClock();
  });
  afterEach(() => {
    cleanupTestToken();
    realClock();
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
    expect(vi.mocked(downloadSafePublicImage).mock.calls[0][1]).toMatchObject({ maxBytes: AD_IMAGE_MAX_BYTES });
    expect(AD_IMAGE_MAX_BYTES).toBe(30 * 1024 * 1024);
  });

  it("fits the whole batch in the call's budget: what would not fit is not started", async () => {
    vi.mocked(downloadSafePublicImage).mockImplementation(async (url: string, options) => {
      clock += Math.min(15_000, options?.deadlineMs ?? Infinity);
      return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), contentType: "image/png", extension: ".png", finalUrl: new URL(url) };
    });
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      clock += 5_000;
      return mockFetchResponse({ images: { x: { hash: `h${++n}`, url: `https://u/${n}` } } });
    }));
    const urls = Array.from({ length: 10 }, (_, i) => `https://cdn.example.com/${i}.png`);
    const out = (await tool("ads_upload_ad_image")({ account_id: "123", image_urls: urls })) as { content: Array<{ text: string }> };
    expect(clock).toBeLessThanOrEqual(CALL_BUDGET_MS);
    expect(out.content[0].text).toMatch(/10\. Not started: the call ran out of time/);
    expect(out.content[0].text).toMatch(/^4 of 10 images uploaded/);
  });

  it("starts nothing in a cancelled call", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn());
    const out = (await tool("ads_upload_ad_image")({ account_id: "123", image_urls: ["https://cdn.example.com/a.png"] }, { signal: controller.signal })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(out.content[0].text).toMatch(/1\. Not started: the call was cancelled/);
    expect(out.isError).toBe(true);
    expect(vi.mocked(downloadSafePublicImage)).not.toHaveBeenCalled();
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

describe("ads_create_ad_creative takes the video's own thumbnail", () => {
  beforeEach(() => setupTestToken());
  afterEach(() => {
    cleanupTestToken();
    vi.mocked(assertSafePublicUrl).mockReset();
    vi.restoreAllMocks();
  });

  const args = { account_id: "act_123", name: "Video", page_id: "6001", video_id: "800123", link_url: "https://example.com", message: "Texto", headline: "Headline", call_to_action_type: "APPLY_NOW" };

  function meta(thumbnail: string) {
    const thumbs = { status: { video_status: "ready" }, thumbnails: { data: [{ uri: "https://scontent.example/a.jpg" }, { uri: thumbnail, is_preferred: true }] } };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? mockFetchResponse({ id: "9001" }) : String(url).includes("/800123?") ? mockFetchResponse(thumbs) : mockFetchResponse({ id: "9001", object_story_spec: {} })));
  }
  const posts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

  it("uses the one Meta prefers, checked as a public address", async () => {
    meta("https://scontent.example/pref.jpg");
    const out = (await tool("ads_create_ad_creative")(args)) as { content: Array<{ text: string }> };
    expect(decodeURIComponent(String((posts()[0][1] as RequestInit).body))).toContain("https://scontent.example/pref.jpg");
    expect(vi.mocked(assertSafePublicUrl)).toHaveBeenCalledWith("https://scontent.example/pref.jpg");
    expect(out.content.map((c) => c.text).join("\n")).toMatch(/video's own/);
  });

  it("creates nothing when that thumbnail is not a public address", async () => {
    meta("https://127.0.0.1/thumb.jpg");
    vi.mocked(assertSafePublicUrl).mockImplementation(async (url) => {
      if (String(url).includes("127.0.0.1")) throw new UnsafeUrlError("private address");
    });
    await expect(tool("ads_create_ad_creative")(args)).rejects.toThrow(/not a public address/);
    expect(posts()).toHaveLength(0);
  });
});
