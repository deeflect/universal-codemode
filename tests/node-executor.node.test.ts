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

describe("NodeWorkerExecutor standard globals (parity with the Worker runtime)", () => {
  const run = (code: string, fns: Record<string, (input: unknown) => Promise<unknown>> = {}) =>
    new NodeWorkerExecutor(5_000).execute(code, [{ name: "codemode", fns }]);

  it("has timers, URL, encoding, base64, structuredClone, AbortController and crypto", async () => {
    const out = await run(`async () => {
      const order = [];
      await new Promise((r) => setTimeout(() => { order.push("timeout"); r(); }, 5));
      queueMicrotask(() => order.push("micro"));
      let ticks = 0;
      await new Promise((r) => { const id = setInterval(() => { if (++ticks === 3) { clearInterval(id); r(); } }, 1); });
      const cleared = await new Promise((r) => { const id = setTimeout(() => r("fired"), 1); clearTimeout(id); setTimeout(() => r("cleared"), 5); });
      const url = new URL("a b?x=1#h", "https://example.com:8443/base/");
      url.searchParams.append("y", "2 3");
      const params = new URLSearchParams({ a: "1", b: "x&y" });
      params.append("a", "2");
      const bytes = new TextEncoder().encode("héllo ✓");
      const ctrl = new AbortController();
      let heard = null;
      ctrl.signal.addEventListener("abort", () => { heard = ctrl.signal.reason; });
      ctrl.abort("stop");
      const original = { d: new Date(0), m: new Map([["k", new Uint8Array([1, 2])]]), s: new Set([1]) };
      const copy = structuredClone(original);
      const random = crypto.getRandomValues(new Uint8Array(8));
      return {
        order, ticks, cleared,
        href: url.href, host: url.host, path: url.pathname, search: url.search, hash: url.hash, origin: url.origin,
        params: params.toString(), getAll: params.getAll("a"), parsed: new URLSearchParams("?q=a%20b&q=c").getAll("q"),
        canParse: [URL.canParse("https://x.y"), URL.canParse("nope")],
        bytes: Array.from(bytes), text: new TextDecoder().decode(bytes),
        b64: btoa("hi!"), unb64: atob("aGkh"),
        aborted: ctrl.signal.aborted, heard,
        clone: [copy !== original, copy.d.getTime(), copy.m.get("k") instanceof Uint8Array, copy.m.get("k") !== original.m.get("k"), copy.s.has(1)],
        random: random instanceof Uint8Array && random.length === 8,
        uuid: /^[0-9a-f-]{36}$/.test(crypto.randomUUID()),
      };
    };`);
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual({
      order: ["timeout", "micro"], ticks: 3, cleared: "cleared",
      href: "https://example.com:8443/base/a%20b?x=1&y=2+3#h", host: "example.com:8443", path: "/base/a%20b",
      search: "?x=1&y=2+3", hash: "#h", origin: "https://example.com:8443",
      params: "a=1&b=x%26y&a=2", getAll: ["1", "2"], parsed: ["a b", "c"],
      canParse: [true, false],
      bytes: [104, 195, 169, 108, 108, 111, 32, 226, 156, 147], text: "héllo ✓",
      b64: "aGkh", unb64: "hi!",
      aborted: true, heard: "stop",
      clone: [true, 0, true, true, true],
      random: true, uuid: true,
    });
  });

  it("round-trips binary and dates between providers and sandbox code", async () => {
    let received: unknown;
    const out = await run(
      `async () => {
        const got = await codemode.read();
        await codemode.write({ bytes: new Uint8Array([9, 8, 7]), buf: new Uint16Array([513]).buffer });
        return { isU8: got.bytes instanceof Uint8Array, bytes: Array.from(got.bytes), isBuf: got.buf instanceof ArrayBuffer,
          bufLen: got.buf.byteLength, f32: got.f32 instanceof Float32Array && got.f32[0] === 1.5, isDate: got.when instanceof Date,
          out: new Uint8Array([1, 2, 255]), when: new Date(5) };
      };`,
      {
        read: async () => ({ bytes: new Uint8Array([1, 2, 3]), buf: new ArrayBuffer(4), f32: new Float32Array([1.5]), when: new Date(0) }),
        write: async (input) => { received = input; return null; },
      }
    );
    expect(out.error).toBeUndefined();
    const result = out.result as Record<string, unknown>;
    expect(result).toMatchObject({ isU8: true, bytes: [1, 2, 3], isBuf: true, bufLen: 4, f32: true, isDate: true });
    expect(result.out).toBeInstanceOf(Uint8Array);
    expect(Array.from(result.out as Uint8Array)).toEqual([1, 2, 255]);
    expect(result.when).toEqual(new Date(5));
    const sent = received as { bytes: Uint8Array; buf: ArrayBuffer };
    expect(sent.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(sent.bytes)).toEqual([9, 8, 7]);
    expect(sent.buf).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint16Array(sent.buf))).toEqual([513]);
  });

  it("still blocks the classic escapes through every new global", async () => {
    const out = await run(
      `async () => {
        const viaCtor = (f) => { try { return f.constructor.constructor("return typeof process")(); } catch { return "blocked"; } };
        const viaProto = (e) => { try { return Object.getPrototypeOf(e).constructor.constructor("return typeof process")(); } catch { return "blocked"; } };
        const caught = (fn) => { try { fn(); return "no error"; } catch (e) { return [viaCtor(e), viaProto(e)]; } };
        const self = (() => { try { return this.constructor.constructor("return typeof process")(); } catch { return "blocked"; } })();
        const fromTimer = await new Promise((r) => setTimeout(function () {
          Error.prepareStackTrace = (_e, sites) => sites.map((s) => { const f = s.getFunction(); return f ? viaCtor(f) : null; });
          const stack = new Error().stack;
          Error.prepareStackTrace = undefined;
          r(stack.filter((x) => x === "object").length);
        }, 1));
        const caller = await new Promise((r) => setTimeout(function cb() { r(typeof cb.caller === "function" ? viaCtor(cb.caller) : "none"); }, 1));
        const hostile = { toString() {
          Error.prepareStackTrace = (_e, sites) => sites.map((s) => { const f = s.getFunction(); return f ? viaCtor(f) : null; });
          const stack = new Error().stack;
          Error.prepareStackTrace = undefined;
          hostile.leaks = stack.filter((x) => x === "object").length;
          return "https://x.y/";
        } };
        new URL(hostile);
        const result = await codemode.data();
        return {
          self,
          globals: [setTimeout, clearTimeout, setInterval, queueMicrotask, URL, URLSearchParams, TextEncoder, TextDecoder,
            atob, btoa, structuredClone, AbortController, AbortSignal, crypto.getRandomValues, crypto.randomUUID].map(viaCtor),
          instances: [new URL("https://x.y"), new URLSearchParams("a=1"), new TextEncoder().encode("x"), new AbortController().signal, crypto].map(viaCtor),
          errors: [caught(() => new URL("nope")), caught(() => atob("%%%")), caught(() => new TextDecoder("nope")),
            caught(() => structuredClone(() => 1)), caught(() => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([255])))],
          fromTimer, caller, hostileLeaks: hostile.leaks,
          providerResult: [viaCtor(result), viaCtor(result.bytes), viaCtor(result.when)],
        };
      };`,
      { data: async () => ({ bytes: new Uint8Array([1]), when: new Date(0) }) }
    );
    expect(out.error).toBeUndefined();
    const r = out.result as Record<string, unknown>;
    const leaked = JSON.stringify(r).includes('"object"');
    expect(leaked, JSON.stringify(r)).toBe(false);
    expect(r.errors).toEqual(Array(5).fill(["undefined", "undefined"]));
    expect(r.fromTimer).toBe(0);
    expect(r.hostileLeaks).toBe(0);
  });
});

