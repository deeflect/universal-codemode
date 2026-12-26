const TRUNCATION_MARKER = "--- TRUNCATED ---";
const MIN_SLOT = 128;
const MARKER_KEY_COST = JSON.stringify(TRUNCATION_MARKER).length + 1;

/** Slice a string prefix without splitting a UTF-16 surrogate pair. */
function sliceSafe(text: string, end: number): string {
  if (end <= 0) return "";
  if (end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end--;
    }
  }
  return text.slice(0, end);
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
  if (Array.isArray(value)) return Array.from(value, (item) => toJsonSafe(item, seen));
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
      out[k] = toJsonSafe(v, seen);
    }
  }
  return out;
}

const serializedSize = (v: Json): number => JSON.stringify(v).length;

/** Compute exact compact JSON.stringify length for every node in one bottom-up pass. */
function measureJson(value: Json, sizes: WeakMap<object, number>): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") return String(value).length;
  if (typeof value === "string") return JSON.stringify(value).length;
  const cached = sizes.get(value);
  if (cached !== undefined) return cached;
  let total = 2;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) total += (i > 0 ? 1 : 0) + measureJson(value[i], sizes);
  } else {
    const entries = Object.entries(value);
    for (let i = 0; i < entries.length; i++) {
      total += (i > 0 ? 1 : 0) + JSON.stringify(entries[i][0]).length + 1 + measureJson(entries[i][1], sizes);
    }
  }
  sizes.set(value, total);
  return total;
}

function shrinkString(value: string, maxChars: number): string {
  if (serializedSize(value) <= maxChars) return value;
  const suffix = `\n${TRUNCATION_MARKER} (${value.length.toLocaleString()} chars total)`;
  const budget = Math.max(0, maxChars - serializedSize(suffix));
  if (budget > 0) {
    let keep = Math.min(value.length, budget);
    let candidate = sliceSafe(value, keep) + suffix;
    while (keep > 0 && serializedSize(candidate) > maxChars) {
      keep = Math.max(0, keep - Math.ceil((serializedSize(candidate) - maxChars) / 2));
      candidate = sliceSafe(value, keep) + suffix;
    }
    if (serializedSize(candidate) <= maxChars) return candidate;
  }
  return serializedSize(TRUNCATION_MARKER) <= maxChars
    ? TRUNCATION_MARKER
    : sliceSafe(TRUNCATION_MARKER, Math.max(0, maxChars - 2));
}

function buildArrayMarker(dropped: number, maxEntryBudget: number): string | null {
  if (maxEntryBudget < 2) return null;
  for (const c of [
    `${TRUNCATION_MARKER} ${dropped.toLocaleString()} more items`,
    `${TRUNCATION_MARKER} (+${dropped.toLocaleString()})`,
    TRUNCATION_MARKER,
  ]) {
    if (serializedSize(c) <= maxEntryBudget) return c;
  }
  return sliceSafe(TRUNCATION_MARKER, maxEntryBudget - 2);
}

function buildOmittedNotice(omitted: string[], valBudget: number): string | null {
  if (valBudget < 2) return null;
  const base = `${omitted.length} keys omitted`;
  const baseSize = serializedSize(base);
  if (baseSize > valBudget) {
    const short = `${omitted.length} omitted`;
    return serializedSize(short) <= valBudget ? short : "";
  }

  const maxInner = valBudget - 2;
  const baseInner = baseSize - 2;
  const shown: string[] = [];
  let shownInner = 0;

  for (let i = 0; i < omitted.length; i++) {
    const k = omitted[i];
    const remainingAfter = omitted.length - (i + 1);
    const moreSuffix = remainingAfter > 0 ? ` (+${remainingAfter.toLocaleString()} more)` : "";
    const kInner = serializedSize(k) - 2;
    if (baseInner + shownInner + 2 + kInner + moreSuffix.length > maxInner) break;
    shown.push(k);
    shownInner += 2 + kInner;
  }

  if (shown.length === 0) return base;
  const more = omitted.length - shown.length;
  return more > 0
    ? `${base}: ${shown.join(", ")} (+${more.toLocaleString()} more)`
    : `${base}: ${shown.join(", ")}`;
}

