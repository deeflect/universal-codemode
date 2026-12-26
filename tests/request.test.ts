import { describe, it, expect, vi } from "vitest";
import { buildTargetUrl, makeApiRequestFunction } from "../src/request.js";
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

  it("blocks private, loopback, metadata, and non-HTTP baseUrls in buildTargetUrl and makeApiRequestFunction even if allowlisted", async () => {
    const cases: Array<{ baseUrl: string; host: string }> = [
      { baseUrl: "http://169.254.169.254", host: "169.254.169.254" },
      { baseUrl: "http://127.0.0.1:8080", host: "127.0.0.1" },
      { baseUrl: "http://10.0.0.1/api", host: "10.0.0.1" },
      { baseUrl: "http://[::1]:8080", host: "[::1]" },
      { baseUrl: "http://[::ffff:127.0.0.1]", host: "[::ffff:7f00:1]" },
      { baseUrl: "http://localhost:3000", host: "localhost" },
      { baseUrl: "http://service.local", host: "service.local" },
      { baseUrl: "http://metadata.google.internal", host: "metadata.google.internal" },
      { baseUrl: "http://2130706433", host: "127.0.0.1" },
      { baseUrl: "file:///etc/passwd", host: "" },
    ];

    const fetchSpy = vi.fn<typeof fetch>();

    for (const { baseUrl, host } of cases) {
      expect(() => buildTargetUrl(baseUrl, "/test", [host]), baseUrl).toThrow(/Forbidden|Unsupported/);

      const poisonedSpec: ProcessedSpec = { ...SPEC, baseUrl, allowedHosts: [host] };
      const poisonedMeta: ApiMetadata = { ...META, baseUrl, allowedHosts: [host] };
      const req = makeApiRequestFunction(poisonedSpec, poisonedMeta, null, 5, { fetchImpl: fetchSpy });
      await expect(req({ method: "GET", path: "/test" }), baseUrl).rejects.toThrow(/Forbidden|Unsupported/);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
