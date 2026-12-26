import { assertSafeHttpUrl, isPrivateHost } from "./spec.js";
import type { ApiMetadata, AuthCredential, ProcessedSpec } from "./types.js";

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface ApiRequestOptions {
  operationId?: string;
  method?: string;
  path?: string;
  pathParams?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: boolean;
  contentType?: string;
}

export interface ApiRequestLimits {
  timeoutMs?: number;
  maxBodyBytes?: number;
  fetchImpl?: typeof fetch;
}

export function buildTargetUrl(
  baseUrl: string,
  rawPath: string,
  allowedHosts: string[],
  query?: Record<string, string | number | boolean | undefined>
): URL {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath) || rawPath.startsWith("//")) {
    throw new Error("Path must be relative to the API baseUrl (schemes and protocol-relative URLs are forbidden)");
  }

  const base = assertSafeHttpUrl(baseUrl, "baseUrl");
  const basePath = base.pathname.replace(/\/$/, "");
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  // Split inline query string before constructing URL so pathname traversal checks stay exact.
  const qIndex = normalizedPath.indexOf("?");
  const pathOnly = qIndex >= 0 ? normalizedPath.slice(0, qIndex) : normalizedPath;
  const inlineQuery = qIndex >= 0 ? normalizedPath.slice(qIndex + 1) : "";

  const target = assertSafeHttpUrl(
    `${base.origin}${basePath}${pathOnly}${inlineQuery ? `?${inlineQuery}` : ""}`,
    "target URL"
  );

  if (target.protocol !== "https:" && !(base.protocol === "http:" && target.protocol === "http:")) {
    throw new Error(`Forbidden protocol: ${target.protocol}`);
  }
  if (target.username || target.password) {
    throw new Error("URL credentials are forbidden");
  }
  if (basePath && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
    throw new Error("Path traversal outside API basePath is forbidden");
  }

  const targetHost = target.hostname.toLowerCase().replace(/\.+$/, "");
  if (isPrivateHost(targetHost)) {
    throw new Error(`Forbidden private or loopback host: ${targetHost}`);
  }

  const allowed = allowedHosts.map((h) => h.trim().toLowerCase().replace(/\.+$/, ""));
  if (!allowed.includes(targetHost)) {
    throw new Error(`Forbidden host: ${target.hostname}. Allowed: ${allowedHosts.join(", ")}`);
  }

  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) target.searchParams.set(k, String(v));
    }
  }

  return target;
}

async function readResponseTextCapped(resp: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!resp.body) {
    const text = await resp.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength <= maxBytes) return { text, truncated: false };
    return { text: new TextDecoder().decode(encoded.slice(0, maxBytes)), truncated: true };
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      const remaining = maxBytes - total;
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      total = maxBytes;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

export function makeApiRequestFunction(
  spec: ProcessedSpec,
  meta: ApiMetadata,
  auth: AuthCredential,
  maxRequests: number,
  limits: ApiRequestLimits = {}
): (input: unknown) => Promise<unknown> {
  let reqCount = 0;
  const timeoutMs = limits.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxBodyBytes = limits.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const fetchFn = limits.fetchImpl ?? fetch;

  return async (input: unknown) => {
    const options = (input && typeof input === "object" ? input : {}) as ApiRequestOptions;

    reqCount++;
    if (reqCount > maxRequests) {
      throw new Error(`Exceeded request budget (${maxRequests}) for one execute() run`);
    }

    let method = options.method?.toUpperCase();
    let path = options.path;
    if (options.operationId) {
      const op = spec.operationMap[options.operationId];
      if (!op) throw new Error(`Unknown operationId: ${options.operationId}`);
      method = op.method.toUpperCase();
      path = op.path;
    }
    if (!method || !path) throw new Error("Provide operationId or method+path");
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`Unsupported HTTP method: ${method}`);
    }

    if (options.pathParams) {
      for (const [k, v] of Object.entries(options.pathParams)) {
        path = path.replaceAll(`{${k}}`, encodeURIComponent(String(v)));
      }
    }
    const missingParam = path.match(/\{[^}]+\}/);
    if (missingParam) {
      throw new Error(`Missing pathParams value for ${missingParam[0]}`);
    }

    const url = buildTargetUrl(spec.baseUrl, path, meta.allowedHosts, options.query);
    const headers = new Headers(options.headers || {});

    // Always apply server-side auth last so sandbox code cannot spoof or override credentials.
    if (auth?.value) {
      if (auth.kind === "authorization") {
        headers.set("authorization", auth.value.trim());
      } else if (meta.authHeaderName) {
        const headerVal = `${meta.authPrefix}${auth.value}`.trim();
        headers.set(meta.authHeaderName, headerVal);
      }
    }

    let body: string | undefined;
    if (options.rawBody) {
      body = typeof options.body === "string" ? options.body : String(options.body ?? "");
    } else if (options.body !== undefined) {
      headers.set("content-type", options.contentType || "application/json");
      body = JSON.stringify(options.body);
    }

    // Never auto-follow redirects: prevents 302 host-allowlist bypasses and credential leaks.
    const resp = await fetchFn(url.toString(), {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    const { text, truncated } = await readResponseTextCapped(resp, maxBodyBytes);
    const contentType = resp.headers.get("content-type") || "";
    const parsed =
      !truncated && contentType.includes("json")
        ? (() => {
            try {
              return JSON.parse(text);
            } catch {
              return text;
            }
          })()
        : text;

    return {
      status: resp.status,
      ok: resp.ok,
      headers: Object.fromEntries(resp.headers.entries()),
      data: parsed,
      ...(truncated ? { truncatedBody: true } : {}),
    };
  };
}
