import type { ApiMetadata, ProcessedSpec } from "./types";

/**
 * Builds the upstream auth header value. Callers may pass either a raw token
 * (x-api-key) or a full Authorization value that already carries the scheme
 * ("Bearer abc"); the prefix is only added when it is not there yet, so the
 * upstream API never sees "Bearer Bearer abc".
 */
export function applyAuthPrefix(prefix: string, value: string): string {
  const scheme = prefix.trim();
  const v = value.trim();
  if (scheme && v.toLowerCase().startsWith(`${scheme.toLowerCase()} `)) return v;
  return `${prefix}${v}`.trim();
}

export function makeApiRequestFunction(
  spec: ProcessedSpec,
  meta: ApiMetadata,
  authValue: string,
  maxRequests: number
): (input: unknown) => Promise<unknown> {
  let reqCount = 0;

  return async (input: unknown) => {
    const options = (input ?? {}) as {
      operationId?: string;
      method?: string;
      path?: string;
      pathParams?: Record<string, string | number>;
      query?: Record<string, string | number | boolean | undefined>;
      headers?: Record<string, string>;
      body?: unknown;
      rawBody?: boolean;
      contentType?: string;
    };

    reqCount++;
    if (reqCount > maxRequests) throw new Error("Exceeded request budget for one execute() run");

    let method = options.method;
    let path = options.path;
    if (options.operationId) {
      const op = spec.operationMap[options.operationId];
      if (!op) throw new Error("Unknown operationId: " + options.operationId);
      method = op.method.toUpperCase();
      path = op.path;
    }
    if (!method || !path) throw new Error("Provide operationId or method+path");

    if (options.pathParams) {
      for (const [k, v] of Object.entries(options.pathParams)) {
        path = path.replace("{" + k + "}", encodeURIComponent(String(v)));
      }
    }

    const u = new URL(spec.baseUrl + path);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) u.searchParams.set(k, String(v));
      }
    }

    const headers = new Headers(options.headers || {});
    if (authValue) {
      headers.set(meta.authHeaderName, applyAuthPrefix(meta.authPrefix, authValue));
    }

    let body: string | undefined;
    if (options.rawBody) body = options.body as string;
    else if (options.body !== undefined) {
      headers.set("content-type", options.contentType || "application/json");
      body = JSON.stringify(options.body);
    }

    if (!meta.allowedHosts.map((h) => h.toLowerCase()).includes(u.hostname.toLowerCase())) {
      throw new Error(`Forbidden host: ${u.hostname}. Allowed: ${meta.allowedHosts.join(", ")}`);
    }

    // Never follow redirects automatically: a 3xx from an allowed host would
    // otherwise send the user's credential (custom auth headers are not
    // stripped on cross-origin redirects) to a host outside allowedHosts.
    // The 3xx response, with its location header, is returned to the caller.
    const resp = await fetch(u.toString(), { method, headers, body, redirect: "manual" });
    const text = await resp.text();
    const contentType = resp.headers.get("content-type") || "";
    const parsed = contentType.includes("json")
      ? (() => {
          try {
            return JSON.parse(text);
          } catch {
            return text;
          }
        })()
      : text;

    return { status: resp.status, ok: resp.ok, headers: Object.fromEntries(resp.headers.entries()), data: parsed };
  };
}
