import { describe, it, expect } from "vitest";
import { NodeWorkerExecutor } from "../src/node-executor.js";

describe("NodeWorkerExecutor (worker_threads sandbox)", () => {
  it("hides host process.env secrets and dispatches RPC calls cleanly", async () => {
    process.env.UCMCP_AUTH_VALUE = "super-secret-token";
    try {
      const executor = new NodeWorkerExecutor(5_000);
      const out = await executor.execute(
        `async () => {
          console.log("calling host");
          const envVal = typeof process !== "undefined" ? process.env.UCMCP_AUTH_VALUE : undefined;
          const ping = await codemode.ping({ n: 42 });
          return { envVal: envVal ?? null, ping };
        };`,
        [{ name: "codemode", fns: { ping: async (input) => ({ echo: input }) } }]
      );

      expect(out.error).toBeUndefined();
      expect(out.result).toEqual({ envVal: null, ping: { echo: { n: 42 } } });
      expect(out.logs).toEqual(["calling host"]);
    } finally {
      delete process.env.UCMCP_AUTH_VALUE;
    }
  });

  it("terminates synchronous infinite loops cleanly on timeout", async () => {
    const executor = new NodeWorkerExecutor(250);
    const out = await executor.execute("async () => { while (true) {} }", []);
    expect(out.error).toMatch(/timed out/i);
  });

  it("isolates console logs across concurrent executions", async () => {
    const executor = new NodeWorkerExecutor(5_000);
    const [a, b] = await Promise.all([
      executor.execute('async () => { console.log("alpha"); return "a"; }', []),
      executor.execute('async () => { console.log("beta"); return "b"; }', []),
    ]);
    expect(a.logs).toEqual(["alpha"]);
    expect(b.logs).toEqual(["beta"]);
  });
  it("gives sandbox code no Node host access (fs, network, process)", async () => {
    const executor = new NodeWorkerExecutor(5_000);
    const out = await executor.execute(
      `async () => {
        const viaCtor = (f) => { try { return f.constructor.constructor("return typeof process")(); } catch { return "blocked"; } };
        let rpcErr;
        try { await codemode.boom(); } catch (e) { rpcErr = viaCtor(e); }
        Error.prepareStackTrace = (_e, sites) => sites.map((s) => { const f = s.getFunction(); return f ? viaCtor(f) : null; });
        const stack = new Error().stack;
        return {
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          globalThis: viaCtor(globalThis),
          ns: viaCtor(codemode.ping),
          rpcErr,
          stack: stack.filter((x) => x === "object"),
        };
      };`,
      [{ name: "codemode", fns: { ping: async () => 1, boom: async () => { throw new Error("x"); } } }]
    );
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual({
      process: "undefined",
      require: "undefined",
      fetch: "undefined",
      globalThis: "undefined",
      ns: "undefined",
      rpcErr: "undefined",
      stack: [],
    });
  });
});
