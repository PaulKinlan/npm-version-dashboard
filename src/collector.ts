import type {
  CollectionFailure,
  CollectionResult,
  DailyDownload,
  PackageConfig,
  RegistryMetadata,
} from "./store.ts";
import {
  acquireCollectionLock,
  ensurePackages,
  getBackfillState,
  getRegistryMetadata,
  listKnownReleaseVersions,
  listPackages,
  recordCollectionRun,
  recordFailure,
  releaseCollectionLock,
  setBackfillState,
  setServiceState,
  sortVersionEntries,
  storeDailyDownloads,
  storeReleases,
  storeSnapshot,
  updateRegistryMetadata,
  updateSnapshotAssessment,
} from "./store.ts";

interface VersionResponse {
  package: string;
  downloads: Record<string, number>;
}

interface PointResponse {
  downloads: number;
  start: string;
  end: string;
  package?: string;
}

interface RangeResponse {
  downloads: DailyDownload[];
  start: string;
  end: string;
  package?: string;
}

interface LatestMetadata {
  version?: string;
}

interface Packument {
  time?: Record<string, string>;
}

interface FetchResult<T> {
  data: T;
  lastModified: string | null;
}

interface Timed<T> {
  data: T;
  lastModified: string | null;
}

type PackageFetchResult<T> = Timed<T> | { error: string };

export interface CollectOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  configuredPackages?: PackageConfig[];
  retryBaseDelayMs?: number;
}

const API = "https://api.npmjs.org";
const REGISTRY = "https://registry.npmjs.org";
const EARLIEST_NPM_DAY = "2015-01-10";

export function encodePackageName(name: string): string {
  return encodeURIComponent(name);
}

async function fetchJson<T>(
  url: string,
  options: { fetchImpl?: typeof fetch; attempts?: number; timeoutMs?: number; retryBaseDelayMs?: number } = {},
): Promise<FetchResult<T>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = options.attempts ?? 3;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: { "user-agent": "npm-version-dashboard/0.4 (+https://github.com/PaulKinlan/npm-version-dashboard)" },
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(`${response.status} ${response.statusText}`);
        if (response.status < 500 && response.status !== 429) {
          throw Object.assign(error, { permanent: true });
        }
        throw error;
      }
      return {
        data: await response.json() as T,
        lastModified: response.headers.get("last-modified"),
      };
    } catch (error) {
      lastError = error;
      if ((error as { permanent?: boolean }).permanent || attempt === attempts) break;
      if (retryBaseDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryBaseDelayMs * 2 ** (attempt - 1)));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function daysBetween(earlier: string, later: string): number {
  return Math.max(
    0,
    Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000),
  );
}

function minimumDay(a: string, b: string): string {
  return a < b ? a : b;
}

function expectedLatestDay(now: string): string {
  return addDays(now.slice(0, 10), -1);
}

export function assessSnapshot(input: {
  pointStart: string;
  pointEnd: string;
  pointTotal: number;
  rangeStart: string;
  rangeEnd: string;
  rangeTotal: number;
  versionTotal: number;
  dayEnd: string;
  collectedAt: string;
}) {
  const integrity = {
    versionsMatchPoint: input.versionTotal === input.pointTotal,
    rangeMatchesPoint: input.rangeTotal === input.pointTotal,
    windowsAlign: input.pointStart === input.rangeStart && input.pointEnd === input.rangeEnd &&
      input.dayEnd === input.pointEnd,
  };
  const expectedEnd = expectedLatestDay(input.collectedAt);
  const lagDays = daysBetween(input.pointEnd, expectedEnd);
  const freshness = { status: lagDays > 1 ? "delayed" as const : "fresh" as const, expectedEnd, lagDays };
  const healthStatus =
    !integrity.versionsMatchPoint || !integrity.rangeMatchesPoint || !integrity.windowsAlign
      ? "mismatch" as const
      : freshness.status === "delayed"
      ? "delayed" as const
      : "healthy" as const;
  return { integrity, freshness, healthStatus };
}

