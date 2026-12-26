import { describe, it, expect } from "vitest";
import { formatCodeResult } from "../src/code-utils.js";
import {
  DEFAULT_WORKER_RESOURCE_LIMITS,
  NodeWorkerExecutor,
  resolveProviderMethod,
} from "../src/node-executor.js";

describe("formatCodeResult truncation hardening", () => {
  it("strictly respects maxChars on an object with 500 long keys", () => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < 500; i++) {
      obj[`very_long_property_key_name_${String(i).padStart(4, "0")}_payload`] = `value_${i}_${"x".repeat(20)}`;
    }

    const out = formatCodeResult(obj, 1_000, true);
    expect(out.length).toBeLessThanOrEqual(1_000);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed["--- TRUNCATED ---"]).toBeTypeOf("string");
    expect(String(parsed["--- TRUNCATED ---"])).toMatch(/keys omitted/);

    // Keys with JSON escape characters also strictly stay within maxChars.
    const escapedKeysObj: Record<string, string> = {};
    for (let i = 0; i < 300; i++) {
      escapedKeysObj[`k_"quote"\\slash\nline_${i}`] = `v_${i}`;
    }
    const escapedOut = formatCodeResult(escapedKeysObj, 400, true);
    expect(escapedOut.length).toBeLessThanOrEqual(400);
    expect(() => JSON.parse(escapedOut)).not.toThrow();
  });

  it("strictly respects small maxChars across objects, arrays, strings, and huge keys", () => {
    const hugeKeyObj = { [`k_${"a".repeat(2_000)}`]: "val", short: 1 };
    const manyKeysObj: Record<string, number> = {};
    for (let i = 0; i < 200; i++) manyKeysObj[`key_${i}_${"z".repeat(25)}`] = i;
    const bigArray = Array.from({ length: 200 }, (_, i) => ({ id: i, text: "b".repeat(40) }));
    const bigString = "s".repeat(5_000);

    for (const limit of [2, 10, 20, 35, 60, 100, 250, 600]) {
      for (const sample of [hugeKeyObj, manyKeysObj, bigArray]) {
        const out = formatCodeResult(sample, limit, true);
        expect(out.length, `limit=${limit}`).toBeLessThanOrEqual(limit);
        expect(() => JSON.parse(out)).not.toThrow();
      }
      const strOut = formatCodeResult(bigString, limit, true);
      expect(strOut.length, `string limit=${limit}`).toBeLessThanOrEqual(limit);
    }

    expect(formatCodeResult(manyKeysObj, 0, true)).toBe("");
    expect(formatCodeResult(manyKeysObj, 1, true).length).toBeLessThanOrEqual(1);
  });

  it("truncates large objects without quadratic slowdown", () => {
    const large: Record<string, { data: string; tags: string[] }> = {};
    for (let i = 0; i < 1_500; i++) {
      large[`item_${String(i).padStart(4, "0")}_${"k".repeat(16)}`] = {
        data: "v".repeat(200),
        tags: ["alpha", "beta", "gamma"],
      };
    }

    const start = performance.now();
    const out = formatCodeResult(large, 1_000, true);
    const elapsedMs = performance.now() - start;

    expect(out.length).toBeLessThanOrEqual(1_000);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("preserves full output when truncate is false and valid small values untouched", () => {
    const small = { a: 1, b: "ok" };
    expect(JSON.parse(formatCodeResult(small, 1_000, true))).toEqual(small);

    const many: Record<string, number> = {};
    for (let i = 0; i < 100; i++) many[`k${i}`] = i;
    const full = formatCodeResult(many, 100, false);
    expect(full.length).toBeGreaterThan(100);
    expect(JSON.parse(full)).toEqual(many);
  });

  it("normalizes sparse array holes to null without throwing", () => {
    const sparse = [1, , 3];
    const sparseOut = formatCodeResult(sparse, 100, true);
    expect(JSON.parse(sparseOut)).toEqual([1, null, 3]);

    const emptySlotsOut = formatCodeResult(new Array(5), 100, true);
    expect(JSON.parse(emptySlotsOut)).toEqual([null, null, null, null, null]);

    const deleted = [10, 20, 30];
    delete deleted[1];
    const deletedOut = formatCodeResult(deleted, 100, true);
    expect(JSON.parse(deletedOut)).toEqual([10, null, 30]);
  });
});

