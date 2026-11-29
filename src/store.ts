export interface PackageConfig {
  name: string;
  label?: string;
  group?: string;
  important?: boolean;
}

export interface SnapshotIntegrity {
  versionsMatchPoint: boolean;
  rangeMatchesPoint: boolean | null;
  windowsAlign: boolean | null;
}

export interface SnapshotFreshness {
  status: "fresh" | "delayed";
  expectedEnd: string;
  lagDays: number;
}

export interface SourceLastModified {
  versions: string | null;
  pointWeek: string | null;
  rangeWeek: string | null;
  pointDay: string | null;
}

export interface SnapshotLastDay {
  day: string;
  downloads: number;
}

export interface SnapshotWindow {
  kind: "rolling-last-week";
  start: string;
  end: string;
  exact: true;
}

export interface SnapshotManifest {
  schemaVersion: 2;
  package: string;
  collectedAt: string;
  lastCheckedAt?: string;
  window: SnapshotWindow;
  total: number;
  versionTotal: number;
  rangeTotal: number | null;
  integrity: SnapshotIntegrity;
  freshness: SnapshotFreshness | null;
  healthStatus: "healthy" | "delayed" | "mismatch" | "legacy";
  historyStatus: "complete" | "partial";
  lastDay: SnapshotLastDay | null;
  latestVersion: string | null;
  sourceLastModified: SourceLastModified | null;
  versionCount: number;
  checksum: string;
}

export interface SnapshotAssessment {
  collectedAt: string;
  rangeTotal: number;
  integrity: {
    versionsMatchPoint: boolean;
    rangeMatchesPoint: boolean;
    windowsAlign: boolean;
  };
  freshness: SnapshotFreshness;
  healthStatus: "healthy" | "delayed" | "mismatch";
  historyStatus: "complete" | "partial";
  sourceLastModified: SourceLastModified;
}

export interface DailyDownload {
  day: string;
  downloads: number;
}

export interface RegistryMetadata {
  latestVersion: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
}

export interface GlobalStatus {
  collectedAt: string;
  window: { start: string; end: string };
  lastDay: SnapshotLastDay;
  lastModified: { range: string | null; point: string | null };
  windowsAlign: boolean;
  historyStatus: "complete" | "partial";
}

export interface BackfillState {
  through: string;
  lastModified: string | null;
  updatedAt: string;
}

export interface CollectionPackageResult {
  name: string;
  status: "created" | "existing" | "failed";
  error?: string;
}

export interface CollectionResult {
  startedAt: string;
  finishedAt: string;
  globalBaseline: "ok" | "failed";
  packages: CollectionPackageResult[];
}

export interface CollectionFailure {
  package: string;
  collectedAt: string;
  error: string;
}

const encoder = new TextEncoder();
const LOCK_KEY = "lock:daily-collection";
const GLOBAL_BACKFILL_SCOPE = "__global__";
const MAX_BATCH_STATEMENTS = 50;

export async function sha256(value: unknown): Promise<string> {
  const bytes = encoder.encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function sortVersionEntries(entries: Array<[string, number]>): Array<[string, number]> {
  return [...entries].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
}

async function runBatched(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let index = 0; index < statements.length; index += MAX_BATCH_STATEMENTS) {
    await db.batch(statements.slice(index, index + MAX_BATCH_STATEMENTS));
  }
}

interface PackageRow {
  name: string;
  label: string | null;
  group_name: string | null;
  important: number;
  latest_version: string | null;
  created_at: string | null;
  modified_at: string | null;
}

interface SnapshotRow {
  package_name: string;
  window_end: string;
  window_start: string;
  window_kind: string;
  collected_at: string;
  last_checked_at: string;
  status: string;
  total: number;
  version_total: number;
  range_total: number | null;
  versions_match_point: number | null;
  range_matches_point: number | null;
  windows_align: number | null;
  freshness_status: string | null;
  freshness_expected_end: string | null;
  freshness_lag_days: number | null;
  health_status: string;
  history_status: string;
  source_last_modified_versions: string | null;
  source_last_modified_point_week: string | null;
  source_last_modified_range_week: string | null;
  source_last_modified_point_day: string | null;
  last_day: string | null;
  last_day_downloads: number | null;
  latest_version: string | null;
  version_count: number;
  checksum: string | null;
}

