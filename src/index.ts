import { Hono } from "hono";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createWorkerExecutor } from "./executor.js";
import { createMcpServer, SERVER_VERSION } from "./mcp.js";
import { assertSafeHttpUrl, ingestSpec, isPrivateHost, refreshCatalogEntry, validateApiId } from "./spec.js";
import type { ApiMetadata, AuthCredential, Env, ProcessedSpec, RegisterPayload } from "./types.js";
import { LANDING_HTML } from "./landing.js";
import { OG_IMAGE_B64 } from "./og-image.js";

type Ctx = { Bindings: Env };

const SPEC_CACHE_MAX_ENTRIES = 16;
const isolateSpecCache = new Map<string, ProcessedSpec>();

// In-isolate rate-limit fallback (used only when Cloudflare RateLimit binding is not configured).
// Zero KV writes; bounded map to avoid memory growth.
const FALLBACK_RL_WINDOW_MS = 60_000;
const FALLBACK_RL_MAX = 100;
const FALLBACK_RL_MAX_KEYS = 2_000;
const isolateRateBuckets = new Map<string, { window: number; count: number }>();

function checkIsolateRateLimit(ip: string): boolean {
  const window = Math.floor(Date.now() / FALLBACK_RL_WINDOW_MS);
  const existing = isolateRateBuckets.get(ip);
  if (!existing || existing.window !== window) {
    if (isolateRateBuckets.size >= FALLBACK_RL_MAX_KEYS) isolateRateBuckets.clear();
    isolateRateBuckets.set(ip, { window, count: 1 });
    return true;
  }
  existing.count++;
  return existing.count <= FALLBACK_RL_MAX;
}

class ApiNotFoundError extends Error {}

async function loadApi(env: Env, apiId: string): Promise<{ spec: ProcessedSpec; meta: ApiMetadata }> {
  const metaRaw = await env.SPEC_CACHE.get(`api:${apiId}:meta`);
  if (!metaRaw) throw new ApiNotFoundError(`Unknown apiId '${apiId}'. Register it via POST /register first.`);
  const meta = JSON.parse(metaRaw) as ApiMetadata;

  const cacheKey = `${apiId}:${meta.specHash ?? meta.objectKey}`;
  const cached = isolateSpecCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order.
    isolateSpecCache.delete(cacheKey);
    isolateSpecCache.set(cacheKey, cached);
    return { meta, spec: cached };
  }

  const obj = await env.SPEC_BUCKET.get(meta.objectKey);
  if (!obj) throw new ApiNotFoundError(`Spec object missing for '${apiId}'`);
  const spec = JSON.parse(await obj.text()) as ProcessedSpec;

  if (isolateSpecCache.size >= SPEC_CACHE_MAX_ENTRIES) {
    const oldestKey = isolateSpecCache.keys().next().value;
    if (oldestKey !== undefined) isolateSpecCache.delete(oldestKey);
  }
  isolateSpecCache.set(cacheKey, spec);

  return { meta, spec };
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

