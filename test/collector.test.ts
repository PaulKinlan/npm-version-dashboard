import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { assessSnapshot, collectAll } from "../src/collector.ts";
import {
  acquireCollectionLock,
  getBackfillState,
  getLastCollectionRun,
  getServiceState,
  listDailyDownloads,
  listManifests,
  loadVersions,
  releaseCollectionLock,
  setBackfillState,
  type GlobalStatus,
} from "../src/store.ts";

function jsonResp(body: unknown, status = 200, lastModified = "Sun, 29 Nov 2026 04:17:40 GMT"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "last-modified": lastModified,
    },
  });
}

describe("assessSnapshot", () => {
  const healthy = {
    pointStart: "2026-07-13",
    pointEnd: "2026-07-19",
    pointTotal: 100,
    rangeStart: "2026-07-13",
    rangeEnd: "2026-07-19",
    rangeTotal: 100,
    versionTotal: 100,
    dayEnd: "2026-07-19",
    collectedAt: "2026-07-20T12:00:00Z",
  };

  it("recognizes aligned and reconciled data", () => {
    expect(assessSnapshot(healthy)).toEqual({
      integrity: { versionsMatchPoint: true, rangeMatchesPoint: true, windowsAlign: true },
      freshness: { status: "fresh", expectedEnd: "2026-07-19", lagDays: 0 },
      healthStatus: "healthy",
    });
  });

  it("prioritizes mismatches over freshness", () => {
    const result = assessSnapshot({
      ...healthy,
      pointEnd: "2026-07-16",
      rangeEnd: "2026-07-16",
      dayEnd: "2026-07-16",
      versionTotal: 99,
    });
    expect(result.freshness.status).toBe("delayed");
    expect(result.integrity.versionsMatchPoint).toBe(false);
    expect(result.healthStatus).toBe("mismatch");
  });

  it("distinguishes delayed but internally consistent data", () => {
    const result = assessSnapshot({
      ...healthy,
      pointEnd: "2026-07-16",
      rangeEnd: "2026-07-16",
      dayEnd: "2026-07-16",
    });
    expect(result.healthStatus).toBe("delayed");
    expect(result.freshness.lagDays).toBe(3);
  });
});