async function fetchPackageData<T extends PointResponse | RangeResponse>(
  packages: PackageConfig[],
  family: "point" | "range",
  period: string,
  fetchOpts: { fetchImpl?: typeof fetch; retryBaseDelayMs?: number },
): Promise<Map<string, PackageFetchResult<T>>> {
  const results = new Map<string, PackageFetchResult<T>>();
  const unscoped = packages.filter((item) => !item.name.startsWith("@"));
  const scoped = packages.filter((item) => item.name.startsWith("@"));

  async function fetchOne(item: PackageConfig): Promise<void> {
    try {
      const result = await fetchJson<T>(
        `${API}/downloads/${family}/${period}/${encodePackageName(item.name)}`,
        fetchOpts,
      );
      results.set(item.name, result);
    } catch (error) {
      results.set(item.name, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  for (let index = 0; index < unscoped.length; index += 128) {
    const chunk = unscoped.slice(index, index + 128);
    if (chunk.length === 1) {
      await fetchOne(chunk[0]);
      continue;
    }
    try {
      const response = await fetchJson<Record<string, T>>(
        `${API}/downloads/${family}/${period}/${chunk.map((item) => item.name).join(",")}`,
        fetchOpts,
      );
      for (const item of chunk) {
        const data = response.data[item.name];
        if (!data) throw new Error(`Bulk ${family} response omitted ${item.name}`);
        results.set(item.name, { data, lastModified: response.lastModified });
      }
    } catch {
      // A bulk-provider failure must not merge package failure domains.
      for (const item of chunk) await fetchOne(item);
    }
  }
  for (const item of scoped) await fetchOne(item);
  return results;
}

async function refreshRegistryMetadata(
  db: D1Database,
  packageName: string,
  observedVersions: string[],
  fetchOpts: { fetchImpl?: typeof fetch; retryBaseDelayMs?: number },
): Promise<RegistryMetadata> {
  const encoded = encodePackageName(packageName);
  const latest = await fetchJson<LatestMetadata>(`${REGISTRY}/${encoded}/latest`, fetchOpts);
  const latestVersion = latest.data.version ?? null;
  const [existing, knownVersions] = await Promise.all([
    getRegistryMetadata(db, packageName),
    listKnownReleaseVersions(db, packageName),
  ]);
  const needed = new Set([...observedVersions, ...(latestVersion ? [latestVersion] : [])]);
  const missing: string[] = [];
  for (const version of needed) {
    if (!knownVersions.has(version)) missing.push(version);
  }
  if (existing?.latestVersion === latestVersion && missing.length === 0) return existing;

  const packument = await fetchJson<Packument>(`${REGISTRY}/${encoded}`, fetchOpts);
  const newReleases: Array<[string, string]> = [];
  for (const version of missing) {
    const publishedAt = packument.data.time?.[version];
    if (publishedAt) newReleases.push([version, publishedAt]);
  }
  if (newReleases.length > 0) {
    await storeReleases(db, packageName, newReleases);
  }

  const metadata: RegistryMetadata = {
    latestVersion,
    createdAt: packument.data.time?.created ?? existing?.createdAt ?? null,
    modifiedAt: packument.data.time?.modified ?? existing?.modifiedAt ?? null,
  };
  await updateRegistryMetadata(db, packageName, metadata);
  return metadata;
}

async function backfillDailyHistory(
  db: D1Database,
  packageName: string | null,
  requestedStart: string,
  targetEnd: string,
  now: () => Date,
  fetchOpts: { fetchImpl?: typeof fetch; retryBaseDelayMs?: number },
): Promise<void> {
  const state = await getBackfillState(db, packageName);
  let cursor = state?.through ? addDays(state.through, 1) : requestedStart;
  if (cursor > targetEnd) return;

  while (cursor <= targetEnd) {
    const end = minimumDay(addDays(cursor, 364), targetEnd);
    const suffix = packageName ? `/${encodePackageName(packageName)}` : "";
    const response = await fetchJson<RangeResponse>(
      `${API}/downloads/range/${cursor}:${end}${suffix}`,
      fetchOpts,
    );
    await storeDailyDownloads(
      db,
      packageName ? "daily" : "global-daily",
      packageName,
      response.data.downloads,
    );
    await setBackfillState(db, packageName, {
      through: response.data.end,
      lastModified: response.lastModified,
      updatedAt: now().toISOString(),
    });
    cursor = addDays(response.data.end, 1);
  }
}

async function collectGlobalBaseline(
  db: D1Database,
  collectedAt: string,
  now: () => Date,
  fetchOpts: { fetchImpl?: typeof fetch; retryBaseDelayMs?: number },
): Promise<void> {
  const [week, day] = await Promise.all([
    fetchJson<RangeResponse>(`${API}/downloads/range/last-week`, fetchOpts),
    fetchJson<PointResponse>(`${API}/downloads/point/last-day`, fetchOpts),
  ]);
  await storeDailyDownloads(db, "global-daily", null, week.data.downloads);
  let historyStatus: "complete" | "partial" = "complete";
  try {
    await backfillDailyHistory(db, null, EARLIEST_NPM_DAY, day.data.end, now, fetchOpts);
  } catch (error) {
    historyStatus = "partial";
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "global backfill failed", collectedAt, error: message }));
    await recordFailure(db, "__global__", "global-backfill", collectedAt, message);
  }
  await setServiceState(
    db,
    "global-status",
    {
      collectedAt,
      window: { start: week.data.start, end: week.data.end },
      lastDay: { day: day.data.end, downloads: day.data.downloads },
      lastModified: { range: week.lastModified, point: day.lastModified },
      windowsAlign: week.data.end === day.data.end,
      historyStatus,
    },
    collectedAt,
  );
}

