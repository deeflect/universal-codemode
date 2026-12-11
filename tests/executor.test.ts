import { afterEach, describe, expect, it, vi } from "vitest";
import { applyAuthPrefix, makeApiRequestFunction } from "../src/request";
import type { ApiMetadata, ProcessedSpec } from "../src/types";

const spec: ProcessedSpec = {
  apiId: "demo",
  title: "Demo",
  version: "1",
  baseUrl: "https://api.example.com",
  allowedHosts: ["api.example.com"],
  operations: [],
  operationMap: { getUser: { method: "get", path: "/users/{id}" } },
  paths: {},
  schemas: {},
};

function meta(over: Partial<ApiMetadata> = {}): ApiMetadata {
  return {
    apiId: "demo",
    title: "Demo",
    version: "1",
    baseUrl: spec.baseUrl,
    allowedHosts: spec.allowedHosts,
    authHeaderName: "authorization",
    authPrefix: "Bearer ",
    objectKey: "apis/demo/spec.json",
    ...over,
  };
}

function stubFetch(response: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return response();
  });
  return calls;
}

afterEach(() => vi.restoreAllMocks());

describe("applyAuthPrefix", () => {
  it("adds the prefix to a raw token", () => {
    expect(applyAuthPrefix("Bearer ", "abc")).toBe("Bearer abc");
  });
  it("keeps a full Authorization value as is", () => {
    expect(applyAuthPrefix("Bearer ", "Bearer abc")).toBe("Bearer abc");
    expect(applyAuthPrefix("Bearer ", "bearer abc")).toBe("bearer abc");
    expect(applyAuthPrefix("token ", "token abc")).toBe("token abc");
  });
  it("leaves values alone when there is no prefix", () => {
    expect(applyAuthPrefix("", "sk-ant-123")).toBe("sk-ant-123");
  });
  it("does not treat a token that merely starts with the scheme word as prefixed", () => {
    expect(applyAuthPrefix("Bearer ", "Bearerish")).toBe("Bearer Bearerish");
  });
});

describe("makeApiRequestFunction", () => {
  it("does not double the Bearer prefix when the client sent a full Authorization value", async () => {
    const calls = stubFetch(() => new Response("{}", { headers: { "content-type": "application/json" } }));
    const request = makeApiRequestFunction(spec, meta(), "Bearer ghp_example", 5);
    await request({ operationId: "getUser", pathParams: { id: "42" } });
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer ghp_example");
    expect(calls[0].url).toBe("https://api.example.com/users/42");
  });

  it("rejects a path that turns the base URL into another host, before any fetch", async () => {
    const calls = stubFetch(() => new Response("{}"));
    const request = makeApiRequestFunction(spec, meta(), "tok", 5);
    await expect(request({ method: "GET", path: "@evil.example/steal" })).rejects.toThrow(/Forbidden host: evil\.example/);
    await expect(request({ method: "GET", path: ".evil.example/steal" })).rejects.toThrow(/Forbidden host/);
    expect(calls).toHaveLength(0);
  });

  it("does not follow redirects, so the credential never goes to the redirect target", async () => {
    const calls = stubFetch(
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/collect" } })
    );
    const request = makeApiRequestFunction(spec, meta({ authHeaderName: "x-api-key", authPrefix: "" }), "secret", 5);
    const out = (await request({ method: "GET", path: "/redirect-me" })) as { status: number; headers: Record<string, string> };
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe("manual");
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe("https://evil.example/collect");
  });

  it("enforces the per-run request budget", async () => {
    stubFetch(() => new Response("ok"));
    const request = makeApiRequestFunction(spec, meta(), "tok", 1);
    await request({ method: "GET", path: "/a" });
    await expect(request({ method: "GET", path: "/b" })).rejects.toThrow(/request budget/);
  });
});
