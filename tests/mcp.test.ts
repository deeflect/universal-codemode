import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createWorkerExecutor } from "../src/executor.js";
import { createMcpServer } from "../src/mcp.js";
import { ingestSpec } from "../src/spec.js";
import type { Env } from "../src/types.js";

async function setupServer(fetchImpl?: typeof fetch, maxResponseChars = 2_000) {
  const rawSpec = {
    openapi: "3.0.0",
    info: { title: "Widget API", version: "1.0.0" },
    servers: [{ url: "https://api.widgets.test" }],
    paths: {
      "/widgets": {
        get: {
          operationId: "listWidgets",
          summary: "List widgets",
          tags: ["widgets"],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  const { processed, metadata } = await ingestSpec({ apiId: "widgets", spec: rawSpec });
  const executor = createWorkerExecutor(env as unknown as Env, 5_000);
  const handler = createMcpHandler(() =>
    createMcpServer({
      spec: processed,
      meta: metadata,
      auth: { kind: "api-key", value: "w_tok" },
      searchExecutor: executor,
      executeExecutor: executor,
      maxResponseChars,
      requestLimits: fetchImpl ? { fetchImpl } : undefined,
    })
  );
  return handler;
}

async function rpc(handler: ReturnType<typeof createMcpHandler>, body: unknown, modern = true) {
  const req = new Request("https://cm.dee.ad/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(
      modern
        ? {
            jsonrpc: "2.0",
            id: 1,
            ...(body as Record<string, unknown>),
            params: {
              ...((body as { params?: Record<string, unknown> }).params ?? {}),
              _meta: { "modelcontextprotocol.io/protocolVersion": "2026-07-28" },
            },
          }
        : { jsonrpc: "2.0", id: 1, ...(body as Record<string, unknown>) }
    ),
  });
  const res = await handler.fetch(req);
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data: "));
    return { status: res.status, json: dataLine ? JSON.parse(dataLine.slice(6)) : text };
  }
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe("Code Mode v2 MCP server", () => {
  it("lists search and execute with v2 tool annotations and truncate option", async () => {
    const handler = await setupServer();
    const { status, json } = await rpc(handler, { method: "tools/list", params: {} }, false);
    expect(status).toBe(200);
    const tools = json.result.tools as Array<{ name: string; annotations?: Record<string, unknown>; inputSchema: { properties: Record<string, unknown> } }>;
    expect(tools.map((t) => t.name)).toEqual(["search", "execute"]);
    expect(tools[0].annotations?.readOnlyHint).toBe(true);
    expect(tools[1].annotations?.destructiveHint).toBe(true);
    expect(tools[0].inputSchema.properties).toHaveProperty("truncate");
  });

  it("supports codemode.spec(), codemode.getSpec(), trailing semicolons, and error propagation", async () => {
    const handler = await setupServer();

    const r1 = await rpc(
      handler,
      {
        method: "tools/call",
        params: {
          name: "search",
          arguments: { code: "async () => { const s = await codemode.spec(); return s.operations.map(o => o.operationId); };" },
        },
      },
      false
    );
    expect(r1.json.result.isError).toBeUndefined();
    expect(JSON.parse(r1.json.result.content[0].text)).toEqual(["listWidgets"]);

    const r2 = await rpc(
      handler,
      {
        method: "tools/call",
        params: {
          name: "search",
          arguments: { code: "async () => (await codemode.getSpec()).apiId" },
        },
      },
      false
    );
    expect(r2.json.result.content[0].text).toBe("widgets");

    const rErr = await rpc(
      handler,
      {
        method: "tools/call",
        params: {
          name: "search",
          arguments: { code: "async () => { throw new Error('boom'); }" },
        },
      },
      false
    );
    expect(rErr.json.result.isError).toBe(true);
    expect(rErr.json.result.content[0].text).toContain("boom");
  });

  it.each([
    ["URL in a string", 'async () => "https://example.com"', "https://example.com"],
    ["URL in a template literal", "async () => `https://${'example.com'}//x`", "https://example.com//x"],
    ["regex with \\/\\/", 'async () => String(/https:\\/\\//.test("https://a"))', "true"],
    ["statement with a URL", 'return "https://example.com"', "https://example.com"],
    ["real trailing comment", "async () => 'one' // done", "one"],
    ["trailing semicolon then comment", "async () => { return 'two'; }; // done", "two"],
    ["only a comment", "// nothing to do", "undefined"],
    ["IIFE", "(async () => { return 'iife' })()", "iife"],
    ["IIFE with trailing semicolon", "(async () => { return 'iife' })();", "iife"],
    ["function declaration then return", "function helper(x) { return x * 2 }\nreturn helper(21)", "42"],
    ["async function declaration then return await", "async function main() { return 'm' }\nreturn await main();", "m"],
    ["async function declaration then call", "async function main() { return 'm' }\nmain()", "m"],
    // A declaration named like a global runs the script's own function, as on the Worker.
    ["function named atob", "function atob(s) { return 'mine' }\nreturn atob('aGk=')", "mine"],
    ["function named String", "function String(x) { return 'mine' }\nreturn String(1)", "mine"],
    ["async function named fetch", "async function fetch() { return 'mine' }\nreturn await fetch('https://example.com')", "mine"],
    ["function named console", "function console() { return 'mine' }\nreturn console()", "mine"],
    ["function named globalThis", "function globalThis() { return 'mine' }\nreturn globalThis()", "mine"],
    ["async function named setTimeout", "async function setTimeout() { return 'mine' }\nreturn await setTimeout()", "mine"],
    ["ordinary helper next to a global of the same family", "function toBase64(s) { return btoa(s) }\nreturn toBase64('hi')", "aGk="],
  ])("runs ordinary script shapes in the Worker: %s", async (_name, code, expected) => {
    const handler = await setupServer();
    const res = await rpc(handler, { method: "tools/call", params: { name: "search", arguments: { code } } }, false);
    expect(res.json.result.isError, res.json.result.content[0].text).toBeFalsy();
    expect(res.json.result.content[0].text).toBe(expected);
  });

  it("executes requests and truncates large JSON structurally while honoring truncate: false", async () => {
    const largeList = Array.from({ length: 120 }, (_, i) => ({ id: i, label: `widget-${i}-${"a".repeat(30)}` }));
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ items: largeList }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const handler = await setupServer(mockFetch, 600);
    const truncated = await rpc(
      handler,
      {
        method: "tools/call",
        params: {
          name: "execute",
          arguments: { code: "async () => (await codemode.request({ operationId: 'listWidgets' })).data" },
        },
      },
      false
    );
    const truncText = truncated.json.result.content[0].text as string;
    // Structural truncation always emits valid JSON with a truncation marker.
    const parsedTrunc = JSON.parse(truncText) as { items: unknown[] };
    expect(Array.isArray(parsedTrunc.items)).toBe(true);
    expect(truncText).toContain("--- TRUNCATED ---");

    const full = await rpc(
      handler,
      {
        method: "tools/call",
        params: {
          name: "execute",
          arguments: {
            code: "async () => (await codemode.request({ operationId: 'listWidgets' })).data",
            truncate: false,
          },
        },
      },
      false
    );
    const parsedFull = JSON.parse(full.json.result.content[0].text) as { items: unknown[] };
    expect(parsedFull.items).toHaveLength(120);
  });

  it("gives each execute() run its own request budget on a long-lived server", async () => {
    const { processed, metadata } = await ingestSpec({
      apiId: "budget",
      spec: { openapi: "3.0.0", info: { title: "B", version: "1" }, servers: [{ url: "https://api.b.test" }], paths: { "/w": { get: { operationId: "w" } } } },
    });
    const mockFetch: typeof fetch = async () => Response.json({ ok: true });
    // One server for the whole session, like the stdio CLI.
    const server = createMcpServer({
      spec: processed,
      meta: metadata,
      auth: { kind: "api-key", value: "k" },
      searchExecutor: createWorkerExecutor(env as unknown as Env, 5_000),
      executeExecutor: createWorkerExecutor(env as unknown as Env, 5_000),
      maxRequests: 1,
      requestLimits: { fetchImpl: mockFetch },
    });
    const handler = createMcpHandler(() => server);
    for (let run = 0; run < 2; run++) {
      const res = await rpc(
        handler,
        { method: "tools/call", params: { name: "execute", arguments: { code: "async () => (await codemode.request({ operationId: 'w' })).status" } } },
        false
      );
      expect(res.json.result.isError, `run ${run}: ${res.json.result.content[0].text}`).toBeFalsy();
    }
  });
});
