import { Worker } from "node:worker_threads";
import type { ExecuteResult, Executor, ResolvedProvider } from "@cloudflare/codemode";
import { normalizeJsCode } from "./code-utils.js";

const WORKER_HARNESS = `
const { parentPort, workerData } = require("node:worker_threads");

const logs = [];
const capture = (...args) => logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
const scopedConsole = { log: capture, warn: capture, error: capture, info: capture };

let nextId = 1;
const pending = new Map();

parentPort.on("message", (msg) => {
  if (!msg || msg.type !== "rpc-res") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error !== undefined) entry.reject(new Error(msg.error));
  else entry.resolve(msg.result);
});

function makeNamespace(providerName) {
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return (input) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        parentPort.postMessage({ type: "rpc-req", id, provider: providerName, method: prop, input });
      });
    },
  });
}

(async () => {
  try {
    const names = workerData.providers;
    const proxies = names.map(makeNamespace);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction("console", ...names, "return await (" + workerData.code + ")();");
    const result = await fn(scopedConsole, ...proxies);
    parentPort.postMessage({ type: "done", result, logs });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    parentPort.postMessage({ type: "done", error: message, logs });
  }
})();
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
 * Runs LLM-generated code in a fresh `worker_threads` Worker with `env: {}` so
 * host secrets (such as `UCMCP_AUTH_VALUE`) are not exposed to sandbox code,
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
        workerData: { code: normalized, providers: providerNames },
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
