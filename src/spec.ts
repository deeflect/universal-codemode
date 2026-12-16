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

function deriveBaseUrl(raw: JsonRecord, payload: RegisterPayload): string {
  if (payload.baseUrl) {
    return new URL(payload.baseUrl).toString().replace(/\/$/, "");
  }

  const serverUrl = (raw.servers as JsonRecord[] | undefined)?.[0]?.url;
  if (typeof serverUrl === "string" && serverUrl.length > 0) {
    try {
      const resolved = payload.sourceUrl ? new URL(serverUrl, payload.sourceUrl) : new URL(serverUrl);
      return resolved.toString().replace(/\/$/, "");
    } catch {
      throw new Error(`Invalid servers[0].url '${serverUrl}'. Provide payload.baseUrl explicitly.`);
    }
  }

  // Swagger 2.0 fallback: schemes + host + basePath
  if (typeof raw.host === "string" && raw.host.length > 0) {
    const schemes = Array.isArray(raw.schemes) ? raw.schemes : [];
    const scheme = typeof schemes[0] === "string" ? schemes[0] : "https";
    const basePath = typeof raw.basePath === "string" ? raw.basePath : "";
    return new URL(`${scheme}://${raw.host}${basePath}`).toString().replace(/\/$/, "");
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
    h.toLowerCase()
  );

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

function assertSafeSourceUrl(sourceUrl: string): URL {
  let u: URL;
  try {
    u = new URL(sourceUrl);
  } catch {
    throw new Error("Invalid sourceUrl");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`Unsupported sourceUrl protocol: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "0.0.0.0"
  ) {
    throw new Error(`Forbidden private or loopback sourceUrl host: ${host}`);
  }
  return u;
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
  const url = assertSafeSourceUrl(sourceUrl);
  const r = await fetch(url.toString(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`Failed to fetch spec from URL (${r.status})`);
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