async function collectPackage(
  db: D1Database,
  item: PackageConfig,
  collectedAt: string,
  week: Timed<PointResponse>,
  day: Timed<PointResponse>,
  range: Timed<RangeResponse>,
  now: () => Date,
  fetchOpts: { fetchImpl?: typeof fetch; retryBaseDelayMs?: number },
): Promise<"created" | "existing"> {
  const encoded = encodePackageName(item.name);
  const versionsPayload = await fetchJson<VersionResponse>(`${API}/versions/${encoded}/last-week`, fetchOpts);
  const entries = sortVersionEntries(
    Object.entries(versionsPayload.data.downloads ?? {})
      .filter((entry): entry is [string, number] => Number.isFinite(entry[1]) && entry[1] >= 0),
  );
  const versionTotal = entries.reduce((sum, [, downloads]) => sum + downloads, 0);
  const rangeTotal = range.data.downloads.reduce((sum, point) => sum + point.downloads, 0);
  const metadata = await refreshRegistryMetadata(
    db,
    item.name,
    entries.map(([version]) => version),
    fetchOpts,
  );

  await storeDailyDownloads(db, "daily", item.name, range.data.downloads);
  const createdDay = metadata.createdAt?.slice(0, 10) ?? EARLIEST_NPM_DAY;
  let historyStatus: "complete" | "partial" = "complete";
  try {
    await backfillDailyHistory(
      db,
      item.name,
      createdDay < EARLIEST_NPM_DAY ? EARLIEST_NPM_DAY : createdDay,
      day.data.end,
      now,
      fetchOpts,
    );
  } catch (error) {
    historyStatus = "partial";
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({
      message: "package backfill failed",
      package: item.name,
      collectedAt,
      error: message,
    }));
    await recordFailure(db, item.name, "backfill", collectedAt, message);
  }

  const assessment = assessSnapshot({
    pointStart: week.data.start,
    pointEnd: week.data.end,
    pointTotal: week.data.downloads,
    rangeStart: range.data.start,
    rangeEnd: range.data.end,
    rangeTotal,
    versionTotal,
    dayEnd: day.data.end,
    collectedAt,
  });

  const sourceLastModified = {
    versions: versionsPayload.lastModified,
    pointWeek: week.lastModified,
    rangeWeek: range.lastModified,
    pointDay: day.lastModified,
  };

  const status = await storeSnapshot(
    db,
    {
      schemaVersion: 2,
      package: item.name,
      collectedAt,
      lastCheckedAt: collectedAt,
      window: { kind: "rolling-last-week", start: week.data.start, end: week.data.end, exact: true },
      total: week.data.downloads,
      versionTotal,
      rangeTotal,
      integrity: assessment.integrity,
      freshness: assessment.freshness,
      healthStatus: assessment.healthStatus,
      historyStatus,
      lastDay: { day: day.data.end, downloads: day.data.downloads },
      latestVersion: metadata.latestVersion,
      sourceLastModified,
      versionCount: entries.length,
    },
    entries,
  );

  await updateSnapshotAssessment(db, item.name, week.data.end, {
    collectedAt,
    rangeTotal,
    integrity: assessment.integrity,
    freshness: assessment.freshness,
    healthStatus: assessment.healthStatus,
    historyStatus,
    sourceLastModified,
  });

  return status;
}

