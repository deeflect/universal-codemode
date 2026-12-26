import yaml from "js-yaml";
import type { ApiMetadata, NormalizedOperation, ProcessedSpec, RegisterPayload } from "./types.js";

const METHODS = ["get", "post", "put", "patch", "delete", "options", "head"] as const;
const MAX_REF_DEPTH = 64;
const MAX_SPEC_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const API_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/;

type JsonRecord = Record<string, unknown>;

export function validateApiId(apiId: string): string {
  if (!apiId || !API_ID_RE.test(apiId)) {
    throw new Error("apiId must match /^[a-zA-Z0-9_-]{2,64}$/");
  }
  return apiId;
}

function parseSpecText(text: string): JsonRecord {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Spec JSON root must be an object");
    }
    return parsed as JsonRecord;
  } catch {
    const parsed = yaml.load(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Spec is not valid JSON or YAML");
    }
    return parsed as JsonRecord;
  }
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function lookupPointer(root: JsonRecord, ref: string): unknown {
  const parts = ref.slice(2).split("/").map(decodePointerSegment);
  let current: unknown = root;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as JsonRecord)[part];
  }
  return current;
}

function resolveRefs(
  obj: unknown,
  root: JsonRecord,
  warnings: Set<string>,
  seen = new Set<string>(),
  cache = new Map<string, unknown>(),
  depth = 0
): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (depth >= MAX_REF_DEPTH) {
    warnings.add("Max $ref nesting depth reached; truncated deep schema");
    return { $truncated: "max_depth" };
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => resolveRefs(item, root, warnings, new Set(seen), cache, depth + 1));
  }

  const record = obj as JsonRecord;
  if (typeof record.$ref === "string") {
    const ref = record.$ref;
    if (!ref.startsWith("#/")) {
      warnings.add(`External $ref not resolved: ${ref}`);
      return record;
    }
    if (seen.has(ref)) return { $circular: ref };
    if (cache.has(ref)) return cache.get(ref);

    const target = lookupPointer(root, ref);
    if (target === undefined) {
      warnings.add(`Unresolved local $ref: ${ref}`);
      return { $unresolved: ref };
    }

    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    const resolved = resolveRefs(target, root, warnings, nextSeen, cache, depth + 1);
    cache.set(ref, resolved);
    return resolved;
  }

  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = resolveRefs(v, root, warnings, new Set(seen), cache, depth + 1);
  }
  return out;
}

function mergeParameters(
  pathParams: unknown,
  opParams: unknown,
  root: JsonRecord,
  warnings: Set<string>,
  cache: Map<string, unknown>
): unknown[] {
  const p = Array.isArray(pathParams) ? pathParams : [];
  const o = Array.isArray(opParams) ? opParams : [];
  const byKey = new Map<string, unknown>();

  const addAll = (items: unknown[]) => {
    for (const rawItem of items) {
      const resolved = resolveRefs(rawItem, root, warnings, new Set(), cache);
      const r = (resolved && typeof resolved === "object" ? resolved : {}) as JsonRecord;
      const name = String(r.name ?? "");
      const location = String(r.in ?? "");
      const key = name || location ? `${name}::${location}` : `anon::${byKey.size}`;
      byKey.set(key, resolved);
    }
  };

  addAll(p);
  addAll(o);
  return [...byKey.values()];
}

export function deriveBaseUrl(raw: JsonRecord, payload: RegisterPayload): string {
  if (payload.baseUrl) {
    return assertSafeHttpUrl(payload.baseUrl, "baseUrl").toString().replace(/\/$/, "");
  }

  const serverUrl = (raw.servers as JsonRecord[] | undefined)?.[0]?.url;
  if (typeof serverUrl === "string" && serverUrl.length > 0) {
    let resolved: URL;
    try {
      resolved = payload.sourceUrl ? new URL(serverUrl, payload.sourceUrl) : new URL(serverUrl);
    } catch {
      throw new Error(`Invalid servers[0].url '${serverUrl}'. Provide payload.baseUrl explicitly.`);
    }
    return assertSafeHttpUrl(resolved, "baseUrl").toString().replace(/\/$/, "");
  }

  // Swagger 2.0 fallback: schemes + host + basePath
  if (typeof raw.host === "string" && raw.host.length > 0) {
    const schemes = Array.isArray(raw.schemes) ? raw.schemes : [];
    const scheme = typeof schemes[0] === "string" ? schemes[0] : "https";
    const basePath = typeof raw.basePath === "string" ? raw.basePath : "";
    return assertSafeHttpUrl(`${scheme}://${raw.host}${basePath}`, "baseUrl").toString().replace(/\/$/, "");
  }

  throw new Error("Missing baseUrl. Provide payload.baseUrl, OpenAPI servers[0].url, or Swagger host.");
}

