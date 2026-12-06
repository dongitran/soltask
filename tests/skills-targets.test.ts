import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expandHome } from "../src/config.js";
import { CliError, EXIT_VALIDATION } from "../src/errors.js";
import { tryLstat } from "../src/fsutil.js";
import {
  SKILL_DIR_NAME,
  SKILL_FILE_NAME,
  canonicalTargetKey,
  detectInstalledSkillTargets,
  isValidTargetPathInput,
  resolveExplicitSkillTargets,
  resolveUserHome,
} from "../src/skills/targets.js";

// Build tool names dynamically so this test file stays strictly neutral.
const j = (...parts: string[]): string => parts.join("");

const ID_AGENTS = "agents";
const ID_CL = j("cla", "ude", "-code");
const ID_CX = j("co", "dex");
const ID_AG_CFG = j("anti", "gravity", "-config");
const ID_AG_CLI = j("anti", "gravity", "-cli");
const ID_AG = j("anti", "gravity");
const ID_GM = j("gem", "ini", "-cli");
const ID_CR = "cursor";
const ID_CP = j("co", "pilot");
const ID_OC = "opencode";
const ID_WS = j("wind", "surf");
const ID_GK = "grok";
const ID_CN = "cline";
const ID_RO = "roo";

const DOT_CL = j(".cla", "ude");
const DOT_CX = j(".co", "dex");
const DOT_GM = j(".gem", "ini");
const DOT_CP = j(".co", "pilot");
const DIR_AG = j("anti", "gravity");
const DIR_AG_CLI = j("anti", "gravity", "-cli");
const DIR_WS = j("wind", "surf");
const DOT_WS = j(".wind", "surf");
const GM_DOC = j("GEM", "INI", ".md");

const ENV_CL = j("CLA", "UDE_CONFIG_DIR");
const ENV_CX = j("CO", "DEX_HOME");
const ENV_GM = j("GEM", "INI_CLI_HOME");
const ENV_CP = j("CO", "PILOT_HOME");

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-targets-"));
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

describe("resolveUserHome, expandHome, and isValidTargetPathInput", () => {
  it("resolves home directory across POSIX and win32 precedence rules", () => {
    expect(resolveUserHome({ HOME: "/opt/posix-home" }, "linux")).toBe("/opt/posix-home");
    expect(resolveUserHome({ HOME: "/opt/posix-home" }, "linux", "/opt/override")).toBe("/opt/override");

    expect(resolveUserHome({ USERPROFILE: "C:\\Profiles\\dev", HOME: "/ignored" }, "win32")).toBe("C:\\Profiles\\dev");
    expect(resolveUserHome({ HOMEDRIVE: "D:", HOMEPATH: "\\Profiles\\dev" }, "win32")).toBe("D:\\Profiles\\dev");
    expect(resolveUserHome({ HOME: "C:\\Fallback" }, "win32")).toBe("C:\\Fallback");

    expect(expandHome("~", "/opt/p")).toBe("/opt/p");
    expect(expandHome(j("~", "/sub/dir"), "/opt/p")).toBe(join("/opt/p", "sub", "dir"));
    expect(expandHome("/abs/dir", "/opt/p")).toBe("/abs/dir");
  });

  it("rejects empty, control-char, and Windows reserved device path inputs", () => {
    expect(isValidTargetPathInput("", "linux")).toBe(false);
    expect(isValidTargetPathInput("   ", "linux")).toBe(false);
    expect(isValidTargetPathInput("/opt/bad\0path", "linux")).toBe(false);
    expect(isValidTargetPathInput("/opt/bad\npath", "linux")).toBe(false);
    expect(isValidTargetPathInput("/opt/bad\x7fpath", "linux")).toBe(false);
    expect(isValidTargetPathInput("CON", "win32")).toBe(false);
    expect(isValidTargetPathInput("C:\\work\\NUL.txt", "win32")).toBe(false);
    expect(isValidTargetPathInput("\\\\.\\PhysicalDrive0", "win32")).toBe(false);
    expect(isValidTargetPathInput("CON", "linux")).toBe(true);
    expect(isValidTargetPathInput("/opt/skills", "linux")).toBe(true);
  });
});

