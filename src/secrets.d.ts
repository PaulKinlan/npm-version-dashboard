// Optional runtime secret configured via `wrangler secret put ADMIN_TOKEN`.
// Wrangler config bindings (DB, ASSETS) are generated in worker-configuration.d.ts via `wrangler types`.
declare namespace Cloudflare {
  interface Env {
    readonly ADMIN_TOKEN?: string;
  }
}
