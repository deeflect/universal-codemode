import { DynamicWorkerExecutor, type ExecuteResult, type Executor } from "@cloudflare/codemode";
import type { Env } from "./types";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Execution timed out (${Math.floor(timeoutMs / 1000)}s)`)), timeoutMs)),
  ]);
}

export class NodeExecutor implements Executor {
  constructor(private readonly timeoutMs = 10000) {}

  async execute(code: string, fns: Record<string, (...args: unknown[]) => Promise<unknown>>): Promise<ExecuteResult> {
    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    const capture = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    console.log = capture;
    console.warn = capture;
    console.error = capture;

    try {
      const codemode = new Proxy(
        {},
        {
          get(_target, prop) {
            if (typeof prop !== "string") return undefined;
            const fn = fns[prop];
            if (!fn) {
              return async () => {
                throw new Error(`Unknown codemode function: ${prop}`);
              };
            }
            return async (input: unknown) => fn(input);
          },
        }
      ) as Record<string, (input: unknown) => Promise<unknown>>;

      const fn = new AsyncFunction("codemode", `return (${code})();`);
      const result = await withTimeout(fn(codemode), this.timeoutMs);
      return { result, logs };
    } catch (e) {
      return { result: undefined, error: e instanceof Error ? e.message : String(e), logs };
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
  }
}

export function createSearchExecutor(env: Env): Executor {
  if (env.LOADER) {
    return new DynamicWorkerExecutor({ loader: env.LOADER, timeout: 10000, globalOutbound: null });
  }
  return new NodeExecutor(10000);
}

export function createExecuteExecutor(env: Env, _ctx: ExecutionContext): Executor {
  if (env.LOADER) {
    return new DynamicWorkerExecutor({ loader: env.LOADER, timeout: 10000, globalOutbound: null });
  }
  return new NodeExecutor(10000);
}

export { applyAuthPrefix, makeApiRequestFunction } from "./request";
