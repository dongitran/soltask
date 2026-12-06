import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
  hasSavedCredentials,
  isWithinServerScope,
  loadConfig,
  normalizeServerUrl,
  refuseLinkedDirectory,
  sameServerScope,
  saveConfig,
  withoutSessionFields,
} from "./config.js";
import { CliError, EXIT_RUNTIME } from "./errors.js";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat } from "./fsutil.js";
import type { MeCommunity, MeProfile } from "./types.js";
import { errorCode, errorMessage, isObject, nonEmptyString, utcNowIso, type JsonObject } from "./util.js";

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 10_000;
const DEFAULT_LOCK_MIN_BACKOFF_MS = 10;
const DEFAULT_LOCK_MAX_BACKOFF_MS = 25;
const MAX_LOCK_BYTES = 4096;
const FRESH_EMPTY_LOCK_GRACE_MS = 200;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

interface LockMeta {
  pid?: number;
  host?: string;
  createdAt?: number;
  nonce?: string;
}

function readLockMeta(lockPath: string): LockMeta | null {
  try {
    const fd = openSync(lockPath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    try {
      const buf = Buffer.allocUnsafe(MAX_LOCK_BYTES);
      let offset = 0;
      while (offset < buf.length) {
        const count = readSync(fd, buf, offset, buf.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      if (offset === 0) {
        return null;
      }
      const parsed: unknown = JSON.parse(buf.subarray(0, offset).toString("utf8"));
      if (!isObject(parsed)) {
        return null;
      }
      return {
        ...(typeof parsed["pid"] === "number" ? { pid: parsed["pid"] } : {}),
        ...(typeof parsed["host"] === "string" ? { host: parsed["host"] } : {}),
        ...(typeof parsed["createdAt"] === "number" ? { createdAt: parsed["createdAt"] } : {}),
        ...(typeof parsed["nonce"] === "string" ? { nonce: parsed["nonce"] } : {}),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function sleepJittered(remaining: number, minBackoffMs: number, maxBackoffMs: number): void {
  const span = maxBackoffMs - minBackoffMs;
  const jitter = span > 0 ? Math.floor(Math.random() * (span + 1)) : 0;
  sleepSync(Math.min(remaining, minBackoffMs + jitter));
}

function isLockStale(lockPath: string, staleMs: number, localHost: string): boolean {
  let stats: ReturnType<typeof tryLstat>;
  try {
    stats = tryLstat(lockPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "EPERM" || code === "EBUSY") {
      return false;
    }
    throw err;
  }
  if (stats === undefined) {
    return false;
  }
  if (stats.isSymbolicLink()) {
    throw new CliError(`Refusing to use symlinked config lock file: ${lockPath}`, { exitCode: EXIT_RUNTIME });
  }
  const now = Date.now();
  const meta = readLockMeta(lockPath);
  if (meta === null) {
    const ageMs = now - stats.mtimeMs;
    return ageMs >= Math.max(staleMs, FRESH_EMPTY_LOCK_GRACE_MS);
  }
  const createdAt = typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt) ? meta.createdAt : stats.mtimeMs;
  if (now - createdAt >= staleMs) {
    return true;
  }
  if (
    meta.host === localHost &&
    typeof meta.pid === "number" &&
    Number.isInteger(meta.pid) &&
    meta.pid > 0 &&
    meta.pid !== process.pid &&
    !isProcessAlive(meta.pid)
  ) {
    return true;
  }
  return false;
}

export interface LockFsOps {
  openSync: (path: string, flags: string, mode: number) => number;
  fchmodSync: (fd: number, mode: number) => void;
  writeSync: (fd: number, data: string, position: number | null | undefined, encoding: BufferEncoding) => number;
  closeSync: (fd: number) => void;
  unlinkSync: (path: string) => void;
}

export interface ConfigLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  retryTransientEpermOpen?: boolean;
  fsOps?: Partial<LockFsOps>;
}

/**
 * Serializes cross-process read-modify-write mutations on `configPath` using an exclusive `<configPath>.lock` file.
 * Refuses symlinked parent directories, reclaims age-expired or local dead-PID stale locks, verifies lock ownership
 * via a random nonce before unlinking, and cleans up partially initialized lockfiles on write failure.
 */
export function withConfigLock<T>(configPath: string, fn: () => T, options: ConfigLockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const minBackoffMs = options.minBackoffMs ?? DEFAULT_LOCK_MIN_BACKOFF_MS;
  const maxBackoffMs = Math.max(minBackoffMs, options.maxBackoffMs ?? DEFAULT_LOCK_MAX_BACKOFF_MS);
  const retryTransientEpermOpen = options.retryTransientEpermOpen ?? process.platform === "win32";
  const fsOps: LockFsOps = {
    openSync: options.fsOps?.openSync ?? ((path, flags, mode) => openSync(path, flags, mode)),
    fchmodSync: options.fsOps?.fchmodSync ?? fchmodSync,
    writeSync: options.fsOps?.writeSync ?? ((fd, data, pos, enc) => writeSync(fd, data, pos, enc)),
    closeSync: options.fsOps?.closeSync ?? closeSync,
    unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
  };
  const lockPath = `${configPath}.lock`;
  const localHost = hostname();
  const nonce = randomBytes(8).toString("hex");

  try {
    refuseLinkedDirectory(configPath, "write");
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
    refuseLinkedDirectory(configPath, "write");
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not prepare config lock directory for ${configPath}: ${errorMessage(err)}`, {
      exitCode: EXIT_RUNTIME,
    });
  }

  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    let fdOpened = false;
    try {
      const fd = fsOps.openSync(lockPath, "wx", 0o600);
      fdOpened = true;
      let written = false;
      try {
        if (process.platform !== "win32") {
          fsOps.fchmodSync(fd, 0o600);
        }
        const payload = JSON.stringify({ pid: process.pid, host: localHost, createdAt: Date.now(), nonce });
        fsOps.writeSync(fd, `${payload}\n`, undefined, "utf8");
        written = true;
      } finally {
        fsOps.closeSync(fd);
        if (!written) {
          try {
            fsOps.unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup of a partially initialized lockfile.
          }
        }
      }
      acquired = true;
    } catch (err) {
      const code = errorCode(err);
      if (code !== "EEXIST") {
        // Windows NTFS can transiently return EPERM (STATUS_DELETE_PENDING) when another process just unlinked the lockfile.
        const transientOpen = !fdOpened && (code === "EBUSY" || (code === "EPERM" && retryTransientEpermOpen));
        if (transientOpen) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            sleepJittered(remaining, minBackoffMs, maxBackoffMs);
            continue;
          }
        }
        throw new CliError(`Could not acquire config lock ${lockPath}: ${errorMessage(err)}`, {
          exitCode: EXIT_RUNTIME,
        });
      }
      if (isLockStale(lockPath, staleMs, localHost)) {
        try {
          fsOps.unlinkSync(lockPath);
          continue;
        } catch (unlinkErr) {
          const unlinkCode = errorCode(unlinkErr);
          if (unlinkCode === "ENOENT") {
            continue;
          }
          if (unlinkCode !== "EPERM" && unlinkCode !== "EBUSY") {
            throw new CliError(`Could not reclaim stale config lock ${lockPath}: ${errorMessage(unlinkErr)}`, {
              exitCode: EXIT_RUNTIME,
            });
          }
          // Transient Windows EPERM/EBUSY on stale-lock unlink: fall through to bounded retry until deadline.
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const message = `Timed out waiting for config lock file ${lockPath} after ${timeoutMs} ms.`;
        throw new CliError(message, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "config_lock_timeout", message },
        });
      }
      sleepJittered(remaining, minBackoffMs, maxBackoffMs);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = readLockMeta(lockPath);
      if (current?.nonce === nonce) {
        fsOps.unlinkSync(lockPath);
      }
    } catch {
      // Best-effort cleanup of the lock file.
    }
  }
}

export function extractSavedCommunityIds(cfg: Readonly<JsonObject>): string[] {
  const raw = cfg["communities"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (!isObject(item)) {
      continue;
    }
    const id = nonEmptyString(item["id"]);
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export interface SetServerResult {
  value: string;
  previous: string | null;
  sessionCleared: boolean;
  communityCleared: boolean;
  previousCommunity: string | undefined;
}

export function setServer(configPath: string, newUrl: string): SetServerResult {
  const value = normalizeServerUrl(newUrl);
  return withConfigLock(configPath, () => {
    const cfg = loadConfig(configPath);
    const previous = nonEmptyString(cfg["server"]) ?? null;
    const scopeChanged = previous !== null && !sameServerScope(previous, value);
    const shouldClearSession = previous === null || !sameServerScope(previous, value);
    const { config: stripped, removed: sessionCleared } = shouldClearSession
      ? withoutSessionFields(cfg)
      : { config: { ...cfg }, removed: false };
    const communityCleared = scopeChanged && Object.hasOwn(stripped, "community");
    const previousCommunity = communityCleared ? nonEmptyString(cfg["community"]) : undefined;
    if (communityCleared) {
      delete stripped["community"];
    }
    saveConfig(configPath, { ...stripped, server: value });
    return { value, previous, sessionCleared, communityCleared, previousCommunity };
  });
}

export interface UnsetServerResult {
  existed: boolean;
  previous: string | null;
  sessionCleared: boolean;
  communityCleared: boolean;
  previousCommunity: string | undefined;
}

export function unsetServer(configPath: string): UnsetServerResult {
  return withConfigLock(configPath, () => {
    const cfg = loadConfig(configPath);
    const existed = Object.hasOwn(cfg, "server");
    const previous = nonEmptyString(cfg["server"]) ?? null;
    const { config: stripped, removed: sessionCleared } = withoutSessionFields(cfg);
    const communityCleared = Object.hasOwn(stripped, "community");
    const previousCommunity = communityCleared ? nonEmptyString(cfg["community"]) : undefined;
    if (communityCleared) {
      delete stripped["community"];
    }
    delete stripped["server"];
    if (existed || sessionCleared || communityCleared) {
      saveConfig(configPath, stripped);
    }
    return { existed, previous, sessionCleared, communityCleared, previousCommunity };
  });
}

export interface SetCommunityResult {
  value: string;
  previous: string | null;
  knownCommunities: string[];
  unknownCommunity: boolean;
}

export function setCommunity(configPath: string, communityId: string): SetCommunityResult {
  return withConfigLock(configPath, () => {
    const cfg = loadConfig(configPath);
    const previous = nonEmptyString(cfg["community"]) ?? null;
    const knownCommunities = extractSavedCommunityIds(cfg);
    const unknownCommunity = knownCommunities.length > 0 && !knownCommunities.includes(communityId);
    saveConfig(configPath, { ...cfg, community: communityId });
    return { value: communityId, previous, knownCommunities, unknownCommunity };
  });
}

export interface UnsetCommunityResult {
  existed: boolean;
  previous: string | null;
}

export function unsetCommunity(configPath: string): UnsetCommunityResult {
  return withConfigLock(configPath, () => {
    const cfg = loadConfig(configPath);
    const existed = Object.hasOwn(cfg, "community");
    const previous = nonEmptyString(cfg["community"]) ?? null;
    if (existed) {
      const next: JsonObject = { ...cfg };
      delete next["community"];
      saveConfig(configPath, next);
    }
    return { existed, previous };
  });
}

export interface SaveSessionPatch {
  serverUrl: string;
  cookieName: string;
  cookieValue: string;
  unlock: string;
  pubkey: string;
  profile: MeProfile;
  communities: readonly MeCommunity[];
  requestedCommunity?: string;
  issuedAtMs?: number;
}

export interface SaveSessionResult {
  config: JsonObject;
  community: string | undefined;
}

export function saveSession(configPath: string, patch: SaveSessionPatch): SaveSessionResult {
  return withConfigLock(configPath, () => {
    const latestCfg = loadConfig(configPath);
    const oldServer = nonEmptyString(latestCfg["server"]);
    const issuedAtMs = patch.issuedAtMs ?? Date.now();
    const saved: JsonObject = {
      ...latestCfg,
      server: patch.serverUrl,
      cookie_name: patch.cookieName,
      cookie_value: patch.cookieValue,
      cookie_issued_at: issuedAtMs,
      unlock: patch.unlock,
      pubkey: patch.pubkey,
      profile: patch.profile,
      communities: patch.communities,
      saved_at: utcNowIso(),
    };
    if (patch.requestedCommunity !== undefined) {
      saved["community"] = patch.requestedCommunity;
    } else if (oldServer !== undefined && !sameServerScope(oldServer, patch.serverUrl)) {
      const staleCommunity = nonEmptyString(saved["community"]);
      if (staleCommunity !== undefined && !patch.communities.some((c) => c.id === staleCommunity)) {
        delete saved["community"];
      }
    }
    delete saved["token"];
    delete saved["nsec"];
    saveConfig(configPath, saved);
    return { config: saved, community: nonEmptyString(saved["community"]) };
  });
}

export interface SessionMatch {
  serverUrl: string | null;
  unlock?: string;
  token?: string;
}

export interface ClearSessionResult {
  cleared: boolean;
  newerSessionDetected: boolean;
}

export function clearSessionIfMatching(
  configPath: string,
  match: SessionMatch | "force",
): ClearSessionResult {
  return withConfigLock(configPath, () => {
    const latestCfg = loadConfig(configPath);
    let canClear = match === "force";
    let newerSessionDetected = false;
    if (match !== "force") {
      const diskServer = nonEmptyString(latestCfg["server"]);
      const diskUnlock = nonEmptyString(latestCfg["unlock"]);
      const diskToken = nonEmptyString(latestCfg["token"]);
      const serverStillMatches =
        match.serverUrl === null || diskServer === undefined || isWithinServerScope(match.serverUrl, diskServer);
      if (!serverStillMatches && hasSavedCredentials(latestCfg)) {
        newerSessionDetected = true;
      } else if (match.unlock !== undefined) {
        if (diskUnlock === match.unlock) {
          canClear = true;
        } else if (hasSavedCredentials(latestCfg)) {
          newerSessionDetected = true;
        }
      } else if (match.token !== undefined) {
        if (diskToken === match.token && diskUnlock === undefined) {
          canClear = true;
        } else if (hasSavedCredentials(latestCfg)) {
          newerSessionDetected = true;
        }
      } else if (hasSavedCredentials(latestCfg)) {
        newerSessionDetected = true;
      } else {
        canClear = true;
      }
    }
    if (!canClear) {
      return { cleared: false, newerSessionDetected };
    }
    const { config, removed } = withoutSessionFields(latestCfg);
    if (removed) {
      saveConfig(configPath, config);
    }
    return { cleared: removed, newerSessionDetected: false };
  });
}

export function renewCookieIfMatching(
  configPath: string,
  expected: { serverUrl: string; unlock?: string; token?: string },
  cookie: { name: string; value: string },
  issuedAtMs: number = Date.now(),
): JsonObject | null {
  return withConfigLock(configPath, () => {
    const diskCfg = loadConfig(configPath);
    const diskServer = nonEmptyString(diskCfg["server"]);
    if (diskServer === undefined || !isWithinServerScope(expected.serverUrl, diskServer)) {
      return null;
    }
    if (expected.unlock !== undefined && diskCfg["unlock"] !== expected.unlock) {
      return null;
    }
    if (expected.token !== undefined && diskCfg["token"] !== expected.token) {
      return null;
    }
    const rawDiskIssuedAt = diskCfg["cookie_issued_at"];
    if (typeof rawDiskIssuedAt === "number" && Number.isFinite(rawDiskIssuedAt) && issuedAtMs < rawDiskIssuedAt) {
      return null;
    }
    const updated: JsonObject = {
      ...diskCfg,
      cookie_name: cookie.name,
      cookie_value: cookie.value,
      cookie_issued_at: issuedAtMs,
      saved_at: utcNowIso(),
    };
    saveConfig(configPath, updated);
    return updated;
  });
}