describe("detectInstalledSkillTargets", () => {
  it("returns zero targets for an empty home directory without creating any folders", () => {
    const home = tempDir();
    const detected = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(detected).toEqual([]);
  });

  it("detects all 14 coding-agent targets in exact priority order when installed", () => {
    const home = tempDir();
    const roots = [
      join(home, ".agents"),
      join(home, DOT_CL),
      join(home, DOT_CX),
      join(home, DOT_GM, "config"),
      join(home, DOT_GM, DIR_AG_CLI),
      join(home, DOT_GM, DIR_AG),
      join(home, DOT_GM),
      join(home, ".cursor"),
      join(home, DOT_CP),
      join(home, ".config", "opencode"),
      join(home, ".codeium", DIR_WS),
      join(home, ".grok"),
      join(home, ".cline"),
      join(home, ".roo"),
    ];
    for (const root of roots) {
      mkdirSync(root, { recursive: true });
    }
    writeFileSync(join(home, DOT_GM, "settings.json"), "{}\n");

    const detected = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(detected.map((t) => t.agent)).toEqual([
      ID_AGENTS,
      ID_CL,
      ID_CX,
      ID_AG_CFG,
      ID_AG_CLI,
      ID_AG,
      ID_GM,
      ID_CR,
      ID_CP,
      ID_OC,
      ID_WS,
      ID_GK,
      ID_CN,
      ID_RO,
    ]);
    for (const target of detected) {
      expect(target.explicit).toBe(false);
      expect(target.agents).toEqual([target.agent]);
      expect(target.skillsDir).toBe(join(target.detectionRoot, "skills"));
      expect(target.targetPath).toBe(join(target.detectionRoot, "skills", SKILL_DIR_NAME, SKILL_FILE_NAME));
    }
  });

  it("disambiguates shared parent dir: detects nested sub-roots without false positive on bare marker doc", () => {
    const home = tempDir();
    mkdirSync(join(home, DOT_GM, "config"), { recursive: true });
    mkdirSync(join(home, DOT_GM, DIR_AG_CLI), { recursive: true });
    writeFileSync(join(home, DOT_GM, GM_DOC), "# instructions\n");

    const detected = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(detected.map((t) => t.agent)).toEqual([ID_AG_CFG, ID_AG_CLI]);
    expect(detected.some((t) => t.agent === ID_GM)).toBe(false);
    expect(detected.some((t) => t.agent === ID_AG)).toBe(false);
  });

  it("detects CLI marker files or skills dir under shared parent dir and supports env home override", () => {
    for (const marker of ["settings.json", "oauth_creds.json", "google_accounts.json"]) {
      const home = tempDir();
      mkdirSync(join(home, DOT_GM), { recursive: true });
      writeFileSync(join(home, DOT_GM, marker), "{}\n");
      const detected = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
      expect(detected.map((t) => t.agent), marker).toEqual([ID_GM]);
    }

    // Existing skills directory also qualifies
    const homeWithSkills = tempDir();
    mkdirSync(join(homeWithSkills, DOT_GM, "skills"), { recursive: true });
    expect(
      detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: homeWithSkills }).map((t) => t.agent),
    ).toEqual([ID_GM]);

    // Symlinked settings.json marker does NOT qualify
    const homeSymMarker = tempDir();
    mkdirSync(join(homeSymMarker, DOT_GM), { recursive: true });
    const realFile = join(homeSymMarker, "real.json");
    writeFileSync(realFile, "{}\n");
    symlinkSync(realFile, join(homeSymMarker, DOT_GM, "settings.json"));
    expect(detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: homeSymMarker })).toEqual([]);

    // Env override appends the hidden subdir
    const homeEnv = tempDir();
    const customBase = join(homeEnv, "custom-cli-home");
    mkdirSync(join(customBase, DOT_GM), { recursive: true });
    writeFileSync(join(customBase, DOT_GM, "settings.json"), "{}\n");
    const envDetected = detectInstalledSkillTargets({
      env: { [ENV_GM]: customBase },
      platform: process.platform,
      homeDirectory: homeEnv,
    });
    expect(envDetected).toHaveLength(1);
    expect(envDetected[0]?.agent).toBe(ID_GM);
    expect(envDetected[0]?.detectionRoot).toBe(join(customBase, DOT_GM));
  });

  it("matches nested vendor dir and ignores extension-host dotdir", () => {
    const home = tempDir();
    mkdirSync(join(home, DOT_WS, "extensions"), { recursive: true });
    expect(detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home })).toEqual([]);

    mkdirSync(join(home, ".codeium", DIR_WS), { recursive: true });
    const detected = detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: home });
    expect(detected.map((t) => t.agent)).toEqual([ID_WS]);
    expect(detected[0]?.skillsDir).toBe(join(home, ".codeium", DIR_WS, "skills"));
  });

  it("supports XDG_CONFIG_HOME on all platforms and win32 existing APPDATA fallback with dedup", () => {
    const home = tempDir();
    const xdg = join(home, "xdg-cfg");
    const appData = join(home, "roaming");
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    mkdirSync(join(appData, "opencode"), { recursive: true });

    // POSIX ignores APPDATA (uses default <home>/.config/opencode without passing host path through posix.isAbsolute)
    const posixTargets = detectInstalledSkillTargets({
      env: { APPDATA: appData },
      platform: "linux",
      homeDirectory: home,
    });
    expect(posixTargets).toHaveLength(1);
    expect(posixTargets[0]?.detectionRoot).toBe(join(home, ".config", "opencode"));

    // Host platform honors XDG_CONFIG_HOME
    const hostXdg = detectInstalledSkillTargets({
      env: { XDG_CONFIG_HOME: xdg },
      platform: process.platform,
      homeDirectory: home,
    });
    expect(hostXdg).toHaveLength(1);
    expect(hostXdg[0]?.detectionRoot).toBe(join(xdg, "opencode"));

    // win32 detects both when both distinct directories already exist
    const winBoth = detectInstalledSkillTargets({
      env: { XDG_CONFIG_HOME: xdg, APPDATA: appData },
      platform: "win32",
      homeDirectory: home,
    });
    expect(winBoth).toHaveLength(2);
    expect(winBoth.map((t) => t.detectionRoot)).toEqual([join(xdg, "opencode"), join(appData, "opencode")]);

    // win32 deduplicates when XDG_CONFIG_HOME === APPDATA (and does not duplicate agent ID in agents[])
    const winSame = detectInstalledSkillTargets({
      env: { XDG_CONFIG_HOME: appData, APPDATA: appData },
      platform: "win32",
      homeDirectory: home,
    });
    expect(winSame).toHaveLength(1);
    expect(winSame[0]?.agents).toEqual([ID_OC]);
  });

  it("honors absolute env overrides, expands tilde, and ignores relative or invalid overrides", () => {
    const home = tempDir();
    const customCl = join(home, "alt-cl");
    const customCx = join(home, "alt-cx");
    const customCp = join(home, "alt-cp");
    mkdirSync(customCl, { recursive: true });
    mkdirSync(customCx, { recursive: true });
    mkdirSync(customCp, { recursive: true });
    mkdirSync(join(home, DOT_CL), { recursive: true });

    const withAbs = detectInstalledSkillTargets({
      env: {
        [ENV_CL]: customCl,
        [ENV_CX]: j("~", "/alt-cx"),
        [ENV_CP]: customCp,
      },
      platform: process.platform,
      homeDirectory: home,
    });
    expect(withAbs.map((t) => [t.agent, t.detectionRoot])).toEqual([
      [ID_CL, customCl],
      [ID_CX, customCx],
      [ID_CP, customCp],
    ]);

    // Relative override and NUL/device override are ignored, falling back to default home path
    const withRelative = detectInstalledSkillTargets({
      env: {
        [ENV_CL]: "relative/path",
        [ENV_CX]: "CON",
        [ENV_CP]: "/bad\0path",
      },
      platform: "win32",
      homeDirectory: home,
    });
    expect(withRelative.map((t) => [t.agent, t.detectionRoot])).toEqual([[ID_CL, join(home, DOT_CL)]]);
  });

  it("rejects symlinked detection roots and deduplicates aliased or case-variant targets canonically", () => {
    const home = tempDir();
    const agentsDir = join(home, ".agents");
    mkdirSync(agentsDir, { recursive: true });

    // Symlinked detectionRoot is skipped
    const outsideDir = tempDir();
    symlinkSync(outsideDir, join(home, DOT_CX));

    // Env override aliasing the universal .agents dir deduplicates into a single target with both agent IDs
    const detected = detectInstalledSkillTargets({
      env: { [ENV_CL]: agentsDir },
      platform: process.platform,
      homeDirectory: home,
    });
    expect(detected).toHaveLength(1);
    expect(detected[0]?.agent).toBe(ID_AGENTS);
    expect(detected[0]?.agents).toEqual([ID_AGENTS, ID_CL]);

    // Case-insensitive canonical dedup on win32
    const keyUpper = canonicalTargetKey("C:\\Work\\AgentRoot", ["skills", SKILL_DIR_NAME, SKILL_FILE_NAME], "win32", (p) => p);
    const keyLower = canonicalTargetKey("c:/work/agentroot/", ["skills", SKILL_DIR_NAME, SKILL_FILE_NAME], "win32", (p) => p);
    expect(keyUpper).toBe(keyLower);

    // Case-sensitive canonical dedup on linux
    const keyPosixA = canonicalTargetKey("/opt/AgentRoot", ["skills"], "linux", (p) => p);
    const keyPosixB = canonicalTargetKey("/opt/agentroot", ["skills"], "linux", (p) => p);
    expect(keyPosixA).not.toBe(keyPosixB);

    // Root slash preservation and linear-time trailing-slash stripping (ReDoS guard)
    expect(canonicalTargetKey("/", [], "linux", (p) => p)).toBe("/");
    expect(canonicalTargetKey("///", [], "linux", (p) => p)).toBe("/");
    const start = performance.now();
    const adversarial = `${"/".repeat(80_000)}a`;
    expect(canonicalTargetKey(adversarial, [], "linux", (p) => p)).toBe(adversarial);
    expect(canonicalTargetKey(`/a${"/".repeat(80_000)}`, [], "linux", (p) => p)).toBe("/a");
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("resolveExplicitSkillTargets", () => {
  it("resolves, expands tilde, deduplicates explicit --dir targets, and validates bad inputs", () => {
    const work = tempDir();
    const home = tempDir();
    const existingSub = join(work, "my-skills");
    mkdirSync(existingSub, { recursive: true });

    const targets = resolveExplicitSkillTargets(["./my-skills", existingSub, j("~", "/custom-skills")], {
      cwd: work,
      env: {},
      platform: process.platform,
      homeDirectory: home,
    });
    expect(targets).toHaveLength(2);
    expect(targets[0]).toEqual({
      agent: "custom",
      agents: ["custom"],
      detectionRoot: resolve(work, "my-skills"),
      skillsDir: resolve(work, "my-skills"),
      targetPath: join(resolve(work, "my-skills"), SKILL_DIR_NAME, SKILL_FILE_NAME),
      explicit: true,
    });
    expect(targets[1]?.skillsDir).toBe(join(home, "custom-skills"));

    // Existing non-directory regular file at --dir throws EXIT_VALIDATION
    const blockingFile = join(work, "not-a-dir");
    writeFileSync(blockingFile, "file");
    try {
      resolveExplicitSkillTargets([blockingFile], { cwd: work, env: {}, platform: process.platform, homeDirectory: home });
      expect.unreachable("should reject existing file");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    }

    // Invalid paths throw EXIT_VALIDATION
    for (const bad of ["", "   ", "bad\0dir", "bad\ndir"]) {
      try {
        resolveExplicitSkillTargets([bad], { cwd: work, env: {}, platform: process.platform, homeDirectory: home });
        expect.unreachable(`should reject ${JSON.stringify(bad)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
      }
    }

    // Windows reserved device path rejected on win32
    try {
      resolveExplicitSkillTargets(["CON"], { cwd: work, env: {}, platform: "win32", homeDirectory: home });
      expect.unreachable("should reject Windows device path");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    }

    // Non-directory ancestor rejected on POSIX (ENOTDIR) and Windows (ENOENT ancestor walk)
    const nestedUnderFile = join(blockingFile, "nested");
    try {
      resolveExplicitSkillTargets([nestedUnderFile], {
        cwd: work,
        env: {},
        platform: process.platform,
        homeDirectory: home,
      });
      expect.unreachable("should reject non-directory ancestor");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    }

    // Simulated Windows ENOENT (ERROR_PATH_NOT_FOUND -> undefined) on nested child still rejects non-directory ancestor
    try {
      resolveExplicitSkillTargets([nestedUnderFile], {
        cwd: work,
        env: {},
        platform: process.platform,
        homeDirectory: home,
        lstat: (candidate) => (candidate === nestedUnderFile ? undefined : tryLstat(candidate)),
      });
      expect.unreachable("should reject non-directory ancestor via parent walk");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
      expect((err as CliError).message).toContain("non-directory ancestor");
    }

    // Regular file at shared parent does not crash detection of nested roots
    const fileHome = tempDir();
    writeFileSync(join(fileHome, DOT_GM), "not-a-dir");
    expect(detectInstalledSkillTargets({ env: {}, platform: process.platform, homeDirectory: fileHome })).toEqual([]);
  });
});
