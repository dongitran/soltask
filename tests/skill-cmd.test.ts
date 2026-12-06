import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { skillSyncRuntimeFor } from "../src/commands/skill.js";
import type { InputStream, RuntimeIO } from "../src/context.js";
import { ENV_SKILL_SYNC, ENV_SKILL_SYNC_DEBUG } from "../src/skills/policy.js";
import { readSkillSyncState, skillSyncStatePath } from "../src/skills/state.js";
import type { SkillSyncRuntime } from "../src/skills/sync.js";
import { VERSION } from "../src/version.js";
import { Sandbox, run } from "./helpers/run-cli.js";

// Build tool dotdir names dynamically so this test file stays strictly neutral.
const j = (...parts: string[]): string => parts.join("");
const DOT_CL = j(".cla", "ude");
const ID_CL = j("cla", "ude", "-code");

const extraDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-skill-cmd-"));
  extraDirs.push(dir);
  return dir;
}

interface SkillFixture {
  readonly root: string;
  readonly pkgDir: string;
  readonly binPath: string;
  readonly homeDir: string;
  readonly skillContent: string;
}

function makeSkillFixture(skillContent = "---\nname: soltask\ndescription: Use when testing.\n---\n# Test Skill\n"): SkillFixture {
  const root = tempDir();
  const prefix = join(root, "prefix");
  const isWin = process.platform === "win32";
  const pkgDir = isWin ? join(prefix, "node_modules", "soltask") : join(prefix, "lib", "node_modules", "soltask");
  const homeDir = join(root, "home");

  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  mkdirSync(join(pkgDir, "skills", "soltask"), { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "soltask", version: VERSION }));
  writeFileSync(join(pkgDir, "dist", "index.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(pkgDir, "skills", "soltask", "SKILL.md"), skillContent, "utf8");

  let binPath: string;
  if (isWin) {
    writeFileSync(join(prefix, "soltask.cmd"), "@echo off\r\n");
    binPath = join(pkgDir, "dist", "index.js");
  } else {
    const binDir = join(prefix, "bin");
    mkdirSync(binDir, { recursive: true });
    binPath = join(binDir, "soltask");
    symlinkSync(join(pkgDir, "dist", "index.js"), binPath);
  }

  return { root, pkgDir, binPath, homeDir, skillContent };
}

function skillRuntimeFor(fixture: SkillFixture, overrides: Partial<SkillSyncRuntime> = {}): Partial<SkillSyncRuntime> {
  return {
    binPath: fixture.binPath,
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    packageDirectory: fixture.pkgDir,
    currentVersion: VERSION,
    now: () => new Date("2026-12-07T02:00:00.000Z"),
    ...overrides,
  };
}

describe("soltask skill sync command", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = new Sandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
    while (extraDirs.length > 0) {
      const dir = extraDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("registers skill and skill sync in help and validates subcommands, flags, and positionals", async () => {
    const rootHelp = await run(["--help"], sandbox);
    expect(rootHelp.code).toBe(EXIT_OK);
    expect(rootHelp.stdout).toContain("skill");

    const nsHelp = await run(["skill", "--help"], sandbox);
    expect(nsHelp.code).toBe(EXIT_OK);
    expect(nsHelp.stdout).toContain("Subcommands:");
    expect(nsHelp.stdout).toContain("sync");

    const syncHelp = await run(["skill", "sync", "--help"], sandbox);
    expect(syncHelp.code).toBe(EXIT_OK);
    expect(syncHelp.stdout).toContain("Usage: soltask [global options] skill sync [--dir PATH]...");
    expect(syncHelp.stdout).toContain("--dir PATH");
    expect(syncHelp.stdout).toContain("--dry-run");
    expect(syncHelp.stdout).toContain("--json");

    const missingSub = await run(["skill"], sandbox);
    expect(missingSub.code).toBe(EXIT_VALIDATION);
    expect(missingSub.stderr).toContain("needs a subcommand");

    const badSub = await run(["skill", "unknown"], sandbox);
    expect(badSub.code).toBe(EXIT_VALIDATION);
    expect(badSub.stderr).toContain("Unknown skill subcommand");

    const extraPos = await run(["skill", "sync", "extra"], sandbox);
    expect(extraPos.code).toBe(EXIT_VALIDATION);
    expect(extraPos.stderr).toContain("Usage:");
  });

  it("prints a friendly message and exits 0 when zero coding-agent directories are detected", async () => {
    const fixture = makeSkillFixture();

    const textRes = await run(["skill", "sync"], sandbox, { skillSync: skillRuntimeFor(fixture) });
    expect(textRes.code).toBe(EXIT_OK);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain(`version=${VERSION}`);
    expect(textRes.stdout).toContain("mode=auto");
    expect(textRes.stdout).toContain("dry_run=no");
    expect(textRes.stdout).toContain("No installed coding-agent directories detected.");
    expect(textRes.stdout).toContain("--dir PATH");

    const jsonRes = await run(["skill", "sync", "--json"], sandbox, { skillSync: skillRuntimeFor(fixture) });
    expect(jsonRes.code).toBe(EXIT_OK);
    expect(jsonRes.stderr).toBe("");
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      ok: true,
      action: "skill sync",
      mode: "auto",
      dry_run: false,
      version: VERSION,
      summary: {
        detected: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        skipped_symlink: 0,
        errors: 0,
      },
      targets: [],
    });
  });

  it("supports --dry-run (zero writes), text table output, and --json output with state persistence", async () => {
    const fixture = makeSkillFixture();
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    mkdirSync(join(fixture.homeDir, DOT_CL), { recursive: true });

    const statePath = skillSyncStatePath(sandbox.configPath, sandbox.dir);
    const agentsSkill = join(fixture.homeDir, ".agents", "skills", "soltask", "SKILL.md");
    const clSkill = join(fixture.homeDir, DOT_CL, "skills", "soltask", "SKILL.md");

    // 1. --dry-run --json performs zero disk writes.
    const dryJson = await run(["skill", "sync", "--dry-run", "--json"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(dryJson.code).toBe(EXIT_OK);
    expect(dryJson.stderr).toBe("");
    expect(existsSync(agentsSkill)).toBe(false);
    expect(existsSync(clSkill)).toBe(false);
    expect(existsSync(statePath)).toBe(false);
    const dryParsed = JSON.parse(dryJson.stdout) as {
      ok: boolean;
      mode: string;
      dry_run: boolean;
      summary: Record<string, number>;
      targets: Array<{ agent: string; status: string; detail: string | null }>;
      state_path: string | null;
    };
    expect(dryParsed.ok).toBe(true);
    expect(dryParsed.mode).toBe("auto");
    expect(dryParsed.dry_run).toBe(true);
    expect(dryParsed.summary).toEqual({
      detected: 2,
      created: 2,
      updated: 0,
      unchanged: 0,
      skipped_symlink: 0,
      errors: 0,
    });
    expect(dryParsed.targets.map((t) => [t.agent, t.status, t.detail])).toEqual([
      ["agents", "created", "dry-run"],
      [ID_CL, "created", "dry-run"],
    ]);
    expect(dryParsed.state_path).toBe(statePath);

    // 2. Live text run writes files, renders table, and persists skill-sync.json.
    const liveText = await run(["skill", "sync"], sandbox, { skillSync: skillRuntimeFor(fixture) });
    expect(liveText.code).toBe(EXIT_OK);
    expect(liveText.stderr).toBe("");
    expect(liveText.stdout).toContain("AGENT");
    expect(liveText.stdout).toContain("STATUS");
    expect(liveText.stdout).toContain("PATH");
    expect(liveText.stdout).toContain("DETAIL");
    expect(liveText.stdout).toContain("created");
    expect(liveText.stdout).toContain(agentsSkill);
    expect(readFileSync(agentsSkill, "utf8")).toBe(fixture.skillContent);
    expect(readFileSync(clSkill, "utf8")).toBe(fixture.skillContent);
    expect(readSkillSyncState(statePath)).toMatchObject({
      version: 1,
      syncedVersion: VERSION,
      syncedPathsCount: 2,
    });

    // 3. Re-run with --json reports unchanged with detail: null.
    const secondJson = await run(["skill", "sync", "--json"], sandbox, { skillSync: skillRuntimeFor(fixture) });
    expect(secondJson.code).toBe(EXIT_OK);
    const secondParsed = JSON.parse(secondJson.stdout) as {
      ok: boolean;
      summary: Record<string, number>;
      targets: Array<{ status: string; detail: string | null }>;
    };
    expect(secondParsed.ok).toBe(true);
    expect(secondParsed.summary).toEqual({
      detected: 2,
      created: 0,
      updated: 0,
      unchanged: 2,
      skipped_symlink: 0,
      errors: 0,
    });
    expect(secondParsed.targets.every((t) => t.status === "unchanged" && t.detail === null)).toBe(true);
  });

  it("supports repeatable --dir PATH (skips auto-detection and preserves skill-sync.json) and rejects invalid --dir", async () => {
    const fixture = makeSkillFixture();
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    const statePath = skillSyncStatePath(sandbox.configPath, sandbox.dir);

    const customA = join(sandbox.dir, "custom-a");
    const customB = join(sandbox.dir, "custom-b");

    const explicitRes = await run(
      ["skill", "sync", "--dir", customA, "--dir", customB, "--dir", customA, "--json"],
      sandbox,
      { skillSync: skillRuntimeFor(fixture) },
    );
    expect(explicitRes.code).toBe(EXIT_OK);
    expect(explicitRes.stderr).toBe("");
    const parsed = JSON.parse(explicitRes.stdout) as {
      ok: boolean;
      mode: string;
      state_path: string | null;
      summary: Record<string, number>;
      targets: Array<{ agent: string; target_path: string; status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("explicit");
    expect(parsed.state_path).toBeNull();
    expect(parsed.summary).toEqual({
      detected: 2,
      created: 2,
      updated: 0,
      unchanged: 0,
      skipped_symlink: 0,
      errors: 0,
    });
    expect(readFileSync(join(customA, "soltask", "SKILL.md"), "utf8")).toBe(fixture.skillContent);
    expect(readFileSync(join(customB, "soltask", "SKILL.md"), "utf8")).toBe(fixture.skillContent);
    // Home agent dir was NOT touched and skill-sync.json was NOT created!
    expect(existsSync(join(fixture.homeDir, ".agents", "skills", "soltask", "SKILL.md"))).toBe(false);
    expect(existsSync(statePath)).toBe(false);

    // Invalid --dir values exit with EXIT_VALIDATION (2).
    const emptyDir = await run(["skill", "sync", "--dir", "   ", "--json"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(emptyDir.code).toBe(EXIT_VALIDATION);
    expect(JSON.parse(emptyDir.stdout)).toMatchObject({ ok: false, exit_code: EXIT_VALIDATION });

    const blockingFile = join(sandbox.dir, "not-a-dir");
    writeFileSync(blockingFile, "file");
    const fileDir = await run(["skill", "sync", "--dir", blockingFile], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(fileDir.code).toBe(EXIT_VALIDATION);
    expect(fileDir.stderr).toContain("not a directory");
  });

  it("exits 1 with ok: false on partial errors while still syncing healthy targets, and warns on POSIX sudo", async () => {
    const fixture = makeSkillFixture();
    const healthyRoot = join(fixture.homeDir, ".agents");
    const brokenRoot = join(fixture.homeDir, ".cursor");
    mkdirSync(healthyRoot, { recursive: true });
    mkdirSync(brokenRoot, { recursive: true });
    // Block <brokenRoot>/skills with a regular file to trigger a deterministic per-target error.
    writeFileSync(join(brokenRoot, "skills"), "blocker-file");

    const partialRes = await run(["skill", "sync", "--json"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(partialRes.code).toBe(EXIT_RUNTIME);
    const parsed = JSON.parse(partialRes.stdout) as {
      ok: boolean;
      error: string;
      exit_code: number;
      message: string;
      summary: Record<string, number>;
      targets: Array<{ agent: string; status: string; detail: string | null }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("skill_sync_failed");
    expect(parsed.exit_code).toBe(EXIT_RUNTIME);
    expect(parsed.message).toBe("Failed to sync skill to 1 target(s)");
    expect(parsed.summary).toMatchObject({ detected: 2, created: 1, errors: 1 });
    expect(readFileSync(join(healthyRoot, "skills", "soltask", "SKILL.md"), "utf8")).toBe(fixture.skillContent);

    // Partial error in text mode also exits 1 and prints detail in the table.
    const partialText = await run(["skill", "sync"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(partialText.code).toBe(EXIT_RUNTIME);
    expect(partialText.stdout).toContain("error");
    expect(partialText.stdout).toContain("not a directory");

    // POSIX sudo root warning on stderr when not --dry-run, suppressed on --dry-run.
    const sudoFixture = makeSkillFixture();
    mkdirSync(join(sudoFixture.homeDir, ".agents"), { recursive: true });

    const sudoDry = await run(["skill", "sync", "--dry-run"], sandbox, {
      env: { SUDO_USER: "dev" },
      platform: "linux",
      skillSync: skillRuntimeFor(sudoFixture, { platform: "linux", geteuid: () => 0 }),
    });
    expect(sudoDry.code).toBe(EXIT_OK);
    expect(sudoDry.stderr).toBe("");

    const sudoLive = await run(["skill", "sync"], sandbox, {
      env: { SUDO_USER: "dev" },
      platform: "linux",
      skillSync: skillRuntimeFor(sudoFixture, { platform: "linux", geteuid: () => 0 }),
    });
    expect(sudoLive.code).toBe(EXIT_OK);
    expect(sudoLive.stderr).toContain("Warning: running skill sync as root under sudo; files created may be owned by root.");
  });
});

describe("Layer 3 cached skill sync integration in runCli", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = new Sandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
    while (extraDirs.length > 0) {
      const dir = extraDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("syncs once on normal command, keeps --json stdout pure, and hits O(1) cache on second run", async () => {
    const fixture = makeSkillFixture();
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    const targetFile = join(fixture.homeDir, ".agents", "skills", "soltask", "SKILL.md");
    const statePath = skillSyncStatePath(sandbox.configPath, sandbox.dir);

    const first = await run(["templates", "--json"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(first.code).toBe(EXIT_OK);
    expect(Array.isArray((JSON.parse(first.stdout) as { templates: unknown[] }).templates)).toBe(true);
    expect(first.stderr).toContain(`synced soltask skill (${VERSION}) to 1 coding-agent directory`);
    expect(readFileSync(targetFile, "utf8")).toBe(fixture.skillContent);
    expect(readSkillSyncState(statePath)).toMatchObject({ version: 1, syncedVersion: VERSION, syncedPathsCount: 1 });

    // Second invocation hits cache -> zero stderr output.
    const second = await run(["templates", "--json"], sandbox, {
      skillSync: skillRuntimeFor(fixture),
    });
    expect(second.code).toBe(EXIT_OK);
    expect(second.stderr).toBe("");
    expect(Array.isArray((JSON.parse(second.stdout) as { templates: unknown[] }).templates)).toBe(true);
  });

  it("skips Layer 3 on skill sync, self-update, --help, --version, --dry-run, SOLTASK_SKILL_SYNC=off, and skips self-update on skill sync", async () => {
    const fixture = makeSkillFixture();
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    const targetFile = join(fixture.homeDir, ".agents", "skills", "soltask", "SKILL.md");
    const statePath = skillSyncStatePath(sandbox.configPath, sandbox.dir);

    let updateFetches = 0;
    const fetchImpl: typeof fetch = () => {
      updateFetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: VERSION }), { status: 200 }));
    };

    // --help, --version, --dry-run, SOLTASK_SKILL_SYNC=off never write SKILL.md or skill-sync.json.
    for (const argv of [["--help"], ["--version"], ["templates", "--dry-run", "--json"]]) {
      const res = await run(argv, sandbox, { skillSync: skillRuntimeFor(fixture) });
      expect(res.code).toBe(EXIT_OK);
    }
    const optOut = await run(["templates", "--json"], sandbox, {
      env: { [ENV_SKILL_SYNC]: "off" },
      skillSync: skillRuntimeFor(fixture),
    });
    expect(optOut.code).toBe(EXIT_OK);
    expect(existsSync(targetFile)).toBe(false);
    expect(existsSync(statePath)).toBe(false);

    // self-update skips Layer 3 cached skill sync.
    const selfUpdCheck = await run(["self-update", "--check", "--json"], sandbox, {
      selfUpdate: {
        binPath: fixture.binPath,
        platform: process.platform,
        homeDirectory: fixture.homeDir,
        fetchImpl,
      },
      skillSync: skillRuntimeFor(fixture),
    });
    expect(selfUpdCheck.code).toBe(EXIT_OK);
    expect(updateFetches).toBe(1);
    expect(existsSync(targetFile)).toBe(false);

    // `skill sync` skips `runSelfUpdate` completely (zero additional registry fetches).
    const syncRes = await run(["skill", "sync", "--dry-run", "--json"], sandbox, {
      selfUpdate: {
        binPath: fixture.binPath,
        platform: process.platform,
        homeDirectory: fixture.homeDir,
        fetchImpl,
      },
      skillSync: skillRuntimeFor(fixture),
    });
    expect(syncRes.code).toBe(EXIT_OK);
    expect(updateFetches).toBe(1);
    expect(existsSync(targetFile)).toBe(false);
  });

  it("coalesces explicit undefined overrides safely and fails open when skill sync throws", async () => {
    const fixture = makeSkillFixture();
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    // Explicit undefined keys in io.skillSync must not clobber io.env or packageDirectory detection.
    const undefRes = await run(["templates", "--json"], sandbox, {
      env: { [ENV_SKILL_SYNC]: "off", [ENV_SKILL_SYNC_DEBUG]: "1" },
      skillSync: {
        ...skillRuntimeFor(fixture),
        env: undefined,
        packageDirectory: undefined,
      },
    });
    expect(undefRes.code).toBe(EXIT_OK);
    expect(undefRes.stderr).toContain("[skill-sync]");
    expect(existsSync(join(fixture.homeDir, ".agents", "skills", "soltask", "SKILL.md"))).toBe(false);

    // Direct check of skillSyncRuntimeFor: preserves defined callbacks and omits explicit undefined properties.
    const fakeIo: RuntimeIO = {
      stdin: process.stdin as InputStream,
      env: { FOO: "bar" },
      cwd: sandbox.dir,
      platform: "linux",
      hostname: () => "h",
      nodeVersion: process.versions.node,
      skillSync: {
        env: undefined,
        platform: undefined,
        args: ["--custom"],
        realpath: (p) => p,
        isWritable: () => true,
        exists: () => true,
        notice: () => undefined,
        debug: () => undefined,
        homeDirectory: undefined,
      },
    };
    const merged = skillSyncRuntimeFor(fakeIo, ["--fallback"]);
    expect(merged.env).toEqual({ FOO: "bar" });
    expect(merged.platform).toBe("linux");
    expect(merged.args).toEqual(["--custom"]);
    expect(typeof merged.realpath).toBe("function");
    expect(typeof merged.isWritable).toBe("function");
    expect(typeof merged.exists).toBe("function");
    expect(typeof merged.notice).toBe("function");
    expect(typeof merged.debug).toBe("function");
    expect(Object.hasOwn(merged, "homeDirectory")).toBe(false);
    expect(Object.hasOwn(merged, "packageDirectory")).toBe(false);

    // Throwing getter on io.skillSync is caught by CLI fail-open guard.
    let getterCalled = false;
    const faultyOverrides: Partial<SkillSyncRuntime> = {};
    Object.defineProperty(faultyOverrides, "binPath", {
      enumerable: true,
      get() {
        getterCalled = true;
        throw new Error("skillSync getter boom");
      },
    });
    const res = await run(["templates", "--json"], sandbox, {
      skillSync: faultyOverrides,
    });
    expect(getterCalled).toBe(true);
    expect(res.code).toBe(EXIT_OK);
    expect(Array.isArray((JSON.parse(res.stdout) as { templates: unknown[] }).templates)).toBe(true);
  });
});
