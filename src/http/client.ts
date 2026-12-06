import { setTimeout as sleep } from "node:timers/promises";
import { isNonLoopbackHttp, type SessionAuth } from "../config.js";
import { CliError, EXIT_AUTH, EXIT_RUNTIME } from "../errors.js";
import { errOut } from "../output.js";
import type { CommunityView, LinkState, MeResponse, SignInResponse, StreamEvent } from "../types.js";
import { cellText, isObject, oneLine, type JsonObject } from "../util.js";
import { PROGRAM, PROTOCOL_VERSION, VERSION } from "../version.js";
import { parseSetCookie, type ParsedCookie } from "./cookies.js";
import { buildHttpError, describeNonJson, mapTransportError, rejectRedirect, retryDelayMs } from "./errors.js";
import { validateEndpointShape } from "./shapes.js";
import {
  DEFAULT_SSE_IDLE_TIMEOUT_MS,
  readBoundedResponse,
  streamSseEvents,
  type StreamEventsOptions,
} from "./sse.js";

export const UNLOCK_HEADER = "X-Task-Board-Key";
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_RATE_LIMIT_RETRIES = 2;
export const DEFAULT_WAIT_LIVE_TIMEOUT_MS = 15_000;
export const WAIT_LIVE_POLL_MS = 250;

// Headers a browser sends to say which page a request came from. A CLI client is not a page, so callers never send them.
const FORBIDDEN_REQUEST_HEADERS = /^(?:origin|sec-fetch-.*)$/i;
const MIN_VERSION_HEADER = /^x-(?:[a-z0-9-]+-)?cli-min-version$/i;
const SAFE_IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "PUT", "DELETE"]);

function isIdempotentRequest(method: string, explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  return SAFE_IDEMPOTENT_METHODS.has(method.toUpperCase());
}

export interface ApiClientOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** SSE read-idle watchdog timeout in milliseconds (default 60_000). */
  sseIdleTimeoutMs?: number;
  /** Extra diagnostic sentence appended when an authenticated call has no session configured. */
  missingAuthHint?: string;
  /** Invoked whenever the server sends a non-empty `Set-Cookie` on an authenticated response. */
  onCookieRenewed?: (cookie: { name: string; value: string }, issuedAtMs?: number) => void;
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
  /** Opt-in to empty 204/205 responses (default false: JSON endpoints reject unexpected 204/205). */
  allowEmpty?: boolean;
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

export class ApiClient {
  readonly serverUrl: string;
  private currentSession: SessionAuth | null;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly sseIdleTimeoutMs: number;
  private readonly missingAuthHint: string | undefined;
  private readonly onCookieRenewed: ((cookie: { name: string; value: string }, issuedAtMs?: number) => void) | undefined;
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
    this.sseIdleTimeoutMs = options.sseIdleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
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

  private maybeRenewCookie(
    setCookie: ParsedCookie | null,
    requireAuth: boolean,
    status: number,
    issuedAtMs: number,
  ): void {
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
    this.onCookieRenewed?.({ name: setCookie.name, value: setCookie.value }, issuedAtMs);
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

  private async attempt(
    method: string,
    url: string,
    headers: Record<string, string>,
    payload: Buffer | undefined,
    idempotent: boolean,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      const response = await this.fetchFn(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        redirect: "manual",
        signal: combinedSignal,
      });
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore stream-cancel errors so the redirect refusal is always reported.
        }
        throw rejectRedirect(response.status, response.headers.get("location"), url);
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
        bytes = await readBoundedResponse(response, url, this.maxResponseBytes, combinedSignal);
      } else {
        try {
          bytes = await readBoundedResponse(response, url, this.maxResponseBytes, combinedSignal);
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
      throw mapTransportError(err, method, url, this.timeoutMs, signal, timeout, idempotent);
    }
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

  /** Sends one HTTP request and returns the parsed JSON response (object, array, or undefined for 304/opt-in 204). */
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
    const allowEmpty = options.allowEmpty === true;

    let raw: RawResponse;
    let requestStartedAtMs: number;
    for (let retry = 0; ; retry += 1) {
      requestStartedAtMs = Date.now();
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
    this.maybeRenewCookie(raw.setCookie, requireAuth, raw.status, requestStartedAtMs);
    return this.finish<T>(raw, method, path, allowStatuses, isIdempotent, allowEmpty);
  }

  private finish<T>(
    raw: RawResponse,
    method: string,
    path: string,
    allowStatuses: readonly number[],
    idempotent: boolean,
    allowEmpty: boolean,
  ): ApiResponse<T> {
    this.checkProtocolHeader(raw.headers);
    const etag = raw.headers["etag"] ?? null;
    const ok = raw.status >= 200 && raw.status < 300;
    if (raw.status === 304 && allowStatuses.includes(304)) {
      return { status: raw.status, headers: raw.headers, setCookie: raw.setCookie, etag, body: undefined as T };
    }
    if (raw.status === 204 || raw.status === 205) {
      if (allowEmpty) {
        return { status: raw.status, headers: raw.headers, setCookie: raw.setCookie, etag, body: undefined as T };
      }
      const message = `Expected a JSON response from ${method} ${path} but received HTTP ${raw.status} with an empty body`;
      throw new CliError(message, {
        exitCode: EXIT_RUNTIME,
        payload: { ok: false, error: "invalid_response", message },
      });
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
        const message = `Expected a JSON object or array from ${method} ${path} but received ${describeNonJson(text, contentType)}`;
        throw new CliError(message, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "invalid_response", message },
        });
      }
      validateEndpointShape(method, path, parsed);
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
    throw buildHttpError(raw, body, idempotent);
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
      allowEmpty: true,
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
      wanted === null
        ? targets.length > 0 && targets.every((item) => item.status === "live")
        : [...wanted].every((id) => statuses[id] === "live");
    return {
      communities: latest,
      statuses,
      allLive,
      waitedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      timedOut: timedOutByBudget && stillCatchingUp(targets),
    };
  }

  /**
   * Connects to `GET /api/stream` over native `fetch`, parses multi-chunk SSE frames (`task`, `typing`, `status`),
   * skips `: keepalive` comments, enforces an idle watchdog, and exits cleanly when `signal` aborts or the stream closes.
   */
  streamEvents(options: StreamEventsOptions = {}): AsyncGenerator<StreamEvent, void, void> {
    this.assertAuthenticated();
    return streamSseEvents(
      {
        url: this.buildUrl("/api/stream", undefined),
        timeoutMs: this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        sseIdleTimeoutMs: this.sseIdleTimeoutMs,
        preferredCookieName: this.currentSession?.mode === "cookie" ? this.currentSession.cookieName : undefined,
        fetchFn: this.fetchFn,
        attachAuthHeaders: (h) => this.attachAuthHeaders(h),
        checkProtocolHeader: (h) => this.checkProtocolHeader(h),
        maybeRenewCookie: (c, reqAuth, st, ts) => this.maybeRenewCookie(c, reqAuth, st, ts),
      },
      options,
    );
  }
}