function normalizeSpec(raw: JsonRecord, payload: RegisterPayload): ProcessedSpec {
  if (!raw.openapi && !raw.swagger) {
    throw new Error("Not a valid OpenAPI spec: missing 'openapi' or 'swagger'");
  }
  if (!raw.paths || typeof raw.paths !== "object") {
    throw new Error("Not a valid OpenAPI spec: missing 'paths' object");
  }

  const warnings = new Set<string>();
  const refCache = new Map<string, unknown>();
  const info = (raw.info ?? {}) as JsonRecord;
  const title = String(info.title ?? payload.apiId);
  const version = String(info.version ?? "0.0.0");
  const baseUrl = deriveBaseUrl(raw, payload);

  const allowedHosts = (payload.allowedHosts?.length ? payload.allowedHosts : [new URL(baseUrl).hostname]).map((h) =>
    h.trim().toLowerCase().replace(/\.+$/, "")
  );
  for (const host of allowedHosts) {
    if (isPrivateHost(host)) {
      throw new Error(`Forbidden private or loopback allowedHosts entry: ${host}`);
    }
  }

  const paths = raw.paths as Record<string, JsonRecord>;
  const operations: NormalizedOperation[] = [];
  const operationMap: ProcessedSpec["operationMap"] = {};
  const pathMap: ProcessedSpec["paths"] = {};

  for (const [path, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    pathMap[path] = {};
    for (const method of METHODS) {
      const op = pathItem[method] as JsonRecord | undefined;
      if (!op || typeof op !== "object") continue;
      const opId = String(op.operationId ?? `${method}_${path.replace(/[^a-zA-Z0-9]+/g, "_")}`);
      const normalized: NormalizedOperation = {
        operationId: opId,
        method,
        path,
        summary: op.summary as string | undefined,
        description: op.description as string | undefined,
        tags: Array.isArray(op.tags) ? (op.tags as string[]) : [],
        parameters: mergeParameters(pathItem.parameters, op.parameters, raw, warnings, refCache),
        requestBody: resolveRefs(op.requestBody, raw, warnings, new Set(), refCache),
        responses: resolveRefs(op.responses, raw, warnings, new Set(), refCache) as Record<string, unknown> | undefined,
        security: resolveRefs(op.security ?? raw.security, raw, warnings, new Set(), refCache),
      };
      operations.push(normalized);
      operationMap[opId] = { method, path };
      pathMap[path][method] = {
        operationId: opId,
        summary: normalized.summary,
        description: normalized.description,
        tags: normalized.tags,
        parameters: normalized.parameters,
        requestBody: normalized.requestBody,
        responses: normalized.responses,
        security: normalized.security,
      };
    }
    if (!Object.keys(pathMap[path]).length) delete pathMap[path];
  }

  const rawSchemas = (raw.components as JsonRecord | undefined)?.schemas ?? raw.definitions ?? {};
  return {
    apiId: payload.apiId,
    title,
    version,
    baseUrl,
    allowedHosts,
    warnings: [...warnings],
    operations,
    operationMap,
    paths: pathMap,
    schemas: resolveRefs(rawSchemas, raw, warnings, new Set(), refCache) as Record<string, unknown>,
  };
}

function parseIPv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
  if (/^(0|[1-9][0-9]*)$/.test(part)) return Number.parseInt(part, 10);
  return null;
}

function parseIPv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length === 0 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = parseIPv4Part(p);
    if (n === null || !Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }
  const last = nums[nums.length - 1];
  const maxLast = 256 ** (5 - nums.length) - 1;
  if (last > maxLast) return null;
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] > 255) return null;
  }
  let ip = last;
  for (let i = 0; i < nums.length - 1; i++) {
    ip += nums[i] * 256 ** (3 - i);
  }
  return [(ip >>> 24) & 0xff, (ip >>> 16) & 0xff, (ip >>> 8) & 0xff, ip & 0xff];
}

function parseIPv6Head(raw: string): [number, number] | null {
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!inner || inner.includes("%")) return null;
  const halves = inner.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  const expandHextets = (parts: string[]): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.includes(".")) {
        if (i !== parts.length - 1) return null;
        const v4 = parseIPv4(p);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
        out.push(Number.parseInt(p, 16));
      }
    }
    return out;
  };

  const l = expandHextets(left);
  const r = expandHextets(right);
  if (!l || !r) return null;
  if (halves.length === 1) {
    if (l.length !== 8) return null;
    return [l[0], l[1]];
  }
  const missing = 8 - (l.length + r.length);
  if (missing < 1) return null;
  const full = [...l, ...new Array<number>(missing).fill(0), ...r];
  return [full[0], full[1]];
}