describe("collectAll", () => {
  it("ingests global baseline + package snapshots and is idempotent on repeat runs", async () => {
    // Seed global backfill cursor close to target end so test stays small
    await setBackfillState(env.DB, null, {
      through: "2026-11-26",
      lastModified: null,
      updatedAt: "2026-11-28T04:17:00Z",
    });

    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url === "https://api.npmjs.org/downloads/range/last-week") {
        return jsonResp({
          start: "2026-11-21",
          end: "2026-11-27",
          downloads: [
            { day: "2026-11-26", downloads: 39_000_000_000 },
            { day: "2026-11-27", downloads: 40_705_204_894 },
          ],
        });
      }
      if (url === "https://api.npmjs.org/downloads/point/last-day") {
        return jsonResp({ start: "2026-11-27", end: "2026-11-27", downloads: 40_705_204_894 });
      }
      if (url === "https://api.npmjs.org/downloads/range/2026-11-27:2026-11-27") {
        return jsonResp({
          start: "2026-11-27",
          end: "2026-11-27",
          downloads: [{ day: "2026-11-27", downloads: 40_705_204_894 }],
        });
      }
      if (url === "https://api.npmjs.org/downloads/point/last-week/modern-web-guidance") {
        return jsonResp({ package: "modern-web-guidance", start: "2026-11-21", end: "2026-11-27", downloads: 150 });
      }
      if (url === "https://api.npmjs.org/downloads/point/last-day/modern-web-guidance") {
        return jsonResp({ package: "modern-web-guidance", start: "2026-11-27", end: "2026-11-27", downloads: 25 });
      }
      if (url === "https://api.npmjs.org/downloads/range/last-week/modern-web-guidance") {
        return jsonResp({
          package: "modern-web-guidance",
          start: "2026-11-21",
          end: "2026-11-27",
          downloads: [
            { day: "2026-11-26", downloads: 125 },
            { day: "2026-11-27", downloads: 25 },
          ],
        });
      }
      if (url === "https://api.npmjs.org/versions/modern-web-guidance/last-week") {
        return jsonResp({ package: "modern-web-guidance", downloads: { "1.0.2": 100, "1.0.1": 50 } });
      }
      if (url === "https://registry.npmjs.org/modern-web-guidance/latest") {
        return jsonResp({ version: "1.0.2" });
      }
      if (url === "https://registry.npmjs.org/modern-web-guidance") {
        return jsonResp({
          time: {
            created: "2026-11-25T00:00:00Z",
            modified: "2026-11-27T00:00:00Z",
            "1.0.1": "2026-11-25T00:00:00Z",
            "1.0.2": "2026-11-26T00:00:00Z",
          },
        });
      }
      if (url === "https://api.npmjs.org/downloads/range/2026-11-25:2026-11-27/modern-web-guidance") {
        return jsonResp({
          package: "modern-web-guidance",
          start: "2026-11-25",
          end: "2026-11-27",
          downloads: [
            { day: "2026-11-25", downloads: 10 },
            { day: "2026-11-26", downloads: 125 },
            { day: "2026-11-27", downloads: 25 },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const configuredPackages = [
      { name: "modern-web-guidance", label: "Modern Web Guidance", group: "Chrome DevRel", important: true },
    ];

    const first = await collectAll(env.DB, {
      fetchImpl: mockFetch,
      now: () => new Date("2026-11-29T04:17:39.103Z"),
      configuredPackages,
      retryBaseDelayMs: 0,
    });
    expect(first.globalBaseline).toBe("ok");
    expect(first.packages).toEqual([{ name: "modern-web-guidance", status: "created" }]);

    // Verify snapshot & versions stored
    const manifests = await listManifests(env.DB, "modern-web-guidance");
    expect(manifests).toHaveLength(1);
    expect(manifests[0].healthStatus).toBe("healthy");
    expect(manifests[0].window).toEqual({
      kind: "rolling-last-week",
      start: "2026-11-21",
      end: "2026-11-27",
      exact: true,
    });
    expect(await loadVersions(env.DB, manifests[0])).toEqual({ "1.0.1": 50, "1.0.2": 100 });
    expect(await listDailyDownloads(env.DB, "daily", "modern-web-guidance")).toHaveLength(3);
    expect((await getBackfillState(env.DB, "modern-web-guidance"))?.through).toBe("2026-11-27");

    const globalStatus = await getServiceState<GlobalStatus>(env.DB, "global-status");
    expect(globalStatus?.lastDay).toEqual({ day: "2026-11-27", downloads: 40_705_204_894 });
    expect((await getLastCollectionRun(env.DB))?.packages[0].status).toBe("created");

    // Second run on the same npm window is idempotent ("existing") and skips redundant packument & backfill calls
    requestedUrls.length = 0;
    const second = await collectAll(env.DB, {
      fetchImpl: mockFetch,
      now: () => new Date("2026-11-29T08:00:00.000Z"),
      configuredPackages,
      retryBaseDelayMs: 0,
    });
    expect(second.packages).toEqual([{ name: "modern-web-guidance", status: "existing" }]);
    expect(requestedUrls).not.toContain("https://registry.npmjs.org/modern-web-guidance");
    expect(requestedUrls).not.toContain("https://api.npmjs.org/downloads/range/2026-11-25:2026-11-27/modern-web-guidance");

    const manifestsAfter = await listManifests(env.DB, "modern-web-guidance");
    expect(manifestsAfter).toHaveLength(1);
    expect(manifestsAfter[0].collectedAt).toBe("2026-11-29T04:17:39.103Z");
    expect(manifestsAfter[0].lastCheckedAt).toBe("2026-11-29T08:00:00.000Z");
  });

  it("isolates package failures and supports bulk fallback + scoped packages", async () => {
    await setBackfillState(env.DB, null, {
      through: "2026-11-27",
      lastModified: null,
      updatedAt: "2026-11-29T00:00:00Z",
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.npmjs.org/downloads/range/last-week") {
        return jsonResp({ start: "2026-11-21", end: "2026-11-27", downloads: [{ day: "2026-11-27", downloads: 1000 }] });
      }
      if (url === "https://api.npmjs.org/downloads/point/last-day") {
        return jsonResp({ start: "2026-11-27", end: "2026-11-27", downloads: 1000 });
      }
      // Simulate bulk failure so collector falls back to individual requests
      if (url.includes("alpha,beta")) {
        return new Response("Service Unavailable", { status: 503 });
      }
      // beta fails individually; alpha and @scope/gamma succeed
      if (url.includes("/beta")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/alpha") || url.endsWith("/%40scope%2Fgamma")) {
        const pkg = url.endsWith("/alpha") ? "alpha" : "@scope/gamma";
        if (url.includes("/downloads/point/last-week/")) {
          return jsonResp({ package: pkg, start: "2026-11-21", end: "2026-11-27", downloads: 50 });
        }
        if (url.includes("/downloads/point/last-day/")) {
          return jsonResp({ package: pkg, start: "2026-11-27", end: "2026-11-27", downloads: 10 });
        }
        if (url.includes("/downloads/range/last-week/")) {
          return jsonResp({ package: pkg, start: "2026-11-21", end: "2026-11-27", downloads: [{ day: "2026-11-27", downloads: 50 }] });
        }
        if (url.includes("/downloads/range/")) {
          return jsonResp({ package: pkg, start: "2026-11-27", end: "2026-11-27", downloads: [{ day: "2026-11-27", downloads: 10 }] });
        }
        if (url.startsWith("https://registry.npmjs.org/")) {
          return jsonResp({ time: { created: "2026-11-27T00:00:00Z", "1.0.0": "2026-11-27T00:00:00Z" } });
        }
      }
      if (url.includes("/versions/")) {
        return jsonResp({ package: "ok", downloads: { "1.0.0": 50 } });
      }
      if (url.endsWith("/latest")) {
        return jsonResp({ version: "1.0.0" });
      }
      return new Response("Unexpected URL: " + url, { status: 404 });
    };

    const result = await collectAll(env.DB, {
      fetchImpl: mockFetch,
      now: () => new Date("2026-11-29T04:17:00.000Z"),
      configuredPackages: [
        { name: "@scope/gamma" },
        { name: "alpha" },
        { name: "beta" },
      ],
      retryBaseDelayMs: 0,
    });

    expect(result.packages).toEqual([
      { name: "@scope/gamma", status: "created" },
      { name: "alpha", status: "created" },
      expect.objectContaining({ name: "beta", status: "failed" }),
    ]);

    const failures = await env.DB
      .prepare("SELECT scope, kind FROM collection_failures WHERE scope = 'beta'")
      .all<{ scope: string; kind: string }>();
    expect(failures.results).toEqual([{ scope: "beta", kind: "package" }]);
  });

  it("rejects overlapping collections when lock is held", async () => {
    const nowIso = "2026-11-29T04:17:00.000Z";
    await acquireCollectionLock(env.DB, "active-run", nowIso);
    try {
      await expect(
        collectAll(env.DB, {
          now: () => new Date("2026-11-29T04:18:00.000Z"),
          configuredPackages: [{ name: "modern-web-guidance" }],
        }),
      ).rejects.toThrow("A collection is already running");
    } finally {
      await releaseCollectionLock(env.DB, "active-run");
    }
  });
});
