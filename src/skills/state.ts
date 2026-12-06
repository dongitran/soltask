import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, EXIT_RUNTIME } from "../errors.js";
import { readBoundedUtf8, tryLstat, writeFileAtomic } from "../fsutil.js";
import { UPDATES_DIRECTORY_NAME } from "../self-update/state.js";
import { isObject } from "../util.js";

export const SKILL_SYNC_STATE_FILENAME = "skill-sync.json";
export const MAX_SKILL_SYNC_STATE_BYTES = 16 * 1024;
export const SKILL_SYNC_FAILURE_BACKOFF_MS = 15 * 60_000;

export interface SkillSyncState {
  readonly version: 1;
  readonly syncedVersion?: string;
  readonly sourceSha256?: string;
  readonly syncedAt?: string;
  readonly syncedPathsCount?: number;
  readonly lastFailureAt?: string;
  readonly lastFailureReason?: string;
}

const linkedInChain = (filePath: string): string | undefined => {
  const dir = dirname(filePath);
  return [dirname(dir), dir, filePath].find((segment) => tryLstat(segment)?.isSymbolicLink() === true);
};

function prepareStateDir(filePath: string): string | undefined {
  const linked = linkedInChain(filePath);
  if (linked !== undefined) {
    return linked;
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return tryLstat(dir)?.isSymbolicLink() === true ? dir : undefined;
}

/** Resolves `<configDir>/updates/skill-sync.json` from `configPath` and `cwd`. */
export function skillSyncStatePath(configPath: string, cwd: string = process.cwd()): string {
  return join(dirname(resolve(cwd, configPath)), UPDATES_DIRECTORY_NAME, SKILL_SYNC_STATE_FILENAME);
}

/** Reads and validates `skill-sync.json` without following symlinks; returns `undefined` if missing or invalid. */
export function readSkillSyncState(statePath: string): SkillSyncState | undefined {
  try {
    if (linkedInChain(statePath) !== undefined) {
      return undefined;
    }
    const raw = readBoundedUtf8(statePath, MAX_SKILL_SYNC_STATE_BYTES, true);
    if (raw === undefined) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || parsed["version"] !== 1) {
      return undefined;
    }
    const syncedPathsCount = parsed["syncedPathsCount"];
    return {
      version: 1,
      ...(typeof parsed["syncedVersion"] === "string" ? { syncedVersion: parsed["syncedVersion"] } : {}),
      ...(typeof parsed["sourceSha256"] === "string" ? { sourceSha256: parsed["sourceSha256"] } : {}),
      ...(typeof parsed["syncedAt"] === "string" ? { syncedAt: parsed["syncedAt"] } : {}),
      ...(typeof syncedPathsCount === "number" && Number.isInteger(syncedPathsCount) && syncedPathsCount >= 0
        ? { syncedPathsCount }
        : {}),
      ...(typeof parsed["lastFailureAt"] === "string" ? { lastFailureAt: parsed["lastFailureAt"] } : {}),
      ...(typeof parsed["lastFailureReason"] === "string" ? { lastFailureReason: parsed["lastFailureReason"] } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Atomically writes `skill-sync.json` (`0600`/`0700`), refusing symbolic links across the directory chain. */
export function writeSkillSyncState(statePath: string, state: SkillSyncState): void {
  const linked = prepareStateDir(statePath);
  if (linked !== undefined) {
    throw new CliError(`Refusing to write skill sync state through a symbolic link: ${linked}`, { exitCode: EXIT_RUNTIME });
  }
  const clean: SkillSyncState = {
    version: 1,
    ...(state.syncedVersion !== undefined ? { syncedVersion: state.syncedVersion } : {}),
    ...(state.sourceSha256 !== undefined ? { sourceSha256: state.sourceSha256 } : {}),
    ...(state.syncedAt !== undefined ? { syncedAt: state.syncedAt } : {}),
    ...(state.syncedPathsCount !== undefined ? { syncedPathsCount: state.syncedPathsCount } : {}),
    ...(state.lastFailureAt !== undefined ? { lastFailureAt: state.lastFailureAt } : {}),
    ...(state.lastFailureReason !== undefined ? { lastFailureReason: state.lastFailureReason } : {}),
  };
  writeFileAtomic(statePath, `${JSON.stringify(clean, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "skill sync state file",
  });
}

/** True when cached skill sync state matches both package `version` and bundled `sourceSha256`. */
export function isSkillSyncStateFresh(
  state: SkillSyncState | undefined,
  version: string,
  sourceSha256: string,
): boolean {
  return state?.syncedVersion === version && state.sourceSha256 === sourceSha256;
}

/** True when a recent failure falls within the backoff window (`nowMs` must not predate `lastFailureAt`). */
export function isInFailureBackoff(
  state: SkillSyncState | undefined,
  nowMs: number,
  backoffMs: number = SKILL_SYNC_FAILURE_BACKOFF_MS,
): boolean {
  if (state?.lastFailureAt === undefined || backoffMs <= 0) {
    return false;
  }
  const failedAtMs = Date.parse(state.lastFailureAt);
  if (!Number.isFinite(failedAtMs)) {
    return false;
  }
  const elapsed = nowMs - failedAtMs;
  return elapsed >= 0 && elapsed < backoffMs;
}
