-- Initial Cloudflare D1 schema for npm-version-dashboard.
-- Supports time-series queries across packages, versions, and dates,
-- with idempotent upserts by (package_name, window_end) and (package_name, day).

CREATE TABLE IF NOT EXISTS packages (
  name TEXT PRIMARY KEY,
  label TEXT,
  group_name TEXT,
  important INTEGER NOT NULL DEFAULT 0,
  latest_version TEXT,
  created_at TEXT,
  modified_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS package_releases (
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (package_name, version),
  FOREIGN KEY (package_name) REFERENCES packages(name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS snapshots (
  package_name TEXT NOT NULL,
  window_end TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_kind TEXT NOT NULL DEFAULT 'rolling-last-week',
  collected_at TEXT NOT NULL,
  last_checked_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  total INTEGER NOT NULL,
  version_total INTEGER NOT NULL,
  range_total INTEGER,
  versions_match_point INTEGER,
  range_matches_point INTEGER,
  windows_align INTEGER,
  freshness_status TEXT,
  freshness_expected_end TEXT,
  freshness_lag_days INTEGER,
  health_status TEXT NOT NULL DEFAULT 'legacy',
  history_status TEXT NOT NULL DEFAULT 'complete',
  source_last_modified_versions TEXT,
  source_last_modified_point_week TEXT,
  source_last_modified_range_week TEXT,
  source_last_modified_point_day TEXT,
  last_day TEXT,
  last_day_downloads INTEGER,
  latest_version TEXT,
  version_count INTEGER NOT NULL DEFAULT 0,
  checksum TEXT,
  PRIMARY KEY (package_name, window_end),
  FOREIGN KEY (package_name) REFERENCES packages(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshots_pkg_end
  ON snapshots (package_name, window_end DESC);

CREATE TABLE IF NOT EXISTS snapshot_versions (
  package_name TEXT NOT NULL,
  window_end TEXT NOT NULL,
  version TEXT NOT NULL,
  downloads INTEGER NOT NULL,
  PRIMARY KEY (package_name, window_end, version),
  FOREIGN KEY (package_name, window_end)
    REFERENCES snapshots(package_name, window_end)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshot_versions_pkg_ver
  ON snapshot_versions (package_name, version, window_end);

CREATE TABLE IF NOT EXISTS daily_downloads (
  package_name TEXT NOT NULL,
  day TEXT NOT NULL,
  downloads INTEGER NOT NULL,
  PRIMARY KEY (package_name, day),
  FOREIGN KEY (package_name) REFERENCES packages(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_daily_downloads_pkg_day
  ON daily_downloads (package_name, day DESC);

CREATE TABLE IF NOT EXISTS global_daily_downloads (
  day TEXT PRIMARY KEY,
  downloads INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backfill_state (
  scope TEXT PRIMARY KEY,
  through_day TEXT NOT NULL,
  last_modified TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  global_baseline TEXT NOT NULL,
  packages_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collection_runs_finished
  ON collection_runs (finished_at DESC);

CREATE TABLE IF NOT EXISTS collection_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  error TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collection_failures_collected
  ON collection_failures (collected_at DESC);

CREATE TABLE IF NOT EXISTS service_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT
);
