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
});
