import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, EXIT_VALIDATION } from "./errors.js";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat, writeFileAtomic } from "./fsutil.js";
import { errorMessage, isObject, nonEmptyString, oneLine, type JsonObject } from "./util.js";

export const ENV_SERVER = "SOLTASK_SERVER";
export const ENV_CONFIG = "SOLTASK_CONFIG";
export const ENV_COOKIE = "SOLTASK_COOKIE";
export const ENV_UNLOCK_KEY = "SOLTASK_UNLOCK_KEY";
export const ENV_TOKEN = "SOLTASK_TOKEN";
export const ENV_NSEC = "SOLTASK_NSEC";
export const ENV_COMMUNITY = "SOLTASK_COMMUNITY";
export const ENV_SSE_IDLE_MS = "SOLTASK_SSE_IDLE_MS";
export const MAX_CONFIG_BYTES = 1024 * 1024;
export const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const COOKIE_VALUE_RE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const HEADER_VALUE_RE = /^[\x20-\x7e]+$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/i;

/** True when `value` is non-empty printable ASCII without leading/trailing whitespace or control characters. */
export function isSafeHeaderValue(value: string): boolean {
  return value.length > 0 && value === value.trim() && HEADER_VALUE_RE.test(value);
}

/** True when `value` is a non-empty RFC 6265 `cookie-value` (valid cookie-octets, optionally wrapped in double quotes). */
export function isSafeCookieValue(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    return inner.length > 0 && COOKIE_VALUE_RE.test(inner);
  }
  return COOKIE_VALUE_RE.test(value);
}

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/** Config keys that belong to one login session; dropped together on logout. */
export const SESSION_CONFIG_KEYS = [
  "cookie_name",
  "cookie_value",
  "cookie_issued_at",
  "unlock",
  "token",
  "pubkey",
  "profile",
  "communities",
  "saved_at",
] as const;

/** Secrets that must never be persisted to disk regardless of caller input. */
const FORBIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set(["nsec", "password"]);

export type ServerOrigin = readonly [scheme: string, host: string, port: number];
export type ServerScope = readonly [scheme: string, host: string, port: number, basePath: string];

export interface CookieSessionAuth {
  mode: "cookie";
  source: "env" | "config";
  cookieName: string;
  cookieValue: string;
  unlock: string;
}

export interface BearerSessionAuth {
  mode: "bearer";
  source: "env" | "config";
  token: string;
}

export type SessionAuth = CookieSessionAuth | BearerSessionAuth;

/**
 * Hides credentials, query parameters, and fragments a person may have typed into a URL before the URL is echoed.
 */
export function redactUrl(raw: string): string {
  const clean = oneLine(raw);
  const schemeSep = clean.indexOf("://");
  let authStart = 0;
  if (schemeSep > 0 && SCHEME_RE.test(clean.slice(0, schemeSep))) {
    authStart = schemeSep + 3;
    while (authStart < clean.length && clean[authStart] === "/") {
      authStart += 1;
    }
  }
  const slashIdx = clean.indexOf("/", authStart);
  const authorityEnd = slashIdx === -1 ? clean.length : slashIdx;
  const atIdx = clean.lastIndexOf("@", authorityEnd - 1);
  const firstQ = clean.indexOf("?");
  const firstH = clean.indexOf("#");
  let firstCut = -1;
  if (firstQ !== -1 && firstH !== -1) {
    firstCut = Math.min(firstQ, firstH);
  } else if (firstQ !== -1) {
    firstCut = firstQ;
  } else if (firstH !== -1) {
    firstCut = firstH;
  }
  const hasUserinfo =
    atIdx >= authStart && (firstCut === -1 || atIdx < firstCut || clean.slice(authStart, firstCut).includes(":"));
  const redacted = hasUserinfo ? `${clean.slice(0, authStart)}***@${clean.slice(atIdx + 1)}` : clean;
  const qIdx = redacted.indexOf("?");
  const hIdx = redacted.indexOf("#");
  let cut = -1;
  if (qIdx !== -1 && hIdx !== -1) {
    cut = Math.min(qIdx, hIdx);
  } else if (qIdx !== -1) {
    cut = qIdx;
  } else if (hIdx !== -1) {
    cut = hIdx;
  }
  return cut === -1 ? redacted : redacted.slice(0, cut);
}

/**
 * Validates and normalizes a server base URL: http(s) only, no credentials, query, or fragment.
 * A deliberate base path survives (`https://board.example.com/sub/` becomes `https://board.example.com/sub`);
 * the trailing slash does not.
 */
