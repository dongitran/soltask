import { setTimeout as sleep } from "node:timers/promises";
import { COOKIE_NAME_RE, isNonLoopbackHttp, isSafeCookieValue, type SessionAuth } from "./config.js";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, exitCodeForStatus } from "./errors.js";
import { errOut } from "./output.js";
import type { CommunityView, LinkState, MeResponse, SignInResponse, StreamEvent } from "./types.js";
import { cellText, errorCode, isObject, nonEmptyString, oneLine, truncate, type JsonObject } from "./util.js";
import { PROGRAM, PROTOCOL_VERSION, VERSION } from "./version.js";

export const UNLOCK_HEADER = "X-Task-Board-Key";
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_RATE_LIMIT_RETRIES = 2;
export const MAX_RETRY_SLEEP_MS = 5_000;
export const DEFAULT_WAIT_LIVE_TIMEOUT_MS = 15_000;
export const WAIT_LIVE_POLL_MS = 250;
export const MAX_SSE_LINE_BYTES = 256 * 1024;
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;

// Headers a browser sends to say which page a request came from. A CLI client is not a page, so callers never send them.
const FORBIDDEN_REQUEST_HEADERS = /^(?:origin|sec-fetch-.*)$/i;
const MIN_VERSION_HEADER = /^x-(?:[a-z0-9-]+-)?cli-min-version$/i;
const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);
const PRE_EXECUTION_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 503]);
const SAFE_IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "PUT", "DELETE"]);
const KNOWN_SSE_EVENTS: ReadonlySet<string> = new Set(["task", "typing", "status"]);
const TLS_ERROR_PATTERN = /(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO|HOSTNAME_MISMATCH|ERR_SSL_)/i;

function isIdempotentRequest(method: string, explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  return SAFE_IDEMPOTENT_METHODS.has(method.toUpperCase());
}

export interface ParsedCookie {
  name: string;
  value: string;
  cleared: boolean;
}

export interface ApiClientOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Extra diagnostic sentence appended when an authenticated call has no session configured. */
  missingAuthHint?: string;
  /** Invoked whenever the server sends a non-empty `Set-Cookie` on an authenticated response. */
  onCookieRenewed?: (cookie: { name: string; value: string }) => void;
  /** Test seam: the `fetch` implementation. */
  fetchFn?: typeof fetch;
  /** Test seam: how waits (rate-limit backoff, waitUntilLive polling) sleep. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
  query?: Readonly<Record<string, unknown>>;
  jsonBody?: unknown;
  headers?: Readonly<Record<string, string>>;
  /** Sets `If-None-Match` and automatically permits HTTP 304 responses. */
  etag?: string;
  /** Send session credentials and refuse to run without them (default true). */
  requireAuth?: boolean;
  /** HTTP statuses returned to the caller instead of raised as errors. */
  allowStatuses?: readonly number[];
  /** Marks a request (such as `POST /api/tasks` with `draftId`) as safe/idempotent for retries. */
  idempotent?: boolean;
  /** Automatically retry HTTP 429 responses carrying a short Retry-After (defaults to whether the request is idempotent). */
  retryRateLimit?: boolean;
  signal?: AbortSignal;
}

export interface ApiResponse<T = unknown> {
  status: number;
  /** Response headers, lower-cased. */
  headers: Record<string, string>;
  /** Parsed session `Set-Cookie` header when present. */
  setCookie: ParsedCookie | null;
  /** Response `ETag` header when present. */
  etag: string | null;
  body: T;
}

export interface WaitLiveResult {
  communities: CommunityView[];
  statuses: Record<string, LinkState>;
  allLive: boolean;
  waitedMs: number;
  timedOut: boolean;
}

export interface StreamEventsOptions {
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
  /** Invoked right after the SSE response passes status and Content-Type checks, before reading frames. */
  onOpen?: () => void | Promise<void>;
}

interface RawResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  setCookie: ParsedCookie | null;
  bytes: Buffer;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