describe("NodeWorkerExecutor prototype-chain RPC hardening", () => {
  it.each(["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"])(
    "rejects inherited method %s on provider namespace without crashing",
    async (method) => {
      const executor = new NodeWorkerExecutor(5_000);
      const out = await executor.execute(
        `async () => {
          try {
            const val = await codemode[${JSON.stringify(method)}]();
            return { called: true, val };
          } catch (err) {
            return { called: false, error: err.message };
          }
        }`,
        [{ name: "codemode", fns: { ping: async () => "pong" } }]
      );

      expect(out.error).toBeUndefined();
      expect(out.result).toEqual({
        called: false,
        error: `Unknown codemode function: ${method}`,
      });
    }
  );

  it("still dispatches valid own provider methods", async () => {
    const executor = new NodeWorkerExecutor(5_000);
    const out = await executor.execute(
      `async () => await codemode.ping({ ok: true })`,
      [{ name: "codemode", fns: { ping: async (x) => ({ pong: x }) } }]
    );
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual({ pong: { ok: true } });
  });

  it("rejects prototype-chain provider and method lookups in resolveProviderMethod", () => {
    const providers = {
      codemode: {
        ping: async () => "pong",
        notAFn: "nope" as unknown as (...args: unknown[]) => Promise<unknown>,
      },
    };

    for (const badProvider of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
      expect(resolveProviderMethod(providers, badProvider, "defineProperty")).toBeUndefined();
      expect(resolveProviderMethod(providers, badProvider, "toString")).toBeUndefined();
      expect(resolveProviderMethod(providers, badProvider, "call")).toBeUndefined();
    }
    for (const badMethod of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "notAFn"]) {
      expect(resolveProviderMethod(providers, "codemode", badMethod)).toBeUndefined();
    }
    expect(resolveProviderMethod(providers, null, "ping")).toBeUndefined();
    expect(resolveProviderMethod(providers, "codemode", 123)).toBeUndefined();
    expect(resolveProviderMethod(providers, "codemode", "ping")).toBe(providers.codemode.ping);
  });
});

describe("NodeWorkerExecutor resourceLimits and OOM isolation", () => {
  it("applies sensible default resourceLimits and allows overrides", () => {
    const defaultExec = new NodeWorkerExecutor(5_000);
    expect(defaultExec.resourceLimits).toEqual(DEFAULT_WORKER_RESOURCE_LIMITS);
    expect(defaultExec.resourceLimits.maxOldGenerationSizeMb).toBe(128);
    expect(defaultExec.resourceLimits.maxYoungGenerationSizeMb).toBe(32);
    expect(defaultExec.resourceLimits.codeRangeSizeMb).toBe(16);
    expect(defaultExec.resourceLimits.stackSizeMb).toBe(4);

    const customExec = new NodeWorkerExecutor(5_000, {
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 12 },
    });
    expect(customExec.resourceLimits.maxOldGenerationSizeMb).toBe(48);
    expect(customExec.resourceLimits.maxYoungGenerationSizeMb).toBe(12);
    expect(customExec.resourceLimits.codeRangeSizeMb).toBe(16);
    expect(customExec.resourceLimits.stackSizeMb).toBe(4);
  });

  it("terminates a memory-bomb script cleanly with an error without crashing the host", async () => {
    const executor = new NodeWorkerExecutor(10_000, {
      resourceLimits: { maxOldGenerationSizeMb: 24, maxYoungGenerationSizeMb: 8 },
    });

    const out = await executor.execute(
      `async () => {
        const chunks = [];
        while (true) {
          chunks.push("x".repeat(1024 * 1024));
        }
      }`,
      []
    );

    expect(out.result).toBeUndefined();
    expect(out.error).toBeDefined();
    expect(out.error).toMatch(/memory limit|heap out of memory/i);

    // Host remains healthy and subsequent runs succeed.
    const followUp = await executor.execute(`async () => 40 + 2`, []);
    expect(followUp.error).toBeUndefined();
    expect(followUp.result).toBe(42);
  });
});
