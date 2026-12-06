import { AsyncLocalStorage } from "node:async_hooks";
import { cellText, oneLine, stripControls } from "./util.js";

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

/** Runs `fn` with `out`, `errOut`, `outRaw`, `emitJson`, and `emitJsonLine` writing to `sinks`, for everything `fn` starts. */
export function withOutputSinks<T>(sinks: Sinks, fn: () => T): T {
  return storage.run(sinks, fn);
}

export function stdoutIsTty(): boolean {
  return current().stdout.isTTY === true;
}

/** A line on stdout. */
export function out(text = ""): void {
  current().stdout.write(`${text}\n`);
}

/** A line on stderr. */
export function errOut(text = ""): void {
  current().stderr.write(`${text}\n`);
}

/** Text exactly as given, no newline added. Control characters are dropped when a terminal is reading. */
export function outRaw(text: string): void {
  current().stdout.write(stdoutIsTty() ? stripControls(text) : text);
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

function width(text: string): number {
  return Array.from(text).length;
}

function pad(text: string, size: number): string {
  return text + " ".repeat(Math.max(0, size - width(text)));
}

/** Left-aligned columns separated by two spaces, a dashed rule under the headers, no trailing blanks. */
export function formatTable(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const body = rows.map((row) => row.map(displayText));
  const widths = headers.map((header) => width(header));
  for (const row of body) {
    row.forEach((text, index) => {
      if (index < widths.length) {
        widths[index] = Math.max(widths[index] ?? 0, width(text));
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
