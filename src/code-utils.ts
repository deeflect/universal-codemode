const TRUNCATION_MARKER = "--- TRUNCATED ---";
const MIN_SLOT = 128;

/** Slice a string prefix without splitting a UTF-16 surrogate pair. */
function sliceSafe(text: string, end: number): string {
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end--;
    }
  }
  return text.slice(0, end);
}

/**
 * Normalize an LLM-supplied JS snippet into an executable async function expression.
 * Arrow/function expressions are bound and called inside a wrapper, so a trailing `;` or
 * comment after them needs no stripping; bare statement blocks are wrapped in `async () => { ... }`.
 */
export function normalizeJsCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "async () => {}";

  // No comment stripping: a regex cannot tell `//` in a string, template or regex literal from a comment.
  if (/^(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>/.test(trimmed) || /^(?:async\s+)?function\b/.test(trimmed)) {
    // An IIFE matches the arrow test but is already a call; await its value instead of calling it.
    return `async () => {\nconst __codemodeFn = ${trimmed}\n;return typeof __codemodeFn === "function" ? await __codemodeFn() : await __codemodeFn;\n}`;
  }
  return `async () => {\n${trimmed}\n}`;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function toJsonSafe(value: unknown, seen = new WeakSet<object>()): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => toJsonSafe(item, seen));
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
      out[k] = toJsonSafe(v, seen);
    }
  }
  return out;
}

const serializedSize = (v: Json): number => JSON.stringify(v).length;

function shrinkString(value: string, maxChars: number): string {
  if (serializedSize(value) <= maxChars) return value;
  const suffix = `\n${TRUNCATION_MARKER} (${value.length.toLocaleString()} chars total)`;
  const budget = Math.max(0, maxChars - serializedSize(suffix) - 2);
  if (budget > 0) {
    let keep = Math.min(value.length, budget);
    let candidate = sliceSafe(value, keep) + suffix;
    while (keep > 0 && serializedSize(candidate) > maxChars) {
      keep = Math.max(0, keep - Math.ceil((serializedSize(candidate) - maxChars) / 2));
      candidate = sliceSafe(value, keep) + suffix;
    }
    if (serializedSize(candidate) <= maxChars) return candidate;
  }
  return TRUNCATION_MARKER.slice(0, Math.max(0, maxChars - 2));
}

function shrinkJson(value: Json, maxChars: number): Json {
  if (serializedSize(value) <= maxChars) return value;
  if (typeof value === "string") return shrinkString(value, maxChars);
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    const out: Json[] = [];
    let used = 2; // []
    const marker = (dropped: number) => `${TRUNCATION_MARKER} ${dropped.toLocaleString()} more items`;
    const reserve = serializedSize(marker(value.length)) + 1;

    for (let i = 0; i < value.length; i++) {
      const remaining = maxChars - used - (i < value.length - 1 ? reserve : 0) - (out.length > 0 ? 1 : 0);
      if (remaining < MIN_SLOT && out.length > 0) break;
      const itemBudget = Math.max(MIN_SLOT, Math.min(remaining, Math.floor((maxChars - reserve) / Math.min(value.length, 8))));
      const shrunk = shrinkJson(value[i], itemBudget);
      const cost = serializedSize(shrunk) + (out.length > 0 ? 1 : 0);
      if (used + cost + (i < value.length - 1 ? reserve : 0) > maxChars && out.length > 0) break;
      out.push(shrunk);
      used += cost;
    }
    const dropped = value.length - out.length;
    if (dropped > 0) out.push(marker(dropped));
    return out;
  }

  // Object: drop largest values first until remaining keys fit, then shrink values proportionally.
  const entries = Object.entries(value);
  const sizes = entries.map(([, v]) => serializedSize(v));
  const order = entries.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a]);
  const dropped = new Set<number>();

  let currentSize = serializedSize(value);
  for (const idx of order) {
    if (currentSize <= maxChars) break;
    const [k, v] = entries[idx];
    const shrunk = shrinkJson(v, Math.max(MIN_SLOT, Math.floor(maxChars / Math.max(2, entries.length - dropped.size))));
    const saved = sizes[idx] - serializedSize(shrunk);
    if (currentSize - saved <= maxChars) {
      entries[idx] = [k, shrunk];
      currentSize -= saved;
      break;
    }
    dropped.add(idx);
    currentSize -= sizes[idx] + serializedSize(k) + 2;
  }

  const out: { [key: string]: Json } = {};
  const omitted: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (dropped.has(i)) {
      omitted.push(entries[i][0]);
    } else {
      out[entries[i][0]] = entries[i][1];
    }
  }
  if (omitted.length > 0) {
    out[TRUNCATION_MARKER] = `${omitted.length} keys omitted: ${omitted.join(", ")}`;
  }
  return out;
}

/**
 * Format a sandbox result for the LLM. When `shouldTruncate` is true, structured values
 * are shrunk in place so the returned text remains valid JSON with `--- TRUNCATED ---` markers.
 */
export function formatCodeResult(value: unknown, maxChars: number, shouldTruncate: boolean): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") {
    if (!shouldTruncate || value.length <= maxChars) return value;
    const estTokens = Math.ceil(value.length / 4);
    return (
      sliceSafe(value, maxChars) +
      `\n\n${TRUNCATION_MARKER}\nResponse was ~${estTokens.toLocaleString()} tokens. Narrow the request or pass truncate: false.`
    );
  }

  const jsonSafe = toJsonSafe(value);
  const shaped = shouldTruncate ? shrinkJson(jsonSafe, maxChars) : jsonSafe;
  const pretty = JSON.stringify(shaped, null, 2) ?? "undefined";
  if (!shouldTruncate || pretty.length <= maxChars) return pretty;
  return JSON.stringify(shaped) ?? "undefined";
}
