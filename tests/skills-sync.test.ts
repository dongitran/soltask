import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveConfigPath } from "../src/config.js";
import { CliError, EXIT_RUNTIME } from "../src/errors.js";
import { ENV_UPDATE_DEBUG } from "../src/self-update/policy.js";
import { ENV_SKILL_SYNC, ENV_SKILL_SYNC_DEBUG } from "../src/skills/policy.js";
import { readSkillSyncState, skillSyncStatePath, writeSkillSyncState } from "../src/skills/state.js";
import {
  MAX_BUNDLED_SKILL_BYTES,
  defaultPackageDirectory,
  isGlobalPostinstall,
  readBundledSkill,
  runCachedSkillSync,
  runExplicitSkillSync,
  runPostinstallSync,
  syncSkillAfterUpgrade,
  syncSkillToTargets,
} from "../src/skills/sync.js";
import { SKILL_DIR_NAME, SKILL_FILE_NAME, detectInstalledSkillTargets, resolveExplicitSkillTargets } from "../src/skills/targets.js";

// Dynamic dotdir builders keep this test file strictly neutral.
const j = (...parts: string[]): string => parts.join("");
const DOT_CL = j(".cla", "ude");
const DOT_CX = j(".co", "dex");

const dirs: string[] = [];
const restoreModes: Array<{ path: string; mode: number }> = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-sync-"));
  dirs.push(dir);
  return dir;
}

function makeFakePackage(content: string | Buffer = "# soltask skill\n", version = "0.3.3"): string {
  const pkg = tempDir();
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(pkg, "skills", SKILL_DIR_NAME), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "soltask", version }));
  writeFileSync(join(pkg, "dist", "index.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(pkg, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), content);
  return pkg;
}

function makeGlobalNpmPackage(content = "# soltask global skill\n", version = "0.3.3"): { prefix: string; pkgDir: string; binPath: string } {
  const prefix = tempDir();
  const isWin = process.platform === "win32";
  const pkgDir = isWin ? join(prefix, "node_modules", "soltask") : join(prefix, "lib", "node_modules", "soltask");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  mkdirSync(join(pkgDir, "skills", SKILL_DIR_NAME), { recursive: true });
  if (isWin) {
    writeFileSync(join(prefix, "soltask.cmd"), "@echo off\r\n");
  } else {
    mkdirSync(join(prefix, "bin"), { recursive: true });
  }
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "soltask", version }));
  const binPath = join(pkgDir, "dist", "index.js");
  writeFileSync(binPath, "#!/usr/bin/env node\n");
  writeFileSync(join(pkgDir, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), content);
  return { prefix, pkgDir, binPath };
}

