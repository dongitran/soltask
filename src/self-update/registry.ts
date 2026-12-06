import { join } from "node:path";
import { isNonLoopbackHttp, redactUrl } from "../config.js";
import { readBoundedUtf8 } from "../fsutil.js";
import { readBoundedResponse } from "../http/sse.js";
import { errorMessage, isObject, oneLine } from "../util.js";
import { PROGRAM } from "../version.js";
import { isCanonicalSemver, trimTrailingSlashes } from "./policy.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const ENV_NPM_REGISTRY = "SOLTASK_NPM_REGISTRY";
export const DEFAULT_CHECK_TIMEOUT_MS = 2_000;
export const MAX_DIST_TAGS_BYTES = 256 * 1024;
export const MAX_PACKUMENT_BYTES = 1024 * 1024;
export const MAX_NPMRC_BYTES = 64 * 1024;

const MAX_REDIRECTS = 3;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const FALLBACKS: ReadonlySet<number> = new Set([400, 404, 405, 501]);
// eslint-disable-next-line no-control-regex -- rejecting control characters in URLs is intentional
const CONTROLS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const HTTP_PREFIX_RE = /^https?:\/\/[^/?#]/i;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;
const NPMRC_REG_RE = /^registry\s*=\s*(.+)$/;

export type LatestVersionResult =
  | { readonly ok: true; readonly latest: string }
  | { readonly ok: false; readonly reason: string };

export interface FetchLatestOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
}

const fail = (reason: string, status?: number): { readonly ok: false; readonly reason: string; readonly status?: number } =>
  status === undefined ? { ok: false, reason } : { ok: false, reason, status };

const isValidHttpUrl = (u: URL): boolean =>
  (u.protocol === "http:" || u.protocol === "https:") &&
  u.hostname !== "" &&
  (u.port === "" || (Number(u.port) >= 1 && Number(u.port) <= 65535));

export function normalizeRegistryUrl(value: string | undefined): string | undefined {
  if (value === undefined || CONTROLS_RE.test(value)) {
    return undefined;
  }
  const text = value.trim();
  if (
    text === "" ||
    !HTTP_PREFIX_RE.test(text) ||
    text.includes("?") ||
    text.includes("#") ||
    (AUTHORITY_RE.exec(text)?.[1] ?? "").includes("@")
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (!isValidHttpUrl(url) || url.username !== "" || url.password !== "" || isNonLoopbackHttp(url.toString())) {
    return undefined;
  }
  return `${url.protocol}//${url.host}${trimTrailingSlashes(url.pathname)}`;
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
    const m = NPMRC_REG_RE.exec(line);
    if (m !== null) {
      const v = (m[1] ?? "").trim();
      found = v.replace(/^(['"])(.*)\1$/, "$2").trim();
    }
  }
  return found;
}

export function resolveRegistryUrl(env: NodeJS.ProcessEnv, userNpmrc: string | undefined): string {
  const npmEnv =
    env["npm_config_registry"] ??
    Object.entries(env).find(([k, v]) => k.toLowerCase() === "npm_config_registry" && v !== undefined)?.[1];
  return (
    normalizeRegistryUrl(env[ENV_NPM_REGISTRY]) ??
    normalizeRegistryUrl(npmEnv) ??
    normalizeRegistryUrl(registryFromNpmrc(userNpmrc)) ??
    DEFAULT_NPM_REGISTRY
  );
}

type JsonFetchResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status?: number; readonly reason: string };

function validateRedirect(currentUrl: string, rawLocation: string): { ok: true; url: string } | { ok: false; reason: string } {
  const from = redactUrl(currentUrl);
  if (CONTROLS_RE.test(rawLocation)) {
    return fail(`redirect control chars from ${from}`);
  }
  let current: URL;
  let next: URL;
  try {
    current = new URL(currentUrl);
    next = new URL(rawLocation.trim(), current);
  } catch {
    return fail(`invalid redirect from ${from}`);
  }
  const target = redactUrl(next.toString());
  if (!isValidHttpUrl(next)) {
    return fail(`invalid redirect to ${target}`);
  }
  if (current.protocol === "https:" && next.protocol === "http:") {
    return fail(`HTTPS-to-HTTP redirect downgrade to ${target}`);
  }
  if (isNonLoopbackHttp(next.toString())) {
    return fail(`insecure HTTP redirect to ${target}`);
  }
  if (next.username !== "" || next.password !== "") {
    return fail(`credentialed redirect to ${target}`);
  }
  return { ok: true, url: next.toString() };
}

async function drainBody(r: Response): Promise<void> {
  try {
    await r.body?.cancel();
  } catch {
    // Ignore stream-cancel errors.
  }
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
      return fail(oneLine(errorMessage(err)));
    }

    const safe = redactUrl(url);
    if (REDIRECTS.has(response.status)) {
      await drainBody(response);
      const location = response.headers.get("location");
      if (location === null || location.trim() === "") {
        return fail(`redirect without Location from ${safe}`);
      }
      if (hops >= MAX_REDIRECTS) {
        return fail(`too many redirects from ${safe}`);
      }
      const next = validateRedirect(url, location);
      if (!next.ok) {
        return next;
      }
      url = next.url;
      continue;
    }

    if (!response.ok) {
      await drainBody(response);
      return fail(`HTTP ${response.status} from ${safe}`, response.status);
    }

    try {
      const bytes = await readBoundedResponse(response, safe, maxBytes, signal);
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      return isObject(parsed) ? { ok: true, data: parsed } : fail(`unexpected JSON from ${safe}`);
    } catch (err) {
      return fail(err instanceof SyntaxError ? `invalid JSON from ${safe}` : oneLine(errorMessage(err)));
    }
  }
}

const validateLatest = (candidate: unknown): LatestVersionResult =>
  typeof candidate === "string" && isCanonicalSemver(candidate)
    ? { ok: true, latest: candidate.trim() }
    : fail("registry response did not include a valid latest version");

export async function fetchLatestVersion(
  packageName: string,
  registryUrl: string,
  options: FetchLatestOptions = {},
): Promise<LatestVersionResult> {
  const base = normalizeRegistryUrl(registryUrl);
  if (base === undefined) {
    const label = isNonLoopbackHttp(registryUrl.trim())
      ? "refusing insecure non-loopback HTTP registry"
      : "invalid registry URL";
    return fail(`${label} ${redactUrl(registryUrl)}`);
  }

  const get = (path: string, accept: string, max: number): Promise<JsonFetchResult> =>
    fetchJsonBounded(
      `${base}${path}`,
      accept,
      max,
      options.userAgent ?? PROGRAM,
      options.fetchImpl ?? fetch,
      signal,
    );
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
  const encoded = encodeURIComponent(packageName);

  const distTags = await get(`/-/package/${encoded}/dist-tags`, "application/json", MAX_DIST_TAGS_BYTES);
  if (distTags.ok) {
    return validateLatest(distTags.data["latest"]);
  }
  if (distTags.status === undefined || !FALLBACKS.has(distTags.status)) {
    return fail(distTags.reason);
  }

  const packument = await get(`/${encoded}`, "application/vnd.npm.install-v1+json", MAX_PACKUMENT_BYTES);
  if (!packument.ok) {
    return fail(packument.reason);
  }
  const tags = packument.data["dist-tags"];
  return validateLatest(isObject(tags) ? tags["latest"] : undefined);
}