function rowToPackageConfig(row: PackageRow): PackageConfig {
  const config: PackageConfig = { name: row.name };
  if (row.label !== null) config.label = row.label;
  if (row.group_name !== null) config.group = row.group_name;
  if (row.important) config.important = true;
  return config;
}

function rowToSnapshotManifest(row: SnapshotRow): SnapshotManifest {
  const hasFreshness = row.freshness_status !== null && row.freshness_expected_end !== null &&
    row.freshness_lag_days !== null;
  const hasSourceLastModified = row.source_last_modified_versions !== null ||
    row.source_last_modified_point_week !== null ||
    row.source_last_modified_range_week !== null ||
    row.source_last_modified_point_day !== null;

  return {
    schemaVersion: 2,
    package: row.package_name,
    collectedAt: row.collected_at,
    lastCheckedAt: row.last_checked_at,
    window: {
      kind: "rolling-last-week",
      start: row.window_start,
      end: row.window_end,
      exact: true,
    },
    total: row.total,
    versionTotal: row.version_total,
    rangeTotal: row.range_total,
    integrity: {
      versionsMatchPoint: row.versions_match_point === 1,
      rangeMatchesPoint: row.range_matches_point === null ? null : row.range_matches_point === 1,
      windowsAlign: row.windows_align === null ? null : row.windows_align === 1,
    },
    freshness: hasFreshness
      ? {
        status: row.freshness_status as "fresh" | "delayed",
        expectedEnd: row.freshness_expected_end!,
        lagDays: row.freshness_lag_days!,
      }
      : null,
    healthStatus: row.health_status as SnapshotManifest["healthStatus"],
    historyStatus: row.history_status as SnapshotManifest["historyStatus"],
    lastDay: row.last_day !== null && row.last_day_downloads !== null
      ? { day: row.last_day, downloads: row.last_day_downloads }
      : null,
    latestVersion: row.latest_version,
    sourceLastModified: hasSourceLastModified
      ? {
        versions: row.source_last_modified_versions,
        pointWeek: row.source_last_modified_point_week,
        rangeWeek: row.source_last_modified_range_week,
        pointDay: row.source_last_modified_point_day,
      }
      : {
        versions: null,
        pointWeek: null,
        rangeWeek: null,
        pointDay: null,
      },
    versionCount: row.version_count,
    checksum: row.checksum ?? "",
  };
}

