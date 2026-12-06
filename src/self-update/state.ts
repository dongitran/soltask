import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CliError, EXIT_RUNTIME } from "../errors.js";
import { isProcessAlive, readBoundedUtf8, readLockMeta, tryLstat, writeFileAtomic } from "../fsutil.js";
import { errorCode, isObject } from "../util.js";

export interface InstallAttempt {
  readonly version: string;
  readonly at: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface UpdateState {
  readonly version: 1;
  readonly checkedAt?: string;
  readonly latest?: string;
  readonly lastFailureAt?: string;
  readonly lastFailureReason?: string;
  readonly notifiedVersion?: string;
  readonly notifiedAt?: string;
  readonly lastInstall?: InstallAttempt;
}

export interface UpdateLock {
  readonly release: () => void;
}

export interface UpdateLockFsOps {
  readonly openSync: (path: string, flags: string, mode: number) => number;
  readonly fchmodSync: (fd: number, mode: number) => void;
  readonly writeSync: (fd: number, data: string, position: number | null | undefined, encoding: BufferEncoding) => number;
  readonly closeSync: (fd: number) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly unlinkSync: (path: string) => void;
}

export interface AcquireLockOptions {
  readonly staleMs?: number;
  readonly hostname?: string;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly fsOps?: Partial<UpdateLockFsOps>;
}

export const EMPTY_UPDATE_STATE: UpdateState = { version: 1 };
export const UPDATES_DIRECTORY_NAME = "updates";
export const DEFAULT_LOCK_STALE_MS = 10 * 60_000;
export const MAX_UPDATE_STATE_BYTES = 64 * 1024;
const FRESH_EMPTY_GRACE_MS = 200;
const STATE_STRING_KEYS = ["checkedAt", "latest", "lastFailureAt", "lastFailureReason", "notifiedVersion", "notifiedAt"] as const;

export function updateStatePath(configPath: string, cwd: string = process.cwd()): string {
  return join(dirname(resolve(cwd, configPath)), UPDATES_DIRECTORY_NAME, "soltask.json");
}

export function updateLockPath(statePath: string): string {
  return statePath.toLowerCase().endsWith(".json") ? `${statePath.slice(0, -5)}.lock` : `${statePath}.lock`;
}

function linkedInChain(filePath: string): string | undefined {
  const dir = dirname(filePath);
  return [dirname(dir), dir, filePath].find((p) => tryLstat(p)?.isSymbolicLink() === true);
}

function prepareUpdatesDir(filePath: string): string | undefined {
  const linked = linkedInChain(filePath);
  if (linked !== undefined) {
    return linked;
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return tryLstat(dir)?.isSymbolicLink() === true ? dir : undefined;
}

export function readUpdateState(statePath: string): UpdateState {
  if (linkedInChain(statePath) !== undefined) {
    return EMPTY_UPDATE_STATE;
  }
  const raw = readBoundedUtf8(statePath, MAX_UPDATE_STATE_BYTES, true);
  if (raw === undefined) {
    return EMPTY_UPDATE_STATE;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || parsed["version"] !== 1) {
      return EMPTY_UPDATE_STATE;
    }
    const state: Record<string, unknown> = { version: 1 };
    for (const key of STATE_STRING_KEYS) {
      if (typeof parsed[key] === "string") {
        state[key] = parsed[key];
      }
    }
    const attempt = parsed["lastInstall"];
    if (
      isObject(attempt) &&
      typeof attempt["version"] === "string" &&
      typeof attempt["at"] === "string" &&
      typeof attempt["ok"] === "boolean"
    ) {
      state["lastInstall"] = {
        version: attempt["version"],
        at: attempt["at"],
        ok: attempt["ok"],
        ...(typeof attempt["reason"] === "string" ? { reason: attempt["reason"] } : {}),
      };
    }
    return state as unknown as UpdateState;
  } catch {
    return EMPTY_UPDATE_STATE;
  }
}

export function clearFailure(state: UpdateState): UpdateState {
  const { lastFailureAt: _a, lastFailureReason: _r, ...rest } = state;
  return rest;
}

export function writeUpdateState(statePath: string, state: UpdateState): void {
  const linked = prepareUpdatesDir(statePath);
  if (linked !== undefined) {
    throw new CliError(`Refusing to write update state through a symbolic link: ${linked}`, { exitCode: EXIT_RUNTIME });
  }
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "update state file",
  });
}

