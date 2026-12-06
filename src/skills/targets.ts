import { realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { expandHome } from "../config.js";
import { CliError, EXIT_VALIDATION } from "../errors.js";
import { isWindowsDevicePath, tryLstat } from "../fsutil.js";
import { errorCode, nonEmptyString, oneLine } from "../util.js";

export type AgentTargetId =
  | "agents"
  | "claude-code"
  | "codex"
  | "antigravity-config"
  | "antigravity-cli"
  | "antigravity"
  | "gemini-cli"
  | "cursor"
  | "copilot"
  | "opencode"
  | "windsurf"
  | "grok"
  | "cline"
  | "roo";

export interface SkillTarget {
  /** Primary agent identifier (or `"custom"` for explicit `--dir` targets). */
  readonly agent: AgentTargetId | "custom";
  /** All agent IDs deduplicated onto this canonical target path. */
  readonly agents: readonly (AgentTargetId | "custom")[];
  /** Existing directory whose presence authorized this target (equals `skillsDir` for explicit `--dir`). */
  readonly detectionRoot: string;
  /** Parent `skills/` directory where `soltask/SKILL.md` lives. */
  readonly skillsDir: string;
  /** Full destination file path: `<skillsDir>/soltask/SKILL.md`. */
  readonly targetPath: string;
  /** True when supplied via `--dir` (allows creating `skillsDir` if absent). */
  readonly explicit: boolean;
}

export interface DetectTargetsOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly realpath?: (path: string) => string;
}

export interface ResolveExplicitTargetsOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly realpath?: (path: string) => string;
  readonly lstat?: (path: string) => Stats | undefined;
}

export const SKILL_DIR_NAME = "soltask";
export const SKILL_FILE_NAME = "SKILL.md";

const SKILLS_SUBDIR = "skills";
// eslint-disable-next-line no-control-regex -- rejecting control characters in paths is intentional
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const GEMINI_CLI_MARKER_FILES: readonly string[] = ["settings.json", "oauth_creds.json", "google_accounts.json"];

interface MutableSkillTarget {
  readonly agent: AgentTargetId | "custom";
  readonly agents: (AgentTargetId | "custom")[];
  readonly detectionRoot: string;
  readonly skillsDir: string;
  readonly targetPath: string;
  readonly explicit: boolean;
}

interface AgentTargetSpec {
  readonly id: AgentTargetId;
  readonly resolveRoots: (env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform) => readonly string[];
  readonly verifyRoot?: (rootPath: string) => boolean;
}

const defaultRealpath = (targetPath: string): string =>
  typeof realpathSync.native === "function" ? realpathSync.native(targetPath) : realpathSync(targetPath);

/** Resolves the current user's home directory using OS-specific environment precedence. */
export function resolveUserHome(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fallbackHome?: string,
): string {
  const explicitHome = nonEmptyString(fallbackHome);
  if (explicitHome !== undefined) {
    return explicitHome;
  }
  if (platform === "win32") {
    const profile = nonEmptyString(env["USERPROFILE"]);
    if (profile !== undefined) {
      return profile;
    }
    const drive = nonEmptyString(env["HOMEDRIVE"]);
    const homePath = nonEmptyString(env["HOMEPATH"]);
    if (drive !== undefined && homePath !== undefined) {
      return `${drive}${homePath}`;
    }
    return nonEmptyString(env["HOME"]) ?? homedir();
  }
  return nonEmptyString(env["HOME"]) ?? homedir();
}

/** True when `raw` is a non-empty path without ASCII control characters or Windows reserved device names. */
export function isValidTargetPathInput(raw: string, platform: NodeJS.Platform): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || CONTROL_CHAR_RE.test(raw)) {
    return false;
  }
  return !isWindowsDevicePath(trimmed, platform);
}