// `//` inside literals must survive; a real trailing comment must not break the wrapper.
const COMMENT_CASES: [string, string, unknown][] = [
  ["URL in a string", 'async () => "https://example.com"', "https://example.com"],
  ["URL in a template literal", "async () => `https://${'example.com'}//x`", "https://example.com//x"],
  ["regex with \\/\\/", 'async () => /https:\\/\\//.test("https://a")', true],
  ["split URL string", 'async () => "https:" + "//api.example.com"', "https://api.example.com"],
  ["statement with a URL", 'return "https://example.com"', "https://example.com"],
  ["real trailing comment", "async () => 1 // done", 1],
  ["trailing semicolon then comment", "async () => { return 2; }; // done", 2],
  ["statement with a trailing comment", "return 3 // done", 3],
  ["only a comment", "// nothing to do", undefined],
  ["IIFE", "(async () => { return 'iife' })()", "iife"],
  ["IIFE with trailing semicolon", "(async () => { return 'iife' })();", "iife"],
];

// The shapes from tests/mcp.test.ts that the Worker runs.
const DECLARATION_CASES: [string, string, unknown][] = [
  ["function declaration then return", "function helper(x) { return x * 2 }\nreturn helper(21)", 42],
  ["async function declaration then return await", "async function main() { return 'm' }\nreturn await main();", "m"],
  ["async function declaration then call", "async function main() { return 'm' }\nmain()", "m"],
  ["a lone function declaration is called", "async function main() { return 'lone' }", "lone"],
    // A declaration named like a global runs the script's own function, as on the Worker.
    ["function named atob", "function atob(s) { return 'mine' }\nreturn atob('aGk=')", "mine"],
    ["function named String", "function String(x) { return 'mine' }\nreturn String(1)", "mine"],
    ["async function named fetch", "async function fetch() { return 'mine' }\nreturn await fetch('https://example.com')", "mine"],
    ["function named console", "function console() { return 'mine' }\nreturn console()", "mine"],
    ["function named globalThis", "function globalThis() { return 'mine' }\nreturn globalThis()", "mine"],
    ["async function named setTimeout", "async function setTimeout() { return 'mine' }\nreturn await setTimeout()", "mine"],
    ["ordinary helper next to a global of the same family", "function toBase64(s) { return btoa(s) }\nreturn toBase64('hi')", "aGk="],
];