// Checks the literal host. A public name that resolves to a private IP is refused at connect time by the
// deployed Worker's edge on every fetch, so every manual redirect hop too (530, error 1016; see
// developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections).
// shortcut: local `cf dev` workerd does not enforce that; never register untrusted sourceUrls against a dev server.
export function isPrivateHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "internal" ||
    h.endsWith(".internal") ||
    h === "local" ||
    h.endsWith(".local") ||
    h.endsWith(".localdomain") ||
    h.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (h.startsWith("[") || h.includes(":")) {
    const head = parseIPv6Head(h);
    if (!head) return true; // Fail closed on malformed IPv6 or zone IDs
    const [h0, h1] = head;
    // Only global unicast 2000::/3 is allowed, excluding 6to4 (2002::/16),
    // Teredo (2001::/32), benchmarking (2001:2::/48), and documentation (2001:db8::/32).
    if (h0 < 0x2000 || h0 > 0x3fff) return true;
    if (h0 === 0x2002) return true;
    if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0002 || h1 === 0x0db8)) return true;
    return false;
  }
  const v4 = parseIPv4(h);
  if (v4) {
    const [a, b, c] = v4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  // Reject single-label hostnames (e.g. "metadata", "redis") and malformed numeric-TLD literals.
  if (!h.includes(".")) return true;
  const lastLabel = h.slice(h.lastIndexOf(".") + 1);
  if (/^(0[xX][0-9a-f]+|[0-9]+)$/.test(lastLabel)) return true;
  return false;
}

export function assertSafeHttpUrl(rawUrl: string | URL, label = "URL", base?: URL): URL {
  let u: URL;
  try {
    u = new URL(rawUrl, base);
  } catch {
    throw new Error(`Invalid ${label}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`Unsupported ${label} protocol: ${u.protocol}`);
  }
  if (u.username || u.password) throw new Error(`${label} must not contain credentials`);
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (isPrivateHost(host)) {
    throw new Error(`Forbidden private or loopback ${label} host: ${host}`);
  }
  return u;
}

function assertSafeSourceUrl(sourceUrl: string | URL, base?: URL): URL {
  return assertSafeHttpUrl(sourceUrl, "sourceUrl", base);
}

async function readTextCapped(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    const text = await resp.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Spec exceeds maximum size (${maxBytes} bytes)`);
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Spec exceeds maximum size (${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function fetchSpec(sourceUrl: string): Promise<{ raw: JsonRecord; text: string }> {
  let url = assertSafeSourceUrl(sourceUrl);
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let r = await fetch(url.toString(), { signal, redirect: "manual" });
  // Follow redirects by hand so every hop passes the private-host check.
  for (let hop = 0; r.status >= 300 && r.status < 400 && r.headers.get("location"); hop++) {
    await r.body?.cancel();
    if (hop >= 3) throw new Error("Too many redirects fetching spec");
    url = assertSafeSourceUrl(r.headers.get("location")!, url);
    r = await fetch(url.toString(), { signal, redirect: "manual" });
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`Failed to fetch spec from URL (${r.status})`);
  }
  const text = await readTextCapped(r, MAX_SPEC_BYTES);
  const raw = parseSpecText(text);
  return { raw, text };
}

async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function ingestSpec(
  payload: RegisterPayload
): Promise<{ processed: ProcessedSpec; metadata: ApiMetadata; processedText: string }> {
  validateApiId(payload.apiId);
  if (payload.sourceUrl) {
    assertSafeSourceUrl(payload.sourceUrl);
  }

  const source = payload.spec
    ? typeof payload.spec === "string"
      ? { raw: parseSpecText(payload.spec), text: payload.spec }
      : { raw: payload.spec as JsonRecord, text: JSON.stringify(payload.spec) }
    : await fetchSpec(payload.sourceUrl ?? "");

  const processed = normalizeSpec(source.raw, payload);
  const processedText = JSON.stringify(processed);
  const objectKey = `apis/${payload.apiId}/spec.json`;
  const metadata: ApiMetadata = {
    apiId: payload.apiId,
    title: processed.title,
    version: processed.version,
    baseUrl: processed.baseUrl,
    allowedHosts: processed.allowedHosts,
    authHeaderName: payload.auth?.headerName ?? "authorization",
    authPrefix: payload.auth?.prefix ?? "Bearer ",
    authOptional: payload.auth?.optional,
    objectKey,
    sourceUrl: payload.sourceUrl,
    specHash: await sha256(processedText),
    endpointCount: processed.operations.length,
    warnings: processed.warnings,
  };

  return { processed, metadata, processedText };
}

export async function refreshCatalogEntry(
  meta: ApiMetadata
): Promise<{ changed: boolean; processedText?: string; metadata?: ApiMetadata }> {
  if (!meta.sourceUrl) return { changed: false };
  const { raw } = await fetchSpec(meta.sourceUrl);
  const { metadata, processedText } = await ingestSpec({
    apiId: meta.apiId,
    sourceUrl: meta.sourceUrl,
    baseUrl: meta.baseUrl,
    allowedHosts: meta.allowedHosts,
    auth: { headerName: meta.authHeaderName, prefix: meta.authPrefix, optional: meta.authOptional },
    spec: raw,
  });
  const changed = metadata.specHash !== meta.specHash;
  return { changed, processedText: changed ? processedText : undefined, metadata: changed ? metadata : undefined };
}