async function requireAdmin(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.trim().length === 0) return false;
  const auth = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${env.ADMIN_TOKEN}`;
  const [a, b] = await Promise.all([sha256Bytes(auth), sha256Bytes(expected)]);
  // Constant-time comparison on fixed 32-byte SHA-256 digests prevents timing & length leaks.
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView, right: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const KV_LIST_CONCURRENCY = 10;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const i = nextIndex++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

function toPublicApiMetadata(meta: ApiMetadata): Omit<ApiMetadata, "sourceUrl" | "objectKey"> {
  const { sourceUrl: _sourceUrl, objectKey: _objectKey, ...publicMeta } = meta;
  return publicMeta;
}

async function listApis(env: Env): Promise<ApiMetadata[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.SPEC_CACHE.list({ prefix: "api:", cursor });
    for (const k of page.keys) {
      if (k.name.endsWith(":meta")) keys.push(k.name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const apis = await mapWithConcurrency(keys, KV_LIST_CONCURRENCY, async (key) => {
    const raw = await env.SPEC_CACHE.get(key);
    return raw ? (JSON.parse(raw) as ApiMetadata) : null;
  });
  return (apis.filter(Boolean) as ApiMetadata[]).sort((a, b) => a.apiId.localeCompare(b.apiId));
}

function extractAuthCredential(request: Request): AuthCredential {
  const apiKey = request.headers.get("x-api-key");
  if (apiKey !== null && apiKey.trim().length > 0) {
    return { kind: "api-key", value: apiKey.trim() };
  }
  const authorization = request.headers.get("authorization");
  if (authorization !== null && authorization.trim().length > 0) {
    return { kind: "authorization", value: authorization.trim() };
  }
  return null;
}

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    "content-type, accept, authorization, x-api-key, x-api-id, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id"
  );
  headers.set("access-control-expose-headers", "mcp-session-id, mcp-protocol-version");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const app = new Hono<Ctx>();

app.get("/", (c) => c.html(LANDING_HTML));

app.get("/og.jpg", () => {
  const bytes = Uint8Array.from(atob(OG_IMAGE_B64), (ch) => ch.charCodeAt(0));
  return new Response(bytes, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } });
});

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "universal-codemode-mcp",
    version: SERVER_VERSION,
    protocol: "2026-07-28",
  })
);

app.post("/register", async (c) => {
  if (!(await requireAdmin(c.req.raw, c.env))) return c.json({ error: "unauthorized" }, 401);

  try {
    const payload = (await c.req.json()) as RegisterPayload;
    const { metadata, processedText } = await ingestSpec(payload);

    await Promise.all([
      c.env.SPEC_BUCKET.put(metadata.objectKey, processedText, {
        httpMetadata: { contentType: "application/json" },
      }),
      c.env.SPEC_CACHE.put(`api:${payload.apiId}:meta`, JSON.stringify(metadata)),
    ]);

    return c.json({
      ok: true,
      api: {
        id: metadata.apiId,
        title: metadata.title,
        version: metadata.version,
        baseUrl: metadata.baseUrl,
        warnings: metadata.warnings ?? [],
      },
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Unknown error" }, 400);
  }
});

// Accept pre-processed specs directly (for bulk seeding)
app.post("/register-processed", async (c) => {
  if (!(await requireAdmin(c.req.raw, c.env))) return c.json({ error: "unauthorized" }, 401);

  try {
    const body = (await c.req.json()) as {
      spec: ProcessedSpec & { sourceUrl?: string };
      sourceUrl?: string;
      auth?: { headerName?: string; prefix?: string; optional?: boolean };
    };
    const spec = body.spec;
    if (!spec || !spec.apiId || !spec.baseUrl || !Array.isArray(spec.operations)) {
      return c.json({ error: "Invalid processed spec" }, 400);
    }
    validateApiId(spec.apiId);
    const parsedBase = assertSafeHttpUrl(spec.baseUrl, "baseUrl");
    if (body.sourceUrl !== undefined && body.sourceUrl !== "") {
      if (typeof body.sourceUrl !== "string") return c.json({ error: "Invalid sourceUrl" }, 400);
      assertSafeHttpUrl(body.sourceUrl, "sourceUrl");
    }
    if (spec.sourceUrl !== undefined && spec.sourceUrl !== "") {
      if (typeof spec.sourceUrl !== "string") return c.json({ error: "Invalid sourceUrl" }, 400);
      assertSafeHttpUrl(spec.sourceUrl, "sourceUrl");
    }
    const rawSourceUrl = body.sourceUrl || spec.sourceUrl;
    const validatedSourceUrl = rawSourceUrl ? assertSafeHttpUrl(rawSourceUrl, "sourceUrl").toString() : undefined;

    const normalizedBaseUrl = parsedBase.toString().replace(/\/$/, "");
    const allowedHosts = (spec.allowedHosts?.length ? spec.allowedHosts : [parsedBase.hostname]).map((h) =>
      h.trim().toLowerCase().replace(/\.+$/, "")
    );
    for (const host of allowedHosts) {
      if (isPrivateHost(host)) {
        throw new Error(`Forbidden private or loopback allowedHosts entry: ${host}`);
      }
    }

    const { sourceUrl: _specSourceUrl, ...specWithoutSourceUrl } = spec;
    const sanitizedSpec: ProcessedSpec = {
      ...specWithoutSourceUrl,
      baseUrl: normalizedBaseUrl,
      allowedHosts,
    };
    const text = JSON.stringify(sanitizedSpec);
    const hashBytes = await sha256Bytes(text);
    const specHash = [...hashBytes].map((b) => b.toString(16).padStart(2, "0")).join("");

    const meta: ApiMetadata = {
      apiId: spec.apiId,
      title: spec.title || spec.apiId,
      version: spec.version || "1.0",
      baseUrl: normalizedBaseUrl,
      allowedHosts,
      authHeaderName: body.auth?.headerName ?? "authorization",
      authPrefix: body.auth?.prefix ?? "Bearer ",
      authOptional: body.auth?.optional,
      objectKey: `apis/${spec.apiId}/spec.json`,
      ...(validatedSourceUrl ? { sourceUrl: validatedSourceUrl } : {}),
      specHash,
      endpointCount: spec.operations.length,
    };

    await Promise.all([
      c.env.SPEC_BUCKET.put(meta.objectKey, text, { httpMetadata: { contentType: "application/json" } }),
      c.env.SPEC_CACHE.put(`api:${spec.apiId}:meta`, JSON.stringify(meta)),
    ]);

    return c.json({ ok: true, api: { id: meta.apiId, title: meta.title, endpoints: meta.endpointCount } });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Unknown error" }, 400);
  }
});

app.get("/apis", async (c) => {
  const isAdmin = await requireAdmin(c.req.raw, c.env);
  const apis = await listApis(c.env);
  return c.json({ apis: isAdmin ? apis : apis.map(toPublicApiMetadata) });
});

app.options("/mcp", () => withCorsHeaders(new Response(null, { status: 204 })));

app.all("/mcp", async (c) => {
  const apiId = c.req.query("api_id") || c.req.header("x-api-id");
  if (!apiId) {
    return withCorsHeaders(c.json({ error: "Missing api_id (query) or x-api-id header" }, 400));
  }

  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  if (c.env.MCP_RATE_LIMIT) {
    const rate = await c.env.MCP_RATE_LIMIT.limit({ key: ip });
    if (!rate.success) return withCorsHeaders(c.json({ error: "Rate limit exceeded" }, 429));
  } else if (!checkIsolateRateLimit(ip)) {
    return withCorsHeaders(c.json({ error: "Rate limit exceeded" }, 429));
  }

  let loaded: { spec: ProcessedSpec; meta: ApiMetadata };
  try {
    loaded = await loadApi(c.env, apiId);
  } catch (err) {
    if (err instanceof ApiNotFoundError) {
      return withCorsHeaders(c.json({ error: err.message }, 404));
    }
    throw err;
  }

  const auth = extractAuthCredential(c.req.raw);
  const authIsOptional = loaded.meta.authOptional === true || loaded.meta.authHeaderName === "";
  if (!auth && !authIsOptional) {
    return withCorsHeaders(
      c.json({ error: "Missing user API credential: send x-api-key (raw token) or Authorization (full value)" }, 401)
    );
  }

  const maxChars = Number(c.env.MAX_RESPONSE_CHARS ?? "40000");
  const maxReq = Number(c.env.MAX_EXECUTE_REQUESTS ?? "20");

  const handler = createMcpHandler(() =>
    createMcpServer({
      spec: loaded.spec,
      meta: loaded.meta,
      auth,
      searchExecutor: createWorkerExecutor(c.env),
      executeExecutor: createWorkerExecutor(c.env),
      maxRequests: maxReq,
      maxResponseChars: maxChars,
    })
  );

  const response = await handler.fetch(c.req.raw);
  return withCorsHeaders(response);
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        const apis = await listApis(env);
        for (const meta of apis) {
          try {
            const updated = await refreshCatalogEntry(meta);
            if (updated.changed && updated.metadata && updated.processedText) {
              await Promise.all([
                env.SPEC_BUCKET.put(updated.metadata.objectKey, updated.processedText, {
                  httpMetadata: { contentType: "application/json" },
                }),
                env.SPEC_CACHE.put(`api:${meta.apiId}:meta`, JSON.stringify(updated.metadata)),
              ]);
            }
          } catch (err) {
            console.error(`catalog refresh failed for ${meta.apiId}`, err);
          }
        }
      })()
    );
  },
};