export async function ensurePackages(db: D1Database, packages: PackageConfig[]): Promise<void> {
  if (packages.length === 0) return;
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO packages (name, label, group_name, important, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(name) DO UPDATE SET
       label = excluded.label,
       group_name = excluded.group_name,
       important = excluded.important,
       updated_at = excluded.updated_at`,
  );
  await runBatched(
    db,
    packages.map((item) =>
      stmt.bind(item.name, item.label ?? null, item.group ?? null, item.important ? 1 : 0, now)
    ),
  );
}

export async function listPackages(db: D1Database): Promise<PackageConfig[]> {
  const { results } = await db
    .prepare("SELECT name, label, group_name, important FROM packages ORDER BY name ASC")
    .all<PackageRow>();
  return results.map(rowToPackageConfig);
}

export async function getRegistryMetadata(
  db: D1Database,
  packageName: string,
): Promise<RegistryMetadata | null> {
  const row = await db
    .prepare("SELECT latest_version, created_at, modified_at FROM packages WHERE name = ?1")
    .bind(packageName)
    .first<{ latest_version: string | null; created_at: string | null; modified_at: string | null }>();
  if (!row || (row.latest_version === null && row.created_at === null && row.modified_at === null)) {
    return null;
  }
  return {
    latestVersion: row.latest_version,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
  };
}

export async function updateRegistryMetadata(
  db: D1Database,
  packageName: string,
  metadata: RegistryMetadata,
): Promise<void> {
  await db
    .prepare(
      `UPDATE packages
       SET latest_version = ?1, created_at = ?2, modified_at = ?3, updated_at = ?4
       WHERE name = ?5`,
    )
    .bind(
      metadata.latestVersion,
      metadata.createdAt,
      metadata.modifiedAt,
      new Date().toISOString(),
      packageName,
    )
    .run();
}

export async function listKnownReleaseVersions(
  db: D1Database,
  packageName: string,
): Promise<Set<string>> {
  const { results } = await db
    .prepare("SELECT version FROM package_releases WHERE package_name = ?1")
    .bind(packageName)
    .all<{ version: string }>();
  return new Set(results.map((row) => row.version));
}

export async function getPackageReleases(
  db: D1Database,
  packageName: string,
): Promise<Record<string, string>> {
  const { results } = await db
    .prepare("SELECT version, published_at FROM package_releases WHERE package_name = ?1")
    .bind(packageName)
    .all<{ version: string; published_at: string }>();
  const releases: Record<string, string> = {};
  for (const row of results) {
    releases[row.version] = row.published_at;
  }
  return releases;
}

export async function storeReleases(
  db: D1Database,
  packageName: string,
  releases: Array<[string, string]>,
): Promise<void> {
  if (releases.length === 0) return;
  const statements: D1PreparedStatement[] = [];
  // 3 parameters per row -> 30 rows = 90 params (safely under D1's 100-param limit)
  const chunkSize = 30;
  for (let index = 0; index < releases.length; index += chunkSize) {
    const chunk = releases.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => "(?, ?, ?)").join(", ");
    const params: unknown[] = [];
    for (const [version, publishedAt] of chunk) {
      params.push(packageName, version, publishedAt);
    }
    statements.push(
      db.prepare(
        `INSERT INTO package_releases (package_name, version, published_at)
         VALUES ${placeholders}
         ON CONFLICT(package_name, version) DO UPDATE SET published_at = excluded.published_at`,
      ).bind(...params),
    );
  }
  await runBatched(db, statements);
}

export async function storeSnapshot(
  db: D1Database,
  manifest: Omit<SnapshotManifest, "checksum">,
  entries: Array<[string, number]>,
): Promise<"created" | "existing"> {
  const existing = await db
    .prepare("SELECT 1 AS found FROM snapshots WHERE package_name = ?1 AND window_end = ?2")
    .bind(manifest.package, manifest.window.end)
    .first<{ found: number }>();
  if (existing) return "existing";

  const sortedEntries = sortVersionEntries(entries);
  const checksum = await sha256(sortedEntries);
  const lastCheckedAt = manifest.lastCheckedAt ?? manifest.collectedAt;

  const insertSnapshot = db.prepare(
    `INSERT INTO snapshots (
      package_name, window_end, window_start, window_kind,
      collected_at, last_checked_at, status,
      total, version_total, range_total,
      versions_match_point, range_matches_point, windows_align,
      freshness_status, freshness_expected_end, freshness_lag_days,
      health_status, history_status,
      source_last_modified_versions, source_last_modified_point_week,
      source_last_modified_range_week, source_last_modified_point_day,
      last_day, last_day_downloads, latest_version, version_count, checksum
    ) VALUES (
      ?1, ?2, ?3, ?4,
      ?5, ?6, ?7,
      ?8, ?9, ?10,
      ?11, ?12, ?13,
      ?14, ?15, ?16,
      ?17, ?18,
      ?19, ?20,
      ?21, ?22,
      ?23, ?24, ?25, ?26, ?27
    )`,
  ).bind(
    manifest.package,
    manifest.window.end,
    manifest.window.start,
    manifest.window.kind,
    manifest.collectedAt,
    lastCheckedAt,
    "ok",
    manifest.total,
    manifest.versionTotal,
    manifest.rangeTotal,
    manifest.integrity.versionsMatchPoint ? 1 : 0,
    manifest.integrity.rangeMatchesPoint === null ? null : manifest.integrity.rangeMatchesPoint ? 1 : 0,
    manifest.integrity.windowsAlign === null ? null : manifest.integrity.windowsAlign ? 1 : 0,
    manifest.freshness?.status ?? null,
    manifest.freshness?.expectedEnd ?? null,
    manifest.freshness?.lagDays ?? null,
    manifest.healthStatus,
    manifest.historyStatus,
    manifest.sourceLastModified?.versions ?? null,
    manifest.sourceLastModified?.pointWeek ?? null,
    manifest.sourceLastModified?.rangeWeek ?? null,
    manifest.sourceLastModified?.pointDay ?? null,
    manifest.lastDay?.day ?? null,
    manifest.lastDay?.downloads ?? null,
    manifest.latestVersion,
    sortedEntries.length,
    checksum,
  );

  // 4 parameters per version row -> 20 rows = 80 params (under D1's 100-param limit)
  const versionStatements: D1PreparedStatement[] = [];
  const chunkSize = 20;
  for (let index = 0; index < sortedEntries.length; index += chunkSize) {
    const chunk = sortedEntries.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => "(?, ?, ?, ?)").join(", ");
    const params: unknown[] = [];
    for (const [version, downloads] of chunk) {
      params.push(manifest.package, manifest.window.end, version, downloads);
    }
    versionStatements.push(
      db.prepare(
        `INSERT INTO snapshot_versions (package_name, window_end, version, downloads)
         VALUES ${placeholders}`,
      ).bind(...params),
    );
  }

  try {
    // Execute snapshot manifest + all its version rows atomically in one transaction.
    // If a concurrent writer inserted first, UNIQUE constraint fails and rolls back cleanly.
    await db.batch([insertSnapshot, ...versionStatements]);
    return "created";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE constraint failed") || message.includes("SQLITE_CONSTRAINT")) {
      return "existing";
    }
    throw error;
  }
}

export async function updateSnapshotAssessment(
  db: D1Database,
  packageName: string,
  windowEnd: string,
  assessment: SnapshotAssessment,
): Promise<void> {
  await db
    .prepare(
      `UPDATE snapshots SET
         last_checked_at = ?1,
         range_total = ?2,
         versions_match_point = ?3,
         range_matches_point = ?4,
         windows_align = ?5,
         freshness_status = ?6,
         freshness_expected_end = ?7,
         freshness_lag_days = ?8,
         health_status = ?9,
         history_status = ?10,
         source_last_modified_versions = ?11,
         source_last_modified_point_week = ?12,
         source_last_modified_range_week = ?13,
         source_last_modified_point_day = ?14
       WHERE package_name = ?15 AND window_end = ?16`,
    )
    .bind(
      assessment.collectedAt,
      assessment.rangeTotal,
      assessment.integrity.versionsMatchPoint ? 1 : 0,
      assessment.integrity.rangeMatchesPoint ? 1 : 0,
      assessment.integrity.windowsAlign ? 1 : 0,
      assessment.freshness.status,
      assessment.freshness.expectedEnd,
      assessment.freshness.lagDays,
      assessment.healthStatus,
      assessment.historyStatus,
      assessment.sourceLastModified.versions,
      assessment.sourceLastModified.pointWeek,
      assessment.sourceLastModified.rangeWeek,
      assessment.sourceLastModified.pointDay,
      packageName,
      windowEnd,
    )
    .run();
}

export async function listManifests(
  db: D1Database,
  packageName: string,
  limit = 366,
): Promise<SnapshotManifest[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM snapshots
       WHERE package_name = ?1
       ORDER BY window_end DESC
       LIMIT ?2`,
    )
    .bind(packageName, limit)
    .all<SnapshotRow>();
  return results.reverse().map(rowToSnapshotManifest);
}

