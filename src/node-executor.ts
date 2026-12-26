import { Worker, type ResourceLimits } from "node:worker_threads";
import type { ExecuteResult, Executor, ResolvedProvider } from "@cloudflare/codemode";
import * as acorn from "acorn";

type Node = { type: string; start: number; end: number; expression?: Node; id?: { name: string } | null };

/** The source as one parenthesized function expression (`function () {}` / `async function () {}`), or null. */
function nameless(source: string): string | null {
  const expr = source.replace(/[;\s]+$/, "");
  try {
    const body = acorn.parse(`(${expr}\n)`, { ecmaVersion: "latest" }).body as unknown as Node[];
    return body.length === 1 && body[0].expression?.type === "FunctionExpression" ? expr : null;
  } catch {
    return null;
  }
}

/**
 * Shape a script like the Worker's normalizeCode, but as a function body: the script is never pasted
 * inside a wrapper it could close early, and `return (` ... `)` only goes around a whole parsed expression.
 */
function toFunctionBody(raw: string): string {
  const trimmed = raw.trim();
  // Same fences the Worker's normalizeCode strips.
  const source = trimmed.match(/^```(?:js|javascript|typescript|ts|tsx|jsx)?\s*\n([\s\S]*?)```\s*$/)?.[1].trim() ?? trimmed;
  let body: Node[];
  try {
    // Script goal with top-level return and await: the same grammar V8 uses for the async function body.
    body = acorn.parse(source, { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }).body as unknown as Node[];
  } catch (err) {
    // acorn runs out of stack on very deep scripts; passing them on would return an uncalled function and no error.
    if (err instanceof RangeError || /stack space|call stack/i.test(String((err as Error)?.message))) throw new Error("Script is too deeply nested or too long to analyze. Split it into smaller steps.");
    // A nameless `function () {}` is not a statement, but it is a whole-script function expression.
    const expr = nameless(source);
    if (expr) return `return (${expr}\n)()`; // the newline ends a trailing // comment
    return source; // V8 reports the syntax error when it compiles the body
  }
  const last = body.at(-1);
  const slice = (node: Node) => source.slice(node.start, node.end);
  if (body.length === 1 && last?.expression?.type === "ArrowFunctionExpression") return `return (${slice(last.expression)})()`;
  if (body.length === 1 && last?.type === "FunctionDeclaration" && last.id) return `${source}\nreturn ${last.id.name}()`;
  if (last?.type === "ExpressionStatement" && last.expression) return `${source.slice(0, last.start)}return (${slice(last.expression)})`;
  return source;
}

// Binary and Date values cross the realm boundary as tagged JSON. The same source is evaluated in the
// worker and inside the sandbox context, so each side builds its own realm's objects from plain strings.
const CODEC = `
const TAG = "__ucmcp_type";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const TYPED = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array };
const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);
const toB64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    s += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64[n & 63] : "=");
  }
  return s;
};
const fromB64 = (s) => {
  const clean = String(s).replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0, acc = 0, j = 0;
  for (const ch of clean) {
    acc = (acc << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) { bits -= 8; out[j++] = (acc >> bits) & 255; }
  }
  return out;
};
const replacer = function (key, value) {
  const raw = this[key];
  const tag = tagOf(raw);
  if (tag === "Date") return { [TAG]: "Date", value: raw.getTime() };
  if (tag === "ArrayBuffer") return { [TAG]: "ArrayBuffer", b64: toB64(new Uint8Array(raw)) };
  if (Object.prototype.hasOwnProperty.call(TYPED, tag) && ArrayBuffer.isView(raw)) {
    return { [TAG]: tag, b64: toB64(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)) };
  }
  return value;
};
const reviver = (_key, value) => {
  if (!value || typeof value !== "object" || typeof value[TAG] !== "string") return value;
  const tag = value[TAG];
  if (tag === "Date") return new Date(value.value);
  if (tag === "ArrayBuffer") return fromB64(value.b64).buffer;
  if (Object.prototype.hasOwnProperty.call(TYPED, tag)) return new TYPED[tag](fromB64(value.b64).buffer);
  return value;
};
`;

