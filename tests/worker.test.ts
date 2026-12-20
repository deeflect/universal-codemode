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
});