function resolveEnvDir(raw: string | undefined, home: string, platform: NodeJS.Platform): string | undefined {
  if (raw === undefined || !isValidTargetPathInput(raw, platform)) {
    return undefined;
  }
  const expanded = expandHome(raw.trim(), home);
  const pathMod = platform === "win32" ? win32 : posix;
  return pathMod.isAbsolute(expanded) ? expanded : undefined;
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const st = tryLstat(dirPath);
    return st !== undefined && st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRealFile(filePath: string): boolean {
  try {
    const st = tryLstat(filePath);
    return st !== undefined && st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function hasGeminiCliMarker(geminiRoot: string): boolean {
  if (isRealDirectory(join(geminiRoot, SKILLS_SUBDIR))) {
    return true;
  }
  return GEMINI_CLI_MARKER_FILES.some((name) => isRealFile(join(geminiRoot, name)));
}

function resolveCanonicalBase(
  rootPath: string,
  platform: NodeJS.Platform,
  realpathFn: (path: string) => string,
): string {
  try {
    return realpathFn(rootPath);
  } catch {
    // Walk up to the deepest existing ancestor when rootPath does not exist yet.
  }
  const pathMod = platform === "win32" ? win32 : posix;
  const resolved = pathMod.resolve(rootPath);
  const tail: string[] = [];
  let cur = resolved;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = realpathFn(cur);
      return tail.length > 0 ? pathMod.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = pathMod.dirname(cur);
      if (parent === cur) {
        break;
      }
      tail.push(pathMod.basename(cur));
      cur = parent;
    }
  }
  return resolved;
}

/** Computes a normalized deduplication key from `rootPath` and trailing segments (lowercased on `win32`). */
export function canonicalTargetKey(
  rootPath: string,
  suffixSegments: readonly string[],
  platform: NodeJS.Platform,
  realpathFn: (path: string) => string = defaultRealpath,
): string {
  const pathMod = platform === "win32" ? win32 : posix;
  const base = resolveCanonicalBase(rootPath, platform, realpathFn);
  const joined = suffixSegments.length > 0 ? pathMod.join(base, ...suffixSegments) : base;
  const slashed = joined.replaceAll("\\", "/");
  let end = slashed.length;
  while (end > 1 && slashed[end - 1] === "/") {
    end -= 1;
  }
  const trimmed = slashed.slice(0, end);
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

const AGENT_TARGET_SPECS: readonly AgentTargetSpec[] = [
  {
    id: "agents",
    resolveRoots: (_env, home) => [join(home, ".agents")],
  },
  {
    id: "claude-code",
    resolveRoots: (env, home, platform) => [resolveEnvDir(env["CLAUDE_CONFIG_DIR"], home, platform) ?? join(home, ".claude")],
  },
  {
    id: "codex",
    resolveRoots: (env, home, platform) => [resolveEnvDir(env["CODEX_HOME"], home, platform) ?? join(home, ".codex")],
  },
  {
    id: "antigravity-config",
    resolveRoots: (_env, home) => [join(home, ".gemini", "config")],
  },
  {
    id: "antigravity-cli",
    resolveRoots: (_env, home) => [join(home, ".gemini", "antigravity-cli")],
  },
  {
    id: "antigravity",
    resolveRoots: (_env, home) => [join(home, ".gemini", "antigravity")],
  },
  {
    id: "gemini-cli",
    resolveRoots: (env, home, platform) => [join(resolveEnvDir(env["GEMINI_CLI_HOME"], home, platform) ?? home, ".gemini")],
    verifyRoot: hasGeminiCliMarker,
  },
  {
    id: "cursor",
    resolveRoots: (_env, home) => [join(home, ".cursor")],
  },
  {
    id: "copilot",
    resolveRoots: (env, home, platform) => [resolveEnvDir(env["COPILOT_HOME"], home, platform) ?? join(home, ".copilot")],
  },
  {
    id: "opencode",
    resolveRoots: (env, home, platform) => {
      const primary = join(resolveEnvDir(env["XDG_CONFIG_HOME"], home, platform) ?? join(home, ".config"), "opencode");
      if (platform !== "win32") {
        return [primary];
      }
      const appData = resolveEnvDir(env["APPDATA"], home, platform);
      return appData === undefined ? [primary] : [primary, join(appData, "opencode")];
    },
  },
  {
    id: "windsurf",
    resolveRoots: (_env, home) => [join(home, ".codeium", "windsurf")],
  },
  {
    id: "grok",
    resolveRoots: (_env, home) => [join(home, ".grok")],
  },
  {
    id: "cline",
    resolveRoots: (_env, home) => [join(home, ".cline")],
  },
  {
    id: "roo",
    resolveRoots: (_env, home) => [join(home, ".roo")],
  },
];

/** Detects all already-installed global coding-agent skill targets in priority order, deduplicated canonically. */
export function detectInstalledSkillTargets(options: DetectTargetsOptions): readonly SkillTarget[] {
  const home = resolveUserHome(options.env, options.platform, options.homeDirectory);
  const realpathFn = options.realpath ?? defaultRealpath;
  const byKey = new Map<string, MutableSkillTarget>();
  const ordered: MutableSkillTarget[] = [];

  for (const spec of AGENT_TARGET_SPECS) {
    for (const detectionRoot of spec.resolveRoots(options.env, home, options.platform)) {
      if (!isRealDirectory(detectionRoot)) {
        continue;
      }
      if (spec.verifyRoot !== undefined && !spec.verifyRoot(detectionRoot)) {
        continue;
      }
      const key = canonicalTargetKey(
        detectionRoot,
        [SKILLS_SUBDIR, SKILL_DIR_NAME, SKILL_FILE_NAME],
        options.platform,
        realpathFn,
      );
      const existing = byKey.get(key);
      if (existing !== undefined) {
        if (!existing.agents.includes(spec.id)) {
          existing.agents.push(spec.id);
        }
        continue;
      }
      const skillsDir = join(detectionRoot, SKILLS_SUBDIR);
      const entry: MutableSkillTarget = {
        agent: spec.id,
        agents: [spec.id],
        detectionRoot,
        skillsDir,
        targetPath: join(skillsDir, SKILL_DIR_NAME, SKILL_FILE_NAME),
        explicit: false,
      };
      byKey.set(key, entry);
      ordered.push(entry);
    }
  }

  return ordered;
}

/** Validates, expands, resolves, and deduplicates explicit `--dir` skill directories. */
export function resolveExplicitSkillTargets(
  rawDirs: readonly string[],
  options: ResolveExplicitTargetsOptions,
): readonly SkillTarget[] {
  const home = resolveUserHome(options.env, options.platform, options.homeDirectory);
  const realpathFn = options.realpath ?? defaultRealpath;
  const lstatFn = options.lstat ?? tryLstat;
  const seen = new Set<string>();
  const targets: SkillTarget[] = [];

  for (const raw of rawDirs) {
    if (!isValidTargetPathInput(raw, options.platform)) {
      throw new CliError(`Invalid --dir path: ${JSON.stringify(oneLine(raw))}`, { exitCode: EXIT_VALIDATION });
    }
    const expanded = expandHome(raw.trim(), home);
    const useWinPath = options.platform === "win32" && win32.isAbsolute(expanded) && !isAbsolute(expanded);
    const skillsDir = useWinPath ? win32.resolve(expanded) : resolve(options.cwd, expanded);

    try {
      const st = lstatFn(skillsDir);
      if (st !== undefined) {
        if (!st.isDirectory() && !st.isSymbolicLink()) {
          throw new CliError(`--dir path exists and is not a directory: ${skillsDir}`, { exitCode: EXIT_VALIDATION });
        }
      } else {
        const parentOf = (p: string): string => (useWinPath ? win32.dirname(p) : dirname(p));
        let cur = parentOf(skillsDir);
        for (let depth = 0; depth < 64; depth += 1) {
          const ancSt = lstatFn(cur);
          if (ancSt !== undefined) {
            if (!ancSt.isDirectory() && !ancSt.isSymbolicLink()) {
              throw new CliError(`--dir path has a non-directory ancestor: ${skillsDir}`, { exitCode: EXIT_VALIDATION });
            }
            break;
          }
          const parent = parentOf(cur);
          if (parent === cur) {
            break;
          }
          cur = parent;
        }
      }
    } catch (err) {
      if (err instanceof CliError) {
        throw err;
      }
      if (errorCode(err) === "ENOTDIR") {
        throw new CliError(`--dir path has a non-directory ancestor: ${skillsDir}`, { exitCode: EXIT_VALIDATION });
      }
      throw err;
    }

    const key = canonicalTargetKey(skillsDir, [SKILL_DIR_NAME, SKILL_FILE_NAME], options.platform, realpathFn);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const targetPath = useWinPath
      ? win32.join(skillsDir, SKILL_DIR_NAME, SKILL_FILE_NAME)
      : join(skillsDir, SKILL_DIR_NAME, SKILL_FILE_NAME);
    targets.push({
      agent: "custom",
      agents: ["custom"],
      detectionRoot: skillsDir,
      skillsDir,
      targetPath,
      explicit: true,
    });
  }

  return targets;
}
