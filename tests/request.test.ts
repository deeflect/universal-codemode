import { describe, it, expect } from "vitest";
import { makeApiRequestFunction } from "../src/request.js";
import type { ApiMetadata, ProcessedSpec } from "../src/types.js";

const SPEC: ProcessedSpec = {
  apiId: "demo",
  title: "Demo API",
  version: "1.0.0",
  baseUrl: "https://api.example.com/v1",
  allowedHosts: ["api.example.com"],
  operations: [],
  operationMap: {
    getItem: { method: "get", path: "/orgs/{org}/items/{org}" },
    me: { method: "get", path: "/users/@me" },
  },
  paths: {},
  schemas: {},
};

const META: ApiMetadata = {
  apiId: "demo",
  title: "Demo API",
  version: "1.0.0",
  baseUrl: "https://api.example.com/v1",
  allowedHosts: ["api.example.com"],
  authHeaderName: "authorization",
  authPrefix: "Bearer ",
  objectKey: "apis/demo/spec.json",
};

describe("makeApiRequestFunction", () => {
  it("prefixes x-api-key once and passes Authorization through without double prefix", async () => {
    const seen: Array<{ url: string; auth: string | null; redirect: string | undefined }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get("authorization"), redirect: init?.redirect });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const withApiKey = makeApiRequestFunction(SPEC, META, { kind: "api-key", value: "tok_123" }, 5, { fetchImpl: mockFetch });
    await withApiKey({ operationId: "me" });

    const withFullAuth = makeApiRequestFunction(
      SPEC,
      META,
      { kind: "authorization", value: "Bearer tok_123" },
      5,
      { fetchImpl: mockFetch }
    );
    await withFullAuth({ operationId: "me", headers: { authorization: "Bearer spoofed" } });

    expect(seen[0]).toEqual({ url: "https://api.example.com/v1/users/@me", auth: "Bearer tok_123", redirect: "manual" });
    expect(seen[1]).toEqual({ url: "https://api.example.com/v1/users/@me", auth: "Bearer tok_123", redirect: "manual" });
  });

  it("supports empty authPrefix (e.g. Anthropic x-api-key)", async () => {
    let seenKey: string | null = null;
    const mockFetch: typeof fetch = async (_input, init) => {
      seenKey = new Headers(init?.headers).get("x-api-key");
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const meta: ApiMetadata = { ...META, authHeaderName: "x-api-key", authPrefix: "" };
    const req = makeApiRequestFunction(SPEC, meta, { kind: "api-key", value: "sk-ant-1" }, 5, { fetchImpl: mockFetch });
    await req({ method: "GET", path: "/models" });
    expect(seenKey).toBe("sk-ant-1");
  });

  it("replaces all occurrences of pathParams and rejects unresolved placeholders", async () => {
    let seenUrl = "";
    const mockFetch: typeof fetch = async (input) => {
      seenUrl = String(input);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const req = makeApiRequestFunction(SPEC, META, null, 5, { fetchImpl: mockFetch });
    await req({ operationId: "getItem", pathParams: { org: "acme" } });
    expect(seenUrl).toBe("https://api.example.com/v1/orgs/acme/items/acme");

    await expect(req({ operationId: "getItem" })).rejects.toThrow(/Missing pathParams value for \{org\}/);
  });

  it("blocks SSRF scheme injection, protocol-relative paths, basePath traversal, and returns 302 without following", async () => {
    const mockFetch: typeof fetch = async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
    };
    const req = makeApiRequestFunction(SPEC, META, { kind: "api-key", value: "secret" }, 10, { fetchImpl: mockFetch });

    await expect(req({ method: "GET", path: "https://evil.example/steal" })).rejects.toThrow(/relative/);
    await expect(req({ method: "GET", path: "//evil.example/steal" })).rejects.toThrow(/relative/);
    await expect(req({ method: "GET", path: "/../../admin" })).rejects.toThrow(/basePath/);

    const res = (await req({ method: "GET", path: "/redirect" })) as { status: number; headers: Record<string, string> };
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://evil.example/steal");
  });

  it("enforces request budget and caps oversized response bodies", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response("x".repeat(500), { status: 200, headers: { "content-type": "text/plain" } });

    const req = makeApiRequestFunction(SPEC, META, null, 1, { fetchImpl: mockFetch, maxBodyBytes: 100 });
    const first = (await req({ method: "GET", path: "/big" })) as { data: string; truncatedBody?: boolean };
    expect(first.data.length).toBe(100);
    expect(first.truncatedBody).toBe(true);

    await expect(req({ method: "GET", path: "/big" })).rejects.toThrow(/Exceeded request budget/);
  });
});
