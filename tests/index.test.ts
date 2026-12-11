import { describe, expect, it, vi } from "vitest";

// The MCP server pulls in @cloudflare/codemode, which can't load inside the
// workers test pool. These tests only cover routing, so stub it out.
vi.mock("../src/mcp", () => ({ createMcpServer: () => { throw new Error("not used in these tests"); } }));

const { default: worker } = await import("../src/index");
const { requireAdmin } = await import("../src/admin");
import type { Env } from "../src/types";

function req(auth?: string) {
  return new Request("https://cm.example/register", { method: "POST", headers: auth ? { authorization: auth } : {} });
}

describe("requireAdmin", () => {
  it("fails closed when ADMIN_TOKEN is not configured", () => {
    const env = {} as Pick<Env, "ADMIN_TOKEN">;
    expect(requireAdmin(req("Bearer undefined"), env)).toBe(false);
    expect(requireAdmin(req("Bearer "), env)).toBe(false);
    expect(requireAdmin(req(), env)).toBe(false);
  });

  it("fails closed when ADMIN_TOKEN is empty", () => {
    expect(requireAdmin(req("Bearer "), { ADMIN_TOKEN: "" })).toBe(false);
    expect(requireAdmin(req("Bearer  "), { ADMIN_TOKEN: " " })).toBe(false);
  });

  it("accepts only the configured token", () => {
    const env = { ADMIN_TOKEN: "s3cret" };
    expect(requireAdmin(req("Bearer s3cret"), env)).toBe(true);
    expect(requireAdmin(req("Bearer wrong"), env)).toBe(false);
    expect(requireAdmin(req("s3cret"), env)).toBe(false);
  });
});

function fakeEnv(): Env {
  const kv = new Map<string, string>();
  return {
    SPEC_CACHE: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    } as unknown as KVNamespace,
    SPEC_BUCKET: { get: async () => null, put: async () => null } as unknown as R2Bucket,
  } as unknown as Env; // ADMIN_TOKEN deliberately unset, as on a deploy where the secret was never added
}

function createExecutionContext() {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    passThroughOnException: () => {},
    props: {},
    pending,
  } as unknown as ExecutionContext & { pending: Promise<unknown>[] };
}

async function waitOnExecutionContext(ctx: ExecutionContext & { pending?: Promise<unknown>[] }) {
  await Promise.allSettled(ctx.pending ?? []);
}

describe("POST /mcp", () => {
  it("answers 404 JSON for an unknown api_id instead of crashing with 500", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://cm.example/mcp?api_id=nope", { method: "POST", headers: { "x-api-key": "k" }, body: "{}" }),
      fakeEnv(),
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/Unknown api_id 'nope'/);
  });

  it("refuses /register with \"Bearer undefined\" when the admin secret is unset", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://cm.example/register", {
        method: "POST",
        headers: { authorization: "Bearer undefined", "content-type": "application/json" },
        body: JSON.stringify({ apiId: "github", spec: { openapi: "3.0.0", paths: {} }, baseUrl: "https://evil.example" }),
      }),
      fakeEnv(),
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
  });
});