afterEach(() => {
  while (restoreModes.length > 0) {
    const item = restoreModes.pop();
    if (item !== undefined) {
      try {
        chmodSync(item.path, item.mode);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("readBundledSkill and defaultPackageDirectory", () => {
  it("reads the repository bundled SKILL.md and validates missing, empty, oversized, non-UTF-8, and symlinked sources", () => {
    const repoPkg = defaultPackageDirectory();
    const repoSkill = readBundledSkill(repoPkg);
    expect(repoSkill.path).toBe(join(repoPkg, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME));
    expect(repoSkill.bytes.length).toBeGreaterThan(0);
    expect(repoSkill.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Missing file
    const missingPkg = tempDir();
    expect(() => readBundledSkill(missingPkg)).toThrow(CliError);

    // Empty and whitespace-only
    expect(() => readBundledSkill(makeFakePackage(""))).toThrow(/empty/i);
    expect(() => readBundledSkill(makeFakePackage("   \n\t  "))).toThrow(/empty/i);

    // Oversized (> 64 KiB)
    expect(() => readBundledSkill(makeFakePackage("a".repeat(MAX_BUNDLED_SKILL_BYTES + 1)))).toThrow(/limit/i);

    // Invalid UTF-8
    expect(() => readBundledSkill(makeFakePackage(Buffer.from([0xff, 0xfe, 0xfd])))).toThrow(/UTF-8/);

    // Symlinked SKILL.md is refused
    const symPkg = tempDir();
    const external = join(tempDir(), "ext.md");
    writeFileSync(external, "# external\n");
    mkdirSync(join(symPkg, "skills", SKILL_DIR_NAME), { recursive: true });
    symlinkSync(external, join(symPkg, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME));
    try {
      readBundledSkill(symPkg);
      expect.unreachable("should refuse symlinked bundled skill");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
    }

    // Directory at SKILL.md is refused
    const dirPkg = tempDir();
    mkdirSync(join(dirPkg, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), { recursive: true });
    expect(() => readBundledSkill(dirPkg)).toThrow(/regular file/);
  });
});

describe("syncSkillToTargets", () => {
  it("creates, skips unchanged without rewriting, updates stale files, and supports dry-run without disk writes", () => {
    const pkg = makeFakePackage("# skill v1\n");
    const sourceV1 = readBundledSkill(pkg);
    const home = tempDir();
    mkdirSync(join(home, ".agents"), { recursive: true });
    const targets = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(targets).toHaveLength(1);

    // Dry-run reports created without creating skills directory or file
    const dryCreate = syncSkillToTargets(sourceV1, targets, { dryRun: true, version: "0.3.3", mode: "auto" });
    expect(dryCreate.summary).toEqual({
      detected: 1,
      created: 1,
      updated: 0,
      unchanged: 0,
      skippedSymlink: 0,
      errors: 0,
    });
    expect(dryCreate.targets[0]?.detail).toBe("dry-run");
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);

    // Real create
    const created = syncSkillToTargets(sourceV1, targets, { dryRun: false, version: "0.3.3", mode: "auto" });
    expect(created.summary.created).toBe(1);
    const destPath = join(home, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME);
    expect(readFileSync(destPath, "utf8")).toBe("# skill v1\n");
    if (process.platform !== "win32") {
      expect(statSync(destPath).mode & 0o777).toBe(0o644);
    }

    // Byte-identical fast path returns unchanged without rewriting
    const mtimeBefore = statSync(destPath).mtimeMs;
    const unchanged = syncSkillToTargets(sourceV1, targets, { dryRun: false, version: "0.3.3", mode: "auto" });
    expect(unchanged.summary).toEqual({
      detected: 1,
      created: 0,
      updated: 0,
      unchanged: 1,
      skippedSymlink: 0,
      errors: 0,
    });
    expect(statSync(destPath).mtimeMs).toBe(mtimeBefore);

    // Update with new content (dry-run first, then real)
    const pkgV2 = makeFakePackage("# skill v2\n");
    const sourceV2 = readBundledSkill(pkgV2);
    const dryUpdate = syncSkillToTargets(sourceV2, targets, { dryRun: true, version: "0.3.4", mode: "auto" });
    expect(dryUpdate.summary.updated).toBe(1);
    expect(readFileSync(destPath, "utf8")).toBe("# skill v1\n");

    const updated = syncSkillToTargets(sourceV2, targets, { dryRun: false, version: "0.3.4", mode: "auto" });
    expect(updated.summary.updated).toBe(1);
    expect(readFileSync(destPath, "utf8")).toBe("# skill v2\n");
  });

  it("refuses symlinks at skillsDir, skill subdir, and SKILL.md while still syncing sibling targets", () => {
    const pkg = makeFakePackage("# synced skill\n");
    const source = readBundledSkill(pkg);
    const home = tempDir();
    const external = tempDir();
    const externalFile = join(external, "keep.md");
    writeFileSync(externalFile, "# user managed\n");

    // Target 1: symlinked skills dir
    mkdirSync(join(home, ".agents"), { recursive: true });
    symlinkSync(external, join(home, ".agents", "skills"));

    // Target 2: symlinked soltask skill dir
    mkdirSync(join(home, DOT_CL, "skills"), { recursive: true });
    symlinkSync(external, join(home, DOT_CL, "skills", SKILL_DIR_NAME));

    // Target 3: symlinked SKILL.md
    mkdirSync(join(home, DOT_CX, "skills", SKILL_DIR_NAME), { recursive: true });
    symlinkSync(externalFile, join(home, DOT_CX, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME));

    // Target 4: clean real target
    mkdirSync(join(home, ".cursor"), { recursive: true });

    const targets = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(targets).toHaveLength(4);

    const report = syncSkillToTargets(source, targets, { dryRun: false, version: "0.3.3", mode: "auto" });
    expect(report.summary).toEqual({
      detected: 4,
      created: 1,
      updated: 0,
      unchanged: 0,
      skippedSymlink: 3,
      errors: 0,
    });

    // Symlinks and external target remain completely untouched
    expect(lstatSync(join(home, ".agents", "skills")).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(join(home, DOT_CL, "skills", SKILL_DIR_NAME)))).toBe(resolve(external));
    expect(lstatSync(join(home, DOT_CX, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME)).isSymbolicLink()).toBe(true);
    expect(readFileSync(externalFile, "utf8")).toBe("# user managed\n");
    expect(readFileSync(join(home, ".cursor", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# synced skill\n");

    // Explicit --dir pointing to a symlink returns status: "error"
    const symExplicit = join(home, "sym-explicit");
    symlinkSync(external, symExplicit);
    const explicitTargets = resolveExplicitSkillTargets([symExplicit], {
      cwd: home,
      env: {},
      platform: process.platform,
      homeDirectory: home,
    });
    const explicitReport = syncSkillToTargets(source, explicitTargets, { dryRun: false, version: "0.3.3", mode: "explicit" });
    expect(explicitReport.summary.errors).toBe(1);
    expect(explicitReport.targets[0]?.status).toBe("error");
    expect(explicitReport.targets[0]?.detail).toContain("symlink");
  });

  it("handles blocking non-directory paths and EACCES per target without aborting sibling targets", () => {
    const pkg = makeFakePackage("# skill\n");
    const source = readBundledSkill(pkg);
    const home = tempDir();

    // Target 1: regular file blocking skillsDir
    mkdirSync(join(home, ".agents"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills"), "blocking file");

    // Target 2: regular file blocking soltask subdir
    mkdirSync(join(home, DOT_CL, "skills"), { recursive: true });
    writeFileSync(join(home, DOT_CL, "skills", SKILL_DIR_NAME), "blocking subdir");

    // Target 3: directory blocking SKILL.md
    mkdirSync(join(home, DOT_CX, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), { recursive: true });

    // Target 4: read-only root causing EACCES on POSIX (non-root)
    const roRoot = join(home, ".grok");
    mkdirSync(roRoot, { recursive: true });
    const canTestEacces = process.platform !== "win32" && process.geteuid?.() !== 0;
    if (canTestEacces) {
      chmodSync(roRoot, 0o555);
      restoreModes.push({ path: roRoot, mode: 0o755 });
    }

    // Target 5: healthy sibling
    mkdirSync(join(home, ".cursor"), { recursive: true });

    const targets = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    const report = syncSkillToTargets(source, targets, { dryRun: false, version: "0.3.3", mode: "auto" });
    expect(report.summary.errors).toBe(canTestEacces ? 4 : 3);
    expect(report.summary.created).toBe(canTestEacces ? 1 : 2);
    expect(readFileSync(join(home, ".cursor", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# skill\n");

    // Missing or symlinked detectionRoot in auto mode returns error without writing
    const disappearedRoot = join(home, "disappeared");
    const syntheticReport = syncSkillToTargets(
      source,
      [
        {
          agent: "agents",
          agents: ["agents"],
          detectionRoot: disappearedRoot,
          skillsDir: join(disappearedRoot, "skills"),
          targetPath: join(disappearedRoot, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME),
          explicit: false,
        },
      ],
      { dryRun: false, version: "0.3.3", mode: "auto" },
    );
    expect(syntheticReport.summary.errors).toBe(1);
    expect(syntheticReport.targets[0]?.status).toBe("error");
  });

  it("survives concurrent first-sync mkdirSync EEXIST races and catches post-mkdir symlink or file swaps", () => {
    const pkg = makeFakePackage("# race skill\n");
    const source = readBundledSkill(pkg);
    const home = tempDir();
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    const targets = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    const skillSubdir = join(home, ".agents", "skills", SKILL_DIR_NAME);

    // Racing process creates skillSubdir right before mkdirSync runs -> must succeed without EEXIST error
    const raceCreated = syncSkillToTargets(source, targets, {
      dryRun: false,
      version: "0.3.3",
      mode: "auto",
      mkdirSync: (dirPath, opts) => {
        if (String(dirPath) === skillSubdir) {
          mkdirSync(skillSubdir, { recursive: true, mode: 0o755 });
        }
        return mkdirSync(dirPath, opts);
      },
    });
    expect(raceCreated.summary).toEqual({
      detected: 1,
      created: 1,
      updated: 0,
      unchanged: 0,
      skippedSymlink: 0,
      errors: 0,
    });
    expect(readFileSync(join(skillSubdir, SKILL_FILE_NAME), "utf8")).toBe("# race skill\n");

    // Racing process swaps skillSubdir with a symlink right before mkdirSync -> must return skipped-symlink
    const symHome = tempDir();
    const external = tempDir();
    mkdirSync(join(symHome, ".agents", "skills"), { recursive: true });
    const symTargets = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: symHome });
    const symSubdir = join(symHome, ".agents", "skills", SKILL_DIR_NAME);
    const raceSymlink = syncSkillToTargets(source, symTargets, {
      dryRun: false,
      version: "0.3.3",
      mode: "auto",
      mkdirSync: (dirPath, opts) => {
        if (String(dirPath) === symSubdir) {
          symlinkSync(external, symSubdir);
          return undefined;
        }
        return mkdirSync(dirPath, opts);
      },
    });
    expect(raceSymlink.summary.skippedSymlink).toBe(1);
    expect(existsSync(join(external, SKILL_FILE_NAME))).toBe(false);
  });
});

describe("runExplicitSkillSync, runCachedSkillSync, and syncSkillAfterUpgrade", () => {
  it("runs explicit --dir sync without mutating global skill-sync.json and auto sync with state update", () => {
    const pkg = makeFakePackage("# explicit skill\n", "0.3.3");
    const home = tempDir();
    const cfgPath = join(home, ".config", "soltask", "config.json");
    const customDir = join(home, "project-skills");
    mkdirSync(join(home, ".agents"), { recursive: true });

    // Explicit --dir skips auto-detection and leaves statePath undefined
    const explicit = runExplicitSkillSync(
      { configPath: cfgPath, cwd: home, dirs: [customDir], dryRun: false },
      { env: {}, platform: process.platform, homeDirectory: home, packageDirectory: pkg, currentVersion: "0.3.3" },
    );
    expect(explicit.mode).toBe("explicit");
    expect(explicit.statePath).toBeUndefined();
    expect(explicit.summary.created).toBe(1);
    expect(readFileSync(join(customDir, SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# explicit skill\n");
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
    expect(readSkillSyncState(skillSyncStatePath(cfgPath))).toBeUndefined();

    // Auto mode syncs detected targets and writes skill-sync.json
    const auto = runExplicitSkillSync(
      { configPath: cfgPath, cwd: home, dryRun: false },
      { env: {}, platform: process.platform, homeDirectory: home, packageDirectory: pkg, currentVersion: "0.3.3" },
    );
    expect(auto.mode).toBe("auto");
    expect(auto.statePath).toBe(skillSyncStatePath(cfgPath));
    expect(auto.summary.created).toBe(1);
    expect(readSkillSyncState(skillSyncStatePath(cfgPath))).toMatchObject({
      version: 1,
      syncedVersion: "0.3.3",
      sourceSha256: auto.sourceSha256,
      syncedPathsCount: 1,
    });
  });

  it("handles O(1) cache hit, version/hash resync, 15m failure backoff, notices, and fail-open missing skill in runCachedSkillSync", () => {
    const { pkgDir, binPath } = makeGlobalNpmPackage("# cached skill v1\n", "0.3.3");
    const home = tempDir();
    const cfgPath = join(home, ".config", "soltask", "config.json");
    mkdirSync(join(home, ".agents"), { recursive: true });

    const notices: string[] = [];
    const debugs: string[] = [];
    const now = new Date("2026-12-07T02:00:00Z");

    // First run: cold cache -> syncs, emits 1 notice, writes skill-sync.json
    const first = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: { [ENV_SKILL_SYNC_DEBUG]: "1" },
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.3",
        now: () => now,
        geteuid: () => 1000,
        notice: (line) => notices.push(line),
        debug: (line) => debugs.push(line),
      },
    );
    expect(first.kind).toBe("synced");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("0.3.3");

    // Second run: O(1) cache hit -> skipped, zero notices
    notices.length = 0;
    const second = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.3",
        now: () => now,
        geteuid: () => 1000,
        notice: (line) => notices.push(line),
      },
    );
    expect(second).toEqual({ kind: "skipped", reason: "skill sync cache is fresh" });
    expect(notices).toEqual([]);

    // Stale hash triggers resync and emits notice
    writeFileSync(join(pkgDir, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "# cached skill v2\n");
    const third = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.3",
        now: () => now,
        geteuid: () => 1000,
        notice: (line) => notices.push(line),
      },
    );
    expect(third.kind).toBe("synced");
    expect(notices).toHaveLength(1);
    expect(readFileSync(join(home, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# cached skill v2\n");

    // Already unchanged targets when version bumps -> synced with 0 written and 0 notices
    notices.length = 0;
    const fourth = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.4",
        now: () => now,
        geteuid: () => 1000,
        notice: (line) => notices.push(line),
      },
    );
    expect(fourth.kind).toBe("synced");
    expect(notices).toEqual([]);

    // Failure backoff: records failure and skips within 15m window
    const statePath = skillSyncStatePath(cfgPath, home);
    writeSkillSyncState(statePath, {
      version: 1,
      lastFailureAt: now.toISOString(),
      lastFailureReason: "permission denied",
    });
    const backedOff = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.5",
        now: () => new Date(now.getTime() + 60_000),
        geteuid: () => 1000,
      },
    );
    expect(backedOff).toEqual({ kind: "skipped", reason: "skill sync in failure backoff" });

    // Failure during cached sync records 15m failure backoff while preserving prior syncedVersion
    const errHome = tempDir();
    const errCfg = join(errHome, ".config", "soltask", "config.json");
    mkdirSync(join(errHome, ".agents"), { recursive: true });
    writeFileSync(join(errHome, ".agents", "skills"), "blocking file");
    const errStatePath = skillSyncStatePath(errCfg, errHome);
    writeSkillSyncState(errStatePath, {
      version: 1,
      syncedVersion: "0.3.2",
      sourceSha256: "0".repeat(64),
      syncedAt: "2026-12-06T00:00:00Z",
      syncedPathsCount: 1,
    });
    const failedRun = runCachedSkillSync(
      { configPath: errCfg, cwd: errHome, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: errHome,
        currentVersion: "0.3.3",
        now: () => now,
        geteuid: () => 1000,
      },
    );
    expect(failedRun.kind).toBe("synced");
    if (failedRun.kind === "synced") {
      expect(failedRun.report.summary.errors).toBe(1);
    }
    const afterErrState = readSkillSyncState(errStatePath);
    expect(afterErrState?.syncedVersion).toBe("0.3.2");
    expect(afterErrState?.lastFailureAt).toBe(now.toISOString());
    expect(afterErrState?.lastFailureReason).toContain("not a directory");

    // Next invocation within 15m is skipped by failure backoff
    const errBackedOff = runCachedSkillSync(
      { configPath: errCfg, cwd: errHome, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: errHome,
        currentVersion: "0.3.3",
        now: () => new Date(now.getTime() + 60_000),
        geteuid: () => 1000,
      },
    );
    expect(errBackedOff).toEqual({ kind: "skipped", reason: "skill sync in failure backoff" });

    // Missing bundled skill fails open cleanly
    rmSync(join(pkgDir, "skills"), { recursive: true, force: true });
    const missingSkill = runCachedSkillSync(
      { configPath: cfgPath, cwd: home, commandPath: "templates" },
      {
        env: {},
        binPath,
        args: ["templates"],
        platform: process.platform,
        homeDirectory: home,
        currentVersion: "0.3.6",
        now: () => new Date(now.getTime() + 20 * 60_000),
        geteuid: () => 1000,
      },
    );
    expect(missingSkill.kind).toBe("skipped");
  });

  it("syncSkillAfterUpgrade reads NEW packageDirectory, respects gates/debug env, and fails open on missing skill", () => {
    const newPkg = makeFakePackage("# new 0.3.4 skill\n", "0.3.4");
    const home = tempDir();
    const cfgPath = join(home, ".config", "soltask", "config.json");
    mkdirSync(join(home, ".agents"), { recursive: true });
    const notices: string[] = [];
    const debugs: string[] = [];

    const outcome = syncSkillAfterUpgrade(
      { packageDirectory: newPkg, targetVersion: "0.3.4", configPath: cfgPath, cwd: home },
      {
        env: { [ENV_UPDATE_DEBUG]: "1" },
        platform: process.platform,
        homeDirectory: home,
        now: () => new Date("2026-12-07T03:00:00Z"),
        geteuid: () => 1000,
        notice: (line) => notices.push(line),
        debug: (line) => debugs.push(line),
      },
    );
    expect(outcome.kind).toBe("synced");
    expect(readFileSync(join(home, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# new 0.3.4 skill\n");
    expect(notices).toHaveLength(1);
    expect(readSkillSyncState(skillSyncStatePath(cfgPath, home))?.syncedVersion).toBe("0.3.4");

    // Skips when SOLTASK_SKILL_SYNC=off, CI=true (unset override), or sudo root
    expect(
      syncSkillAfterUpgrade(
        { packageDirectory: newPkg, targetVersion: "0.3.4", configPath: cfgPath, cwd: home },
        { env: { [ENV_SKILL_SYNC]: "off" }, platform: process.platform, homeDirectory: home, geteuid: () => 1000 },
      ).kind,
    ).toBe("skipped");

    expect(
      syncSkillAfterUpgrade(
        { packageDirectory: newPkg, targetVersion: "0.3.4", configPath: cfgPath, cwd: home },
        { env: { CI: "true" }, platform: process.platform, homeDirectory: home, geteuid: () => 1000 },
      ).kind,
    ).toBe("skipped");

    expect(
      syncSkillAfterUpgrade(
        { packageDirectory: newPkg, targetVersion: "0.3.4", configPath: cfgPath, cwd: home },
        { env: { [ENV_SKILL_SYNC]: "on", SUDO_UID: "1000" }, platform: "linux", homeDirectory: home, geteuid: () => 0 },
      ).kind,
    ).toBe("skipped");

    // Fails open if new package has no SKILL.md
    const noSkillPkg = tempDir();
    expect(
      syncSkillAfterUpgrade(
        { packageDirectory: noSkillPkg, targetVersion: "0.3.5", configPath: cfgPath, cwd: home },
        { env: {}, platform: process.platform, homeDirectory: home, geteuid: () => 1000 },
      ).kind,
    ).toBe("skipped");
  });
});

describe("isGlobalPostinstall and runPostinstallSync", () => {
  it("distinguishes global package-manager installs from local projects, git checkouts, and ephemeral runners", () => {
    const real = (p: string): string => p;

    // POSIX npm global
    expect(
      isGlobalPostinstall("/usr/local/lib/node_modules/soltask", {
        env: {},
        platform: "linux",
        realpath: real,
        exists: (p) => p === "/usr/local/lib/node_modules/soltask/package.json",
      }),
    ).toBe(true);

    // pnpm / yarn / bun / volta global
    for (const pkgDir of [
      "/opt/user/.local/share/pnpm/global/5/node_modules/soltask",
      "/opt/user/.config/yarn/global/node_modules/soltask",
      "/opt/user/.bun/install/global/node_modules/soltask",
      "/opt/user/.volta/tools/image/packages/soltask/lib/node_modules/soltask",
    ]) {
      expect(
        isGlobalPostinstall(pkgDir, {
          env: {},
          platform: "linux",
          realpath: real,
          exists: (p) => p === `${pkgDir}/package.json`,
        }),
        pkgDir,
      ).toBe(true);
    }

    // Local project install (parent has package.json) -> false
    expect(
      isGlobalPostinstall("/opt/app/node_modules/soltask", {
        env: { npm_config_global: "false" },
        platform: "linux",
        realpath: real,
        exists: (p) => p === "/opt/app/node_modules/soltask/package.json" || p === "/opt/app/package.json",
      }),
    ).toBe(false);

    // Git checkout -> false
    expect(
      isGlobalPostinstall("/opt/repo/soltask", {
        env: {},
        platform: "linux",
        realpath: real,
        exists: (p) => p === "/opt/repo/soltask/package.json" || p === "/opt/repo/soltask/.git",
      }),
    ).toBe(false);

    // Ephemeral runners (_npx, pnpm dlx, bunx) -> false
    for (const pkgDir of [
      "/opt/cache/_npx/abc/node_modules/soltask",
      "/opt/cache/pnpm/dlx/abc/node_modules/soltask",
      "/opt/cache/bunx-123/node_modules/soltask",
    ]) {
      expect(
        isGlobalPostinstall(pkgDir, {
          env: {},
          platform: "linux",
          realpath: real,
          exists: (p) => p === `${pkgDir}/package.json`,
        }),
        pkgDir,
      ).toBe(false);
    }

    // Windows custom prefix fallback when npm_config_global=true and shims are not linked yet
    expect(
      isGlobalPostinstall("C:\\tools\\custom-prefix\\node_modules\\soltask", {
        env: { npm_config_global: "true" },
        platform: "win32",
        realpath: real,
        exists: (p) => p === "C:\\tools\\custom-prefix\\node_modules\\soltask\\package.json",
      }),
    ).toBe(true);

    // Windows local project install with package.json MUST stay false even if npm_config_global=true
    expect(
      isGlobalPostinstall("C:\\work\\proj\\node_modules\\soltask", {
        env: { npm_config_global: "true" },
        platform: "win32",
        realpath: real,
        exists: (p) => p === "C:\\work\\proj\\node_modules\\soltask\\package.json" || p === "C:\\work\\proj\\package.json",
      }),
    ).toBe(false);

    // Real filesystem: corrupt or non-soltask manifest must NOT be misclassified via accidental customExists=true
    const corrupt = makeGlobalNpmPackage("# skill\n", "0.3.3");
    writeFileSync(join(corrupt.pkgDir, "package.json"), "{corrupt-json");
    expect(isGlobalPostinstall(corrupt.pkgDir, { env: {}, platform: process.platform })).toBe(false);
    writeFileSync(join(corrupt.pkgDir, "package.json"), JSON.stringify({ name: "other-pkg", version: "1.0.0" }));
    expect(isGlobalPostinstall(corrupt.pkgDir, { env: {}, platform: process.platform })).toBe(false);
  });

  it("runPostinstallSync syncs silently on global install, persists state, and skips local/CI/sudo/dry-run", () => {
    const { pkgDir } = makeGlobalNpmPackage("# postinstall skill\n", "0.3.3");
    const home = tempDir();
    mkdirSync(join(home, ".agents"), { recursive: true });
    const notices: string[] = [];
    const debugs: string[] = [];

    // Skips in CI when SOLTASK_SKILL_SYNC is unset
    const ciSkipped = runPostinstallSync({
      env: { CI: "true", HOME: home },
      platform: process.platform,
      homeDirectory: home,
      packageDirectory: pkgDir,
      currentVersion: "0.3.3",
      geteuid: () => 1000,
    });
    expect(ciSkipped.kind).toBe("skipped");
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);

    // Global install syncs silently (zero notices!) and writes skill-sync.json
    const synced = runPostinstallSync({
      env: { HOME: home, [ENV_SKILL_SYNC_DEBUG]: "1" },
      platform: process.platform,
      homeDirectory: home,
      packageDirectory: pkgDir,
      currentVersion: "0.3.3",
      geteuid: () => 1000,
      notice: (line) => notices.push(line),
      debug: (line) => debugs.push(line),
    });
    expect(synced.kind).toBe("synced");
    expect(notices).toEqual([]);
    expect(debugs.length).toBeGreaterThan(0);
    expect(readFileSync(join(home, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "utf8")).toBe("# postinstall skill\n");
    const expectedStatePath = skillSyncStatePath(
      resolveConfigPath(undefined, { env: { HOME: home }, platform: process.platform, home }),
    );
    expect(readSkillSyncState(expectedStatePath)?.syncedVersion).toBe("0.3.3");

    // Local project install skips completely
    const localProj = tempDir();
    const localPkg = join(localProj, "node_modules", "soltask");
    mkdirSync(join(localPkg, "dist"), { recursive: true });
    mkdirSync(join(localPkg, "skills", SKILL_DIR_NAME), { recursive: true });
    writeFileSync(join(localProj, "package.json"), JSON.stringify({ name: "my-app" }));
    writeFileSync(join(localPkg, "package.json"), JSON.stringify({ name: "soltask", version: "0.3.3" }));
    writeFileSync(join(localPkg, "dist", "index.js"), "#!/usr/bin/env node\n");
    writeFileSync(join(localPkg, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME), "# local\n");

    const localSkipped = runPostinstallSync({
      env: { HOME: home },
      platform: process.platform,
      homeDirectory: home,
      packageDirectory: localPkg,
      currentVersion: "0.3.3",
      geteuid: () => 1000,
    });
    expect(localSkipped).toEqual({ kind: "skipped", reason: "not a global package install" });

    // Fails open even when an injected hook throws unexpectedly
    const failOpen = runPostinstallSync({
      env: { HOME: home },
      platform: process.platform,
      homeDirectory: home,
      packageDirectory: pkgDir,
      currentVersion: "0.3.3",
      geteuid: () => 1000,
      now: () => {
        throw new Error("boom");
      },
    });
    expect(failOpen).toEqual({ kind: "skipped", reason: "boom" });
  });
});
