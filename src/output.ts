import { AsyncLocalStorage } from "node:async_hooks";
import { cellText, oneLine } from "./util.js";

export interface TextSink {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

interface Sinks {
  stdout: TextSink;
  stderr: TextSink;
}

// Commands print through the module-level functions below. The streams they print to belong to the run in
// progress (`withOutputSinks`), carried along its async calls, so concurrent runs never share or clobber them.
const storage = new AsyncLocalStorage<Sinks>();

function current(): Sinks {
  return storage.getStore() ?? { stdout: process.stdout, stderr: process.stderr };
}

/** Runs `fn` with `out`, `errOut`, `emitJson`, and `emitJsonLine` writing to `sinks`, for everything `fn` starts. */
export function withOutputSinks<T>(sinks: Sinks, fn: () => T): T {
  return storage.run(sinks, fn);
}

/** A line on stdout. */
export function out(text = ""): void {
  current().stdout.write(`${text}\n`);
}

/** A line on stderr. */
export function errOut(text = ""): void {
  current().stderr.write(`${text}\n`);
}

const JSON_C1_CONTROLS = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

function stringifySafeJson(data: unknown, indent?: number): string {
  return JSON.stringify(data, null, indent).replace(
    JSON_C1_CONTROLS,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Pretty-printed JSON document followed by a newline. */
export function emitJson(data: unknown): void {
  current().stdout.write(`${stringifySafeJson(data, 2)}\n`);
}

/** Single-line JSON record followed by a newline (NDJSON), for realtime streaming output. */
export function emitJsonLine(data: unknown): void {
  current().stdout.write(`${stringifySafeJson(data)}\n`);
}

export function displayText(value: unknown): string {
  return oneLine(cellText(value));
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });
const ZERO_WIDTH_GRAPHEME_RE = /^[\p{Control}\p{Mark}\p{Format}]+$/u;
const WIDE_EMOJI_RE = /\p{Emoji_Presentation}|(?:\p{Extended_Pictographic}\uFE0F)|[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3/u;

function isEastAsianWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Terminal column width of `text` using built-in grapheme segmentation (handles emoji, combining marks, and CJK). */
export function displayWidth(text: string): number {
  let total = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    if (segment === "" || ZERO_WIDTH_GRAPHEME_RE.test(segment)) {
      continue;
    }
    if (WIDE_EMOJI_RE.test(segment)) {
      total += 2;
      continue;
    }
    const cp = segment.codePointAt(0);
    total += cp !== undefined && isEastAsianWide(cp) ? 2 : 1;
  }
  return total;
}

function pad(text: string, size: number): string {
  return text + " ".repeat(Math.max(0, size - displayWidth(text)));
}

/** Left-aligned columns separated by two spaces, a dashed rule under the headers, no trailing blanks. */
export function formatTable(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const body = rows.map((row) => row.map(displayText));
  const widths = headers.map((header) => displayWidth(header));
  for (const row of body) {
    row.forEach((text, index) => {
      if (index < widths.length) {
        widths[index] = Math.max(widths[index] ?? 0, displayWidth(text));
      }
    });
  }
  const render = (cells: readonly string[]): string =>
    widths
      .map((size, index) => pad(cells[index] ?? "", size))
      .join("  ")
      .trimEnd();
  return [render(headers), render(widths.map((size) => "-".repeat(size))), ...body.map(render)].join("\n");
}

/** `YYYY-MM-DD HH:MM:SSZ` for epoch seconds; anything else is shown as given, null as a dash. */
export function formatTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value * 1000);
    if (!Number.isNaN(date.getTime())) {
      return `${date.toISOString().slice(0, 19).replace("T", " ")}Z`;
    }
  }
  if (value === null || value === undefined) {
    return "-";
  }
  return displayText(value);
}