export async function loadVersions(
  db: D1Database,
  manifest: Pick<SnapshotManifest, "package" | "window" | "checksum">,
): Promise<Record<string, number>> {
  const { results } = await db
    .prepare(
      `SELECT version, downloads
       FROM snapshot_versions
       WHERE package_name = ?1 AND window_end = ?2`,
    )
    .bind(manifest.package, manifest.window.end)
    .all<{ version: string; downloads: number }>();

  const sorted = sortVersionEntries(results.map((row) => [row.version, row.downloads]));
  if (manifest.checksum) {
    const checksum = await sha256(sorted);
    if (checksum !== manifest.checksum) {
      throw new Error(`Snapshot checksum mismatch: ${manifest.package}/${manifest.window.end}`);
    }
  }
  return Object.fromEntries(sorted);
}

export async function loadVersionsForRange(
  db: D1Database,
  packageName: string,
  minWindowEnd: string,
  maxWindowEnd: string,
): Promise<Map<string, Record<string, number>>> {
  const { results } = await db
    .prepare(
      `SELECT window_end, version, downloads
       FROM snapshot_versions
       WHERE package_name = ?1 AND window_end >= ?2 AND window_end <= ?3
       ORDER BY window_end ASC`,
    )
    .bind(packageName, minWindowEnd, maxWindowEnd)
    .all<{ window_end: string; version: string; downloads: number }>();

  const grouped = new Map<string, Array<[string, number]>>();
  for (const row of results) {
    let list = grouped.get(row.window_end);
    if (!list) {
      list = [];
      grouped.set(row.window_end, list);
    }
    list.push([row.version, row.downloads]);
  }

  const maps = new Map<string, Record<string, number>>();
  for (const [windowEnd, entries] of grouped) {
    maps.set(windowEnd, Object.fromEntries(sortVersionEntries(entries)));
  }
  return maps;
}