function lockStatus(
  lockPath: string,
  nowMs: number,
  staleMs: number,
  localHost: string,
  pidAlive: (pid: number) => boolean,
): "stale" | "live" | "missing" | "unsafe" {
  let stats: ReturnType<typeof tryLstat>;
  try {
    stats = tryLstat(lockPath);
  } catch {
    return "unsafe";
  }
  if (stats === undefined) {
    return "missing";
  }
  if (stats.isSymbolicLink()) {
    return "unsafe";
  }
  const meta = readLockMeta(lockPath);
  if (meta === null) {
    return nowMs - stats.mtimeMs >= Math.max(staleMs, FRESH_EMPTY_GRACE_MS) ? "stale" : "live";
  }
  const createdAt = typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt) ? meta.createdAt : stats.mtimeMs;
  if (Math.abs(nowMs - createdAt) >= staleMs) {
    return "stale";
  }
  const deadLocal =
    meta.host === localHost &&
    typeof meta.pid === "number" &&
    Number.isInteger(meta.pid) &&
    meta.pid > 0 &&
    meta.pid !== process.pid &&
    !pidAlive(meta.pid);
  return deadLocal ? "stale" : "live";
}

function ignoreErr(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort filesystem cleanup.
  }
}

export function acquireUpdateLock(lockPath: string, now: Date, options: AcquireLockOptions = {}): UpdateLock | undefined {
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const localHost = options.hostname ?? hostname();
  const pidAlive = options.isProcessAlive ?? isProcessAlive;
  const fsOps: UpdateLockFsOps = {
    openSync: (p, f, m) => openSync(p, f, m),
    fchmodSync,
    writeSync: (fd, d, pos, enc) => writeSync(fd, d, pos, enc),
    closeSync,
    renameSync,
    unlinkSync,
    ...options.fsOps,
  };

  try {
    if (prepareUpdatesDir(lockPath) !== undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const nonce = randomBytes(8).toString("hex");
  const nowMs = now.getTime();
  const tryCreate = (): "ok" | "exists" | "fail" => {
    let fd: number;
    try {
      fd = fsOps.openSync(lockPath, "wx", 0o600);
    } catch (err) {
      return errorCode(err) === "EEXIST" ? "exists" : "fail";
    }
    let written = false;
    try {
      if (process.platform !== "win32") {
        fsOps.fchmodSync(fd, 0o600);
      }
      fsOps.writeSync(fd, `${JSON.stringify({ pid: process.pid, host: localHost, createdAt: nowMs, nonce })}\n`, undefined, "utf8");
      written = true;
      return "ok";
    } catch {
      return "fail";
    } finally {
      ignoreErr(() => fsOps.closeSync(fd));
      if (!written) {
        ignoreErr(() => fsOps.unlinkSync(lockPath));
      }
    }
  };

  let res = tryCreate();
  if (res === "exists") {
    const status = lockStatus(lockPath, nowMs, staleMs, localHost, pidAlive);
    if (status === "stale") {
      const reclaim = `${lockPath}.reclaim.${nonce}`;
      try {
        fsOps.renameSync(lockPath, reclaim);
      } catch {
        return undefined;
      }
      ignoreErr(() => fsOps.unlinkSync(reclaim));
      res = tryCreate();
    } else if (status === "missing") {
      res = tryCreate();
    }
  }
  if (res !== "ok") {
    return undefined;
  }

  let released = false;
  return {
    release: (): void => {
      if (released) {
        return;
      }
      released = true;
      ignoreErr(() => {
        if (readLockMeta(lockPath)?.nonce === nonce) {
          fsOps.unlinkSync(lockPath);
        }
      });
    },
  };
}
