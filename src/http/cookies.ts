import { COOKIE_NAME_RE, isSafeCookieValue } from "../config.js";

export interface ParsedCookie {
  name: string;
  value: string;
  cleared: boolean;
}

/** Splits a comma-joined `Set-Cookie` header value without breaking `Expires=Wed, 21 Oct ...` dates or cookie values containing `expires=`. */
function splitCombinedSetCookie(combined: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inAttributes = false;
  let atAttrStart = false;
  let inExpires = false;
  for (let i = 0; i < combined.length; i += 1) {
    const ch = combined[i];
    if (ch === ";") {
      inAttributes = true;
      atAttrStart = true;
      inExpires = false;
      continue;
    }
    if (inAttributes && atAttrStart) {
      if (ch === " " || ch === "\t") {
        continue;
      }
      if (combined.slice(i, i + 8).toLowerCase() === "expires=") {
        inExpires = true;
      }
      atAttrStart = false;
    }
    if (ch === ",") {
      if (inExpires) {
        inExpires = false;
        continue;
      }
      const rest = combined.slice(i + 1).trimStart();
      if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/.test(rest)) {
        parts.push(combined.slice(start, i).trim());
        start = i + 1;
        inAttributes = false;
        atAttrStart = false;
        inExpires = false;
      }
    }
  }
  const tail = combined.slice(start).trim();
  if (tail !== "") {
    parts.push(tail);
  }
  return parts;
}

function parseSingleSetCookie(header: string, referenceNowMs: number = Date.now()): ParsedCookie | null {
  const segments = header.split(";");
  const rawFirst = segments[0] ?? "";
  if (rawFirst === "" || !/^[\x20-\x7e]+$/.test(rawFirst)) {
    return null;
  }
  const first = rawFirst.trim();
  const eq = first.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!COOKIE_NAME_RE.test(name)) {
    return null;
  }
  let hasMaxAge = false;
  let maxAgeCleared = false;
  let expiresCleared = false;
  for (const rawAttr of segments.slice(1)) {
    const attr = rawAttr.trim();
    const maxAgeMatch = /^max-age\s*=\s*(-?\d+)$/i.exec(attr);
    if (maxAgeMatch !== null) {
      hasMaxAge = true;
      maxAgeCleared = Number(maxAgeMatch[1]) <= 0;
      continue;
    }
    const expiresMatch = /^expires\s*=\s*(.+)$/i.exec(attr);
    if (expiresMatch !== null) {
      const parsedDate = Date.parse((expiresMatch[1] ?? "").trim());
      if (Number.isFinite(parsedDate)) {
        expiresCleared = parsedDate <= referenceNowMs;
      }
    }
  }
  const cleared = value === "" || (hasMaxAge ? maxAgeCleared : expiresCleared);
  if (!cleared && !isSafeCookieValue(value)) {
    return null;
  }
  return { name, value, cleared };
}

function isStringArray(value: Headers | readonly string[]): value is readonly string[] {
  return Array.isArray(value);
}

function findLastItem<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined && predicate(item)) {
      return item;
    }
  }
  return undefined;
}

/**
 * Extracts a `Set-Cookie` entry from `Headers` (via `getSetCookie()` when available) or raw header strings.
 * Follows RFC 6265 §5.3 last-wins semantics: prefers `preferredName`, then any `task_board_session*` cookie,
 * then the last valid cookie when `preferredName` is omitted.
 */
export function parseSetCookie(
  headers: Headers | readonly string[],
  preferredName?: string,
  referenceNowMs?: number,
): ParsedCookie | null {
  let rawHeaders: string[];
  let resolvedNowMs = referenceNowMs !== undefined && Number.isFinite(referenceNowMs) ? referenceNowMs : Date.now();
  if (isStringArray(headers)) {
    rawHeaders = [...headers];
  } else {
    if (referenceNowMs === undefined) {
      const dateHeader = headers.get("date");
      if (dateHeader !== null) {
        const parsedDate = Date.parse(dateHeader);
        if (Number.isFinite(parsedDate)) {
          resolvedNowMs = parsedDate;
        }
      }
    }
    if (typeof headers.getSetCookie === "function") {
      rawHeaders = headers.getSetCookie();
    } else {
      const combined = headers.get("set-cookie");
      rawHeaders = combined === null ? [] : splitCombinedSetCookie(combined);
    }
  }
  const parsed: ParsedCookie[] = [];
  for (const raw of rawHeaders) {
    const entry = parseSingleSetCookie(raw, resolvedNowMs);
    if (entry !== null) {
      parsed.push(entry);
    }
  }
  if (parsed.length === 0) {
    return null;
  }
  if (preferredName !== undefined) {
    const exact = findLastItem(parsed, (cookie) => cookie.name === preferredName);
    if (exact !== undefined) {
      return exact;
    }
    return findLastItem(parsed, (cookie) => cookie.name.startsWith("task_board_session")) ?? null;
  }
  const sessionCookie = findLastItem(parsed, (cookie) => cookie.name.startsWith("task_board_session"));
  return sessionCookie ?? parsed[parsed.length - 1] ?? null;
}