export async function storeDailyDownloads(
  db: D1Database,
  prefix: "daily" | "global-daily",
  packageName: string | null,
  points: DailyDownload[],
): Promise<void> {
  if (points.length === 0) return;
  const statements: D1PreparedStatement[] = [];

  if (prefix === "daily") {
    if (!packageName) throw new Error("packageName is required for daily downloads");
    // 3 params per row -> 30 rows = 90 params (<= 100)
    const chunkSize = 30;
    for (let index = 0; index < points.length; index += chunkSize) {
      const chunk = points.slice(index, index + chunkSize);
      const placeholders = chunk.map(() => "(?, ?, ?)").join(", ");
      const params: unknown[] = [];
      for (const point of chunk) {
        params.push(packageName, point.day, point.downloads);
      }
      statements.push(
        db.prepare(
          `INSERT INTO daily_downloads (package_name, day, downloads)
           VALUES ${placeholders}
           ON CONFLICT(package_name, day) DO UPDATE SET downloads = excluded.downloads`,
        ).bind(...params),
      );
    }
  } else {
    // 2 params per row -> 45 rows = 90 params (<= 100)
    const chunkSize = 45;
    for (let index = 0; index < points.length; index += chunkSize) {
      const chunk = points.slice(index, index + chunkSize);
      const placeholders = chunk.map(() => "(?, ?)").join(", ");
      const params: unknown[] = [];
      for (const point of chunk) {
        params.push(point.day, point.downloads);
      }
      statements.push(
        db.prepare(
          `INSERT INTO global_daily_downloads (day, downloads)
           VALUES ${placeholders}
           ON CONFLICT(day) DO UPDATE SET downloads = excluded.downloads`,
        ).bind(...params),
      );
    }
  }

  await runBatched(db, statements);
}

export async function listDailyDownloads(
  db: D1Database,
  prefix: "daily" | "global-daily",
  packageName: string | null,
  limit = 730,
): Promise<DailyDownload[]> {
  if (prefix === "daily") {
    if (!packageName) throw new Error("packageName is required for daily downloads");
    const { results } = await db
      .prepare(
        `SELECT day, downloads
         FROM daily_downloads
         WHERE package_name = ?1
         ORDER BY day DESC
         LIMIT ?2`,
      )
      .bind(packageName, limit)
      .all<DailyDownload>();
    return results.reverse();
  }
  const { results } = await db
    .prepare(
      `SELECT day, downloads
       FROM global_daily_downloads
       ORDER BY day DESC
       LIMIT ?1`,
    )
    .bind(limit)
    .all<DailyDownload>();
  return results.reverse();
}

export async function getBackfillState(
  db: D1Database,
  packageName: string | null,
): Promise<BackfillState | null> {
  const scope = packageName ?? GLOBAL_BACKFILL_SCOPE;
  const row = await db
    .prepare("SELECT through_day, last_modified, updated_at FROM backfill_state WHERE scope = ?1")
    .bind(scope)
    .first<{ through_day: string; last_modified: string | null; updated_at: string }>();
  if (!row) return null;
  return {
    through: row.through_day,
    lastModified: row.last_modified,
    updatedAt: row.updated_at,
  };
}