export async function collectAll(
  db: D1Database,
  options: CollectOptions = {},
): Promise<CollectionResult> {
  const now = options.now ?? (() => new Date());
  const fetchOpts = {
    fetchImpl: options.fetchImpl,
    retryBaseDelayMs: options.retryBaseDelayMs,
  };

  if (options.configuredPackages?.length) {
    await ensurePackages(db, options.configuredPackages);
  }

  const startedAt = now().toISOString();
  const lockToken = crypto.randomUUID();
  const acquired = await acquireCollectionLock(db, lockToken, startedAt);
  if (!acquired) throw new Error("A collection is already running");

  const results: CollectionResult["packages"] = [];
  let globalBaseline: CollectionResult["globalBaseline"] = "ok";
  try {
    const packages = await listPackages(db);
    try {
      await collectGlobalBaseline(db, startedAt, now, fetchOpts);
    } catch (error) {
      globalBaseline = "failed";
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: "global baseline failed", startedAt, error: message }));
      await recordFailure(db, "__global__", "global", startedAt, message);
    }

    const [weeks, days, ranges] = await Promise.all([
      fetchPackageData<PointResponse>(packages, "point", "last-week", fetchOpts),
      fetchPackageData<PointResponse>(packages, "point", "last-day", fetchOpts),
      fetchPackageData<RangeResponse>(packages, "range", "last-week", fetchOpts),
    ]);

    for (const item of packages) {
      try {
        const week = weeks.get(item.name);
        const day = days.get(item.name);
        const range = ranges.get(item.name);
        if (!week || !day || !range) throw new Error(`Missing prefetched npm data for ${item.name}`);
        if ("error" in week || "error" in day || "error" in range) {
          throw new Error(
            [week, day, range]
              .flatMap((value) => (value && "error" in value ? [value.error] : []))
              .join("; "),
          );
        }
        const status = await collectPackage(db, item, startedAt, week, day, range, now, fetchOpts);
        results.push({ name: item.name, status });
      } catch (error) {
        const failure: CollectionFailure = {
          package: item.name,
          collectedAt: startedAt,
          error: error instanceof Error ? error.message : String(error),
        };
        console.error(JSON.stringify({
          message: "package collection failed",
          package: item.name,
          collectedAt: startedAt,
          error: failure.error,
        }));
        await recordFailure(db, item.name, "package", startedAt, failure.error);
        results.push({ name: item.name, status: "failed", error: failure.error });
      }
    }

    const finishedAt = now().toISOString();
    const result: CollectionResult = { startedAt, finishedAt, globalBaseline, packages: results };
    await recordCollectionRun(db, result);
    console.log(JSON.stringify({
      message: "collection completed",
      startedAt,
      finishedAt,
      globalBaseline,
      packageCount: results.length,
    }));
    return result;
  } finally {
    await releaseCollectionLock(db, lockToken);
  }
}
