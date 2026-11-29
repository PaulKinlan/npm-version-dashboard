import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

function sqlStr(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sqlNum(value) {
  if (value === null || value === undefined) return "NULL";
  if (!Number.isFinite(value)) return "NULL";
  return String(value);
}

function sqlBool(value) {
  if (value === null || value === undefined) return "NULL";
  return value ? "1" : "0";
}

function sortVersionEntries(entries) {
  return [...entries].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
}

function sha256(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

const args = process.argv.slice(2);
const dashboardPath = args[0];
const healthzPath = args[1];
const outputPath = args[2];
const repoRoot = args[3] ?? new URL("../", import.meta.url).pathname;

if (!dashboardPath || !outputPath) {
  console.error("Usage: node scripts/generate-d1-seed.mjs <deno-dashboard.json> [deno-healthz.json|-] <output.sql> [repoRoot]");
  process.exit(1);
}

const dashboard = JSON.parse(await readFile(dashboardPath, "utf8"));
const healthz = healthzPath && healthzPath !== "-"
  ? JSON.parse(await readFile(healthzPath, "utf8"))
  : null;

// Also read any local snapshots in data/snapshots/ so zero local release timestamps or snapshots are missed
const localSnapshotsDir = join(repoRoot, "data/snapshots");
let localFiles = [];
try {
  localFiles = (await readdir(localSnapshotsDir))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
} catch {
  // Ignore if missing
}
const localSnapshots = await Promise.all(
  localFiles.map(async (f) => JSON.parse(await readFile(join(localSnapshotsDir, f), "utf8"))),
);

const lines = [];
const nowIso = dashboard.generatedAt ?? new Date().toISOString();

const stats = {
  packages: 0,
  snapshots: 0,
  snapshotVersions: 0,
  packageDailyTotals: 0,
  globalDailyTotals: 0,
  releases: 0,
  snapshotMinEnd: null,
  snapshotMaxEnd: null,
  dailyMin: null,
  dailyMax: null,
  globalDailyMin: null,
  globalDailyMax: null,
};

// Collect extra release timestamps from local snapshots
const localReleasesByPackage = new Map();
for (const snap of localSnapshots) {
  for (const pkg of snap.packages ?? []) {
    if (!pkg.releases) continue;
    let map = localReleasesByPackage.get(pkg.name);
    if (!map) {
      map = new Map();
      localReleasesByPackage.set(pkg.name, map);
    }
    for (const [ver, ts] of Object.entries(pkg.releases)) {
      if (ts) map.set(ver, ts);
    }
  }
}

for (const pkg of dashboard.packages ?? []) {
  stats.packages += 1;
  const snaps = pkg.snapshots ?? [];
  const daily = pkg.dailyTotals ?? [];
  const latestSnap = snaps.at(-1);

  lines.push(
    `INSERT INTO packages (name, label, group_name, important, latest_version, updated_at) VALUES (${
      sqlStr(pkg.name)
    }, ${sqlStr(pkg.label ?? null)}, ${sqlStr(pkg.group ?? null)}, ${sqlBool(Boolean(pkg.important))}, ${
      sqlStr(latestSnap?.latestVersion ?? null)
    }, ${sqlStr(nowIso)}) ON CONFLICT(name) DO UPDATE SET label = excluded.label, group_name = excluded.group_name, important = excluded.important, latest_version = COALESCE(excluded.latest_version, packages.latest_version), updated_at = excluded.updated_at;`,
  );

  // Merge releases from live snapshots + local snapshots
  const releasesMap = new Map(localReleasesByPackage.get(pkg.name) ?? []);
  for (const snap of snaps) {
    for (const [ver, ts] of Object.entries(snap.releases ?? {})) {
      if (ts) releasesMap.set(ver, ts);
    }
  }
  const releaseRows = [...releasesMap.entries()].sort(([a], [b]) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  stats.releases += releaseRows.length;
  for (const chunk of chunkArray(releaseRows, 50)) {
    const values = chunk.map(([ver, ts]) => `(${sqlStr(pkg.name)}, ${sqlStr(ver)}, ${sqlStr(ts)})`).join(", ");
    lines.push(
      `INSERT INTO package_releases (package_name, version, published_at) VALUES ${values} ON CONFLICT(package_name, version) DO UPDATE SET published_at = excluded.published_at;`,
    );
  }

  // Snapshots + snapshot_versions
  const allVersionRows = [];
  for (const snap of snaps) {
    if (!snap.window?.end) continue;
    const sortedEntries = sortVersionEntries(
      Object.entries(snap.downloadsByVersion ?? {}).filter(([, v]) => Number.isFinite(v) && v >= 0),
    );
    const checksum = sha256(sortedEntries);
    const windowEnd = snap.window.end;

    stats.snapshots += 1;
    if (!stats.snapshotMinEnd || windowEnd < stats.snapshotMinEnd) stats.snapshotMinEnd = windowEnd;
    if (!stats.snapshotMaxEnd || windowEnd > stats.snapshotMaxEnd) stats.snapshotMaxEnd = windowEnd;

    lines.push(
      `INSERT INTO snapshots (package_name, window_end, window_start, window_kind, collected_at, last_checked_at, status, total, version_total, range_total, versions_match_point, range_matches_point, windows_align, freshness_status, freshness_expected_end, freshness_lag_days, health_status, history_status, source_last_modified_versions, source_last_modified_point_week, source_last_modified_range_week, source_last_modified_point_day, last_day, last_day_downloads, latest_version, version_count, checksum) VALUES (${
        [
          sqlStr(pkg.name),
          sqlStr(windowEnd),
          sqlStr(snap.window.start),
          sqlStr(snap.window.kind ?? "rolling-last-week"),
          sqlStr(snap.collectedAt),
          sqlStr(snap.lastCheckedAt ?? snap.collectedAt),
          sqlStr(snap.status ?? "ok"),
          sqlNum(snap.total),
          sqlNum(snap.versionTotal ?? snap.total),
          sqlNum(snap.rangeTotal ?? null),
          sqlBool(snap.integrity?.versionsMatchPoint ?? null),
          sqlBool(snap.integrity?.rangeMatchesPoint ?? null),
          sqlBool(snap.integrity?.windowsAlign ?? null),
          sqlStr(snap.freshness?.status ?? null),
          sqlStr(snap.freshness?.expectedEnd ?? null),
          sqlNum(snap.freshness?.lagDays ?? null),
          sqlStr(snap.healthStatus ?? "legacy"),
          sqlStr(snap.historyStatus ?? "complete"),
          sqlStr(snap.sourceLastModified?.versions ?? null),
          sqlStr(snap.sourceLastModified?.pointWeek ?? null),
          sqlStr(snap.sourceLastModified?.rangeWeek ?? null),
          sqlStr(snap.sourceLastModified?.pointDay ?? null),
          sqlStr(snap.lastDay?.day ?? null),
          sqlNum(snap.lastDay?.downloads ?? null),
          sqlStr(snap.latestVersion ?? null),
          sqlNum(sortedEntries.length),
          sqlStr(checksum),
        ].join(", ")
      }) ON CONFLICT(package_name, window_end) DO NOTHING;`,
    );

    for (const [ver, downloads] of sortedEntries) {
      allVersionRows.push([pkg.name, windowEnd, ver, downloads]);
    }
  }

  stats.snapshotVersions += allVersionRows.length;
  for (const chunk of chunkArray(allVersionRows, 100)) {
    const values = chunk
      .map(([name, windowEnd, ver, downloads]) =>
        `(${sqlStr(name)}, ${sqlStr(windowEnd)}, ${sqlStr(ver)}, ${sqlNum(downloads)})`
      )
      .join(", ");
    lines.push(
      `INSERT INTO snapshot_versions (package_name, window_end, version, downloads) VALUES ${values} ON CONFLICT(package_name, window_end, version) DO NOTHING;`,
    );
  }

  // Package daily downloads
  stats.packageDailyTotals += daily.length;
  for (const pt of daily) {
    if (!stats.dailyMin || pt.day < stats.dailyMin) stats.dailyMin = pt.day;
    if (!stats.dailyMax || pt.day > stats.dailyMax) stats.dailyMax = pt.day;
  }
  for (const chunk of chunkArray(daily, 100)) {
    const values = chunk
      .map((pt) => `(${sqlStr(pkg.name)}, ${sqlStr(pt.day)}, ${sqlNum(pt.downloads)})`)
      .join(", ");
    lines.push(
      `INSERT INTO daily_downloads (package_name, day, downloads) VALUES ${values} ON CONFLICT(package_name, day) DO UPDATE SET downloads = excluded.downloads;`,
    );
  }

  if (daily.length > 0) {
    const lastDay = daily.at(-1).day;
    lines.push(
      `INSERT INTO backfill_state (scope, through_day, last_modified, updated_at) VALUES (${
        sqlStr(pkg.name)
      }, ${sqlStr(lastDay)}, NULL, ${sqlStr(nowIso)}) ON CONFLICT(scope) DO UPDATE SET through_day = CASE WHEN excluded.through_day > backfill_state.through_day THEN excluded.through_day ELSE backfill_state.through_day END, updated_at = excluded.updated_at;`,
    );
  }
}

// Global daily downloads
const globalDaily = dashboard.globalBaseline?.dailyTotals ?? [];
stats.globalDailyTotals = globalDaily.length;
for (const pt of globalDaily) {
  if (!stats.globalDailyMin || pt.day < stats.globalDailyMin) stats.globalDailyMin = pt.day;
  if (!stats.globalDailyMax || pt.day > stats.globalDailyMax) stats.globalDailyMax = pt.day;
}
for (const chunk of chunkArray(globalDaily, 100)) {
  const values = chunk.map((pt) => `(${sqlStr(pt.day)}, ${sqlNum(pt.downloads)})`).join(", ");
  lines.push(
    `INSERT INTO global_daily_downloads (day, downloads) VALUES ${values} ON CONFLICT(day) DO UPDATE SET downloads = excluded.downloads;`,
  );
}

if (globalDaily.length > 0) {
  const lastGlobalDay = globalDaily.at(-1).day;
  lines.push(
    `INSERT INTO backfill_state (scope, through_day, last_modified, updated_at) VALUES ('__global__', ${
      sqlStr(lastGlobalDay)
    }, NULL, ${sqlStr(nowIso)}) ON CONFLICT(scope) DO UPDATE SET through_day = CASE WHEN excluded.through_day > backfill_state.through_day THEN excluded.through_day ELSE backfill_state.through_day END, updated_at = excluded.updated_at;`,
  );
}

if (dashboard.globalBaseline?.status) {
  lines.push(
    `INSERT INTO service_state (key, value_json, updated_at, expires_at) VALUES ('global-status', ${
      sqlStr(JSON.stringify(dashboard.globalBaseline.status))
    }, ${sqlStr(dashboard.globalBaseline.status.collectedAt ?? nowIso)}, NULL) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;`,
  );
}

if (healthz?.lastRun) {
  const lr = healthz.lastRun;
  lines.push(
    `INSERT INTO service_state (key, value_json, updated_at, expires_at) VALUES ('last-run', ${
      sqlStr(JSON.stringify(lr))
    }, ${sqlStr(lr.finishedAt ?? nowIso)}, NULL) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;`,
  );
  lines.push(
    `INSERT INTO collection_runs (started_at, finished_at, global_baseline, packages_json) SELECT ${
      sqlStr(lr.startedAt)
    }, ${sqlStr(lr.finishedAt)}, ${sqlStr(lr.globalBaseline)}, ${
      sqlStr(JSON.stringify(lr.packages))
    } WHERE NOT EXISTS (SELECT 1 FROM collection_runs WHERE started_at = ${sqlStr(lr.startedAt)} AND finished_at = ${
      sqlStr(lr.finishedAt)
    });`,
  );
}

await writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
console.log(JSON.stringify({ outputPath, statements: lines.length, stats }, null, 2));
