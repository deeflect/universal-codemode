import { Worker } from "node:worker_threads";
import type { ExecuteResult, Executor, ResolvedProvider } from "@cloudflare/codemode";
import { normalizeJsCode } from "./code-utils.js";

// LLM code runs in a fresh V8 context inside the worker: no process, require or fetch.
// Only strings cross the boundary, so no host object (and no host Function) leaks in.
const SANDBOX_HARNESS = `"use strict";
(send, providersJson) => {
  const providerNames = JSON.parse(providersJson);
  const logs = [];
  const capture = (...args) => { logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
  const scopedConsole = { log: capture, warn: capture, error: capture, info: capture };
  globalThis.console = scopedConsole;

  let nextId = 1;
  const pending = new Map();

  const makeNamespace = (providerName) => new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return (input) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send(JSON.stringify({ type: "rpc-req", id, provider: providerName, method: prop, input }));
      });
    },
  });

  const receive = (json) => {
    const msg = JSON.parse(json);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error !== undefined) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result);
  };

  const run = async (code) => {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction("console", ...providerNames, "return await (" + code + ")();");
      const result = await fn(scopedConsole, ...providerNames.map(makeNamespace));
      send(JSON.stringify({ type: "done", result, logs }));
    } catch (err) {
      send(JSON.stringify({ type: "done", error: err instanceof Error ? err.message : String(err), logs }));
    }
  };

  return { receive, run };
}`;

const WORKER_HARNESS = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const context = vm.createContext(Object.create(null));
const send = (json) => {
  if (typeof json !== "string") return;
  try { parentPort.postMessage(JSON.parse(json)); } catch {}
};
const sandbox = vm.runInContext(workerData.harness, context)(send, JSON.stringify(workerData.providers));

parentPort.on("message", (msg) => {
  if (msg && msg.type === "rpc-res") sandbox.receive(JSON.stringify(msg));
});
sandbox.run(workerData.code);
`;

function toProviderMap(
  providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>
): Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> {
  if (Array.isArray(providersOrFns)) {
    const out: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> = {};
    for (const p of providersOrFns) out[p.name] = p.fns;
    return out;
  }
  return { codemode: providersOrFns };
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
  constructor(private readonly timeoutMs = 10_000) {}

  async execute(
    code: string,
    providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>
  ): Promise<ExecuteResult> {
    let normalized: string;
    try {
      normalized = normalizeJsCode(code);
    } catch (err) {
      return { result: undefined, error: err instanceof Error ? err.message : String(err), logs: [] };
    }

    const providers = toProviderMap(providersOrFns);
    const providerNames = Object.keys(providers);

    return new Promise<ExecuteResult>((resolve) => {
      let settled = false;
      const worker = new Worker(WORKER_HARNESS, {
        eval: true,
        env: {},
        workerData: { code: normalized, providers: providerNames, harness: SANDBOX_HARNESS },
      });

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
          const providerName = msg.provider as string;
          const method = msg.method as string;
          const fn = providers[providerName]?.[method];
          if (!fn) {
            worker.postMessage({ type: "rpc-res", id, error: `Unknown ${providerName} function: ${method}` });
            return;
          }
          Promise.resolve(fn(msg.input))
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

      worker.on("error", (err) => {
        finish({ result: undefined, error: err instanceof Error ? err.message : String(err), logs: [] });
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
