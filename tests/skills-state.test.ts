import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError, EXIT_RUNTIME } from "../src/errors.js";
import { UPDATES_DIRECTORY_NAME } from "../src/self-update/state.js";
import {
  MAX_SKILL_SYNC_STATE_BYTES,
  SKILL_SYNC_FAILURE_BACKOFF_MS,
  SKILL_SYNC_STATE_FILENAME,
  isInFailureBackoff,
  isSkillSyncStateFresh,
  readSkillSyncState,
  skillSyncStatePath,
  writeSkillSyncState,
  type SkillSyncState,
} from "../src/skills/state.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-skill-state-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("skillSyncStatePath and constants", () => {
  it("derives state path under <configDir>/updates/skill-sync.json", () => {
    expect(SKILL_SYNC_STATE_FILENAME).toBe("skill-sync.json");
    expect(MAX_SKILL_SYNC_STATE_BYTES).toBe(16 * 1024);
    expect(SKILL_SYNC_FAILURE_BACKOFF_MS).toBe(15 * 60_000);

    const absConfig = resolve("/opt/profile/config.json");
    expect(skillSyncStatePath(absConfig)).toBe(join(resolve("/opt/profile"), UPDATES_DIRECTORY_NAME, "skill-sync.json"));
    expect(skillSyncStatePath("cfg/config.json", "/opt/work")).toBe(
      join(resolve("/opt/work", "cfg"), UPDATES_DIRECTORY_NAME, "skill-sync.json"),
    );
  });
});

describe("readSkillSyncState and writeSkillSyncState", () => {
  it("round-trips state atomically with 0600/0700 modes on POSIX", () => {
    const root = tempDir();
    const statePath = skillSyncStatePath(join(root, "cfg", "config.json"));
    expect(readSkillSyncState(statePath)).toBeUndefined();

    const state: SkillSyncState = {
      version: 1,
      syncedVersion: "0.3.3",
      sourceSha256: "a".repeat(64),
      syncedAt: "2026-12-07T02:00:00Z",
      syncedPathsCount: 4,
      lastFailureAt: "2026-12-07T01:00:00Z",
      lastFailureReason: "permission denied",
    };
    writeSkillSyncState(statePath, state);
    expect(readSkillSyncState(statePath)).toEqual(state);

    if (process.platform !== "win32") {
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "cfg", UPDATES_DIRECTORY_NAME)).mode & 0o777).toBe(0o700);
    }
  });

  it("ignores corrupt, oversized, wrong-version, wrong-type, and prototype-polluting JSON safely", () => {
    const root = tempDir();
    const statePath = skillSyncStatePath(join(root, "cfg", "config.json"));
    mkdirSync(join(root, "cfg", UPDATES_DIRECTORY_NAME), { recursive: true });

    writeFileSync(statePath, "{broken");
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(statePath, JSON.stringify({ version: 2, syncedVersion: "0.3.3" }));
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(statePath, JSON.stringify([1, 2, 3]));
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(statePath, " ".repeat(MAX_SKILL_SYNC_STATE_BYTES + 10));
    expect(readSkillSyncState(statePath)).toBeUndefined();

    // Explicit allowlist parsing ignores unknown keys, invalid types, negative/non-integer counts, and __proto__
    writeFileSync(
      statePath,
      '{"version":1,"syncedVersion":"0.3.3","sourceSha256":123,"syncedPathsCount":-1,"extra":"drop","__proto__":{"polluted":true}}',
    );
    const parsed = readSkillSyncState(statePath);
    expect(parsed).toEqual({ version: 1, syncedVersion: "0.3.3" });
    expect(Object.hasOwn(parsed ?? {}, "extra")).toBe(false);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    writeFileSync(statePath, JSON.stringify({ version: 1, syncedPathsCount: 1.5 }));
    expect(readSkillSyncState(statePath)).toEqual({ version: 1 });
  });

  it("refuses symlinks at parent config dir, updates dir, and state file for both read and write", () => {
    const root = tempDir();
    const target = tempDir();
    const sampleState: SkillSyncState = { version: 1, syncedVersion: "0.3.3" };

    // 1. Symlinked state file
    const cfg1 = join(root, "case1");
    const state1 = skillSyncStatePath(join(cfg1, "config.json"));
    mkdirSync(join(cfg1, UPDATES_DIRECTORY_NAME), { recursive: true });
    const realFile = join(target, "real.json");
    writeFileSync(realFile, JSON.stringify(sampleState));
    symlinkSync(realFile, state1);
    expect(readSkillSyncState(state1)).toBeUndefined();
    expect(() => writeSkillSyncState(state1, sampleState)).toThrow(CliError);

    // 2. Symlinked updates dir
    const cfg2 = join(root, "case2");
    mkdirSync(cfg2, { recursive: true });
    symlinkSync(target, join(cfg2, UPDATES_DIRECTORY_NAME));
    const state2 = skillSyncStatePath(join(cfg2, "config.json"));
    expect(readSkillSyncState(state2)).toBeUndefined();
    try {
      writeSkillSyncState(state2, sampleState);
      expect.unreachable("should refuse symlinked updates dir");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
    }

    // 3. Symlinked config parent dir
    const linkedCfg = join(root, "case3-link");
    symlinkSync(target, linkedCfg);
    const state3 = skillSyncStatePath(join(linkedCfg, "config.json"));
    expect(readSkillSyncState(state3)).toBeUndefined();
    expect(() => writeSkillSyncState(state3, sampleState)).toThrow(CliError);
  });
});

describe("isSkillSyncStateFresh and isInFailureBackoff", () => {
  it("checks exact version and sha256 match for freshness", () => {
    const sha = "b".repeat(64);
    expect(isSkillSyncStateFresh(undefined, "0.3.3", sha)).toBe(false);
    expect(isSkillSyncStateFresh({ version: 1, syncedVersion: "0.3.3", sourceSha256: sha }, "0.3.3", sha)).toBe(true);
    expect(isSkillSyncStateFresh({ version: 1, syncedVersion: "0.3.2", sourceSha256: sha }, "0.3.3", sha)).toBe(false);
    expect(isSkillSyncStateFresh({ version: 1, syncedVersion: "0.3.3", sourceSha256: "c".repeat(64) }, "0.3.3", sha)).toBe(false);
  });

  it("enforces 15-minute failure backoff window and tolerates invalid timestamps or backward clock skew", () => {
    const t0 = Date.parse("2026-12-07T02:00:00Z");
    const failed: SkillSyncState = { version: 1, lastFailureAt: "2026-12-07T02:00:00Z", lastFailureReason: "EACCES" };

    expect(isInFailureBackoff(undefined, t0)).toBe(false);
    expect(isInFailureBackoff({ version: 1 }, t0)).toBe(false);
    expect(isInFailureBackoff({ version: 1, lastFailureAt: "not-a-date" }, t0)).toBe(false);
    expect(isInFailureBackoff(failed, t0)).toBe(true);
    expect(isInFailureBackoff(failed, t0 + SKILL_SYNC_FAILURE_BACKOFF_MS - 1)).toBe(true);
    expect(isInFailureBackoff(failed, t0 + SKILL_SYNC_FAILURE_BACKOFF_MS)).toBe(false);
    expect(isInFailureBackoff(failed, t0 - 1_000)).toBe(false);
    expect(isInFailureBackoff(failed, t0 + 1_000, 0)).toBe(false);
  });
});
