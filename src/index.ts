import config from "../config/packages.json";
import { collectAll } from "./collector.ts";
import { buildDashboardPayload, ensureConfiguredPackages } from "./dashboard.ts";
import type { GlobalStatus, PackageConfig } from "./store.ts";
import { getLastCollectionRun, getServiceState } from "./store.ts";

const configuredPackages = config.packages as PackageConfig[];
const encoder = new TextEncoder();

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  for (const [name, headerValue] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, headerValue);
  }
  return new Response(JSON.stringify(value), { ...init, headers });
}

export async function verifyBearerToken(authHeader: string | null, expectedToken: string): Promise<boolean> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

async function handleHealth(env: Env): Promise<Response> {
  const [packages, lastRun, globalStatus] = await Promise.all([
    ensureConfiguredPackages(env.DB, configuredPackages),
    getLastCollectionRun(env.DB),
    getServiceState<GlobalStatus>(env.DB, "global-status"),
  ]);
  return jsonResponse({
    ok: true,
    packages: packages.length,
    lastRun,
    globalStatus,
  });
}

async function handleDashboard(env: Env): Promise<Response> {
  const payload = await buildDashboardPayload(env.DB, configuredPackages);
  return jsonResponse(payload);
}

async function handleAdminCollect(request: Request, env: Env): Promise<Response> {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return jsonResponse({ error: "Not found" }, { status: 404 });

  const authorized = await verifyBearerToken(request.headers.get("authorization"), expected);
  if (!authorized) {
    return jsonResponse(
      { error: "Unauthorized" },
      { status: 401, headers: { "www-authenticate": "Bearer" } },
    );
  }

  try {
    const result = await collectAll(env.DB, { configuredPackages });
    return jsonResponse(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "admin collect failed", error: message }));
    return jsonResponse({ error: message }, { status: 409 });
  }
}

async function serveAssetWithHeaders(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  if (
    url.pathname === "/" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".css")
  ) {
    headers.set("cache-control", "no-cache");
  } else if (!headers.has("cache-control")) {
    headers.set("cache-control", "public, max-age=3600");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if ((url.pathname === "/healthz" || url.pathname === "/health") && request.method === "GET") {
        return await handleHealth(env);
      }
      if (
        (url.pathname === "/api/dashboard" || url.pathname === "/data/dashboard.json") &&
        request.method === "GET"
      ) {
        return await handleDashboard(env);
      }
      if (url.pathname === "/api/admin/collect" && request.method === "POST") {
        return await handleAdminCollect(request, env);
      }
      if (url.pathname.startsWith("/api/")) {
        return jsonResponse({ error: "Not found" }, { status: 404 });
      }
      return await serveAssetWithHeaders(request, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({
        message: "unhandled request error",
        method: request.method,
        path: url.pathname,
        error: message,
      }));
      return jsonResponse({ error: "Internal server error" }, { status: 500 });
    }
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    console.log(JSON.stringify({
      message: "scheduled collection triggered",
      cron: controller.cron,
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
    }));
    const result = await collectAll(env.DB, { configuredPackages });
    if (result.packages.length > 0 && result.packages.every((item) => item.status === "failed")) {
      throw new Error("Every npm package collection failed");
    }
  },
} satisfies ExportedHandler<Env>;
