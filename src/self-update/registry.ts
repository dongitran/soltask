import { join } from "node:path";
import { isNonLoopbackHttp, redactUrl } from "../config.js";
import { readBoundedUtf8 } from "../fsutil.js";
import { readBoundedResponse } from "../http/sse.js";
import { errorMessage, isObject, oneLine } from "../util.js";
import { PROGRAM } from "../version.js";
import { parseSemver } from "./policy.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const ENV_NPM_REGISTRY = "SOLTASK_NPM_REGISTRY";
export const DEFAULT_CHECK_TIMEOUT_MS = 2_000;
export const MAX_DIST_TAGS_BYTES = 256 * 1024;
export const MAX_PACKUMENT_BYTES = 1024 * 1024;
export const MAX_NPMRC_BYTES = 64 * 1024;

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const FALLBACK_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 501]);
// eslint-disable-next-line no-control-regex -- rejecting control characters in URLs is intentional
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const HTTP_PREFIX_RE = /^https?:\/\/[^/?#]/i;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;
const NPMRC_REGISTRY_RE = /^registry\s*=\s*(.+)$/;

export type LatestVersionResult =
  | { readonly ok: true; readonly latest: string }
  | { readonly ok: false; readonly reason: string };

export interface FetchLatestOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
}

function validPort(url: URL): boolean {
  return url.port === "" || (Number(url.port) >= 1 && Number(url.port) <= 65535);
}

/** Validates and normalizes a registry URL: HTTPS for remote hosts, HTTP allowed only on loopback. */
export function normalizeRegistryUrl(value: string | undefined): string | undefined {
  if (value === undefined || CONTROL_CHARS_RE.test(value)) {
    return undefined;
  }
  const text = value.trim();
  if (text === "" || !HTTP_PREFIX_RE.test(text)) {
    return undefined;
  }
  const authority = AUTHORITY_RE.exec(text)?.[1] ?? "";
  if (authority.includes("@") || text.includes("?") || text.includes("#")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    !validPort(url) ||
    isNonLoopbackHttp(url.toString())
  ) {
    return undefined;
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

export function readUserNpmrc(homeDirectory: string): string | undefined {
  return readBoundedUtf8(join(homeDirectory, ".npmrc"), MAX_NPMRC_BYTES, true);
}

function registryFromNpmrc(content: string | undefined): string | undefined {
  let found: string | undefined;
  for (const raw of (content ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const match = NPMRC_REGISTRY_RE.exec(line);
    if (match === null) {
      continue;
    }
    let val = (match[1] ?? "").trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1).trim();
    }
    found = val;
  }
  return found;
}

function envNpmRegistry(env: NodeJS.ProcessEnv): string | undefined {
  if (env["npm_config_registry"] !== undefined) {
    return env["npm_config_registry"];
  }
  return Object.entries(env).find(([k, v]) => k.toLowerCase() === "npm_config_registry" && v !== undefined)?.[1];
}

export function resolveRegistryUrl(env: NodeJS.ProcessEnv, userNpmrc: string | undefined): string {
  return (
    normalizeRegistryUrl(env[ENV_NPM_REGISTRY]) ??
    normalizeRegistryUrl(envNpmRegistry(env)) ??
    normalizeRegistryUrl(registryFromNpmrc(userNpmrc)) ??
    DEFAULT_NPM_REGISTRY
  );
}

type JsonFetchResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status?: number; readonly reason: string };

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort stream cancellation.
  }
}

