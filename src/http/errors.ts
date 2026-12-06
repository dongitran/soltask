import { CliError, EXIT_RUNTIME, exitCodeForStatus } from "../errors.js";
import { errorCode, nonEmptyString, oneLine, truncate, type JsonObject } from "../util.js";
import { PROGRAM } from "../version.js";

export const MAX_RETRY_SLEEP_MS = 5_000;
export const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);
export const PRE_EXECUTION_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 503]);

const TLS_ERROR_PATTERN = /(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO|HOSTNAME_MISMATCH|ERR_SSL_)/i;
const IMF_FIXDATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const DESCRIBE_SAMPLE_LIMIT = 8192;

function parseRetryAfter(header: string | undefined): number | null {
  if (header === undefined || !/^\s*\d+(?:\.\d+)?\s*$/.test(header)) {
    return null;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Milliseconds to wait for a numeric or HTTP-date `Retry-After` header; null when absent, unparseable, or > `MAX_RETRY_SLEEP_MS`.
 */
export function retryDelayMs(header: string | undefined, nowMs: number = Date.now()): number | null {
  const seconds = parseRetryAfter(header);
  if (seconds !== null) {
    const ms = seconds * 1000;
    return ms > MAX_RETRY_SLEEP_MS ? null : ms;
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
  const ms = Math.max(0, timestamp - nowMs);
  return ms > MAX_RETRY_SLEEP_MS ? null : ms;
}

export function retryAfterSeconds(header: string | undefined, nowMs: number = Date.now()): number | null {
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
  const delta = Math.ceil((timestamp - nowMs) / 1000);
  return delta > 0 && Number.isSafeInteger(delta) ? delta : null;
}

export function retryAfterFromBody(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const seconds = Math.ceil(value);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/** Redacts userinfo, query parameters, and fragments from a redirect Location before showing it to the user. */
export function redactLocation(location: string, baseUrl: string): string {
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

export function rejectRedirect(status: number, locationHeader: string | null, url: string): CliError {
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

export function buildHttpError(
  raw: { status: number; statusText: string; headers: Record<string, string> },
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
    ...(bareHumanError
      ? { server_error: rawError, error: `http_${raw.status}` }
      : rawError === undefined
        ? { error: `http_${raw.status}` }
        : {}),
  };
  if (retryable && parsedWait !== null) {
    payload["retry_after"] = parsedWait;
  } else if (!retryable) {
    delete payload["retry_after"];
  }
  return new CliError(headline, {
    exitCode: exitCodeForStatus(raw.status),
    payload,
    retryable,
    retryAfter: parsedWait,
  });
}

export function mapTransportError(
  err: unknown,
  method: string,
  url: string,
  timeoutMs: number,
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
    return new CliError(`${method} ${url} timed out after ${timeoutMs} ms`, {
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
