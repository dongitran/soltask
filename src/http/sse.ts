import { CliError, EXIT_RUNTIME } from "../errors.js";
import type { StreamEvent } from "../types.js";
import { cellText, isObject, nonEmptyString, oneLine, type JsonObject } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import { parseSetCookie, type ParsedCookie } from "./cookies.js";
import { buildHttpError, describeNonJson, mapTransportError, rejectRedirect } from "./errors.js";

export const MAX_SSE_LINE_BYTES = 256 * 1024;
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 60_000;
export const MIN_SSE_RETRY_MS = 200;
export const MAX_SSE_RETRY_MS = 60_000;

const KNOWN_SSE_EVENTS: ReadonlySet<string> = new Set(["task", "typing", "status"]);
const FORBIDDEN_REQUEST_HEADERS = /^(?:origin|sec-fetch-.*)$/i;

export interface StreamEventsOptions {
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
  /** Invoked right after the SSE response passes status and Content-Type checks, before reading frames. */
  onOpen?: () => void | Promise<void>;
  /** Invoked when the server sends a valid WHATWG `retry: <ms>` directive (clamped to `[200, 60_000]` ms). */
  onRetryHint?: (ms: number) => void;
  /** Overrides client-level SSE read-idle timeout (ms) for this stream. */
  idleTimeoutMs?: number;
}

export interface StreamSseDeps {
  url: string;
  timeoutMs: number;
  maxResponseBytes: number;
  sseIdleTimeoutMs: number;
  preferredCookieName: string | undefined;
  fetchFn: typeof fetch;
  attachAuthHeaders: (headers: Record<string, string>) => void;
  checkProtocolHeader: (headers: Readonly<Record<string, string>>) => void;
  maybeRenewCookie: (setCookie: ParsedCookie | null, requireAuth: boolean, status: number, issuedAtMs: number) => void;
}

function parseStreamFrame(eventName: string, dataText: string): StreamEvent | null {
  if (eventName !== "task" && eventName !== "typing" && eventName !== "status") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataText);
  } catch {
    return null;
  }
  if (!isObject(parsed)) {
    return null;
  }
  if (eventName === "task") {
    const community = nonEmptyString(parsed["community"]);
    const root = nonEmptyString(parsed["root"]);
    const version = parsed["version"];
    if (community === undefined || root === undefined || typeof version !== "number") {
      return null;
    }
    return { event: "task", data: { community, root, version } };
  }
  if (eventName === "typing") {
    const community = nonEmptyString(parsed["community"]);
    const channel = nonEmptyString(parsed["channel"]);
    const pubkey = nonEmptyString(parsed["pubkey"]);
    const root = parsed["root"] === null || typeof parsed["root"] === "string" ? parsed["root"] : null;
    if (community === undefined || channel === undefined || pubkey === undefined) {
      return null;
    }
    return { event: "typing", data: { community, channel, root, pubkey } };
  }
  const community = nonEmptyString(parsed["community"]);
  const state = parsed["state"];
  const degradedSince = parsed["degradedSince"];
  if (
    community === undefined ||
    (state !== "connecting" && state !== "live" && state !== "degraded" && state !== "closed") ||
    (degradedSince !== null && typeof degradedSince !== "number")
  ) {
    return null;
  }
  return { event: "status", data: { community, state, degradedSince } };
}

/** Reads an HTTP response body up to `maxBytes`, actively unblocking if `signal` aborts (even for custom streams). */
export async function readBoundedResponse(
  response: Response,
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const tooLarge = (): CliError => new CliError(`Response from ${url} exceeded ${maxBytes} bytes`, { exitCode: EXIT_RUNTIME });
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && contentLength.trim() !== "") {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors so size-limit error is reported.
      }
      throw tooLarge();
    }
  }
  if (response.body === null) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  const readStep = async (): Promise<{ done: boolean; value?: unknown }> => {
    if (signal === undefined) {
      return reader.read();
    }
    const isAborted = (): boolean => signal.aborted;
    if (isAborted()) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors on abort.
      }
      throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
    }
    let onAbort: (() => void) | undefined;
    const readPromise = reader.read();
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
        void readPromise.catch(() => undefined);
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const step = await Promise.race([readPromise, abortPromise]);
      if (isAborted()) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
      }
      return step;
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  try {
    for (;;) {
      const step = await readStep();
      if (step.done || !(step.value instanceof Uint8Array)) {
        break;
      }
      total += step.value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors so size-limit error is reported.
        }
        throw tooLarge();
      }
      chunks.push(Buffer.from(step.value));
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

