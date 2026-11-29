import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  acquireCollectionLock,
  ensurePackages,
  getPackageReleases,
  getRegistryMetadata,
  listDailyDownloads,
  listManifests,
  listPackages,
  loadVersions,
  loadVersionsForRange,
  releaseCollectionLock,
  sha256,
  storeDailyDownloads,
  storeReleases,
  storeSnapshot,
  updateRegistryMetadata,
  updateSnapshotAssessment,
} from "../src/store.ts";

describe("D1 store", () => {
  it("upserts packages without clobbering registry metadata", async () => {
    await ensurePackages(env.DB, [
      { name: "modern-web-guidance", label: "Modern Web Guidance", group: "Chrome DevRel", important: true },
    ]);
    await updateRegistryMetadata(env.DB, "modern-web-guidance", {
      latestVersion: "1.0.2",
      createdAt: "2026-04-30T00:00:00Z",
      modifiedAt: "2026-11-23T14:59:04.621Z",
    });

    await ensurePackages(env.DB, [
      { name: "modern-web-guidance", label: "Updated Label", group: "Chrome DevRel", important: true },
    ]);

    const packages = await listPackages(env.DB);
    expect(packages).toEqual([
      { name: "modern-web-guidance", label: "Updated Label", group: "Chrome DevRel", important: true },
    ]);
    expect(await getRegistryMetadata(env.DB, "modern-web-guidance")).toEqual({
      latestVersion: "1.0.2",
      createdAt: "2026-04-30T00:00:00Z",
      modifiedAt: "2026-11-23T14:59:04.621Z",
    });
  });

  it("stores immutable snapshots with >100 versions and validates SHA-256 checksums", async () => {
    await ensurePackages(env.DB, [{ name: "example" }]);
    // 140 versions exceeds D1's 100-parameter single-statement limit and verifies chunked inserts
    const entries: Array<[string, number]> = Array.from(
      { length: 140 },
      (_, index) => [`1.0.${index}`, index + 1],
    );
    const total = entries.reduce((sum, [, count]) => sum + count, 0);

    const base = {
      schemaVersion: 2 as const,
      package: "example",
      collectedAt: "2026-07-20T04:17:00.000Z",
      window: {
        kind: "rolling-last-week" as const,
        start: "2026-07-13",
        end: "2026-07-19",
        exact: true as const,
      },
      total,
      versionTotal: total,
      rangeTotal: total,
      integrity: { versionsMatchPoint: true, rangeMatchesPoint: true, windowsAlign: true },
      freshness: { status: "fresh" as const, expectedEnd: "2026-07-19", lagDays: 0 },
      healthStatus: "healthy" as const,
      historyStatus: "complete" as const,
      lastDay: { day: "2026-07-19", downloads: 200 },
      latestVersion: "1.0.139",
      sourceLastModified: { versions: null, pointWeek: null, rangeWeek: null, pointDay: null },
      versionCount: entries.length,
    };

    expect(await storeSnapshot(env.DB, base, entries)).toBe("created");
    // Re-storing same (package, window.end) with different counts must be ignored (immutable)
    expect(await storeSnapshot(env.DB, { ...base, total: 999 }, [["9.9.9", 999]])).toBe("existing");

    const manifests = await listManifests(env.DB, "example");
    expect(manifests).toHaveLength(1);
    expect(manifests[0].total).toBe(total);
    expect(manifests[0].checksum).toBe(await sha256(entries));

    const loaded = await loadVersions(env.DB, manifests[0]);
    expect(Object.keys(loaded)).toHaveLength(140);
    expect(loaded["1.0.0"]).toBe(1);
    expect(loaded["1.0.139"]).toBe(140);

    // Assessment update preserves collectedAt while updating lastCheckedAt and healthStatus
    await updateSnapshotAssessment(env.DB, "example", "2026-07-19", {
      collectedAt: "2026-07-21T04:17:00.000Z",
      rangeTotal: total,
      integrity: { versionsMatchPoint: true, rangeMatchesPoint: true, windowsAlign: true },
      freshness: { status: "fresh", expectedEnd: "2026-07-20", lagDays: 1 },
      healthStatus: "healthy",
      historyStatus: "complete",
      sourceLastModified: {
        versions: "Tue, 21 Jul 2026 04:17:00 GMT",
        pointWeek: null,
        rangeWeek: null,
        pointDay: null,
      },
    });
    const updated = await listManifests(env.DB, "example");
    expect(updated[0].collectedAt).toBe("2026-07-20T04:17:00.000Z");
    expect(updated[0].lastCheckedAt).toBe("2026-07-21T04:17:00.000Z");
    expect(updated[0].freshness?.lagDays).toBe(1);

    // Corrupted version row fails checksum validation
    await env.DB
      .prepare("UPDATE snapshot_versions SET downloads = 999999 WHERE package_name = ?1 AND version = ?2")
      .bind("example", "1.0.0")
      .run();
    await expect(loadVersions(env.DB, updated[0])).rejects.toThrow("Snapshot checksum mismatch");
  });

  it("supports time-series queries across dates and versions", async () => {
    await ensurePackages(env.DB, [{ name: "series-pkg" }]);
    const mkManifest = (end: string, start: string, total: number) => ({
      schemaVersion: 2 as const,
      package: "series-pkg",
      collectedAt: `${end}T05:00:00.000Z`,
      window: { kind: "rolling-last-week" as const, start, end, exact: true as const },
      total,
      versionTotal: total,
      rangeTotal: total,
      integrity: { versionsMatchPoint: true, rangeMatchesPoint: true, windowsAlign: true },
      freshness: { status: "fresh" as const, expectedEnd: end, lagDays: 0 },
      healthStatus: "healthy" as const,
      historyStatus: "complete" as const,
      lastDay: { day: end, downloads: 10 },
      latestVersion: "2.0.0",
      sourceLastModified: { versions: null, pointWeek: null, rangeWeek: null, pointDay: null },
      versionCount: 2,
    });

    await storeSnapshot(env.DB, mkManifest("2026-08-01", "2026-07-26", 100), [["1.0.0", 80], ["2.0.0", 20]]);
    await storeSnapshot(env.DB, mkManifest("2026-08-02", "2026-07-27", 120), [["1.0.0", 60], ["2.0.0", 60]]);

    const rangeMap = await loadVersionsForRange(env.DB, "series-pkg", "2026-08-01", "2026-08-02");
    expect(rangeMap.get("2026-08-01")).toEqual({ "1.0.0": 80, "2.0.0": 20 });
    expect(rangeMap.get("2026-08-02")).toEqual({ "1.0.0": 60, "2.0.0": 60 });

    const { results } = await env.DB
      .prepare(
        "SELECT window_end, downloads FROM snapshot_versions WHERE package_name = ?1 AND version = ?2 ORDER BY window_end ASC",
      )
      .bind("series-pkg", "2.0.0")
      .all<{ window_end: string; downloads: number }>();
    expect(results).toEqual([
      { window_end: "2026-08-01", downloads: 20 },
      { window_end: "2026-08-02", downloads: 60 },
    ]);
  });

  it("stores daily and global daily downloads idempotently in chronological order", async () => {
    await ensurePackages(env.DB, [{ name: "example" }]);
    const points = [
      { day: "2026-07-18", downloads: 4 },
      { day: "2026-07-19", downloads: 7 },
    ];
    await storeDailyDownloads(env.DB, "daily", "example", points);
    await storeDailyDownloads(env.DB, "daily", "example", [
      { day: "2026-07-18", downloads: 4 },
      { day: "2026-07-19", downloads: 9 },
    ]);
    expect(await listDailyDownloads(env.DB, "daily", "example")).toEqual([
      { day: "2026-07-18", downloads: 4 },
      { day: "2026-07-19", downloads: 9 },
    ]);

    await storeDailyDownloads(env.DB, "global-daily", null, [
      { day: "2026-07-19", downloads: 5000 },
      { day: "2026-07-18", downloads: 4500 },
    ]);
    expect(await listDailyDownloads(env.DB, "global-daily", null)).toEqual([
      { day: "2026-07-18", downloads: 4500 },
      { day: "2026-07-19", downloads: 5000 },
    ]);
  });

  it("stores and retrieves package releases", async () => {
    await ensurePackages(env.DB, [{ name: "rel-pkg" }]);
    await storeReleases(env.DB, "rel-pkg", [
      ["1.0.0", "2026-01-01T00:00:00Z"],
      ["1.0.1", "2026-02-01T00:00:00Z"],
    ]);
    expect(await getPackageReleases(env.DB, "rel-pkg")).toEqual({
      "1.0.0": "2026-01-01T00:00:00Z",
      "1.0.1": "2026-02-01T00:00:00Z",
    });
  });

  it("enforces atomic collection locking with TTL expiry", async () => {
    const t0 = "2026-11-29T04:17:00.000Z";
    const t1 = "2026-11-29T04:18:00.000Z";
    const tExpired = "2026-11-29T04:40:00.000Z";

    expect(await acquireCollectionLock(env.DB, "tok-1", t0)).toBe(true);
    expect(await acquireCollectionLock(env.DB, "tok-2", t1)).toBe(false);
    // Expired lock can be acquired cleanly
    expect(await acquireCollectionLock(env.DB, "tok-3", tExpired)).toBe(true);
    // Releasing with old token does NOT clear tok-3's lock
    await releaseCollectionLock(env.DB, "tok-1");
    expect(await acquireCollectionLock(env.DB, "tok-4", "2026-11-29T04:41:00.000Z")).toBe(false);
    // Releasing with current token frees lock
    await releaseCollectionLock(env.DB, "tok-3");
    expect(await acquireCollectionLock(env.DB, "tok-4", "2026-11-29T04:41:00.000Z")).toBe(true);
    await releaseCollectionLock(env.DB, "tok-4");
  });
});