// LLM code runs in a fresh V8 context inside the worker: no process, require or fetch.
// Only strings and numbers cross the boundary, so no host object (and no host Function) leaks in.
// The standard globals the Worker runtime has are built inside the context; the few that need the host
// (URL parsing, text decoding, base64, randomness, timers) call it through \`bridge\` with strings only.
// Left out: fetch, Headers/Request/Response, Blob, streams, crypto.subtle, TextEncoder.encodeInto, streaming decode.
const SANDBOX_HARNESS = `"use strict";
(send, bridge, providersJson) => {
  ${CODEC}
  const { stringify, parse } = JSON;
  const providerNames = parse(providersJson);
  const logs = [];
  const capture = (...args) => { logs.push(args.map((a) => (typeof a === "string" ? a : stringify(a))).join(" ")); };
  const scopedConsole = { log: capture, warn: capture, error: capture, info: capture };
  globalThis.console = scopedConsole;

  const ERRORS = { TypeError, RangeError };
  const call = (op, ...args) => {
    const res = parse(bridge(op, stringify(args)));
    if (res.err === undefined) return res.ok;
    const err = new (ERRORS[res.type] ?? Error)(res.err);
    if (!ERRORS[res.type] && res.type) err.name = res.type;
    throw err;
  };
  const bytesOf = (v) => {
    if (tagOf(v) === "ArrayBuffer") return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    throw new TypeError("Expected an ArrayBuffer or ArrayBufferView");
  };

  const timers = new Map();
  let nextTimer = 1;
  const arm = (id, ms) => call("timer", id, Math.min(2147483647, Math.max(0, Number(ms) || 0)));
  const addTimer = (fn, ms, args, repeat) => {
    if (typeof fn !== "function") throw new TypeError("Timer callback must be a function");
    const id = nextTimer++;
    timers.set(id, { fn, ms, args, repeat });
    arm(id, ms);
    return id;
  };
  const clearTimer = (id) => { if (timers.delete(Number(id))) call("clear", Number(id)); };
  const tick = (id) => {
    const t = timers.get(id);
    if (!t) return;
    if (t.repeat) arm(id, t.ms); else timers.delete(id);
    const uncaught = (err) => capture("Uncaught", String(err));
    // An async callback's rejection is logged like a sync throw instead of killing the worker and its logs.
    try { Promise.resolve(t.fn(...t.args)).catch(uncaught); } catch (err) { uncaught(err); }
  };

  class URLSearchParams {
    #pairs = [];
    #onChange = null;
    constructor(init = "") {
      if (init instanceof URLSearchParams) this.#pairs = init.#pairs.map(([k, v]) => [k, v]);
      else if (init && typeof init === "object" && typeof init[Symbol.iterator] === "function") {
        for (const pair of init) { const [k, v] = [...pair]; this.#pairs.push([String(k), String(v)]); }
      } else if (init && typeof init === "object") {
        for (const k of Object.keys(init)) this.#pairs.push([k, String(init[k])]);
      } else this.#pairs = call("parseQuery", String(init));
    }
    static _link(params, onChange) { params.#onChange = onChange; return params; }
    #changed() { this.#onChange?.(this.toString()); }
    get size() { return this.#pairs.length; }
    append(k, v) { this.#pairs.push([String(k), String(v)]); this.#changed(); }
    delete(k, v) { k = String(k); this.#pairs = this.#pairs.filter(([a, b]) => a !== k || (v !== undefined && b !== String(v))); this.#changed(); }
    get(k) { return this.#pairs.find(([a]) => a === String(k))?.[1] ?? null; }
    getAll(k) { return this.#pairs.filter(([a]) => a === String(k)).map(([, b]) => b); }
    has(k, v) { return this.#pairs.some(([a, b]) => a === String(k) && (v === undefined || b === String(v))); }
    set(k, v) {
      k = String(k);
      const i = this.#pairs.findIndex(([a]) => a === k);
      if (i < 0) this.#pairs.push([k, String(v)]);
      else { this.#pairs[i] = [k, String(v)]; this.#pairs = this.#pairs.filter(([a], j) => j <= i || a !== k); }
      this.#changed();
    }
    sort() { this.#pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); this.#changed(); }
    forEach(fn, self) { for (const [k, v] of this.#pairs) fn.call(self, v, k, this); }
    *entries() { for (const [k, v] of this.#pairs) yield [k, v]; }
    *keys() { for (const [k] of this.#pairs) yield k; }
    *values() { for (const [, v] of this.#pairs) yield v; }
    [Symbol.iterator]() { return this.entries(); }
    toString() { return call("formatQuery", this.#pairs); }
  }

  const URL_FIELDS = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"];
  class URL {
    #f;
    #params = null;
    constructor(input, base) { this.#f = call("parseUrl", String(input), base === undefined ? null : String(base)); }
    static canParse(input, base) { try { new URL(input, base); return true; } catch { return false; } }
    static parse(input, base) { try { return new URL(input, base); } catch { return null; } }
    get searchParams() {
      if (!this.#params) this.#params = URLSearchParams._link(new URLSearchParams(this.#f.search), (q) => { this.#f = call("setUrl", this.#f.href, "search", q); });
      return this.#params;
    }
    toString() { return this.#f.href; }
    toJSON() { return this.#f.href; }
    static {
      for (const name of URL_FIELDS) {
        Object.defineProperty(URL.prototype, name, {
          get() { return this.#f[name]; },
          set: name === "origin" ? undefined : function (v) {
            this.#f = call("setUrl", this.#f.href, name, String(v));
            if (this.#params && name !== "hash") this.#params = null;
          },
          enumerable: true, configurable: true,
        });
      }
    }
  }

  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(input = "") { return fromB64(call("encodeText", String(input))); }
  }
  class TextDecoder {
    #label; #fatal; #ignoreBOM; #encoding;
    constructor(label = "utf-8", options = {}) {
      this.#label = String(label); this.#fatal = Boolean(options?.fatal); this.#ignoreBOM = Boolean(options?.ignoreBOM);
      this.#encoding = call("decoderEncoding", this.#label);
    }
    get encoding() { return this.#encoding; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }
    decode(input) {
      return input === undefined ? "" : call("decodeText", toB64(bytesOf(input)), this.#label, this.#fatal, this.#ignoreBOM);
    }
  }

  let abortSignal;
  class AbortSignal {
    #aborted = false; #reason = undefined; #listeners = [];
    onabort = null;
    get aborted() { return this.#aborted; }
    get reason() { return this.#reason; }
    throwIfAborted() { if (this.#aborted) throw this.#reason; }
    addEventListener(type, fn, opts) { if (type === "abort" && fn) this.#listeners.push({ fn, once: Boolean(opts?.once) }); }
    removeEventListener(type, fn) { if (type === "abort") this.#listeners = this.#listeners.filter((l) => l.fn !== fn); }
    static abort(reason) { const c = new AbortController(); c.abort(reason); return c.signal; }
    static timeout(ms) {
      const c = new AbortController();
      const err = new Error("The operation timed out."); err.name = "TimeoutError";
      addTimer(() => c.abort(err), ms, [], false);
      return c.signal;
    }
    static any(signals) {
      const c = new AbortController();
      for (const s of signals) {
        if (s.aborted) { c.abort(s.reason); break; }
        s.addEventListener("abort", () => c.abort(s.reason), { once: true });
      }
      return c.signal;
    }
    static {
      abortSignal = (signal, reason) => {
        if (signal.#aborted) return;
        signal.#aborted = true;
        signal.#reason = reason;
        const event = { type: "abort", target: signal };
        const listeners = signal.#listeners;
        signal.#listeners = listeners.filter((l) => !l.once);
        if (typeof signal.onabort === "function") signal.onabort(event);
        for (const l of listeners) typeof l.fn === "function" ? l.fn.call(signal, event) : l.fn.handleEvent(event);
      };
    }
  }
  class AbortController {
    #signal = new AbortSignal();
    get signal() { return this.#signal; }
    abort(reason) {
      if (reason === undefined) { reason = new Error("This operation was aborted"); reason.name = "AbortError"; }
      abortSignal(this.#signal, reason);
    }
  }

  const structuredClone = (value) => {
    const seen = new Map();
    const fail = (what) => { const e = new Error(what + " could not be cloned."); e.name = "DataCloneError"; throw e; };
    const clone = (v) => {
      if (typeof v === "function" || typeof v === "symbol") fail(String(typeof v));
      if (v === null || typeof v !== "object") return v;
      if (seen.has(v)) return seen.get(v);
      const tag = tagOf(v);
      const keep = (out) => { seen.set(v, out); return out; };
      const fill = (out) => { keep(out); for (const k of Object.keys(v)) out[k] = clone(v[k]); return out; };
      if (tag === "Date") return keep(new Date(v.getTime()));
      if (tag === "RegExp") return keep(new RegExp(v.source, v.flags));
      if (tag === "ArrayBuffer") return keep(v.slice(0));
      if (tag === "Boolean" || tag === "Number" || tag === "String") return keep(Object(v.valueOf()));
      if (tag === "DataView") return keep(new DataView(clone(v.buffer), v.byteOffset, v.byteLength));
      if (Object.prototype.hasOwnProperty.call(TYPED, tag)) return keep(new TYPED[tag](clone(v.buffer), v.byteOffset, v.length));
      if (tag === "Map") { const out = keep(new Map()); for (const [k, x] of v) out.set(clone(k), clone(x)); return out; }
      if (tag === "Set") { const out = keep(new Set()); for (const x of v) out.add(clone(x)); return out; }
      if (tag === "Error") { const out = keep(new Error(String(v.message))); out.name = String(v.name); return out; }
      if (tag === "Array") return fill(new Array(v.length));
      if (tag === "Object") return fill({});
      fail(tag + " object");
    };
    return clone(value);
  };

  const crypto = {
    getRandomValues(view) {
      if (!ArrayBuffer.isView(view) || tagOf(view) === "Float32Array" || tagOf(view) === "Float64Array" || tagOf(view) === "DataView") {
        throw new TypeError("getRandomValues needs an integer typed array");
      }
      bytesOf(view).set(fromB64(call("randomBytes", view.byteLength)));
      return view;
    },
    randomUUID: () => call("randomUUID"),
  };

  Object.assign(globalThis, {
    setTimeout: (fn, ms, ...args) => addTimer(fn, ms, args, false),
    setInterval: (fn, ms, ...args) => addTimer(fn, ms, args, true),
    clearTimeout: clearTimer, clearInterval: clearTimer,
    queueMicrotask: (fn) => { Promise.resolve().then(() => fn()); },
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, structuredClone, crypto,
    atob: (s) => call("atob", String(s)),
    btoa: (s) => call("btoa", String(s)),
  });

  let nextId = 1;
  const pending = new Map();

  const makeNamespace = (providerName) => new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return (input) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send(stringify({ type: "rpc-req", id, provider: providerName, method: prop, input }, replacer));
      });
    },
  });

  const receive = (json) => {
    const msg = parse(json, reviver);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error !== undefined) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result);
  };

  const run = async (code) => {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction("console", ...providerNames, code);
      const result = await fn(scopedConsole, ...providerNames.map(makeNamespace));
      send(stringify({ type: "done", result, logs }, replacer));
    } catch (err) {
      send(stringify({ type: "done", error: err instanceof Error ? err.message : String(err), logs }));
    }
  };

  return { receive, run, tick };
}`;