function parseRetryAfter(header: string | undefined): number | null {
  if (header === undefined || !/^\s*\d+(?:\.\d+)?\s*$/.test(header)) {
    return null;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Milliseconds to wait for a numeric `Retry-After` (seconds); null when absent, non-numeric, or > `MAX_RETRY_SLEEP_MS`.
 */
export function retryDelayMs(header: string | undefined): number | null {
  const seconds = parseRetryAfter(header);
  if (seconds === null) {
    return null;
  }
  const ms = seconds * 1000;
  return ms > MAX_RETRY_SLEEP_MS ? null : ms;
}

const IMF_FIXDATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function retryAfterSeconds(header: string | undefined): number | null {
  const parsed = parseRetryAfter(header);
  if (parsed !== null) {
    const seconds = Math.ceil(parsed);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  if (header === undefined) {
    return null;
  }
  const trimmed = header.trim();
  if (!IMF_FIXDATE.test(trimmed)) {
    return null;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  const delta = Math.ceil((timestamp - Date.now()) / 1000);
  return delta > 0 && Number.isSafeInteger(delta) ? delta : null;
}

function retryAfterFromBody(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const seconds = Math.ceil(value);
  return Number.isSafeInteger(seconds) ? seconds : null;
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

/** Redacts userinfo, query parameters, and fragments from a redirect Location before showing it to the user. */
function redactLocation(location: string, baseUrl: string): string {
  const cleaned = oneLine(location).trim();
  if (cleaned === "") {
    return "";
  }
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return `${resolved.protocol}//${resolved.host}${resolved.pathname}`;
    }
    return `${resolved.protocol}//...`;
  } catch {
    return cleaned.replace(/[?#].*$/, "").replace(/^([a-z][a-z0-9+.-]*:\/\/+)[^\s/?#]*@/i, "$1***@");
  }
}

const DESCRIBE_SAMPLE_LIMIT = 8192;

function isTagBoundary(ch: string | undefined): boolean {
  return ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function extractHtmlTagText(html: string, tag: string): string | undefined {
  const lower = html.toLowerCase();
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}`;
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start === -1) {
      return undefined;
    }
    const afterTag = lower[start + openNeedle.length];
    if (!isTagBoundary(afterTag)) {
      pos = start + openNeedle.length;
      continue;
    }
    const openEnd = lower.indexOf(">", start + openNeedle.length);
    if (openEnd === -1) {
      return undefined;
    }
    const closeStart = lower.indexOf(closeNeedle, openEnd + 1);
    if (closeStart === -1) {
      return undefined;
    }
    return html.slice(openEnd + 1, closeStart);
  }
  return undefined;
}

function stripHtmlTagBlocks(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}`;
  const parts: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start === -1) {
      parts.push(html.slice(pos));
      break;
    }
    const afterTag = lower[start + openNeedle.length];
    if (!isTagBoundary(afterTag)) {
      parts.push(html.slice(pos, start + openNeedle.length));
      pos = start + openNeedle.length;
      continue;
    }
    parts.push(html.slice(pos, start), " ");
    const openEnd = lower.indexOf(">", start + openNeedle.length);
    if (openEnd === -1) {
      break;
    }
    const closeStart = lower.indexOf(closeNeedle, openEnd + 1);
    if (closeStart === -1) {
      break;
    }
    const closeEnd = lower.indexOf(">", closeStart + closeNeedle.length);
    if (closeEnd === -1) {
      break;
    }
    pos = closeEnd + 1;
  }
  return parts.join("");
}

function stripHtmlTags(html: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      parts.push(html.slice(pos));
      break;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      parts.push(html.slice(pos));
      break;
    }
    parts.push(html.slice(pos, lt), " ");
    pos = gt + 1;
  }
  return parts.join("");
}

/** A short, safe description of a body that is not JSON: never the raw page, at most one trimmed line. */
export function describeNonJson(text: string, contentType: string): string {
  const sample = text.slice(0, DESCRIBE_SAMPLE_LIMIT);
  const looksHtml = /html/i.test(contentType) || /^\s*<(?:!doctype|html|head|body)/i.test(sample);
  let snippet: string;
  if (looksHtml) {
    const heading = extractHtmlTagText(sample, "title") ?? extractHtmlTagText(sample, "h1");
    snippet = heading ?? stripHtmlTagBlocks(stripHtmlTagBlocks(sample, "script"), "style");
  } else {
    snippet = sample;
  }
  const plain = oneLine(stripHtmlTags(snippet))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  let kind: string;
  if (looksHtml) {
    kind = "an HTML page";
  } else if (contentType !== "") {
    const mime = contentType.split(";")[0]?.trim() ?? "non-JSON";
    if (plain === "" && sample.trim() === "") {
      kind = `an empty ${mime} body`;
    } else {
      const article = /^[aeiou]/i.test(mime) ? "an" : "a";
      kind = `${article} ${mime} body`;
    }
  } else {
    kind = "a non-JSON body";
  }
  return plain === "" ? kind : `${kind}: "${truncate(plain, 160)}"`;
}

function causeOf(err: unknown): unknown {
  return err instanceof Error ? err.cause : undefined;
}

function causeCode(cause: unknown): string | undefined {
  const direct = errorCode(cause);
  if (direct !== undefined) {
    return direct;
  }
  if (typeof cause === "object" && cause !== null && "errors" in cause && Array.isArray(cause.errors)) {
    for (const inner of cause.errors as unknown[]) {
      const code = causeCode(inner);
      if (code !== undefined) {
        return code;
      }
    }
  }
  return undefined;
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

export class ApiClient {
  readonly serverUrl: string;
  private currentSession: SessionAuth | null;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly missingAuthHint: string | undefined;
  private readonly onCookieRenewed: ((cookie: { name: string; value: string }) => void) | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private warnedCleartext = false;
  private warnedProtocol = false;
  private minProtocolRequired: number | null = null;

  constructor(serverUrl: string, session: SessionAuth | null = null, options: ApiClientOptions = {}) {
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.currentSession = session === null ? null : { ...session };
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.missingAuthHint = options.missingAuthHint;
    this.onCookieRenewed = options.onCookieRenewed;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  get session(): SessionAuth | null {
    return this.currentSession;
  }

  /** Higher protocol version advertised by the server's CLI min-version header, or null when compatible/absent. */
  get requiredProtocolVersion(): number | null {
    return this.minProtocolRequired;
  }

  private checkProtocolHeader(headers: Readonly<Record<string, string>>): void {
    for (const [name, value] of Object.entries(headers)) {
      if (!MIN_VERSION_HEADER.test(name) || !/^\s*\d+\s*$/.test(value)) {
        continue;
      }
      const required = Number(value.trim());
      if (Number.isSafeInteger(required) && required > PROTOCOL_VERSION) {
        this.minProtocolRequired = Math.max(this.minProtocolRequired ?? 0, required);
        if (!this.warnedProtocol) {
          this.warnedProtocol = true;
          errOut(
            `Warning: server requires CLI protocol v${required} (this ${PROGRAM} implements v${PROTOCOL_VERSION}); upgrade ${PROGRAM}.`,
          );
        }
      }
    }
  }

  private maybeRenewCookie(setCookie: ParsedCookie | null, requireAuth: boolean, status: number): void {
    if (this.currentSession?.mode !== "cookie") {
      return;
    }
    if (!requireAuth || status < 200 || status >= 300 || setCookie === null || setCookie.cleared || setCookie.value === "") {
      return;
    }
    this.currentSession = {
      ...this.currentSession,
      cookieName: setCookie.name,
      cookieValue: setCookie.value,
    };
    this.onCookieRenewed?.({ name: setCookie.name, value: setCookie.value });
  }

  private buildUrl(path: string, query: RequestOptions["query"]): string {
    let url = `${this.serverUrl}${path}`;
    if (query !== undefined) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") {
          params.append(key, cellText(value));
        }
      }
      const text = params.toString();
      if (text !== "") {
        url = `${url}?${text}`;
      }
    }
    return url;
  }

  private attachAuthHeaders(headers: Record<string, string>): void {
    if (this.currentSession === null) {
      return;
    }
    if (!this.warnedCleartext && isNonLoopbackHttp(this.serverUrl)) {
      this.warnedCleartext = true;
      errOut(
        `Warning: sending session credentials over unencrypted HTTP (${this.serverUrl}); credentials travel in cleartext. Prefer HTTPS.`,
      );
    }
    if (this.currentSession.mode === "cookie") {
      headers["Cookie"] = `${this.currentSession.cookieName}=${this.currentSession.cookieValue}`;
      headers[UNLOCK_HEADER] = this.currentSession.unlock;
    } else {
      headers["Authorization"] = `Bearer ${this.currentSession.token}`;
    }
  }

  private rejectRedirect(status: number, locationHeader: string | null, url: string): CliError {
    const location = redactLocation(locationHeader ?? "", url);
    const target = location === "" ? "" : ` to ${location}`;
    const message =
      `The server answered with a redirect (HTTP ${status}${target}). ${PROGRAM} never follows redirects, so credentials cannot be sent to another ` +
      "location; check the --server URL (scheme, host, and base path).";
    return new CliError(message, {
      exitCode: EXIT_RUNTIME,
      payload: { ok: false, error: "redirect_refused", message },
    });
  }

  private async attempt(
    method: string,
    url: string,
    headers: Record<string, string>,
    payload: Buffer | undefined,
    idempotent: boolean,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.fetchFn(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        redirect: "manual",
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore stream-cancel errors so the redirect refusal is always reported.
        }
        throw this.rejectRedirect(response.status, response.headers.get("location"), url);
      }
      const responseHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      const preferredName = this.currentSession?.mode === "cookie" ? this.currentSession.cookieName : undefined;
      const setCookie = parseSetCookie(response.headers, preferredName);
      let bytes: Buffer;
      if (response.status === 204 || response.status === 205 || response.status === 304) {
        try {
          await response.body?.cancel();
        } catch {
          // Empty-body status; ignore cancel errors.
        }
        bytes = Buffer.alloc(0);
      } else if (response.status >= 200 && response.status < 300) {
        bytes = await this.readBounded(response, url);
      } else {
        try {
          bytes = await this.readBounded(response, url);
        } catch (err) {
          if (signal?.aborted === true || timeout.aborted) {
            throw err;
          }
          try {
            await response.body?.cancel();
          } catch {
            // Preserve the HTTP error status even when cancelling the unread error body fails.
          }
          bytes = Buffer.alloc(0);
        }
      }
      return { status: response.status, statusText: response.statusText, headers: responseHeaders, setCookie, bytes };
    } catch (err) {
      throw this.mapTransportError(err, method, url, signal, timeout, idempotent);
    }
  }

  private async readBounded(response: Response, url: string): Promise<Buffer> {
    const cap = this.maxResponseBytes;
    const tooLarge = (): CliError => new CliError(`Response from ${url} exceeded ${cap} bytes`, { exitCode: EXIT_RUNTIME });
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && contentLength.trim() !== "") {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > cap) {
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
    try {
      for (;;) {
        const step: { done: boolean; value?: unknown } = await reader.read();
        if (step.done || !(step.value instanceof Uint8Array)) {
          break;
        }
        total += step.value.byteLength;
        if (total > cap) {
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

  private mapTransportError(
    err: unknown,
    method: string,
    url: string,
    signal: AbortSignal | undefined,
    timeout?: AbortSignal,
    idempotent = true,
  ): CliError {
    if (err instanceof CliError) {
      return err;
    }
    if (signal?.aborted === true && timeout?.aborted !== true) {
      return new CliError(`${method} ${url} was aborted`, { exitCode: EXIT_RUNTIME });
    }
    if (timeout?.aborted === true || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))) {
      return new CliError(`${method} ${url} timed out after ${this.timeoutMs} ms`, {
        exitCode: EXIT_RUNTIME,
        retryable: idempotent,
      });
    }
    const cause = causeOf(err);
    const causeMessage = cause instanceof Error ? cause.message : "";
    if (
      (err instanceof TypeError && /invalid header|headers\.append/i.test(err.message)) ||
      (cause instanceof TypeError && /invalid header|headers\.append/i.test(cause.message))
    ) {
      return new CliError(`Request to ${url} failed: Invalid HTTP header value`, {
        exitCode: EXIT_RUNTIME,
        retryable: false,
      });
    }
    if (/redirect/i.test(causeMessage)) {
      const message =
        `The server answered with a redirect. ${PROGRAM} never follows redirects, so credentials cannot be sent to another ` +
        "location; check the --server URL (scheme, host, and base path).";
      return new CliError(message, {
        exitCode: EXIT_RUNTIME,
        payload: { ok: false, error: "redirect_refused", message },
      });
    }
    const code = causeCode(cause);
    const detail = code ?? (causeMessage !== "" ? causeMessage : err instanceof Error ? err.message : String(err));
    const isTlsError = TLS_ERROR_PATTERN.test(code ?? "") || TLS_ERROR_PATTERN.test(causeMessage);
    return new CliError(`Request to ${url} failed: ${oneLine(detail)}`, {
      exitCode: EXIT_RUNTIME,
      retryable: !isTlsError && idempotent,
    });
  }

  /** Throws `EXIT_AUTH` (`not_logged_in`) when no session credentials are configured. */
  assertAuthenticated(): void {
    if (this.currentSession === null) {
      const hint = this.missingAuthHint === undefined ? "" : ` ${this.missingAuthHint}`;
      throw new CliError(`Not logged in. Run '${PROGRAM} login' or set SOLTASK_COOKIE and SOLTASK_UNLOCK_KEY.${hint}`, {
        exitCode: EXIT_AUTH,
        payload: { ok: false, error: "not_logged_in", message: `Not logged in.${hint}` },
      });
    }
  }

  /** Sends one HTTP request and returns the parsed JSON response (object, array, or undefined for 204/304). */
  async request<T = JsonObject>(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
    const requireAuth = options.requireAuth ?? true;
    if (requireAuth) {
      this.assertAuthenticated();
    }
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `${PROGRAM}/${VERSION} (node/${process.versions.node}; ${process.platform})`,
    };
    if (requireAuth) {
      this.attachAuthHeaders(headers);
    }
    if (options.etag !== undefined && options.etag !== "") {
      headers["If-None-Match"] = options.etag;
    }
    let payload: Buffer | undefined;
    if (options.jsonBody !== undefined) {
      payload = Buffer.from(JSON.stringify(options.jsonBody), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.byteLength);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (FORBIDDEN_REQUEST_HEADERS.test(name)) {
        throw new Error(`${PROGRAM} never sends the ${name} header`);
      }
      headers[name] = value;
    }

    const allowStatuses =
      options.etag !== undefined && !(options.allowStatuses ?? []).includes(304)
        ? [...(options.allowStatuses ?? []), 304]
        : (options.allowStatuses ?? []);

    const isIdempotent = isIdempotentRequest(method, options.idempotent);
    const shouldRetryRateLimit = options.retryRateLimit ?? isIdempotent;

    let raw: RawResponse;
    for (let retry = 0; ; retry += 1) {
      raw = await this.attempt(method, url, headers, payload, isIdempotent, options.signal);
      const delay = shouldRetryRateLimit && raw.status === 429 ? retryDelayMs(raw.headers["retry-after"]) : null;
      if (delay === null || retry >= MAX_RATE_LIMIT_RETRIES) {
        break;
      }
      try {
        await this.sleepFn(delay, options.signal);
      } catch (err) {
        if (options.signal?.aborted === true) {
          throw new CliError(`${method} ${url} was aborted`, { exitCode: EXIT_RUNTIME });
        }
        throw err;
      }
    }
    this.maybeRenewCookie(raw.setCookie, requireAuth, raw.status);
    return this.finish<T>(raw, method, path, allowStatuses, isIdempotent);
  }

  private finish<T>(
    raw: RawResponse,
    method: string,
    path: string,
    allowStatuses: readonly number[],
    idempotent: boolean,
  ): ApiResponse<T> {
    this.checkProtocolHeader(raw.headers);
    const etag = raw.headers["etag"] ?? null;
    const ok = raw.status >= 200 && raw.status < 300;
    if (raw.status === 204 || raw.status === 205 || (raw.status === 304 && allowStatuses.includes(304))) {
      return { status: raw.status, headers: raw.headers, setCookie: raw.setCookie, etag, body: undefined as T };
    }

    let text: string;
    if (ok) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes);
      } catch {
        throw new CliError(`Expected valid UTF-8 JSON from ${method} ${path} but received invalid UTF-8 bytes`, {
          exitCode: EXIT_RUNTIME,
        });
      }
    } else {
      text = new TextDecoder("utf-8").decode(raw.bytes);
    }

    const contentType = raw.headers["content-type"] ?? "";
    let parsed: unknown;
    let isJson = false;
    if (text.trim() !== "") {
      try {
        parsed = JSON.parse(text);
        isJson = true;
      } catch {
        parsed = undefined;
      }
    }

    if (ok) {
      if (!isJson || (!isObject(parsed) && !Array.isArray(parsed))) {
        throw new CliError(
          `Expected a JSON object or array from ${method} ${path} but received ${describeNonJson(text, contentType)}`,
          { exitCode: EXIT_RUNTIME },
        );
      }
      return { status: raw.status, headers: raw.headers, setCookie: raw.setCookie, etag, body: parsed as T };
    }

    let body: JsonObject;
    if (isJson && isObject(parsed)) {
      body = parsed;
    } else if (isJson) {
      body = { error: `http_${raw.status}`, message: oneLine(cellText(parsed)) };
    } else {
      body = { error: `http_${raw.status}`, message: describeNonJson(text, contentType) };
    }

    if (allowStatuses.includes(raw.status)) {
      return { status: raw.status, headers: raw.headers, setCookie: raw.setCookie, etag, body: body as T };
    }
    throw this.buildHttpError(raw, body, idempotent);
  }

  private buildHttpError(
    raw: Pick<RawResponse, "status" | "statusText" | "headers">,
    body: JsonObject,
    idempotent = true,
  ): CliError {
    const rawError = nonEmptyString(body["error"]);
    const rawMessage = nonEmptyString(body["message"]);
    const rawReason = nonEmptyString(body["reason"]);
    const errCode = rawError !== undefined ? oneLine(rawError) : `http_${raw.status}`;
    const detail = rawMessage ?? rawReason ?? raw.statusText;
    const prefix = raw.status === 409 || raw.status === 428 ? "Conflict HTTP" : "HTTP";
    const retryable = idempotent ? RETRYABLE_HTTP_STATUSES.has(raw.status) : PRE_EXECUTION_RETRYABLE_STATUSES.has(raw.status);
    const parsedWait = retryable
      ? (retryAfterSeconds(raw.headers["retry-after"]) ?? retryAfterFromBody(body["retry_after"]))
      : null;
    const wait = raw.status === 429 ? parsedWait : null;
    const cleanDetail = oneLine(detail);
    const advice = wait === null || /\b(?:retry|try again)\s+in\b/i.test(cleanDetail) ? "" : ` Try again in ${wait} s.`;
    const bareHumanError =
      rawMessage === undefined &&
      rawReason === undefined &&
      rawError !== undefined &&
      (errCode.toLowerCase() === cleanDetail.toLowerCase() || /\s/.test(errCode));
    const headline = bareHumanError
      ? `${prefix} ${raw.status}: ${errCode}${advice}`
      : `${prefix} ${raw.status} (${errCode}): ${cleanDetail}${advice}`;
    const payload: JsonObject = {
      ...body,
      status: raw.status,
      ...(parsedWait !== null ? { retry_after: parsedWait } : {}),
      ...(bareHumanError
        ? { server_error: rawError, error: `http_${raw.status}` }
        : rawError === undefined
          ? { error: `http_${raw.status}` }
          : {}),
    };
    return new CliError(headline, {
      exitCode: exitCodeForStatus(raw.status),
      payload,
      retryable,
      retryAfter: parsedWait,
    });
  }

  /** Signs in with an `nsec` secret key (never stored or echoed by this client). */
  async signIn(nsec: string, signal?: AbortSignal): Promise<{ data: SignInResponse; cookie: ParsedCookie | null }> {
    const res = await this.request<SignInResponse>("POST", "/api/session", {
      jsonBody: { nsec },
      requireAuth: false,
      signal,
    });
    return { data: res.body, cookie: res.setCookie };
  }

  /** Signs out the current session on the server (`DELETE /api/session`), allowing `401` if already expired. */
  async signOut(signal?: AbortSignal): Promise<{ revoked: boolean; status: number }> {
    const res = await this.request<undefined>("DELETE", "/api/session", {
      allowStatuses: [401],
      signal,
    });
    return { revoked: res.status === 204 || res.status === 200, status: res.status };
  }

  /** Fetches the authenticated user's profile and communities (`GET /api/me`). */
  async me(signal?: AbortSignal): Promise<MeResponse> {
    const res = await this.request<MeResponse>("GET", "/api/me", { signal });
    return res.body;
  }

  /** Lists configured communities with sync status and joined channels (`GET /api/communities`). */
  async communities(signal?: AbortSignal): Promise<CommunityView[]> {
    const res = await this.request<CommunityView[]>("GET", "/api/communities", { signal });
    if (!Array.isArray(res.body)) {
      throw new CliError("Expected an array from GET /api/communities.", { exitCode: EXIT_RUNTIME });
    }
    return res.body;
  }

  /**
   * Polls `GET /api/communities` while any target community reports `connecting` or `closed` (cold-vault catch-up),
   * until all targets leave those states or `timeoutMs` elapses. Returns the final status map without failing on degraded.
   */
  async waitUntilLive(
    communities?: readonly string[],
    timeoutMs: number = DEFAULT_WAIT_LIVE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<WaitLiveResult> {
    const boundedMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : DEFAULT_WAIT_LIVE_TIMEOUT_MS;
    const startedAt = performance.now();
    const deadline = startedAt + boundedMs;
    const wanted = communities !== undefined && communities.length > 0 ? new Set(communities) : null;
    const isAborted = (): boolean => signal?.aborted === true;

    const createBudgetSignal = (remainingMs: number): { budget: AbortSignal; combined: AbortSignal } => {
      const budget = AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs)));
      return { budget, combined: signal === undefined ? budget : AbortSignal.any([signal, budget]) };
    };

    let latest: CommunityView[];
    if (boundedMs > 0) {
      const initial = createBudgetSignal(boundedMs);
      try {
        latest = await this.communities(initial.combined);
      } catch (err) {
        if (initial.budget.aborted && !isAborted()) {
          throw new CliError(`GET ${this.buildUrl("/api/communities", undefined)} timed out after ${boundedMs} ms`, {
            exitCode: EXIT_RUNTIME,
            retryable: true,
          });
        }
        throw err;
      }
    } else {
      latest = await this.communities(signal);
    }

    const select = (list: readonly CommunityView[]): CommunityView[] =>
      wanted === null ? [...list] : list.filter((item) => wanted.has(item.id));
    const stillCatchingUp = (list: readonly CommunityView[]): boolean =>
      list.some((item) => item.status === "connecting" || item.status === "closed");

    let timedOutByBudget = false;
    let targets = select(latest);
    while (targets.length > 0 && stillCatchingUp(targets)) {
      if (isAborted()) {
        break;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        timedOutByBudget = true;
        break;
      }
      try {
        await this.sleepFn(Math.min(WAIT_LIVE_POLL_MS, remaining), signal);
      } catch (err) {
        if (isAborted()) {
          break;
        }
        throw err;
      }
      if (isAborted()) {
        break;
      }
      const pollRemaining = deadline - performance.now();
      if (pollRemaining <= 0) {
        timedOutByBudget = true;
        break;
      }
      const poll = createBudgetSignal(pollRemaining);
      try {
        latest = await this.communities(poll.combined);
      } catch (err) {
        if (poll.budget.aborted && !isAborted()) {
          timedOutByBudget = true;
          break;
        }
        throw err;
      }
      targets = select(latest);
    }

    const statuses: Record<string, LinkState> = Object.create(null) as Record<string, LinkState>;
    for (const item of targets) {
      statuses[item.id] = item.status;
    }
    const allLive =
      targets.length > 0 &&
      (wanted === null || targets.length === wanted.size) &&
      targets.every((item) => item.status === "live");
    const timedOut =
      stillCatchingUp(targets) &&
      !isAborted() &&
      (timedOutByBudget || boundedMs === 0 || performance.now() >= deadline);
    return {
      communities: latest,
      statuses,
      allLive,
      waitedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      timedOut,
    };
  }

  private async readNonSseSnippet(response: Response, signal?: AbortSignal): Promise<string> {
    if (response.body === null) {
      return "";
    }
    const maxBytes = 8192;
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    const deadline = performance.now() + Math.min(this.timeoutMs, 250);
    try {
      while (total < maxBytes) {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || signal?.aborted === true) {
          break;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        let step: { done: boolean; value?: unknown };
        try {
          step = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((resolve) => {
              timer = setTimeout(() => resolve({ done: true, value: undefined }), remaining);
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

  /**
   * Connects to `GET /api/stream` over native `fetch`, parses multi-chunk SSE frames (`task`, `typing`, `status`),
   * skips `: keepalive` comments, and exits cleanly when `signal` aborts or when the server closes the stream.
   */
  async *streamEvents(options: StreamEventsOptions = {}): AsyncGenerator<StreamEvent, void, void> {
    this.assertAuthenticated();
    const url = this.buildUrl("/api/stream", undefined);
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      "User-Agent": `${PROGRAM}/${VERSION} (node/${process.versions.node}; ${process.platform})`,
    };
    this.attachAuthHeaders(headers);
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (FORBIDDEN_REQUEST_HEADERS.test(name)) {
        throw new Error(`${PROGRAM} never sends the ${name} header`);
      }
      headers[name] = value;
    }

    const handshakeController = new AbortController();
    const handshakeTimer = setTimeout(() => {
      handshakeController.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, this.timeoutMs);
    const fetchSignal =
      options.signal === undefined
        ? handshakeController.signal
        : AbortSignal.any([options.signal, handshakeController.signal]);

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: fetchSignal,
      });
    } catch (err) {
      if (options.signal?.aborted === true && !handshakeController.signal.aborted) {
        return;
      }
      throw this.mapTransportError(err, "GET", url, options.signal, handshakeController.signal);
    } finally {
      clearTimeout(handshakeTimer);
    }

    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream-cancel errors so redirect refusal is reported.
      }
      throw this.rejectRedirect(response.status, response.headers.get("location"), url);
    }

    const responseHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    this.checkProtocolHeader(responseHeaders);

    if (!response.ok) {
      const bytes = await this.readBounded(response, url).catch(() => Buffer.alloc(0));
      const text = new TextDecoder("utf-8").decode(bytes);
      let body: JsonObject;
      try {
        const parsed: unknown = JSON.parse(text);
        body = isObject(parsed) ? parsed : { error: `http_${response.status}`, message: oneLine(cellText(parsed)) };
      } catch {
        body = { error: `http_${response.status}`, message: describeNonJson(text, responseHeaders["content-type"] ?? "") };
      }
      throw this.buildHttpError({ status: response.status, statusText: response.statusText, headers: responseHeaders }, body);
    }

    const contentType = responseHeaders["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      const snippet = await this.readNonSseSnippet(response, options.signal);
      throw new CliError(
        `Expected text/event-stream from GET /api/stream but received ${describeNonJson(snippet, contentType)}`,
        { exitCode: EXIT_RUNTIME, retryable: true },
      );
    }

    const preferredName = this.currentSession?.mode === "cookie" ? this.currentSession.cookieName : undefined;
    const setCookie = parseSetCookie(response.headers, preferredName);
    this.maybeRenewCookie(setCookie, true, response.status);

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

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let pendingLineParts: string[] = [];
    let pendingLineBytes = 0;
    let skipLeadingLf = false;
    let eventName = "";
    let dataLines: string[] = [];
    let eventDataBytes = 0;

    const flushEvent = (): StreamEvent | null => {
      if (eventName === "" || dataLines.length === 0) {
        eventName = "";
        dataLines = [];
        eventDataBytes = 0;
        return null;
      }
      const ev = parseStreamFrame(eventName, dataLines.join("\n"));
      eventName = "";
      dataLines = [];
      eventDataBytes = 0;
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
        if (!KNOWN_SSE_EVENTS.has(eventName)) {
          dataLines = [];
          eventDataBytes = 0;
        }
      } else if (field === "data") {
        if (!KNOWN_SSE_EVENTS.has(eventName)) {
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
      }
      return null;
    };

    try {
      for (;;) {
        let step: { done: boolean; value?: Uint8Array };
        try {
          step = await reader.read();
        } catch (err) {
          if (options.signal?.aborted === true) {
            return;
          }
          throw this.mapTransportError(err, "GET", url, options.signal);
        }
        if (step.done) {
          break;
        }
        const chunkText = decoder.decode(step.value, { stream: true });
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
        pendingLineParts.push(trailing);
      }
      if (pendingLineParts.length > 0) {
        const ev = processLine(pendingLineParts.join(""));
        if (ev !== null) {
          yield ev;
        }
      }
      const finalEvent = flushEvent();
      if (finalEvent !== null) {
        yield finalEvent;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream-cancel errors during cleanup.
      }
      reader.releaseLock();
    }
  }
}
