import { DynamicWorkerExecutor, type Executor } from "@cloudflare/codemode";
import type { Env } from "./types.js";

export function createWorkerExecutor(env: Env, timeoutMs = 10_000): Executor {
  if (!env.LOADER) {
    throw new Error(
      "Missing Cloudflare Worker Loader binding (`env.LOADER`). Configure `LOADER: bindings.workerLoader()` in cloudflare.config.ts."
    );
  }
  return new DynamicWorkerExecutor({
    loader: env.LOADER,
    timeout: timeoutMs,
    globalOutbound: null,
  });
}
