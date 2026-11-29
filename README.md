# npm Version Dashboard

A Cloudflare Workers + D1 dashboard that tracks npm downloads **by package version**. It exists because package-total
trend tools do not show how downloads move between releases.

The dashboard is seeded with [`modern-web-guidance`](https://www.npmjs.com/package/modern-web-guidance).

## How collection works

A Cloudflare Cron Trigger (`17 4 * * *`) runs every day at **04:17 UTC** via the Worker's `scheduled` handler. For each
tracked package it fetches:

- `api.npmjs.org/versions/{package}/last-week` — rolling seven-day counts by version;
- `api.npmjs.org/downloads/point/last-week/{package}` — exact inclusive window and package total;
- `api.npmjs.org/downloads/point/last-day/{package}` — exact latest daily package total;
- `registry.npmjs.org/{package}/latest` and, when needed, the packument — current release and publication
  dates.

The collector performs three-way reconciliation: per-version sum vs point total, daily range sum vs point
total, and exact window alignment across sources. It records `healthy`, `delayed`, or `mismatch` rather than
silently accepting inconsistent data. One package failure is retained without dropping successful package
results.

Snapshots are stored in Cloudflare **D1** (`migrations/0001_initial.sql`), keyed by `(package_name, window_end)`, so
retries are idempotent. Version counts are stored in `snapshot_versions` with a SHA-256 checksum on the immutable
`snapshots` manifest, enabling direct time-series queries across packages, versions, and dates. An atomic D1 lock in
`service_state` with a 20-minute TTL prevents overlapping cron/manual runs.

On first collection, exact daily package totals are backfilled from the package's publication date in bounded
365-day range requests. npm-wide daily totals are backfilled to 2015-01-10 and retained as a global
anomaly/normalization baseline. Subsequent runs only fetch missing days. Unscoped packages use bulk
point/range requests in groups of at most 128, with automatic individual fallback; scoped packages remain
isolated because npm does not support them in bulk.

## Important data limitation

npm exposes per-version counts only for a rolling seven-day period. `last-day`, `last-month`, `last-year`, and
custom date ranges are not supported by the per-version endpoint.

There is no historical per-version backfill. Daily snapshots provide an honest rolling version-share series,
but they do **not** uniquely identify exact daily counts for versions that predate tracking:

```text
W[t,v] - W[t-1,v] = D[t,v] - D[t-7,v]
```

Package-total history can be backfilled through npm's range API, but that cannot reconstruct historical
version shares. Any future per-version daily estimates must be labelled inferred and retain the raw
observations.

## Run locally

Requires Node.js 22+.

```sh
npm install
npx wrangler d1 migrations apply npm-version-dashboard-db --local
npm run dev
```

Checks:

```sh
npm run types
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

## Deploy on Cloudflare Workers

1. Apply D1 schema migrations remotely:
   ```sh
   npx wrangler d1 migrations apply npm-version-dashboard-db --remote
   ```
2. Deploy the Worker and static assets (`docs/`):
   ```sh
   npm run deploy
   ```
3. Optionally set `ADMIN_TOKEN` as a Worker secret to enable authenticated manual collection:
   ```sh
   npx wrangler secret put ADMIN_TOKEN
   ```
   Then trigger a collection:
   ```sh
   curl -X POST \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     https://YOUR_WORKER_URL/api/admin/collect
   ```

Without `ADMIN_TOKEN`, the manual endpoint returns 404. The cron trigger does not need a secret.

Health and data endpoints:

- `GET /healthz` and `GET /health`
- `GET /api/dashboard` and `GET /data/dashboard.json` — version snapshots, exact daily package history, and npm-wide baseline

## Add packages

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

Scoped names are encoded as a single URL segment when querying npm.

## Dashboard accessibility

Charts are visual summaries. Every chart has a semantic table containing the same data. The page uses native
controls, landmarks, visible focus, responsive intrinsic layout, reduced-motion handling, and bounded
horizontal overflow for wide tables/charts.

## Security

- static responses use a restrictive Content Security Policy and browser security headers (`docs/_headers` and Worker responses);
- the manual collection endpoint is absent unless `ADMIN_TOKEN` is configured, and uses constant-time SHA-256 + `crypto.subtle.timingSafeEqual` verification;
- package names originate from trusted config/D1 records and are encoded before upstream requests;
- there is no anonymous mutation endpoint;
- collection has timeout, bounded retries, an atomic D1 lock, immutable manifests, checksums, and per-package failure
  isolation.

## License

Apache-2.0
