# npm Version Dashboard

A **Cloudflare Workers + D1** dashboard that tracks npm downloads **by package version**, showing
how installs shift across releases rather than collapsing everything into a single package total.

Live at **https://npm-version-dashboard.kinlan-test.workers.dev**

Seeded with [`modern-web-guidance`](https://www.npmjs.com/package/modern-web-guidance) via
[`config/packages.json`](config/packages.json).

## Features

- **Per-version adoption tracking:** captures daily immutable snapshots of npm's rolling seven-day
  per-version download counts (`api.npmjs.org/versions/{package}/last-week`).
- **Exact daily package history:** backfills full daily package totals from publication date in
  bounded 365-day range requests, then fetches only missing days on subsequent runs.
- **npm-wide global baseline:** backfills npm-wide daily downloads back to `2015-01-10` so package
  volume can be contextualized against overall npm traffic and registry anomalies.
- **Three-way data reconciliation:** validates per-version sums against `point/last-week`, daily
  range sums against `point/last-week`, and window alignment across endpoints — surfacing `healthy`,
  `delayed`, or `mismatch` statuses rather than hiding inconsistencies.
- **Per-package failure isolation:** a single upstream failure is recorded in `collection_failures`
  without dropping successful results for other packages.
- **Accessible frontend:** every visual chart is backed by an equivalent semantic HTML table, with
  native controls, landmarks, shareable URL query state, reduced-motion support, and strict CSP
  headers.

## Architecture

Runs entirely on **Cloudflare Workers** (`wrangler.jsonc`):

- **Worker entrypoint (`src/index.ts`):** serves the JSON API, health endpoints, optional
  authenticated manual collector, scheduled cron handler, and security-header-wrapped static assets.
- **Cloudflare D1 (`DB`, `migrations/0001_initial.sql`):** stores normalized relational time-series
  data with idempotent upserts and SHA-256 snapshot checksums:
  - `packages` and `package_releases` — configured packages and npm publish timestamps
  - `snapshots` and `snapshot_versions` — immutable weekly snapshots keyed by
    `(package_name, window_end)` and normalized per-version download counts
  - `daily_downloads` and `global_daily_downloads` — exact daily package and npm-wide totals
  - `backfill_state` — high-water marks per package and for `__global__`
  - `collection_runs` and `collection_failures` — audit log of runs and isolated errors
  - `service_state` — atomic 20-minute TTL collection lock, latest run summary, and global baseline
    status
- **Workers Static Assets (`ASSETS`, `./docs`):** serves the zero-build dashboard UI (`index.html`,
  `app.js`, `styles.css`, `favicon.svg`) with `run_worker_first` routing for `/api/*`, `/data/*`,
  `/healthz`, and `/health`.
- **Daily Cron Trigger (`17 4 * * *`):** triggers the Worker's `scheduled` handler every day at
  **04:17 UTC** to collect snapshots and advance daily backfills.
- **Observability:** Workers Logs and Traces are enabled with `head_sampling_rate: 1`.

```text
src/index.ts                 — Worker fetch + scheduled entrypoint, security headers, bearer auth
src/collector.ts             — npm API fetcher, 3-way reconciliation, bulk/scoped batching, D1 lock
src/dashboard.ts             — D1-to-dashboard JSON payload assembler
src/store.ts                 — D1 query layer (manifests, versions, daily totals, locks, run logs)
migrations/0001_initial.sql  — D1 relational schema and indexes
config/packages.json         — Tracked npm packages configuration
docs/                        — Static dashboard UI (served via Workers Static Assets)
scripts/generate-d1-seed.mjs — Generic dashboard/healthz JSON-to-D1 SQL seed generator
test/                        — Vitest workerd suite (collector, D1 store, Worker HTTP/cron) + Node unit tests
```

## API Routes

| Route | Method | Description |
| --- | --- | --- |
| `/` | `GET` | Interactive dashboard UI (Workers Static Assets) |
| `/api/dashboard` | `GET` | Full dashboard JSON payload (version snapshots, exact daily history, npm-wide baseline) |
| `/data/dashboard.json` | `GET` | Alias of `/api/dashboard` for static-path compatibility |
| `/healthz`, `/health` | `GET` | Service status, tracked package count, latest collection run, and global baseline health |
| `/api/admin/collect` | `POST` | Optional authenticated manual collection trigger (requires `Authorization: Bearer <ADMIN_TOKEN>`; returns `404` when `ADMIN_TOKEN` is unset) |

## Data Limitation

npm exposes per-version download counts **only** for a rolling seven-day window (`last-week`).
`last-day`, `last-month`, `last-year`, and custom date ranges are not supported by npm's per-version
API, and historical per-version counts cannot be backfilled.

Daily snapshots provide an exact rolling seven-day version-share series, but consecutive windows
satisfy:

```text
W[t,v] - W[t-1,v] = D[t,v] - D[t-7,v]
```

so daily snapshots do not uniquely determine exact per-day counts for versions predating tracking.
Package-total daily history *is* backfilled from npm's range API, while per-version series remain
raw observed seven-day windows.

## Adding Packages

Edit [`config/packages.json`](config/packages.json):

```json
{
  "packages": [
    {
      "name": "modern-web-guidance",
      "label": "Modern Web Guidance",
      "group": "Chrome DevRel",
      "important": true
    },
    {
      "name": "@scope/package",
      "label": "A scoped package",
      "group": "Team name"
    }
  ]
}
```

Unscoped packages are batched in bulk point/range requests (up to 128 per call with automatic
per-package fallback); scoped packages are encoded as a single URL segment and queried individually
as required by npm's API.

## Local Development, Testing, and Deployment

Requires Node.js 22.19+ (22.x), 24.x, or 26+.

```sh
npm install
npx wrangler d1 migrations apply npm-version-dashboard-db --local
npm run dev
```

### Verification & Tests

```sh
npm run types                      # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run typecheck                  # TypeScript check
npm test                           # Vitest workerd suite + Node script tests
npx wrangler deploy --dry-run      # validate Worker bundle and bindings
```

### Deploy to Cloudflare Workers

1. Apply D1 migrations remotely:
   ```sh
   npx wrangler d1 migrations apply npm-version-dashboard-db --remote
   ```
2. Deploy the Worker, static assets (`docs/`), and daily Cron Trigger (`17 4 * * *`):
   ```sh
   npm run deploy
   ```
3. *(Optional)* Seed D1 from an existing dashboard/healthz JSON export:
   ```sh
   node scripts/generate-d1-seed.mjs dashboard.json healthz.json seed.sql
   npx wrangler d1 execute npm-version-dashboard-db --remote --file=seed.sql
   ```
4. *(Optional)* Configure `ADMIN_TOKEN` to enable authenticated manual collection:
   ```sh
   npx wrangler secret put ADMIN_TOKEN
   curl -X POST \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     https://npm-version-dashboard.kinlan-test.workers.dev/api/admin/collect
   ```

Without `ADMIN_TOKEN`, `POST /api/admin/collect` returns `404`. Scheduled cron collection runs
automatically without requiring any secret.

## Security

- Restrictive Content Security Policy (`default-src 'self'`, `frame-ancestors 'none'`,
  `base-uri 'none'`) and browser security headers on both static assets (`docs/_headers`) and Worker
  responses.
- `POST /api/admin/collect` is disabled (`404`) unless `ADMIN_TOKEN` is configured, and verifies
  bearer tokens using SHA-256 + `crypto.subtle.timingSafeEqual`.
- Package names originate solely from trusted config/D1 records and are URL-encoded before upstream
  requests; no anonymous mutation endpoints exist.
- Bounded upstream retries and timeouts, atomic D1 collection lock (20-minute TTL), immutable
  snapshot manifests with SHA-256 checksums, and per-package failure isolation.

## License

Apache-2.0.
