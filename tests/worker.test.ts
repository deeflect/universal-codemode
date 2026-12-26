import { describe, it, expect } from "vitest";
import { SELF, env } from "cloudflare:test";
import worker from "../src/index.js";
import type { Env } from "../src/types.js";

describe("Worker HTTP routes", () => {
  it("serves /health with v2 metadata and CORS preflight on /mcp", async () => {
    const res = await SELF.fetch("https://cm.dee.ad/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; version: string; protocol: string };
    expect(body).toMatchObject({ ok: true, version: "2.0.0", protocol: "2026-07-28" });

    const preflight = await SELF.fetch("https://cm.dee.ad/mcp", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    // MCP 2026-07-28 clients send these on every POST.
    expect(preflight.headers.get("access-control-allow-headers")).toMatch(/\bmcp-method\b.*\bmcp-name\b/);
  });

  it("blocks /register when ADMIN_TOKEN is wrong or unset", async () => {
    const wrong = await SELF.fetch("https://cm.dee.ad/register", {
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": "application/json" },
      body: JSON.stringify({ apiId: "x" }),
    });
    expect(wrong.status).toBe(401);

    // Explicitly verify unset ADMIN_TOKEN cannot be bypassed with "Bearer undefined".
    const unsetEnv: Env = { ...(env as unknown as Env), ADMIN_TOKEN: undefined };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const bypass = await worker.fetch(
      new Request("https://cm.dee.ad/register", {
        method: "POST",
        headers: { authorization: "Bearer undefined", "content-type": "application/json" },
        body: JSON.stringify({ apiId: "x" }),
      }),
      unsetEnv,
      ctx
    );
    expect(bypass.status).toBe(401);
  });

  it("registers specs, lists them via KV.list, preserves empty authPrefix, and handles /mcp 404/401/200", async () => {
    const badId = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: { authorization: "Bearer test-admin-secret", "content-type": "application/json" },
      body: JSON.stringify({
        spec: { apiId: "../evil", baseUrl: "https://api.example.com", operations: [], operationMap: {}, paths: {}, schemas: {} },
      }),
    });
    expect(badId.status).toBe(400);

    const reg = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: { authorization: "Bearer test-admin-secret", "content-type": "application/json" },
      body: JSON.stringify({
        spec: {
          apiId: "anthropic-test",
          title: "Anthropic Test",
          version: "1",
          baseUrl: "https://api.anthropic.com",
          allowedHosts: ["api.anthropic.com"],
          operations: [{ operationId: "listModels", method: "get", path: "/v1/models", tags: [] }],
          operationMap: { listModels: { method: "get", path: "/v1/models" } },
          paths: { "/v1/models": { get: { operationId: "listModels", tags: [] } } },
          schemas: {},
        },
        auth: { headerName: "x-api-key", prefix: "" },
      }),
    });
    expect(reg.status).toBe(200);

    const apisRes = await SELF.fetch("https://cm.dee.ad/apis");
    const apisBody = (await apisRes.json()) as { apis: Array<{ apiId: string; authPrefix: string }> };
    const found = apisBody.apis.find((a) => a.apiId === "anthropic-test");
    expect(found).toBeDefined();
    expect(found?.authPrefix).toBe("");

    // Unknown api_id -> 404 (not 500)
    const missing = await SELF.fetch("https://cm.dee.ad/mcp?api_id=does-not-exist", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(missing.status).toBe(404);

    // Missing credential -> 401
    const unauth = await SELF.fetch("https://cm.dee.ad/mcp?api_id=anthropic-test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Valid MCP request -> 200 with search + execute tools
    const ok = await SELF.fetch("https://cm.dee.ad/mcp?api_id=anthropic-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-api-key": "sk-ant-test",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(ok.status).toBe(200);
    const raw = await ok.text();
    expect(raw).toContain("search");
    expect(raw).toContain("execute");
  });

  it("rejects private, metadata, and non-HTTP baseUrl/sourceUrl/allowedHosts in POST /register-processed", async () => {
    const authHeaders = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };
    const makeSpec = (baseUrl: string, allowedHosts?: string[]) => ({
      apiId: "ssrf-proc",
      title: "SSRF Test",
      version: "1",
      baseUrl,
      ...(allowedHosts ? { allowedHosts } : {}),
      operations: [],
      operationMap: {},
      paths: {},
      schemas: {},
    });

    for (const baseUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://127.0.0.1:8080",
      "http://10.0.0.1",
      "http://[::1]:8080",
      "http://[::ffff:127.0.0.1]",
      "http://localhost:3000",
      "http://printer.local",
      "http://metadata.google.internal",
      "file:///etc/passwd",
    ]) {
      const res = await SELF.fetch("https://cm.dee.ad/register-processed", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ spec: makeSpec(baseUrl) }),
      });
      expect(res.status, baseUrl).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error, baseUrl).toMatch(/Forbidden|Unsupported/);
    }

    // Private sourceUrl on body or spec is also rejected.
    const badBodySrc = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        spec: makeSpec("https://api.example.com"),
        sourceUrl: "http://169.254.169.254/spec.json",
      }),
    });
    expect(badBodySrc.status).toBe(400);

    const badSpecSrc = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        spec: { ...makeSpec("https://api.example.com"), sourceUrl: "http://127.0.0.1/spec.json" },
      }),
    });
    expect(badSpecSrc.status).toBe(400);

    // Private allowedHosts entry is rejected even with a public baseUrl.
    const badAllow = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        spec: makeSpec("https://api.example.com", ["api.example.com", "169.254.169.254"]),
      }),
    });
    expect(badAllow.status).toBe(400);
  });

  it("redacts sourceUrl and objectKey on public GET /apis, reveals them to admin, and bounds KV read concurrency", async () => {
    const reg = await SELF.fetch("https://cm.dee.ad/register-processed", {
      method: "POST",
      headers: { authorization: "Bearer test-admin-secret", "content-type": "application/json" },
      body: JSON.stringify({
        spec: {
          apiId: "redacted-api",
          title: "Redacted API",
          version: "1.0.0",
          baseUrl: "https://api.example.com",
          allowedHosts: ["api.example.com"],
          operations: [],
          operationMap: {},
          paths: {},
          schemas: {},
        },
        sourceUrl: "https://docs.example.com/private/openapi.json?token=secret",
      }),
    });
    expect(reg.status).toBe(200);

    // Unauthenticated / wrong token: sourceUrl and objectKey are redacted.
    const publicRes = await SELF.fetch("https://cm.dee.ad/apis");
    expect(publicRes.status).toBe(200);
    const publicBody = (await publicRes.json()) as { apis: Array<Record<string, unknown>> };
    const pubEntry = publicBody.apis.find((a) => a.apiId === "redacted-api");
    expect(pubEntry).toBeDefined();
    expect(pubEntry).not.toHaveProperty("sourceUrl");
    expect(pubEntry).not.toHaveProperty("objectKey");

    // Admin token: full metadata including sourceUrl is returned.
    const adminRes = await SELF.fetch("https://cm.dee.ad/apis", {
      headers: { authorization: "Bearer test-admin-secret" },
    });
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as { apis: Array<Record<string, unknown>> };
    const adminEntry = adminBody.apis.find((a) => a.apiId === "redacted-api");
    expect(adminEntry?.sourceUrl).toBe("https://docs.example.com/private/openapi.json?token=secret");
    expect(adminEntry?.objectKey).toBe("apis/redacted-api/spec.json");

    // Bounded concurrency batching: 25 KV keys must never exceed 10 concurrent gets.
    const totalKeys = 25;
    let inFlight = 0;
    let maxInFlight = 0;
    const mockKeys = Array.from({ length: totalKeys }, (_, i) => ({
      name: `api:svc-${String(i).padStart(2, "0")}:meta`,
    }));

    const mockCache = {
      list: async () => ({ keys: mockKeys, list_complete: true, cacheStatus: null }),
      get: async (key: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const apiId = key.slice(4, -5);
        return JSON.stringify({
          apiId,
          title: apiId,
          version: "1",
          baseUrl: "https://api.example.com",
          allowedHosts: ["api.example.com"],
          authHeaderName: "authorization",
          authPrefix: "Bearer ",
          objectKey: `apis/${apiId}/spec.json`,
          sourceUrl: `https://docs.example.com/${apiId}.json`,
        });
      },
    } as unknown as KVNamespace;

    const batchEnv: Env = { ...(env as unknown as Env), SPEC_CACHE: mockCache };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const batchRes = await worker.fetch(new Request("https://cm.dee.ad/apis"), batchEnv, ctx);
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as { apis: Array<{ apiId: string; sourceUrl?: string }> };
    expect(batchBody.apis).toHaveLength(totalKeys);
    expect(batchBody.apis[0].apiId).toBe("svc-00");
    expect(batchBody.apis[totalKeys - 1].apiId).toBe("svc-24");
    expect(batchBody.apis.every((a) => a.sourceUrl === undefined)).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(10);
  });
});
