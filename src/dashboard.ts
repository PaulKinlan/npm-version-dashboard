import type {
  DailyDownload,
  GlobalStatus,
  PackageConfig,
  SnapshotFreshness,
  SnapshotIntegrity,
  SnapshotLastDay,
  SnapshotWindow,
  SourceLastModified,
} from "./store.ts";
import {
  ensurePackages,
  getPackageReleases,
  getServiceState,
  listDailyDownloads,
  listManifests,
  listPackages,
  loadVersionsForRange,
} from "./store.ts";

export interface DashboardSnapshot {
  collectedAt: string;
  lastCheckedAt: string;
  window: SnapshotWindow;
  status: "ok";
  total: number;
  versionTotal: number;
  rangeTotal: number | null;
  integrity: SnapshotIntegrity;
  freshness: SnapshotFreshness | null;
  healthStatus: "healthy" | "delayed" | "mismatch" | "legacy";
  historyStatus: "complete" | "partial";
  sourceLastModified: SourceLastModified | null;
  lastDay: SnapshotLastDay | null;
  downloadsByVersion: Record<string, number>;
  latestVersion: string | null;
  releases: Record<string, string>;
}

export interface DashboardPackage extends PackageConfig {
  snapshots: DashboardSnapshot[];
  dailyTotals: DailyDownload[];
}

export interface DashboardPayload {
  schemaVersion: 3;
  generatedAt: string;
  collectionSchedule: string;
  globalBaseline: {
    dailyTotals: DailyDownload[];
    status: GlobalStatus | null;
  };
  caveats: string[];
  packages: DashboardPackage[];
}

export const DASHBOARD_CAVEATS = [
  "npm reports version downloads only for the latest seven-day window; retained history begins with this service.",
  "Daily version values are rolling-window observations, not exact per-version daily downloads.",
  "Each snapshot reconciles version, point, and range totals; delayed or mismatched source data remains visible.",
  "Downloads exclude installs served only by private registries, mirrors, and offline caches.",
];

function packagesNeedSync(existing: PackageConfig[], configured: PackageConfig[]): boolean {
  const byName = new Map(existing.map((item) => [item.name, item]));
  for (const item of configured) {
    const current = byName.get(item.name);
    if (
      !current ||
      (current.label ?? null) !== (item.label ?? null) ||
      (current.group ?? null) !== (item.group ?? null) ||
      Boolean(current.important) !== Boolean(item.important)
    ) {
      return true;
    }
  }
  return false;
}

export async function ensureConfiguredPackages(
  db: D1Database,
  configuredPackages: PackageConfig[],
): Promise<PackageConfig[]> {
  let packages = await listPackages(db);
  if (configuredPackages.length > 0 && packagesNeedSync(packages, configuredPackages)) {
    await ensurePackages(db, configuredPackages);
    packages = await listPackages(db);
  }
  return packages;
}

export async function buildDashboardPayload(
  db: D1Database,
  configuredPackages: PackageConfig[] = [],
  now: () => Date = () => new Date(),
): Promise<DashboardPayload> {
  const [packages, globalDaily, globalStatus] = await Promise.all([
    ensureConfiguredPackages(db, configuredPackages),
    listDailyDownloads(db, "global-daily", null),
    getServiceState<GlobalStatus>(db, "global-status"),
  ]);

  const dashboardPackages: DashboardPackage[] = await Promise.all(
    packages.map(async (item) => {
      const [manifests, dailyTotals, releases] = await Promise.all([
        listManifests(db, item.name),
        listDailyDownloads(db, "daily", item.name),
        getPackageReleases(db, item.name),
      ]);

      const versionMap = manifests.length > 0
        ? await loadVersionsForRange(
          db,
          item.name,
          manifests[0].window.end,
          manifests[manifests.length - 1].window.end,
        )
        : new Map<string, Record<string, number>>();

      const snapshots: DashboardSnapshot[] = manifests.map((manifest) => {
        const downloadsByVersion = versionMap.get(manifest.window.end) ?? {};
        const releasePublishedAt = manifest.latestVersion ? releases[manifest.latestVersion] : undefined;
        return {
          collectedAt: manifest.collectedAt,
          lastCheckedAt: manifest.lastCheckedAt ?? manifest.collectedAt,
          window: manifest.window,
          status: "ok",
          total: manifest.total,
          versionTotal: manifest.versionTotal,
          rangeTotal: manifest.rangeTotal,
          integrity: manifest.integrity,
          freshness: manifest.freshness,
          healthStatus: manifest.healthStatus,
          historyStatus: manifest.historyStatus ?? (dailyTotals.length ? "complete" : "partial"),
          sourceLastModified: manifest.sourceLastModified,
          lastDay: manifest.lastDay,
          downloadsByVersion,
          latestVersion: manifest.latestVersion,
          releases: manifest.latestVersion && releasePublishedAt
            ? { [manifest.latestVersion]: releasePublishedAt }
            : {},
        };
      });

      return { ...item, snapshots, dailyTotals };
    }),
  );

  return {
    schemaVersion: 3,
    generatedAt: now().toISOString(),
    collectionSchedule: "Daily at 04:17 UTC",
    globalBaseline: { dailyTotals: globalDaily, status: globalStatus },
    caveats: DASHBOARD_CAVEATS,
    packages: dashboardPackages,
  };
}