const WORKER_HARNESS = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
${CODEC}

const context = vm.createContext(Object.create(null));
const send = (json) => {
  if (typeof json !== "string") return;
  try { parentPort.postMessage(JSON.parse(json, reviver)); } catch {}
};
const hostTimers = new Map();
const fields = (u) => ({ href: u.href, origin: u.origin, protocol: u.protocol, username: u.username, password: u.password,
  host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash });
// Every op takes and returns plain JSON values; a host error is turned into a message, never thrown into the sandbox.
const ops = {
  parseUrl: (input, base) => fields(base === null ? new URL(input) : new URL(input, base)),
  setUrl: (href, name, value) => { const u = new URL(href); u[name] = value; return fields(u); },
  parseQuery: (query) => [...new URLSearchParams(query)],
  formatQuery: (pairs) => new URLSearchParams(pairs).toString(),
  encodeText: (text) => toB64(new TextEncoder().encode(text)),
  decoderEncoding: (label) => new TextDecoder(label).encoding,
  decodeText: (b64, label, fatal, ignoreBOM) => new TextDecoder(label, { fatal, ignoreBOM }).decode(fromB64(b64)),
  atob: (s) => atob(s),
  btoa: (s) => btoa(s),
  randomBytes: (n) => { if (n > 65536) throw new RangeError("getRandomValues is limited to 65536 bytes"); return toB64(crypto.getRandomValues(new Uint8Array(n))); },
  randomUUID: () => crypto.randomUUID(),
  timer: (id, ms) => { hostTimers.set(id, setTimeout(() => { hostTimers.delete(id); sandbox.tick(id); }, ms)); },
  clear: (id) => { clearTimeout(hostTimers.get(id)); hostTimers.delete(id); },
};
const bridge = (op, argsJson) => {
  try {
    if (typeof op !== "string" || typeof argsJson !== "string" || !Object.hasOwn(ops, op)) throw new TypeError("Bad bridge call");
    return JSON.stringify({ ok: ops[op](...JSON.parse(argsJson)) });
  } catch (err) {
    return JSON.stringify({ err: String(err && err.message), type: String(err && err.name) });
  }
};
const sandbox = vm.runInContext(workerData.harness, context)(send, bridge, JSON.stringify(workerData.providers));