async function readNonSseSnippet(response: Response, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const maxBytes = 8192;
  const deadline = Date.now() + Math.min(timeoutMs, 2000);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted === true) {
        break;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = reader.read();
      let step: { done: boolean; value?: Uint8Array };
      try {
        step = await Promise.race([
          readPromise,
          new Promise<{ done: true; value: undefined }>((resolve) => {
            timer = setTimeout(() => {
              void readPromise.catch(() => undefined);
              resolve({ done: true, value: undefined });
            }, remaining);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      if (step.done || !(step.value instanceof Uint8Array)) {
        break;
      }
      const take = Math.min(step.value.byteLength, maxBytes - total);
      chunks.push(Buffer.from(step.value.subarray(0, take)));
      total += take;
    }
  } catch {
    // Best-effort snippet; always cancel the stream and report the non-SSE response.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream-cancel errors.
    }
    reader.releaseLock();
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

async function readChunkWithWatchdog(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  url: string,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  const hasWatchdog = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
  if (!hasWatchdog && signal === undefined) {
    return reader.read();
  }
  if (signal?.aborted === true) {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on abort.
    }
    throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
  }
  const readPromise = reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const racers: Array<Promise<{ done: boolean; value?: Uint8Array }>> = [readPromise];
  if (hasWatchdog) {
    racers.push(
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const message = `SSE stream ${url} idle timeout after ${idleTimeoutMs} ms`;
          reject(
            new CliError(message, {
              exitCode: EXIT_RUNTIME,
              retryable: true,
              payload: { ok: false, error: "sse_idle_timeout", message },
            }),
          );
          void readPromise.catch(() => undefined);
          void reader.cancel().catch(() => undefined);
        }, idleTimeoutMs);
      }),
    );
  }
  if (signal !== undefined) {
    racers.push(
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
          void readPromise.catch(() => undefined);
          void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined && signal !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Connects to `GET /api/stream`, validates headers and Content-Type under a bounded handshake timer,
 * parses WHATWG SSE §9.2.6 frames with an idle-socket watchdog, and yields typed `StreamEvent` objects.
 */
export async function* streamSseEvents(
  deps: StreamSseDeps,
  options: StreamEventsOptions = {},
): AsyncGenerator<StreamEvent, void, void> {
  const { url } = deps;
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    "User-Agent": `${PROGRAM}/${VERSION} (node/${process.versions.node}; ${process.platform})`,
  };
  deps.attachAuthHeaders(headers);
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (FORBIDDEN_REQUEST_HEADERS.test(name)) {
      throw new Error(`${PROGRAM} never sends the ${name} header`);
    }
    headers[name] = value;
  }

  const handshakeController = new AbortController();
  const handshakeTimer = setTimeout(() => {
    handshakeController.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, deps.timeoutMs);
  const fetchSignal =
    options.signal === undefined
      ? handshakeController.signal
      : AbortSignal.any([options.signal, handshakeController.signal]);

  let response: Response;
  const streamStartedAtMs = Date.now();
  try {
    try {
      response = await deps.fetchFn(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: fetchSignal,
      });
    } catch (err) {
      if (options.signal?.aborted === true && !handshakeController.signal.aborted) {
        return;
      }
      throw mapTransportError(err, "GET", url, deps.timeoutMs, options.signal, handshakeController.signal);
    }

    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream-cancel errors so redirect refusal is reported.
      }
      throw rejectRedirect(response.status, response.headers.get("location"), url);
    }

    const responseHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    deps.checkProtocolHeader(responseHeaders);

    if (!response.ok) {
      let bytes: Buffer;
      try {
        bytes = await readBoundedResponse(response, url, deps.maxResponseBytes, fetchSignal);
      } catch (err) {
        if (options.signal?.aborted === true && !handshakeController.signal.aborted) {
          return;
        }
        if (handshakeController.signal.aborted) {
          throw mapTransportError(err, "GET", url, deps.timeoutMs, options.signal, handshakeController.signal);
        }
        try {
          await response.body?.cancel();
        } catch {
          // Preserve HTTP error status when canceling error body fails.
        }
        bytes = Buffer.alloc(0);
      }
      const text = new TextDecoder("utf-8").decode(bytes);
      let body: JsonObject;
      try {
        const parsed: unknown = JSON.parse(text);
        body = isObject(parsed) ? parsed : { error: `http_${response.status}`, message: oneLine(cellText(parsed)) };
      } catch {
        body = { error: `http_${response.status}`, message: describeNonJson(text, responseHeaders["content-type"] ?? "") };
      }
      throw buildHttpError({ status: response.status, statusText: response.statusText, headers: responseHeaders }, body);
    }

    const contentType = responseHeaders["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      const snippet = await readNonSseSnippet(response, deps.timeoutMs, fetchSignal);
      throw new CliError(
        `Expected text/event-stream from GET /api/stream but received ${describeNonJson(snippet, contentType)}`,
        { exitCode: EXIT_RUNTIME, retryable: true },
      );
    }
  } finally {
    clearTimeout(handshakeTimer);
  }

  const setCookie = parseSetCookie(response.headers, deps.preferredCookieName);
  deps.maybeRenewCookie(setCookie, true, response.status, streamStartedAtMs);

  if (options.onOpen !== undefined) {
    try {
      await options.onOpen();
    } catch (err) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors when onOpen fails.
      }
      throw err;
    }
    if (options.signal?.aborted === true) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors when onOpen aborted the stream early.
      }
      return;
    }
  }

  if (response.body === null) {
    return;
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? deps.sseIdleTimeoutMs;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let pendingLineParts: string[] = [];
  let pendingLineBytes = 0;
  let skipLeadingLf = false;
  let eventName = "";
  let dataLines: string[] = [];
  let eventDataBytes = 0;

  const resetEvent = (): void => {
    eventName = "";
    dataLines = [];
    eventDataBytes = 0;
  };

  const flushEvent = (): StreamEvent | null => {
    if (!KNOWN_SSE_EVENTS.has(eventName) || dataLines.length === 0) {
      resetEvent();
      return null;
    }
    const ev = parseStreamFrame(eventName, dataLines.join("\n"));
    resetEvent();
    return ev;
  };

  const processLine = (line: string): StreamEvent | null => {
    if (line === "") {
      return flushEvent();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
      if (eventName !== "" && !KNOWN_SSE_EVENTS.has(eventName)) {
        dataLines = [];
        eventDataBytes = 0;
      }
    } else if (field === "data") {
      // Buffer unconditionally when eventName is still unset (supports data: before event:) or known;
      // skip huge unknown event payloads once a non-empty unknown event: name has been declared.
      if (eventName !== "" && !KNOWN_SSE_EVENTS.has(eventName)) {
        return null;
      }
      const addedBytes = (dataLines.length > 0 ? 1 : 0) + Buffer.byteLength(value, "utf8");
      eventDataBytes += addedBytes;
      if (eventDataBytes > MAX_SSE_EVENT_BYTES) {
        throw new CliError(`SSE stream event exceeded ${MAX_SSE_EVENT_BYTES} bytes`, {
          exitCode: EXIT_RUNTIME,
          retryable: true,
        });
      }
      dataLines.push(value);
    } else if (field === "retry" && /^\d+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        const clamped = Math.min(MAX_SSE_RETRY_MS, Math.max(MIN_SSE_RETRY_MS, parsed));
        options.onRetryHint?.(clamped);
      }
    }
    return null;
  };

  try {
    for (;;) {
      let step: { done: boolean; value?: Uint8Array };
      try {
        step = await readChunkWithWatchdog(reader, url, idleTimeoutMs, options.signal);
      } catch (err) {
        if (options.signal?.aborted === true) {
          return;
        }
        throw mapTransportError(err, "GET", url, deps.timeoutMs, options.signal);
      }
      if (step.done) {
        break;
      }
      const chunkText = decoder.decode(step.value, { stream: true });
      if (chunkText.length === 0) {
        continue;
      }
      let pos = 0;
      if (skipLeadingLf && chunkText.startsWith("\n")) {
        pos = 1;
      }
      skipLeadingLf = false;

      while (pos < chunkText.length) {
        const lf = chunkText.indexOf("\n", pos);
        const cr = chunkText.indexOf("\r", pos);
        if (lf === -1 && cr === -1) {
          const rest = chunkText.slice(pos);
          pendingLineBytes += Buffer.byteLength(rest, "utf8");
          if (pendingLineBytes > MAX_SSE_LINE_BYTES) {
            throw new CliError(`SSE stream line exceeded ${MAX_SSE_LINE_BYTES} bytes`, {
              exitCode: EXIT_RUNTIME,
              retryable: true,
            });
          }
          pendingLineParts.push(rest);
          break;
        }
        const end = cr !== -1 && (lf === -1 || cr < lf) ? cr : lf;
        const segment = chunkText.slice(pos, end);
        const lineBytes = pendingLineBytes + Buffer.byteLength(segment, "utf8");
        if (lineBytes > MAX_SSE_LINE_BYTES) {
          throw new CliError(`SSE stream line exceeded ${MAX_SSE_LINE_BYTES} bytes`, {
            exitCode: EXIT_RUNTIME,
            retryable: true,
          });
        }
        const line = pendingLineParts.length === 0 ? segment : `${pendingLineParts.join("")}${segment}`;
        pendingLineParts = [];
        pendingLineBytes = 0;

        if (end === cr) {
          if (cr + 1 < chunkText.length) {
            pos = chunkText[cr + 1] === "\n" ? cr + 2 : cr + 1;
          } else {
            skipLeadingLf = true;
            pos = cr + 1;
          }
        } else {
          pos = lf + 1;
        }

        const ev = processLine(line);
        if (ev !== null) {
          yield ev;
        }
      }
    }
    const trailing = decoder.decode();
    if (trailing !== "") {
      pendingLineBytes += Buffer.byteLength(trailing, "utf8");
      if (pendingLineBytes > MAX_SSE_LINE_BYTES) {
        throw new CliError(`SSE stream line exceeded ${MAX_SSE_LINE_BYTES} bytes`, {
          exitCode: EXIT_RUNTIME,
          retryable: true,
        });
      }
    }
    // Per WHATWG SSE §9.2.5/6, any unterminated frame at EOF without a trailing blank line is discarded.
    resetEvent();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream-cancel errors on teardown.
    }
    reader.releaseLock();
  }
}
