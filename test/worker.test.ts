import {
  createExecutionContext,
  createScheduledController,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { SECURITY_HEADERS, verifyBearerToken } from "../src/index.ts";
import {
  ensurePackages,
  recordCollectionRun,
  setBackfillState,
  setServiceState,
  storeDailyDownloads,
  storeReleases,
  storeSnapshot,
} from "../src/store.ts";

describe("Worker HTTP routes & scheduled handler", () => {
  const responses = new Map<string, Response>();

  beforeEach(() => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const response = responses.get(url);
      if (!response) throw new Error(`Unexpected fetch: ${url}`);
      responses.delete(url);
      return response;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    responses.clear();
  });

  function reply(url: string, status: number, body: unknown) {
    responses.set(url, Response.json(body, { status }));
  }

  async function seedSampleData() {
    await ensurePackages(env.DB, [
      { name: "modern-web-guidance", label: "Modern Web Guidance", group: "Chrome DevRel", important: true },
    ]);
    await storeReleases(env.DB, "modern-web-guidance", [["1.0.2", "2026-11-23T14:59:04.621Z"]]);
    await storeSnapshot(
      env.DB,
      {
        schemaVersion: 2,
        package: "modern-web-guidance",
        collectedAt: "2026-11-29T04:17:39.103Z",
        lastCheckedAt: "2026-11-29T04:17:39.103Z",
        window: { kind: "rolling-last-week", start: "2026-11-21", end: "2026-11-27", exact: true },
        total: 435182,
        versionTotal: 435182,
        rangeTotal: 435182,
        integrity: { versionsMatchPoint: true, rangeMatchesPoint: true, windowsAlign: true },
        freshness: { status: "fresh", expectedEnd: "2026-11-28", lagDays: 1 },
        healthStatus: "healthy",
        historyStatus: "complete",
        lastDay: { day: "2026-11-27", downloads: 56554 },
        latestVersion: "1.0.2",
        sourceLastModified: {
          versions: "Sun, 29 Nov 2026 04:17:40 GMT",
          pointWeek: "Sun, 29 Nov 2026 04:17:40 GMT",
          rangeWeek: "Sun, 29 Nov 2026 04:17:40 GMT",
          pointDay: "Sun, 29 Nov 2026 04:17:40 GMT",
        },
        versionCount: 2,
      },
      [["1.0.1", 100000], ["1.0.2", 335182]],
    );
    await storeDailyDownloads(env.DB, "daily", "modern-web-guidance", [
      { day: "2026-11-26", downloads: 60000 },
      { day: "2026-11-27", downloads: 56554 },
    ]);
    await storeDailyDownloads(env.DB, "global-daily", null, [
      { day: "2026-11-27", downloads: 40_705_204_894 },
    ]);
    await setServiceState(env.DB, "global-status", {
      collectedAt: "2026-11-29T04:17:39.103Z",
      window: { start: "2026-11-21", end: "2026-11-27" },
      lastDay: { day: "2026-11-27", downloads: 40_705_204_894 },
      lastModified: { range: "Sun, 29 Nov 2026 04:17:39 GMT", point: "Sun, 29 Nov 2026 03:58:03 GMT" },
      windowsAlign: true,
      historyStatus: "complete",
    });
    await recordCollectionRun(env.DB, {
      startedAt: "2026-11-29T04:17:39.103Z",
      finishedAt: "2026-11-29T04:17:46.884Z",
      globalBaseline: "ok",
      packages: [{ name: "modern-web-guidance", status: "created" }],
    });
  }

  it("serves /healthz and /health with security headers and D1 metadata", async () => {
    await seedSampleData();

    for (const path of ["/healthz", "/health"]) {
      const response = await SELF.fetch(`https://example.com${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
        expect(response.headers.get(header)).toBe(value);
      }
      const body = await response.json<{
        ok: boolean;
        packages: number;
        lastRun: { globalBaseline: string };
        globalStatus: { lastDay: { day: string } };
      }>();
      expect(body.ok).toBe(true);
      expect(body.packages).toBe(1);
      expect(body.lastRun.globalBaseline).toBe("ok");
      expect(body.globalStatus.lastDay.day).toBe("2026-11-27");
    }
  });

  it("serves identical schema v3 dashboard JSON on /api/dashboard and /data/dashboard.json", async () => {
    await seedSampleData();

    for (const path of ["/api/dashboard", "/data/dashboard.json"]) {
      const response = await SELF.fetch(`https://example.com${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const data = await response.json<{
        schemaVersion: number;
        collectionSchedule: string;
        globalBaseline: { dailyTotals: Array<{ day: string; downloads: number }>; status: { windowsAlign: boolean } };
        caveats: string[];
        packages: Array<{
          name: string;
          label: string;
          snapshots: Array<{
            total: number;
            downloadsByVersion: Record<string, number>;
            releases: Record<string, string>;
            healthStatus: string;
          }>;
          dailyTotals: Array<{ day: string; downloads: number }>;
        }>;
      }>();
      expect(data.schemaVersion).toBe(3);
      expect(data.collectionSchedule).toBe("Daily at 04:17 UTC");
      expect(data.caveats).toHaveLength(4);
      expect(data.globalBaseline.dailyTotals).toEqual([{ day: "2026-11-27", downloads: 40_705_204_894 }]);
      expect(data.globalBaseline.status.windowsAlign).toBe(true);
      expect(data.packages).toHaveLength(1);
      expect(data.packages[0].name).toBe("modern-web-guidance");
      expect(data.packages[0].snapshots).toHaveLength(1);
      expect(data.packages[0].snapshots[0].downloadsByVersion).toEqual({ "1.0.1": 100000, "1.0.2": 335182 });
      expect(data.packages[0].snapshots[0].releases).toEqual({ "1.0.2": "2026-11-23T14:59:04.621Z" });
      expect(data.packages[0].dailyTotals).toHaveLength(2);
    }
  });

  it("returns 404 for unknown /api/* routes and protects /api/admin/collect", async () => {
    const unknown = await SELF.fetch("https://example.com/api/does-not-exist");
    expect(unknown.status).toBe(404);

    // Without ADMIN_TOKEN configured -> 404
    const disabled = await SELF.fetch("https://example.com/api/admin/collect", { method: "POST" });
    expect(disabled.status).toBe(404);

    // With ADMIN_TOKEN configured -> rejects missing/wrong token with 401
    const ctx = createExecutionContext();
    const unauthorized = await worker.fetch(
      new Request("https://example.com/api/admin/collect", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
      }),
      { ...env, ADMIN_TOKEN: "secret-token-123" },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toBe("Bearer");

    // Constant-time helper check
    expect(await verifyBearerToken("Bearer secret-token-123", "secret-token-123")).toBe(true);
    expect(await verifyBearerToken("Bearer secret-token-124", "secret-token-123")).toBe(false);
    expect(await verifyBearerToken("Basic abc", "secret-token-123")).toBe(false);
    expect(await verifyBearerToken(null, "secret-token-123")).toBe(false);

    // Valid Bearer token triggers collection and returns 200
    await setBackfillState(env.DB, null, {
      through: "2026-11-27",
      lastModified: null,
      updatedAt: "2026-11-29T00:00:00Z",
    });
    reply("https://api.npmjs.org/downloads/range/last-week", 200, {
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 40_000_000_000 }],
    });
    reply("https://api.npmjs.org/downloads/point/last-day", 200, {
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: 40_000_000_000,
    });
    reply("https://api.npmjs.org/downloads/point/last-week/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: 300,
    });
    reply("https://api.npmjs.org/downloads/point/last-day/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: 50,
    });
    reply("https://api.npmjs.org/downloads/range/last-week/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 300 }],
    });
    reply("https://api.npmjs.org/downloads/range/2026-11-27:2026-11-27/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 50 }],
    });
    reply("https://api.npmjs.org/versions/modern-web-guidance/last-week", 200, {
      package: "modern-web-guidance",
      downloads: { "1.0.2": 300 },
    });
    reply("https://registry.npmjs.org/modern-web-guidance/latest", 200, { version: "1.0.2" });
    reply("https://registry.npmjs.org/modern-web-guidance", 200, {
      time: { created: "2026-11-27T00:00:00Z", "1.0.2": "2026-11-23T14:59:04.621Z" },
    });

    const ctx2 = createExecutionContext();
    const okResp = await worker.fetch(
      new Request("https://example.com/api/admin/collect", {
        method: "POST",
        headers: { authorization: "Bearer secret-token-123" },
      }),
      { ...env, ADMIN_TOKEN: "secret-token-123" },
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(okResp.status).toBe(200);
    const collectBody = await okResp.json<{ packages: Array<{ name: string; status: string }> }>();
    expect(collectBody.packages).toEqual([{ name: "modern-web-guidance", status: "created" }]);
  });

  it("serves static frontend assets from docs/", async () => {
    const html = await SELF.fetch("https://example.com/");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(await html.text()).toContain("npm Version Dashboard");

    const js = await SELF.fetch("https://example.com/app.js");
    expect(js.status).toBe(200);
    expect(await js.text()).toContain("/api/dashboard");
  });

  it("executes scheduled handler and persists collected snapshot to D1", async () => {
    await setBackfillState(env.DB, null, {
      through: "2026-11-27",
      lastModified: null,
      updatedAt: "2026-11-29T00:00:00Z",
    });

    reply("https://api.npmjs.org/downloads/range/last-week", 200, {
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 40_000_000_000 }],
    });
    reply("https://api.npmjs.org/downloads/point/last-day", 200, {
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: 40_000_000_000,
    });
    reply("https://api.npmjs.org/downloads/point/last-week/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: 200,
    });
    reply("https://api.npmjs.org/downloads/point/last-day/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: 40,
    });
    reply("https://api.npmjs.org/downloads/range/last-week/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 200 }],
    });
    reply("https://api.npmjs.org/downloads/range/2026-11-27:2026-11-27/modern-web-guidance", 200, {
      package: "modern-web-guidance",
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 40 }],
    });
    reply("https://api.npmjs.org/versions/modern-web-guidance/last-week", 200, {
      package: "modern-web-guidance",
      downloads: { "1.0.2": 200 },
    });

    reply("https://registry.npmjs.org/modern-web-guidance/latest", 200, { version: "1.0.2" });
    reply("https://registry.npmjs.org/modern-web-guidance", 200, {
      time: { created: "2026-11-27T00:00:00Z", "1.0.2": "2026-11-23T14:59:04.621Z" },
    });

    const controller = createScheduledController({
      cron: "17 4 * * *",
      scheduledTime: Date.parse("2026-11-29T04:17:00Z"),
    });
    const ctx = createExecutionContext();
    await worker.scheduled(controller, env, ctx);
    await waitOnExecutionContext(ctx);

    const response = await SELF.fetch("https://example.com/api/dashboard");
    const dashboard = await response.json<{ packages: Array<{ snapshots: Array<{ total: number }> }> }>();
    expect(dashboard.packages[0].snapshots).toHaveLength(1);
    expect(dashboard.packages[0].snapshots[0].total).toBe(200);
  });

  it("throws in scheduled handler when every package fails", async () => {
    await setBackfillState(env.DB, null, {
      through: "2026-11-27",
      lastModified: null,
      updatedAt: "2026-11-29T00:00:00Z",
    });

    reply("https://api.npmjs.org/downloads/range/last-week", 200, {
      start: "2026-11-21",
      end: "2026-11-27",
      downloads: [{ day: "2026-11-27", downloads: 100 }],
    });
    reply("https://api.npmjs.org/downloads/point/last-day", 200, {
      start: "2026-11-27",
      end: "2026-11-27",
      downloads: 100,
    });
    reply("https://api.npmjs.org/downloads/point/last-week/modern-web-guidance", 404, { error: "not found" });
    reply("https://api.npmjs.org/downloads/point/last-day/modern-web-guidance", 404, { error: "not found" });
    reply("https://api.npmjs.org/downloads/range/last-week/modern-web-guidance", 404, { error: "not found" });

    const controller = createScheduledController({ cron: "17 4 * * *" });
    const ctx = createExecutionContext();
    await expect(worker.scheduled(controller, env, ctx)).rejects.toThrow("Every npm package collection failed");
    await waitOnExecutionContext(ctx);
  });
});
