// Request helper for the local stdio server (bin/cli.mjs).
// Mirrors makeApiRequestFunction in src/executor.ts: the user's credential is
// only ever sent to the spec's allowed hosts, and redirects are not followed.

export function applyAuthPrefix(prefix, value) {
  const scheme = String(prefix || "").trim();
  const v = String(value).trim();
  if (scheme && v.toLowerCase().startsWith(`${scheme.toLowerCase()} `)) return v;
  return `${prefix || ""}${v}`.trim();
}

export function allowedHostsFor(spec) {
  const hosts = Array.isArray(spec.allowedHosts) && spec.allowedHosts.length ? spec.allowedHosts : [new URL(spec.baseUrl).hostname];
  return hosts.map((h) => String(h).toLowerCase());
}

export function makeLocalRequest(spec, { authHeader = "authorization", authPrefix = "", authValue = "", fetchImpl = fetch } = {}) {
  const allowed = allowedHostsFor(spec);

  return async (options = {}) => {
    let method = options.method;
    let p = options.path;
    if (options.operationId) {
      const op = spec.operationMap[options.operationId];
      if (!op) throw new Error(`Unknown operationId: ${options.operationId}`);
      method = op.method.toUpperCase();
      p = op.path;
    }
    if (!method || !p) throw new Error("Provide operationId or method+path");

    if (options.pathParams) {
      for (const [k, v] of Object.entries(options.pathParams)) {
        p = p.replace("{" + k + "}", encodeURIComponent(String(v)));
      }
    }

    const u = new URL(spec.baseUrl + p);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) u.searchParams.set(k, String(v));
      }
    }

    if (!allowed.includes(u.hostname.toLowerCase())) {
      throw new Error(`Forbidden host: ${u.hostname}. Allowed: ${allowed.join(", ")}`);
    }

    const headers = new Headers(options.headers || {});
    if (authValue) headers.set(authHeader, applyAuthPrefix(authPrefix, authValue));

    let body;
    if (options.rawBody) body = options.body;
    else if (options.body !== undefined) {
      headers.set("content-type", options.contentType || "application/json");
      body = JSON.stringify(options.body);
    }

    const resp = await fetchImpl(u, { method, headers, body, redirect: "manual" });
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