describe("NodeWorkerExecutor function declarations", () => {
  it.each(DECLARATION_CASES)("%s", async (_name, code, expected) => {
    const out = await new NodeWorkerExecutor(5_000).execute(code, []);
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual(expected);
  });
});

describe("NodeWorkerExecutor wrapper", () => {
  it.each([
    "}); globalThis.x = 1; (() => {",
    "}); codemode.hit(); (() => {",
    "})(); codemode.hit(); (async () => {",
    "async () => 1\n}); codemode.hit(); (() => {",
  ])("a script that closes the wrapper early fails to compile as a whole: %s", async (code) => {
    let hits = 0;
    const out = await new NodeWorkerExecutor(5_000).execute(code, { hit: async () => ++hits });
    expect(out.error).toMatch(/Single function literal|Unexpected/); // V8 parses the body on its own
    expect(hits).toBe(0);
  });
});

describe("NodeWorkerExecutor one-line scripts with //", () => {
  it.each(COMMENT_CASES)("%s", async (_name, code, expected) => {
    const out = await new NodeWorkerExecutor(5_000).execute(code, []);
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual(expected);
  });
});

describe("NodeWorkerExecutor async timer callbacks", () => {
  it("logs a rejected async callback like a sync throw and keeps the run and its logs", async () => {
    const out = await new NodeWorkerExecutor(5_000).execute(
      `async () => {
        console.log("before");
        setTimeout(async () => { throw new Error("late"); }, 1);
        setTimeout(() => { throw new Error("sync"); }, 10);
        await new Promise((r) => setTimeout(r, 30));
        console.log("after");
        return "main ok";
      }`,
      []
    );
    expect(out.error).toBeUndefined();
    expect(out.result).toBe("main ok");
    expect(out.logs).toEqual(["before", "Uncaught Error: late", "Uncaught Error: sync", "after"]);
  });
});

describe("NodeWorkerExecutor script shapes the Worker also accepts or refuses clearly", () => {
  it.each([
    ["nameless async function", "async function () { return 'anon' }", "anon"],
    ["nameless function", "function () { return 1 + 1 }", 2],
    ["nameless function with a trailing line comment", "function () { return 4 } // done", 4],
    ["nameless function with a trailing semicolon", "async function () { return await codemode.ping() };", "pong"],
    ["fenced script with a language", "```js\nreturn 1 + 1\n```", 2],
    ["bare fence around an arrow", "```\nasync () => 5\n```", 5],
    ["fence with trailing whitespace", "```typescript\nconst x = 3;\nreturn x\n```\n  ", 3],
    // ordinary shapes next to the new ones keep working
    ["arrow", "async () => 7", 7],
    ["template literal body", "return `a${1}b`", "a1b"],
    ["declaration then return", "function f() { return 9 }\nreturn f()", 9],
    ["backticks inside a script that is not fenced", "const s = '```';\nreturn s", "```"],
    ["moderately nested parentheses", `return ${"(".repeat(100)}1${")".repeat(100)}`, 1],
  ])("%s", async (_name, code, expected) => {
    const out = await new NodeWorkerExecutor(5_000).execute(code, { ping: async () => "pong" });
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual(expected);
  });

  it("returns a clear error, not an empty result, when a script is too deep to analyze", async () => {
    const code = `async () => { return ${"(".repeat(5000)}1${")".repeat(5000)} }`;
    const out = await new NodeWorkerExecutor(5_000).execute(code, []);
    expect(out.error).toMatch(/too deeply nested/);
    expect(out.result).toBeUndefined();
  });
});
