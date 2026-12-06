import { CliError, EXIT_VALIDATION } from "./errors.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: unknown };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A trimmed, non-empty string, or undefined. */
export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Every string element of an array, in order; anything else is dropped. */
export function stringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string");
}

/** Display text for a table cell or a summary line: null and undefined show as a dash. */
export function cellText(value: unknown, fallback = "-"): string {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return JSON.stringify(value);
}

/** `YYYY-MM-DDTHH:MM:SSZ`, the second-resolution UTC stamp stored in config files. */
export function utcNowIso(now: Date = new Date()): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Comma-separated and repeated values flattened into one de-duplicated list that keeps first-seen order. */
export function splitCsvList(items: readonly string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of items ?? []) {
    for (const part of raw.split(",")) {
      const value = part.trim();
      if (value !== "" && !seen.has(value)) {
        seen.add(value);
        result.push(value);
      }
    }
  }
  return result;
}

// C0 controls (except tab and LF when `keepLayout`), DEL, C1 controls, and Unicode Bidi overrides/isolates.
// Server-provided text reaches a terminal through these helpers, and stray escape/CR/Bidi bytes must not spoof output.
// eslint-disable-next-line no-control-regex -- matching control characters is the whole point
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// eslint-disable-next-line no-control-regex -- matching control characters is the whole point
const CONTROL_STRIP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// eslint-disable-next-line no-control-regex -- matching control characters is the whole point
const CONTROL_KEEP_LAYOUT_TEST = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** One line of safe text: Unicode Bidi controls are stripped and every C0/DEL/C1 control becomes a space. */
export function oneLine(value: string): string {
  return value.replace(BIDI_CONTROLS, "").replace(CONTROL_ALL, " ");
}

/** Multi-line text with CRLF normalized to LF and all dangerous control/CR/Bidi characters removed (tabs and LF stay). */
export function stripControls(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(CONTROL_STRIP, "");
}

/** True when `value` contains any control character other than tab, LF or CR. */
export function hasDisallowedControls(value: string): boolean {
  return CONTROL_KEEP_LAYOUT_TEST.test(value);
}

const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9_.:/@+,-]+$/;

/** Returns `value` bare when it contains only safe shell token characters, otherwise POSIX single-quoted `'...'`. */
export function shellQuoteArg(value: string): string {
  const clean = oneLine(value);
  if (SAFE_SHELL_ARG_RE.test(clean)) {
    return clean;
  }
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function truncate(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, Math.max(0, max - 1)).join("")}\u2026`;
}

export function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Parses a positive safe integer option value or throws a validation `CliError`. */
export function parsePositiveInt(flag: string, raw: string): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value <= 0) {
    throw new CliError(`--${flag} must be a positive whole number.`, { exitCode: EXIT_VALIDATION });
  }
  return value;
}

/** Compact relative age for Unix epoch seconds (e.g. "just now", "12s ago", "5m ago", "3h ago", "2d ago"). */
export function formatRelativeAge(epochSeconds: number, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(epochSeconds) || !Number.isFinite(nowSeconds)) {
    return "-";
  }
  const diff = Math.max(0, Math.floor(nowSeconds - epochSeconds));
  if (diff < 5) {
    return "just now";
  }
  if (diff < 60) {
    return `${diff}s ago`;
  }
  if (diff < 3_600) {
    return `${Math.floor(diff / 60)}m ago`;
  }
  if (diff < 86_400) {
    return `${Math.floor(diff / 3_600)}h ago`;
  }
  return `${Math.floor(diff / 86_400)}d ago`;
}