export function normalizeServerUrl(raw: string | null | undefined): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") {
    throw new CliError(`Server URL is not configured. Pass --server URL, set ${ENV_SERVER}, or run 'login'.`, {
      exitCode: EXIT_AUTH,
    });
  }
  // WHATWG `new URL` silently strips ASCII tabs and line breaks; reject embedded control characters explicitly.
  // eslint-disable-next-line no-control-regex -- rejecting control characters in URLs is intentional
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(text)?.[1] ?? "";
  if (authority.includes("@") || /[?#]/.test(text)) {
    throw new CliError("Server URL must not contain credentials, query parameters, or fragments", {
      exitCode: EXIT_VALIDATION,
    });
  }
  if (!/^https?:\/\/[^/?#]/i.test(text)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  if (url.port !== "" && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; the port must be between 1 and 65535`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** `[scheme, hostname, port]` with the default port filled in, for exact origin comparison; null when not an http(s) URL. */
export function serverOrigin(url: string): ServerOrigin | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(/:$/, "");
  if ((scheme !== "http" && scheme !== "https") || parsed.hostname === "") {
    return null;
  }
  const port = parsed.port === "" ? (scheme === "https" ? 443 : 80) : Number(parsed.port);
  return [scheme, parsed.hostname.toLowerCase(), port];
}

export function sameServerOrigin(a: string, b: string): boolean {
  const left = serverOrigin(a);
  const right = serverOrigin(b);
  return left !== null && right !== null && left.every((part, index) => part === right[index]);
}

/** `[scheme, hostname, port, normalizedBasePath]` for exact server scope comparison; null when not an http(s) URL. */
export function serverScope(url: string): ServerScope | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(/:$/, "");
  if ((scheme !== "http" && scheme !== "https") || parsed.hostname === "") {
    return null;
  }
  const port = parsed.port === "" ? (scheme === "https" ? 443 : 80) : Number(parsed.port);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return [scheme, parsed.hostname.toLowerCase(), port, basePath];
}

/** True when two URLs share the exact same `[scheme, host, port, normalizedBasePath]`. */
export function sameServerScope(a: string, b: string): boolean {
  const left = serverScope(a);
  const right = serverScope(b);
  return left !== null && right !== null && left.every((part, index) => part === right[index]);
}

/**
 * True when `targetUrl` shares the same origin as `savedServerUrl` AND its normalized path equals or is nested under
 * `savedServerUrl`'s normalized base path (e.g. saved `/app` matches `/app` or `/app/sub`, never `/other` or `/app2`).
 */
export function isWithinServerScope(targetUrl: string, savedServerUrl: string): boolean {
  const target = serverScope(targetUrl);
  const saved = serverScope(savedServerUrl);
  if (target === null || saved === null) {
    return false;
  }
  if (target[0] !== saved[0] || target[1] !== saved[1] || target[2] !== saved[2]) {
    return false;
  }
  const savedBase = saved[3];
  const targetBase = target[3];
  return savedBase === "" || targetBase === savedBase || targetBase.startsWith(`${savedBase}/`);
}

/** True for plain `http:` to anything but loopback: credentials would cross the network in cleartext. */
export function isNonLoopbackHttp(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(host);
}

export interface PathContext {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

export function expandHome(path: string, home: string): string {
  if (path === "~") {
    return home;
  }
  return path.startsWith("~/") || path.startsWith("~\\") ? join(home, path.slice(2)) : path;
}

/** `--config`, then `SOLTASK_CONFIG`, then `$XDG_CONFIG_HOME/soltask/config.json` (`%APPDATA%\soltask\config.json` on Windows). */
export function resolveConfigPath(cliConfig?: string | null, context: PathContext = {}): string {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const home = context.home ?? homedir();
  const trimmedCli = typeof cliConfig === "string" ? cliConfig.trim() : "";
  if (trimmedCli !== "") {
    return expandHome(trimmedCli, home);
  }
  const fromEnv = nonEmptyString(env[ENV_CONFIG]);
  if (fromEnv !== undefined) {
    return expandHome(fromEnv, home);
  }
  const base =
    platform === "win32"
      ? (nonEmptyString(env["APPDATA"]) ?? join(home, ".config"))
      : (nonEmptyString(env["XDG_CONFIG_HOME"]) ?? join(home, ".config"));
  return join(base, "soltask", "config.json");
}

/** The directory holding the config file must be a real directory: through a link, credentials could leak. */
export function refuseLinkedDirectory(path: string, action: "read" | "write"): void {
  const dir = dirname(path);
  if (tryLstat(dir)?.isSymbolicLink() === true) {
    throw new CliError(`Refusing to ${action} the config file through a symbolic link: ${dir}`, { exitCode: EXIT_RUNTIME });
  }
}

/** Reads the config file; a missing file is an empty config, a symbolic link or a non-object is refused. */
export function loadConfig(path: string): JsonObject {
  let stats: Stats | undefined;
  try {
    refuseLinkedDirectory(path, "read");
    stats = tryLstat(path);
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  if (stats === undefined) {
    return {};
  }
  if (stats.isSymbolicLink()) {
    throw new CliError(`Refusing to read config file through a symbolic link: ${path}`, { exitCode: EXIT_RUNTIME });
  }
  if (!stats.isFile()) {
    throw new CliError(`Config path ${path} is not a regular file`, { exitCode: EXIT_RUNTIME });
  }
  let data: unknown;
  try {
    const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    try {
      const fdStats = fstatSync(fd);
      if (!fdStats.isFile()) {
        throw new CliError(`Config path ${path} is not a regular file`, { exitCode: EXIT_RUNTIME });
      }
      if (fdStats.size > MAX_CONFIG_BYTES) {
        throw new CliError(`Config file ${path} exceeds the ${MAX_CONFIG_BYTES}-byte limit`, { exitCode: EXIT_RUNTIME });
      }
      const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      if (offset > MAX_CONFIG_BYTES) {
        throw new CliError(`Config file ${path} exceeds the ${MAX_CONFIG_BYTES}-byte limit`, { exitCode: EXIT_RUNTIME });
      }
      const raw = buffer.subarray(0, offset).toString("utf8").replace(/^\uFEFF/, "");
      data = raw.trim() === "" ? {} : JSON.parse(raw);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  if (!isObject(data)) {
    throw new CliError(`Config file ${path} must hold a JSON object`, { exitCode: EXIT_RUNTIME });
  }
  return data;
}

/** Writes the config atomically with mode 0600 in a 0700 directory. Secret keys (`nsec`, `password`) are never persisted. */
export function saveConfig(path: string, data: Readonly<JsonObject>): void {
  const clean: JsonObject = Object.create(null) as JsonObject;
  for (const [key, value] of Object.entries(data)) {
    if (key !== "__proto__" && !FORBIDDEN_CONFIG_KEYS.has(key)) {
      clean[key] = value;
    }
  }
  try {
    refuseLinkedDirectory(path, "write");
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not save config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  writeFileAtomic(path, `${JSON.stringify(clean, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "config file",
  });
}

/** The config minus the keys of a login session. */
export function withoutSessionFields(cfg: Readonly<JsonObject>): { config: JsonObject; removed: boolean } {
  const config: JsonObject = { ...cfg };
  let removed = false;
  for (const key of SESSION_CONFIG_KEYS) {
    if (key in config) {
      removed = true;
    }
    delete config[key];
  }
  return { config, removed };
}

export interface ConfigFileCheck {
  exists: boolean;
  ok: boolean;
  detail: string;
  /** Why it is not ok: `permissions` can be fixed with chmod, `unsafe` (a link, a directory, an unreadable path) cannot. */
  problem?: "permissions" | "unsafe";
}

/** Looks at the config file's type and permissions without reading it. */
export function inspectConfigFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
  currentUid?: number,
): ConfigFileCheck {
  let stats: Stats | undefined;
  let dirStats: Stats | undefined;
  const dir = dirname(path);
  try {
    dirStats = tryLstat(dir);
    if (dirStats?.isSymbolicLink() === true) {
      return { exists: true, ok: false, problem: "unsafe", detail: `${dir} is a symbolic link; soltask refuses to use it` };
    }
    stats = tryLstat(path);
  } catch (err) {
    return { exists: true, ok: false, problem: "unsafe", detail: `Could not inspect ${path}: ${errorMessage(err)}` };
  }
  if (stats === undefined) {
    return { exists: false, ok: true, detail: `No config file at ${path}` };
  }
  if (stats.isSymbolicLink()) {
    return { exists: true, ok: false, problem: "unsafe", detail: `${path} is a symbolic link; soltask refuses to use it` };
  }
  if (!stats.isFile()) {
    return { exists: true, ok: false, problem: "unsafe", detail: `${path} is not a regular file` };
  }
  if (platform === "win32") {
    return {
      exists: true,
      ok: true,
      detail: `Windows ACLs apply, POSIX modes are not enforced; keep ${path} readable by your account only`,
    };
  }
  let targetDir: string;
  let targetDirStats: Stats;
  try {
    targetDir = realpathSync(dir);
    targetDirStats = statSync(targetDir);
  } catch (err) {
    return { exists: true, ok: false, problem: "unsafe", detail: `Could not inspect ${dir}: ${errorMessage(err)}` };
  }
  const expectedUid = currentUid ?? process.getuid?.();
  if (expectedUid !== undefined && targetDirStats.uid !== expectedUid) {
    return {
      exists: true,
      ok: false,
      problem: "unsafe",
      detail: `resolved config directory ${targetDir} is owned by uid ${targetDirStats.uid} (expected ${expectedUid})`,
    };
  }
  const mode = stats.mode & 0o777;
  const fileBad = (mode & 0o077) !== 0;
  const badDirMode = (targetDirStats.mode & 0o022) !== 0 ? (targetDirStats.mode & 0o777) : null;
  if (fileBad && badDirMode !== null) {
    return {
      exists: true,
      ok: false,
      problem: "permissions",
      detail: `0${mode.toString(8)} (${path}); parent directory ${targetDir} has mode 0${badDirMode.toString(8)} (group/other-writable); run chmod 600 on the file and chmod 700 on the directory`,
    };
  }
  if (fileBad) {
    return { exists: true, ok: false, problem: "permissions", detail: `0${mode.toString(8)} (${path})` };
  }
  if (badDirMode !== null) {
    return {
      exists: true,
      ok: false,
      problem: "permissions",
      detail: `parent directory ${targetDir} has mode 0${badDirMode.toString(8)} (group/other-writable); run chmod 700 on it`,
    };
  }
  return { exists: true, ok: true, detail: `0${mode.toString(8)} (${path})` };
}

/** A sentence to show when the config file deserves attention, or null when there is nothing to say. */
export function configPermWarning(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const check = inspectConfigFile(path, platform);
  if (!check.exists) {
    return null;
  }
  if (!check.ok) {
    if (check.problem === "permissions") {
      return check.detail.includes("chmod ")
        ? `Config permissions are too open: ${check.detail}`
        : `Config file permissions are too open: ${check.detail}; run chmod 600 on it`;
    }
    return check.detail;
  }
  return platform === "win32" ? check.detail : null;
}

/** `--server`, then `SOLTASK_SERVER`, then the saved server, normalized. */
export function resolveServer(flagServer: string | undefined, cfg: Readonly<JsonObject>, env: NodeJS.ProcessEnv = process.env): string {
  const raw = nonEmptyString(flagServer) ?? nonEmptyString(env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  return normalizeServerUrl(raw);
}

/** Parses `SOLTASK_SSE_IDLE_MS` (positive integer ms), or returns undefined when unset. */
export function resolveSseIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = nonEmptyString(env[ENV_SSE_IDLE_MS]);
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new CliError(`${ENV_SSE_IDLE_MS} must be a positive number of milliseconds.`, { exitCode: EXIT_VALIDATION });
  }
  return Math.max(1, Math.round(value));
}

/** `--community`, then `SOLTASK_COMMUNITY`, then saved default `community` in config. */
export function resolveCommunity(
  flagCommunity: string | undefined,
  cfg: Readonly<JsonObject>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return nonEmptyString(flagCommunity) ?? nonEmptyString(env[ENV_COMMUNITY]) ?? nonEmptyString(cfg["community"]);
}

/** Parses a `name=value` cookie string (stripping any trailing attributes after `;`), or returns null when invalid. */
export function parseCookiePair(raw: string): { name: string; value: string } | null {
  const rawFirst = raw.split(";", 1)[0] ?? "";
  if (!HEADER_VALUE_RE.test(rawFirst)) {
    return null;
  }
  const firstPart = rawFirst.trim();
  const eq = firstPart.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const name = firstPart.slice(0, eq).trim();
  const value = firstPart.slice(eq + 1).trim();
  if (!COOKIE_NAME_RE.test(name) || !isSafeCookieValue(value)) {
    return null;
  }
  return { name, value };
}

function presentRawString(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || /^ +$/.test(value)) {
    return undefined;
  }
  return value;
}

function assertSafeHeader(value: string, fieldName: string): string {
  if (!isSafeHeaderValue(value)) {
    throw new CliError(`Invalid ${fieldName}: contains disallowed HTTP header characters.`, { exitCode: EXIT_AUTH });
  }
  return value;
}

function assertSafeCookieValue(value: string, fieldName: string): string {
  if (!isSafeCookieValue(value)) {
    throw new CliError(`Invalid ${fieldName}: contains disallowed HTTP cookie value characters.`, { exitCode: EXIT_AUTH });
  }
  return value;
}

function assertValidCookieName(value: string, fieldName: string): string {
  if (!COOKIE_NAME_RE.test(value)) {
    throw new CliError(`Invalid ${fieldName}: contains disallowed HTTP cookie name characters.`, { exitCode: EXIT_AUTH });
  }
  return value;
}

/** True when any session credential env var (`SOLTASK_COOKIE`, `SOLTASK_UNLOCK_KEY`, `SOLTASK_TOKEN`) is set. */
export function hasEnvCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    presentRawString(env[ENV_COOKIE]) !== undefined ||
    presentRawString(env[ENV_UNLOCK_KEY]) !== undefined ||
    presentRawString(env[ENV_TOKEN]) !== undefined
  );
}

/** True when the saved config holds session credentials (cookie+unlock or token). */
export function hasSavedCredentials(cfg: Readonly<JsonObject>): boolean {
  const hasCookie =
    presentRawString(cfg["cookie_name"]) !== undefined &&
    presentRawString(cfg["cookie_value"]) !== undefined &&
    presentRawString(cfg["unlock"]) !== undefined;
  return hasCookie || presentRawString(cfg["token"]) !== undefined;
}

/**
 * Resolves authentication credentials for `serverUrl`.
 *
 * Precedence:
 *  1. `SOLTASK_COOKIE` (`name=value`) + `SOLTASK_UNLOCK_KEY` from the environment (not origin-bound).
 *  2. `SOLTASK_TOKEN` from the environment (optional Bearer mode, not origin-bound).
 *  3. Saved session in `cfg` (`cookie_name` + `cookie_value` + `unlock`, or saved `token`),
 *     strictly origin-bound so saved credentials are NEVER sent to a different `--server` origin.
 */
export function resolveSession(
  cfg: Readonly<JsonObject>,
  serverUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionAuth | null {
  if (serverOrigin(serverUrl) === null) {
    return null;
  }
  const envCookieRaw = presentRawString(env[ENV_COOKIE]);
  const envUnlockRaw = presentRawString(env[ENV_UNLOCK_KEY]);
  if (envCookieRaw !== undefined || envUnlockRaw !== undefined) {
    if (envCookieRaw !== undefined) {
      assertSafeHeader(envCookieRaw, ENV_COOKIE);
    }
    if (envUnlockRaw !== undefined) {
      assertSafeHeader(envUnlockRaw, ENV_UNLOCK_KEY);
    }
    if (envCookieRaw !== undefined && envUnlockRaw !== undefined) {
      const parsed = parseCookiePair(envCookieRaw);
      if (parsed !== null) {
        return {
          mode: "cookie",
          source: "env",
          cookieName: parsed.name,
          cookieValue: parsed.value,
          unlock: envUnlockRaw,
        };
      }
      if (envCookieRaw.includes("=")) {
        throw new CliError(`Invalid ${ENV_COOKIE}: contains disallowed HTTP header characters.`, { exitCode: EXIT_AUTH });
      }
    }
    const envTokenFallback = presentRawString(env[ENV_TOKEN]);
    if (envTokenFallback !== undefined) {
      return { mode: "bearer", source: "env", token: assertSafeHeader(envTokenFallback, ENV_TOKEN) };
    }
    return null;
  }
  const envToken = presentRawString(env[ENV_TOKEN]);
  if (envToken !== undefined) {
    return { mode: "bearer", source: "env", token: assertSafeHeader(envToken, ENV_TOKEN) };
  }

  const savedServer = nonEmptyString(cfg["server"]);
  if (savedServer === undefined || !isWithinServerScope(serverUrl, savedServer)) {
    return null;
  }
  const cookieName = presentRawString(cfg["cookie_name"]);
  const cookieValue = presentRawString(cfg["cookie_value"]);
  const unlock = presentRawString(cfg["unlock"]);
  if (cookieName !== undefined && cookieValue !== undefined && unlock !== undefined) {
    return {
      mode: "cookie",
      source: "config",
      cookieName: assertValidCookieName(cookieName, "cookie_name"),
      cookieValue: assertSafeCookieValue(cookieValue, "cookie_value"),
      unlock: assertSafeHeader(unlock, "unlock"),
    };
  }
  const savedToken = presentRawString(cfg["token"]);
  if (savedToken !== undefined) {
    return { mode: "bearer", source: "config", token: assertSafeHeader(savedToken, "token") };
  }
  return null;
}