function validateRedirect(currentUrl: string, rawLocation: string): { ok: true; url: string } | { ok: false; reason: string } {
  const from = redactUrl(currentUrl);
  if (CONTROL_CHARS_RE.test(rawLocation)) {
    return { ok: false, reason: `refusing redirect with control characters from ${from}` };
  }
  let current: URL;
  let next: URL;
  try {
    current = new URL(currentUrl);
    next = new URL(rawLocation.trim(), current);
  } catch {
    return { ok: false, reason: `invalid redirect target from ${from}` };
  }
  const target = redactUrl(next.toString());
  if ((next.protocol !== "http:" && next.protocol !== "https:") || next.hostname === "" || !validPort(next)) {
    return { ok: false, reason: `refusing invalid redirect to ${target}` };
  }
  if (current.protocol === "https:" && next.protocol === "http:") {
    return { ok: false, reason: `refusing HTTPS to HTTP redirect downgrade to ${target}` };
  }
  if (isNonLoopbackHttp(next.toString())) {
    return { ok: false, reason: `refusing insecure non-loopback HTTP redirect to ${target}` };
  }
  if (next.username !== "" || next.password !== "") {
    return { ok: false, reason: `refusing credentialed redirect to ${target}` };
  }
  return { ok: true, url: next.toString() };
}

async function fetchJsonBounded(
  initialUrl: string,
  accept: string,
  maxBytes: number,
  userAgent: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<JsonFetchResult> {
  let url = initialUrl;
  for (let hops = 0; ; hops += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: accept, "User-Agent": userAgent },
        redirect: "manual",
        signal,
      });
    } catch (err) {
      return { ok: false, reason: oneLine(errorMessage(err)) };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await cancelBody(response);
      const location = response.headers.get("location");
      if (location === null || location.trim() === "") {
        return { ok: false, reason: `redirect without Location header from ${redactUrl(url)}` };
      }
      if (hops >= MAX_REDIRECTS) {
        return { ok: false, reason: `too many redirects from ${redactUrl(url)}` };
      }
      const next = validateRedirect(url, location);
      if (!next.ok) {
        return next;
      }
      url = next.url;
      continue;
    }

    if (!response.ok) {
      await cancelBody(response);
      return { ok: false, status: response.status, reason: `HTTP ${response.status} from ${redactUrl(url)}` };
    }

    let bytes: Buffer;
    try {
      bytes = await readBoundedResponse(response, redactUrl(url), maxBytes, signal);
    } catch (err) {
      return { ok: false, reason: oneLine(errorMessage(err)) };
    }

    try {
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      return isObject(parsed)
        ? { ok: true, data: parsed }
        : { ok: false, reason: `unexpected JSON payload from ${redactUrl(url)}` };
    } catch {
      return { ok: false, reason: `invalid JSON from ${redactUrl(url)}` };
    }
  }
}

function validateLatest(candidate: unknown): LatestVersionResult {
  return typeof candidate === "string" && parseSemver(candidate) !== undefined
    ? { ok: true, latest: candidate.trim() }
    : { ok: false, reason: "registry response did not include a valid latest version" };
}

export async function fetchLatestVersion(
  packageName: string,
  registryUrl: string,
  options: FetchLatestOptions = {},
): Promise<LatestVersionResult> {
  const base = normalizeRegistryUrl(registryUrl);
  if (base === undefined) {
    const safeUrl = redactUrl(registryUrl);
    const prefix = isNonLoopbackHttp(registryUrl.trim())
      ? "refusing insecure non-loopback HTTP registry"
      : "invalid registry URL";
    return { ok: false, reason: `${prefix} ${safeUrl}` };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const userAgent = options.userAgent ?? PROGRAM;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
  const encoded = encodeURIComponent(packageName);

  const distTags = await fetchJsonBounded(
    `${base}/-/package/${encoded}/dist-tags`,
    "application/json",
    MAX_DIST_TAGS_BYTES,
    userAgent,
    fetchImpl,
    signal,
  );
  if (distTags.ok) {
    return validateLatest(distTags.data["latest"]);
  }
  if (distTags.status === undefined || !FALLBACK_STATUSES.has(distTags.status)) {
    return { ok: false, reason: distTags.reason };
  }

  const packument = await fetchJsonBounded(
    `${base}/${encoded}`,
    "application/vnd.npm.install-v1+json",
    MAX_PACKUMENT_BYTES,
    userAgent,
    fetchImpl,
    signal,
  );
  if (!packument.ok) {
    return { ok: false, reason: packument.reason };
  }
  const tags = packument.data["dist-tags"];
  return validateLatest(isObject(tags) ? tags["latest"] : undefined);
}