parentPort.on("message", (msg) => {
  if (msg && msg.type === "rpc-res") sandbox.receive(JSON.stringify(msg, replacer));
});
sandbox.run(workerData.code);
`;

export interface NodeWorkerExecutorOptions {
  resourceLimits?: ResourceLimits;
}

export const DEFAULT_WORKER_RESOURCE_LIMITS: Readonly<
  Required<Pick<ResourceLimits, "maxOldGenerationSizeMb" | "maxYoungGenerationSizeMb" | "codeRangeSizeMb" | "stackSizeMb">>
> = Object.freeze({
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 32,
  codeRangeSizeMb: 16,
  stackSizeMb: 4,
});

function toProviderMap(
  providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>
): Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> {
  const out: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> = Object.create(null);
  if (Array.isArray(providersOrFns)) {
    for (const p of providersOrFns) out[p.name] = p.fns;
    return out;
  }
  out.codemode = providersOrFns;
  return out;
}

/** Resolve an RPC provider method via own properties only, preventing prototype-chain dispatch. */
export function resolveProviderMethod(
  providers: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>,
  providerName: unknown,
  method: unknown
): ((...args: unknown[]) => Promise<unknown>) | undefined {
  if (typeof providerName !== "string" || typeof method !== "string") return undefined;
  if (!Object.hasOwn(providers, providerName)) return undefined;
  const provider = providers[providerName];
  if (!provider || typeof provider !== "object" || !Object.hasOwn(provider, method)) return undefined;
  const fn = provider[method];
  return typeof fn === "function" ? fn : undefined;
}

/**
 * Terminable Node.js worker-thread executor for the local CLI.
 *
 * Runs LLM-generated code in an empty `node:vm` context inside a fresh
 * `worker_threads` Worker, so sandbox code gets no Node APIs (fs, network,
 * child_process, process) and host secrets are not exposed,
 * captures console output per execution without mutating global console, and
 * calls `worker.terminate()` on timeout to stop synchronous infinite loops.
 */
export class NodeWorkerExecutor implements Executor {
  readonly resourceLimits: Readonly<ResourceLimits>;

  constructor(
    private readonly timeoutMs = 10_000,
    options?: NodeWorkerExecutorOptions
  ) {
    this.resourceLimits = Object.freeze({
      ...DEFAULT_WORKER_RESOURCE_LIMITS,
      ...options?.resourceLimits,
    });
  }

  async execute(
    code: string,
    providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>
  ): Promise<ExecuteResult> {
    let normalized: string;
    try {
      normalized = toFunctionBody(code);
    } catch (err) {
      return { result: undefined, error: err instanceof Error ? err.message : String(err), logs: [] };
    }

    const providers = toProviderMap(providersOrFns);
    const providerNames = Object.keys(providers);

    return new Promise<ExecuteResult>((resolve) => {
      let settled = false;
      let worker: Worker;
      try {
        worker = new Worker(WORKER_HARNESS, {
          eval: true,
          env: {},
          workerData: { code: normalized, providers: providerNames, harness: SANDBOX_HARNESS },
          resourceLimits: { ...this.resourceLimits },
        });
      } catch (err) {
        resolve({ result: undefined, error: err instanceof Error ? err.message : String(err), logs: [] });
        return;
      }

      const finish = (out: ExecuteResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate();
        resolve(out);
      };

      const timer = setTimeout(() => {
        finish({
          result: undefined,
          error: `Execution timed out (${Math.floor(this.timeoutMs / 1000)}s)`,
          logs: [],
        });
      }, this.timeoutMs);

      worker.on("message", (msg: Record<string, unknown>) => {
        if (msg.type === "done") {
          finish({
            result: msg.result,
            ...(msg.error !== undefined ? { error: String(msg.error) } : {}),
            logs: Array.isArray(msg.logs) ? (msg.logs as string[]) : [],
          });
          return;
        }

        if (msg.type === "rpc-req") {
          const id = msg.id as number;
          const providerName = msg.provider;
          const method = msg.method;
          if (typeof providerName !== "string" || typeof method !== "string") {
            worker.postMessage({ type: "rpc-res", id, error: "Invalid RPC request" });
            return;
          }
          const fn = resolveProviderMethod(providers, providerName, method);
          if (!fn) {
            worker.postMessage({ type: "rpc-res", id, error: `Unknown ${providerName} function: ${method}` });
            return;
          }
          Promise.resolve()
            .then(() => fn(msg.input))
            .then((result) => {
              if (!settled) worker.postMessage({ type: "rpc-res", id, result });
            })
            .catch((err: unknown) => {
              if (!settled) {
                worker.postMessage({
                  type: "rpc-res",
                  id,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            });
        }
      });

      worker.on("error", (err: Error & { code?: string }) => {
        const message =
          err?.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? `Execution exceeded memory limit: ${err.message}`
            : err instanceof Error
              ? err.message
              : String(err);
        finish({ result: undefined, error: message, logs: [] });
      });

      worker.on("exit", (exitCode) => {
        if (!settled) {
          finish({
            result: undefined,
            error: exitCode === 0 ? "Worker exited without returning a result" : `Worker exited with code ${exitCode}`,
            logs: [],
          });
        }
      });
    });
  }
}