export async function setBackfillState(
  db: D1Database,
  packageName: string | null,
  state: BackfillState,
): Promise<void> {
  const scope = packageName ?? GLOBAL_BACKFILL_SCOPE;
  await db
    .prepare(
      `INSERT INTO backfill_state (scope, through_day, last_modified, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(scope) DO UPDATE SET
         through_day = excluded.through_day,
         last_modified = excluded.last_modified,
         updated_at = excluded.updated_at`,
    )
    .bind(scope, state.through, state.lastModified, state.updatedAt)
    .run();
}

export async function acquireCollectionLock(
  db: D1Database,
  token: string,
  nowIso: string,
  ttlMs = 20 * 60 * 1000,
): Promise<boolean> {
  const expiresAt = new Date(Date.parse(nowIso) + ttlMs).toISOString();
  const payload = JSON.stringify({ token, startedAt: nowIso });
  const results = await db.batch([
    db.prepare(
      `DELETE FROM service_state
       WHERE key = ?1 AND expires_at IS NOT NULL AND expires_at <= ?2`,
    ).bind(LOCK_KEY, nowIso),
    db.prepare(
      `INSERT INTO service_state (key, value_json, updated_at, expires_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO NOTHING`,
    ).bind(LOCK_KEY, payload, nowIso, expiresAt),
  ]);
  return (results[1]?.meta?.changes ?? 0) === 1;
}

export async function releaseCollectionLock(db: D1Database, token: string): Promise<void> {
  const row = await db
    .prepare("SELECT value_json FROM service_state WHERE key = ?1")
    .bind(LOCK_KEY)
    .first<{ value_json: string }>();
  if (!row) return;
  try {
    const parsed = JSON.parse(row.value_json) as { token?: string };
    if (parsed.token === token) {
      await db.prepare("DELETE FROM service_state WHERE key = ?1").bind(LOCK_KEY).run();
    }
  } catch {
    await db.prepare("DELETE FROM service_state WHERE key = ?1").bind(LOCK_KEY).run();
  }
}

export async function getServiceState<T>(db: D1Database, key: string): Promise<T | null> {
  const row = await db
    .prepare("SELECT value_json FROM service_state WHERE key = ?1")
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return null;
  return JSON.parse(row.value_json) as T;
}

export async function setServiceState(
  db: D1Database,
  key: string,
  value: unknown,
  updatedAt = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO service_state (key, value_json, updated_at, expires_at)
       VALUES (?1, ?2, ?3, NULL)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at,
         expires_at = NULL`,
    )
    .bind(key, JSON.stringify(value), updatedAt)
    .run();
}

export async function recordCollectionRun(db: D1Database, result: CollectionResult): Promise<void> {
  await db.batch([
    db.prepare(
      `INSERT INTO collection_runs (started_at, finished_at, global_baseline, packages_json)
       VALUES (?1, ?2, ?3, ?4)`,
    ).bind(result.startedAt, result.finishedAt, result.globalBaseline, JSON.stringify(result.packages)),
    db.prepare(
      `INSERT INTO service_state (key, value_json, updated_at, expires_at)
       VALUES ('last-run', ?1, ?2, NULL)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at,
         expires_at = NULL`,
    ).bind(JSON.stringify(result), result.finishedAt),
  ]);
}

export async function getLastCollectionRun(db: D1Database): Promise<CollectionResult | null> {
  const cached = await getServiceState<CollectionResult>(db, "last-run");
  if (cached) return cached;
  const row = await db
    .prepare(
      `SELECT started_at, finished_at, global_baseline, packages_json
       FROM collection_runs
       ORDER BY finished_at DESC, id DESC
       LIMIT 1`,
    )
    .first<{
      started_at: string;
      finished_at: string;
      global_baseline: "ok" | "failed";
      packages_json: string;
    }>();
  if (!row) return null;
  return {
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    globalBaseline: row.global_baseline,
    packages: JSON.parse(row.packages_json) as CollectionPackageResult[],
  };
}

export async function recordFailure(
  db: D1Database,
  scope: string,
  kind: string,
  collectedAt: string,
  error: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO collection_failures (scope, kind, collected_at, error)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(scope, kind, collectedAt, error)
    .run();
}