function shrinkJson(value: Json, maxChars: number, sizes: WeakMap<object, number>): Json {
  if (measureJson(value, sizes) <= maxChars) return value;
  if (typeof value === "string") return shrinkString(value, maxChars);
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    const minMarker = buildArrayMarker(value.length, maxChars - 2);
    if (minMarker === null) return sliceSafe(TRUNCATION_MARKER, Math.max(0, maxChars - 2));
    const reserve = serializedSize(minMarker) + 1;
    const perItemCap = Math.max(MIN_SLOT, Math.floor((maxChars - reserve - 2) / Math.min(value.length, 8)));

    const out: Json[] = [];
    let used = 2; // []
    for (let i = 0; i < value.length; i++) {
      const comma = out.length > 0 ? 1 : 0;
      const neededReserve = i === value.length - 1 ? 0 : reserve;
      const remaining = maxChars - used - comma - neededReserve;
      if (remaining < 2 || (remaining < MIN_SLOT && out.length > 0)) break;

      const itemBudget = Math.min(remaining, perItemCap);
      const itemSize = measureJson(value[i], sizes);
      const shrunk = itemSize <= itemBudget ? value[i] : shrinkJson(value[i], itemBudget, sizes);
      const shrunkSize = shrunk === value[i] ? itemSize : serializedSize(shrunk);
      if (used + comma + shrunkSize + neededReserve > maxChars) break;
      out.push(shrunk);
      used += comma + shrunkSize;
    }

    const dropped = value.length - out.length;
    if (dropped > 0) {
      const markerStr = buildArrayMarker(dropped, maxChars - used - (out.length > 0 ? 1 : 0));
      if (markerStr !== null) out.push(markerStr);
    }
    return out;
  }

  // Object: drop largest entries first until remaining keys fit (including truncation marker),
  // shrinking a borderline value in place when that lets it fit cleanly.
  const entries = Object.entries(value);
  const keySizes = entries.map(([k]) => serializedSize(k));
  const valSizes = entries.map(([, v]) => measureJson(v, sizes));
  const entryCosts = entries.map((_, i) => keySizes[i] + 1 + valSizes[i]);
  const order = entries.map((_, i) => i).sort((a, b) => entryCosts[b] - entryCosts[a]);
  const dropped = new Set<number>();

  let keptCount = entries.length;
  let keptBytes = entryCosts.reduce((sum, n) => sum + n, 0);
  const minMarkerEntryCost = MARKER_KEY_COST + serializedSize(`${entries.length} keys omitted`);
  const currentTotal = (withMarker: boolean) => {
    const base = keptCount === 0 ? 2 : 2 + keptBytes + (keptCount - 1);
    return withMarker ? base + (keptCount > 0 ? 1 : 0) + minMarkerEntryCost : base;
  };

  for (const idx of order) {
    const total = currentTotal(dropped.size > 0);
    if (total <= maxChars) break;

    const availForVal = valSizes[idx] - (total - maxChars);
    if (availForVal >= MIN_SLOT || (keptCount === 1 && availForVal >= 2)) {
      const shrunk = shrinkJson(entries[idx][1], availForVal, sizes);
      const shrunkSize = serializedSize(shrunk);
      if (shrunkSize <= availForVal) {
        entries[idx] = [entries[idx][0], shrunk];
        keptBytes -= valSizes[idx] - shrunkSize;
        valSizes[idx] = shrunkSize;
        break;
      }
    }

    dropped.add(idx);
    keptCount--;
    keptBytes -= entryCosts[idx];
  }

  const out: { [key: string]: Json } = {};
  const omitted: string[] = [];
  let outKeptCount = 0;
  let outKeptBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    if (dropped.has(i) || (dropped.size > 0 && entries[i][0] === TRUNCATION_MARKER)) {
      omitted.push(entries[i][0]);
    } else {
      out[entries[i][0]] = entries[i][1];
      outKeptCount++;
      outKeptBytes += keySizes[i] + 1 + valSizes[i];
    }
  }

  if (omitted.length > 0) {
    const baseSize = outKeptCount === 0 ? 2 : 2 + outKeptBytes + (outKeptCount - 1);
    const valBudget = maxChars - baseSize - (outKeptCount > 0 ? 1 : 0) - MARKER_KEY_COST;
    const notice = buildOmittedNotice(omitted, valBudget);
    if (notice !== null) out[TRUNCATION_MARKER] = notice;
    else if (outKeptCount === 0) return sliceSafe(TRUNCATION_MARKER, Math.max(0, maxChars - 2));
  }

  return out;
}

/**
 * Format a sandbox result for the LLM. When `shouldTruncate` is true, structured values
 * are shrunk in place so the returned text remains valid JSON with `--- TRUNCATED ---` markers
 * and strictly respects `maxChars`.
 */
export function formatCodeResult(value: unknown, maxChars: number, shouldTruncate: boolean): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : maxChars === Infinity ? Infinity : 0;

  if (value === undefined) {
    return shouldTruncate && "undefined".length > limit ? sliceSafe("undefined", limit) : "undefined";
  }

  if (typeof value === "string") {
    if (!shouldTruncate || value.length <= limit) return value;
    const estTokens = Math.ceil(value.length / 4);
    const notice = `\n\n${TRUNCATION_MARKER}\nResponse was ~${estTokens.toLocaleString()} tokens. Narrow the request or pass truncate: false.`;
    if (notice.length <= limit) {
      return sliceSafe(value, limit - notice.length) + notice;
    }
    const shortNotice = `\n${TRUNCATION_MARKER}`;
    if (shortNotice.length <= limit) {
      return sliceSafe(value, limit - shortNotice.length) + shortNotice;
    }
    return sliceSafe(TRUNCATION_MARKER, limit);
  }

  const jsonSafe = toJsonSafe(value);
  if (!shouldTruncate) {
    return JSON.stringify(jsonSafe, null, 2) ?? "undefined";
  }

  const sizes = new WeakMap<object, number>();
  measureJson(jsonSafe, sizes);
  const shaped = shrinkJson(jsonSafe, limit, sizes);
  const pretty = JSON.stringify(shaped, null, 2) ?? "undefined";
  if (pretty.length <= limit) return pretty;
  const compact = JSON.stringify(shaped) ?? "undefined";
  if (compact.length <= limit) return compact;
  if (limit >= 2) {
    return JSON.stringify(sliceSafe(TRUNCATION_MARKER, limit - 2));
  }
  return sliceSafe(compact, limit);
}
