import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDashboard,
  encodePackageName,
  fetchJson,
  normalizeVersionDownloads,
  readConfig,
  releaseMetadata,
  writeDashboard,
} from "../scripts/lib.mjs";

test("encodes scoped package names as one URL segment", () => {
  assert.equal(encodePackageName("@scope/package"), "%40scope%2Fpackage");
});

test("normalizes and totals version downloads", () => {
  assert.deepEqual(normalizeVersionDownloads({ downloads: { "2.0.0": 7, "1.0.0": 3, bad: -1 } }), {
    downloadsByVersion: { "1.0.0": 3, "2.0.0": 7 },
    total: 10,
  });
});

test("keeps release dates only for observed versions", () => {
  assert.deepEqual(
    releaseMetadata({
      "dist-tags": { latest: "2.0.0" },
      time: { "1.0.0": "2025-01-01", "2.0.0": "2025-02-01", "3.0.0": "2025-03-01" },
    }, ["1.0.0", "2.0.0"]),
    {
      latestVersion: "2.0.0",
      releases: { "1.0.0": "2025-01-01", "2.0.0": "2025-02-01" },
    },
  );
});

test("aggregates successful and failed package snapshots without dropping either", () => {
  const dashboard = buildDashboard(
    [{ name: "one", label: "One" }, { name: "two", label: "Two" }],
    [{
      collectedAt: "2026-01-01T00:00:00Z",
      window: { kind: "rolling-last-week" },
      packages: [
        {
          name: "one",
          status: "ok",
          total: 8,
          downloadsByVersion: { "1.0.0": 8 },
          latestVersion: "1.0.0",
          releases: {},
        },
        { name: "two", status: "failed", error: "503" },
      ],
    }],
  );
  assert.equal(dashboard.packages[0].snapshots[0].total, 8);
  assert.equal(dashboard.packages[1].snapshots[0].status, "failed");
  assert.equal(dashboard.packages[1].snapshots[0].error, "503");
});

test("buildDashboard sorts snapshots chronologically without mutating input", () => {
  const input = [
    { collectedAt: "2026-02-01T00:00:00Z", window: {}, packages: [{ name: "a", status: "ok", total: 2 }] },
    { collectedAt: "2026-01-01T00:00:00Z", window: {}, packages: [{ name: "a", status: "ok", total: 1 }] },
  ];
  const dashboard = buildDashboard([{ name: "a" }], input);
  assert.equal(input[0].collectedAt, "2026-02-01T00:00:00Z");
  assert.equal(dashboard.generatedAt, "2026-02-01T00:00:00Z");
  assert.deepEqual(
    dashboard.packages[0].snapshots.map((item) => item.total),
    [1, 2],
  );
});

test("fetchJson retries transient failures and resolves JSON", async () => {
  let calls = 0;
  const result = await fetchJson("https://example.invalid/data.json", {
    attempts: 2,
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response("err", { status: 503, statusText: "Busy" }));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { ok: true });
});

test("readConfig validates duplicate package entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "npm-dash-"));
  try {
    await mkdir(join(dir, "config"), { recursive: true });
    await writeFile(
      join(dir, "config/packages.json"),
      JSON.stringify({ packages: [{ name: "dup" }, { name: "dup" }] }),
    );
    await assert.rejects(() => readConfig(dir), /duplicate package/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeDashboard builds data and docs copies from snapshots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "npm-dash-"));
  try {
    await mkdir(join(dir, "config"), { recursive: true });
    await mkdir(join(dir, "data/snapshots"), { recursive: true });
    await writeFile(join(dir, "config/packages.json"), JSON.stringify({ packages: [{ name: "pkg" }] }));
    await writeFile(
      join(dir, "data/snapshots/2026-01-01.json"),
      JSON.stringify({
        collectedAt: "2026-01-01T00:00:00Z",
        window: { kind: "rolling-last-week" },
        packages: [{ name: "pkg", status: "ok", total: 42, downloadsByVersion: { "1.0.0": 42 } }],
      }),
    );
    const dashboard = await writeDashboard(dir);
    assert.equal(dashboard.packages[0].snapshots[0].total, 42);
    const dataCopy = await readFile(join(dir, "data/dashboard.json"), "utf8");
    const docsCopy = await readFile(join(dir, "docs/data/dashboard.json"), "utf8");
    assert.equal(dataCopy, docsCopy);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
