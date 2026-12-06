import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigPath } from "../config.js";
import { CliError, EXIT_RUNTIME } from "../errors.js";
import {
  O_NOFOLLOW_SAFE,
  O_NONBLOCK_SAFE,
  readBoundedBytes,
  tryLstat,
  writeFileAtomic,
} from "../fsutil.js";
import { errOut } from "../output.js";
import { detectInstallLocation, isUpgradableKind } from "../self-update/install.js";
import { ENV_UPDATE_DEBUG, isTruthyFlag, type InstallLocation } from "../self-update/policy.js";
import { errorMessage, oneLine } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import {
  ENV_SKILL_SYNC,
  ENV_SKILL_SYNC_DEBUG,
  isSudoRoot,
  parseSkillSyncPolicy,
  resolveSkillSyncPolicy,
} from "./policy.js";
import {
  isInFailureBackoff,
  isSkillSyncStateFresh,
  readSkillSyncState,
  skillSyncStatePath,
  writeSkillSyncState,
  type SkillSyncState,
} from "./state.js";
import {
  SKILL_DIR_NAME,
  SKILL_FILE_NAME,
  detectInstalledSkillTargets,
  resolveExplicitSkillTargets,
  resolveUserHome,
  type AgentTargetId,
  type SkillTarget,
} from "./targets.js";

export const MAX_BUNDLED_SKILL_BYTES = 64 * 1024;

export interface BundledSkill {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

export type TargetSyncStatus = "created" | "updated" | "unchanged" | "skipped-symlink" | "error";

export interface TargetSyncResult {
  readonly agent: AgentTargetId | "custom";
  readonly agents: readonly (AgentTargetId | "custom")[];
  readonly detectionRoot: string;
  readonly skillsDir: string;
  readonly targetPath: string;
  readonly status: TargetSyncStatus;
  readonly detail?: string;
}

export interface SkillSyncSummary {
  readonly detected: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly skippedSymlink: number;
  readonly errors: number;
}

export interface SkillSyncReport {
  readonly mode: "auto" | "explicit";
  readonly dryRun: boolean;
  readonly version: string;
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly sourceBytes: number;
  readonly summary: SkillSyncSummary;
  readonly targets: readonly TargetSyncResult[];
  readonly statePath?: string;
}

export interface SkillSyncRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly binPath: string;
  readonly args: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly packageDirectory?: string;
  readonly currentVersion?: string;
  readonly now: () => Date;
  readonly geteuid?: () => number;
  readonly realpath?: (path: string) => string;
  readonly isWritable?: (path: string) => boolean;
  readonly exists?: (path: string) => boolean;
  readonly notice?: (line: string) => void;
  readonly debug?: (line: string) => void;
}

export type CachedSkillSyncOutcome =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "synced"; readonly report: SkillSyncReport };

interface ResolvedSyncRuntime extends SkillSyncRuntime {
  readonly packageDirectory: string;
  readonly currentVersion: string;
  readonly emitNotice: (line: string) => void;
  readonly emitDebug: (line: string) => void;
}

const UPGRADE_SKIP_ENV: ReadonlyArray<readonly [string, string]> = [
  ["CI", "running in CI"],
  ["VITEST", "running under Vitest"],
  ["JEST_WORKER_ID", "running under Jest"],
  ["NODE_TEST_CONTEXT", "running under Node test runner"],
];

/** Resolves the package root containing `skills/soltask/SKILL.md` relative to this module. */
export function defaultPackageDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function buildRuntime(
  overrides: Partial<SkillSyncRuntime> = {},
  options: { readonly includeUpdateDebug?: boolean; readonly silentNotice?: boolean } = {},
): ResolvedSyncRuntime {
  const env = overrides.env ?? process.env;
  const debugEnabled =
    isTruthyFlag(env[ENV_SKILL_SYNC_DEBUG]) ||
    (options.includeUpdateDebug === true && isTruthyFlag(env[ENV_UPDATE_DEBUG]));
  const rawNotice = overrides.notice ?? ((line: string) => errOut(`${PROGRAM}: ${line}`));
  const rawDebug = overrides.debug ?? ((line: string) => errOut(`${PROGRAM}: [skill-sync] ${line}`));
  return {
    env,
    binPath: overrides.binPath ?? process.argv[1] ?? "",
    args: overrides.args ?? process.argv.slice(2),
    platform: overrides.platform ?? process.platform,
    homeDirectory: overrides.homeDirectory,
    packageDirectory: overrides.packageDirectory ?? defaultPackageDirectory(),
    currentVersion: overrides.currentVersion ?? VERSION,
    now: overrides.now ?? (() => new Date()),
    geteuid: overrides.geteuid,
    realpath: overrides.realpath,
    isWritable: overrides.isWritable,
    exists: overrides.exists,
    notice: overrides.notice,
    debug: overrides.debug,
    emitNotice: options.silentNotice === true ? () => undefined : (line: string) => rawNotice(oneLine(line)),
    emitDebug: debugEnabled ? (line: string) => rawDebug(oneLine(line)) : () => undefined,
  };
}

/** Reads and validates the bundled `skills/soltask/SKILL.md` (refusing symlinks, >64 KiB, empty, or invalid UTF-8). */
export function readBundledSkill(packageDirectory: string): BundledSkill {
  const skillsRoot = join(packageDirectory, "skills");
  const skillDir = join(skillsRoot, SKILL_DIR_NAME);
  const skillPath = join(skillDir, SKILL_FILE_NAME);

  for (const segment of [skillsRoot, skillDir, skillPath]) {
    let st: ReturnType<typeof tryLstat>;
    try {
      st = tryLstat(segment);
    } catch (err) {
      throw new CliError(`Could not inspect bundled skill path ${segment}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
    }
    if (st?.isSymbolicLink() === true) {
      throw new CliError(`Refusing symlinked bundled skill path: ${segment}`, { exitCode: EXIT_RUNTIME });
    }
    if (segment === skillPath) {
      if (st === undefined) {
        throw new CliError(`Bundled skill file not found: ${skillPath}`, { exitCode: EXIT_RUNTIME });
      }
      if (!st.isFile()) {
        throw new CliError(`Bundled skill path is not a regular file: ${skillPath}`, { exitCode: EXIT_RUNTIME });
      }
    }
  }

  let bytes: Buffer;
  try {
    const fd = openSync(skillPath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        throw new CliError(`Bundled skill path is not a regular file: ${skillPath}`, { exitCode: EXIT_RUNTIME });
      }
      if (fdStat.size > MAX_BUNDLED_SKILL_BYTES) {
        throw new CliError(`Bundled skill file exceeds the ${MAX_BUNDLED_SKILL_BYTES}-byte limit: ${skillPath}`, {
          exitCode: EXIT_RUNTIME,
        });
      }
      const buffer = Buffer.allocUnsafe(MAX_BUNDLED_SKILL_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      if (offset > MAX_BUNDLED_SKILL_BYTES) {
        throw new CliError(`Bundled skill file exceeds the ${MAX_BUNDLED_SKILL_BYTES}-byte limit: ${skillPath}`, {
          exitCode: EXIT_RUNTIME,
        });
      }
      bytes = Buffer.from(buffer.subarray(0, offset));
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read bundled skill file ${skillPath}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliError(`Bundled skill file is not valid UTF-8: ${skillPath}`, { exitCode: EXIT_RUNTIME });
  }
  if (decoded.trim() === "") {
    throw new CliError(`Bundled skill file is empty: ${skillPath}`, { exitCode: EXIT_RUNTIME });
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { path: skillPath, bytes, sha256 };
}

function makeTargetResult(target: SkillTarget, status: TargetSyncStatus, detail?: string): TargetSyncResult {
  return {
    agent: target.agent,
    agents: target.agents,
    detectionRoot: target.detectionRoot,
    skillsDir: target.skillsDir,
    targetPath: target.targetPath,
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function syncSingleTarget(source: BundledSkill, target: SkillTarget, dryRun: boolean): TargetSyncResult {
  try {
    if (!target.explicit) {
      const rootSt = tryLstat(target.detectionRoot);
      if (rootSt === undefined || !rootSt.isDirectory() || rootSt.isSymbolicLink()) {
        return makeTargetResult(target, "error", "detection root is missing or not a real directory");
      }
    }

    const skillsSt = tryLstat(target.skillsDir);
    if (skillsSt?.isSymbolicLink() === true) {
      return target.explicit
        ? makeTargetResult(target, "error", "refusing symlinked target directory")
        : makeTargetResult(target, "skipped-symlink", "skills directory is a symbolic link");
    }
    if (skillsSt !== undefined && !skillsSt.isDirectory()) {
      return makeTargetResult(target, "error", "skills path exists and is not a directory");
    }

    const skillSubdir = join(target.skillsDir, SKILL_DIR_NAME);
    const subSt = skillsSt === undefined ? undefined : tryLstat(skillSubdir);
    if (subSt?.isSymbolicLink() === true) {
      return makeTargetResult(target, "skipped-symlink", "skill directory is a symbolic link");
    }
    if (subSt !== undefined && !subSt.isDirectory()) {
      return makeTargetResult(target, "error", "skill path exists and is not a directory");
    }

    const fileSt = subSt === undefined ? undefined : tryLstat(target.targetPath);
    if (fileSt?.isSymbolicLink() === true) {
      return makeTargetResult(target, "skipped-symlink", "target SKILL.md is a symbolic link");
    }
    if (fileSt !== undefined && !fileSt.isFile()) {
      return makeTargetResult(target, "error", "target SKILL.md exists and is not a regular file");
    }

    if (fileSt !== undefined) {
      const existing = readBoundedBytes(target.targetPath, MAX_BUNDLED_SKILL_BYTES, true);
      if (existing?.equals(source.bytes) === true) {
        return makeTargetResult(target, "unchanged");
      }
    }

    if (dryRun) {
      return makeTargetResult(target, fileSt === undefined ? "created" : "updated", "dry-run");
    }

    if (skillsSt === undefined) {
      mkdirSync(target.skillsDir, { recursive: true, mode: 0o755 });
      if (tryLstat(target.skillsDir)?.isSymbolicLink() === true) {
        return target.explicit
          ? makeTargetResult(target, "error", "refusing symlinked target directory")
          : makeTargetResult(target, "skipped-symlink", "skills directory is a symbolic link");
      }
    }
    if (subSt === undefined) {
      mkdirSync(skillSubdir, { mode: 0o755 });
      if (tryLstat(skillSubdir)?.isSymbolicLink() === true) {
        return makeTargetResult(target, "skipped-symlink", "skill directory is a symbolic link");
      }
    }

    writeFileAtomic(target.targetPath, source.bytes, {
      fileMode: 0o644,
      dirMode: 0o755,
      refuseSymlink: true,
      label: "skill file",
    });
    return makeTargetResult(target, fileSt === undefined ? "created" : "updated");
  } catch (err) {
    return makeTargetResult(target, "error", oneLine(errorMessage(err)));
  }
}

/** Synchronizes `source` to every target in order, refusing symlinks and continuing past per-target errors. */
export function syncSkillToTargets(
  source: BundledSkill,
  targets: readonly SkillTarget[],
  options: {
    readonly dryRun: boolean;
    readonly version: string;
    readonly mode: "auto" | "explicit";
    readonly statePath?: string;
  },
): SkillSyncReport {
  const results = targets.map((target) => syncSingleTarget(source, target, options.dryRun));
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let skippedSymlink = 0;
  let errors = 0;

  for (const res of results) {
    switch (res.status) {
      case "created":
        created += 1;
        break;
      case "updated":
        updated += 1;
        break;
      case "unchanged":
        unchanged += 1;
        break;
      case "skipped-symlink":
        skippedSymlink += 1;
        break;
      case "error":
        errors += 1;
        break;
    }
  }

  return {
    mode: options.mode,
    dryRun: options.dryRun,
    version: options.version,
    sourcePath: source.path,
    sourceSha256: source.sha256,
    sourceBytes: source.bytes.length,
    summary: {
      detected: results.length,
      created,
      updated,
      unchanged,
      skippedSymlink,
      errors,
    },
    targets: results,
    ...(options.statePath !== undefined ? { statePath: options.statePath } : {}),
  };
}

function persistStateForReport(
  statePath: string,
  report: SkillSyncReport,
  previous: SkillSyncState | undefined,
  now: Date,
  emitDebug: (line: string) => void,
): void {
  try {
    if (report.summary.errors === 0) {
      writeSkillSyncState(statePath, {
        version: 1,
        syncedVersion: report.version,
        sourceSha256: report.sourceSha256,
        syncedAt: now.toISOString(),
        syncedPathsCount: report.summary.created + report.summary.updated + report.summary.unchanged,
      });
      return;
    }
    const firstError = report.targets.find((t) => t.status === "error")?.detail ?? "skill sync failed";
    writeSkillSyncState(statePath, {
      version: 1,
      ...(previous?.syncedVersion !== undefined ? { syncedVersion: previous.syncedVersion } : {}),
      ...(previous?.sourceSha256 !== undefined ? { sourceSha256: previous.sourceSha256 } : {}),
      ...(previous?.syncedAt !== undefined ? { syncedAt: previous.syncedAt } : {}),
      ...(previous?.syncedPathsCount !== undefined ? { syncedPathsCount: previous.syncedPathsCount } : {}),
      lastFailureAt: now.toISOString(),
      lastFailureReason: oneLine(firstError),
    });
  } catch (err) {
    emitDebug(`could not persist skill sync state: ${errorMessage(err)}`);
  }
}

function emitWrittenNotice(report: SkillSyncReport, emitNotice: (line: string) => void): void {
  const written = report.summary.created + report.summary.updated;
  if (written > 0) {
    emitNotice(
      `synced ${PROGRAM} skill (${report.version}) to ${written} coding-agent ${written === 1 ? "directory" : "directories"}`,
    );
  }
}

/** Layer 4 entrypoint for explicit `soltask skill sync [--dir PATH]... [--dry-run]`. */
export function runExplicitSkillSync(
  options: { readonly configPath: string; readonly cwd: string; readonly dirs?: readonly string[]; readonly dryRun: boolean },
  overrides: Partial<SkillSyncRuntime> = {},
): SkillSyncReport {
  const rt = buildRuntime(overrides);
  const source = readBundledSkill(rt.packageDirectory);
  if (options.dirs !== undefined && options.dirs.length > 0) {
    const targets = resolveExplicitSkillTargets(options.dirs, {
      cwd: options.cwd,
      env: rt.env,
      platform: rt.platform,
      homeDirectory: rt.homeDirectory,
      realpath: rt.realpath,
    });
    return syncSkillToTargets(source, targets, {
      dryRun: options.dryRun,
      version: rt.currentVersion,
      mode: "explicit",
    });
  }

  const statePath = skillSyncStatePath(options.configPath, options.cwd);
  const targets = detectInstalledSkillTargets({
    env: rt.env,
    platform: rt.platform,
    homeDirectory: rt.homeDirectory,
    realpath: rt.realpath,
  });
  const report = syncSkillToTargets(source, targets, {
    dryRun: options.dryRun,
    version: rt.currentVersion,
    mode: "auto",
    statePath,
  });
  if (!options.dryRun && report.summary.errors === 0) {
    persistStateForReport(statePath, report, undefined, rt.now(), rt.emitDebug);
  }
  return report;
}

/** Layer 3 entrypoint: fast cached pre-command synchronization (fail-open, zero stdout). */
export function runCachedSkillSync(
  options: { readonly configPath: string; readonly cwd?: string; readonly commandPath?: string; readonly dryRun?: boolean },
  overrides: Partial<SkillSyncRuntime> = {},
): CachedSkillSyncOutcome {
  const rt = buildRuntime(overrides);
  try {
    const location = detectInstallLocation({
      binPath: rt.binPath,
      packageName: PROGRAM,
      platform: rt.platform,
      env: rt.env,
      realpath: rt.realpath,
      isWritable: rt.isWritable,
      exists: rt.exists,
    });
    const decision = resolveSkillSyncPolicy({
      env: rt.env,
      platform: rt.platform,
      location,
      commandPath: options.commandPath,
      args: rt.args,
      dryRun: options.dryRun,
      geteuid: rt.geteuid,
    });
    if (decision.policy === "off") {
      rt.emitDebug(decision.reason);
      return { kind: "skipped", reason: decision.reason };
    }

    const pkgDir = overrides.packageDirectory ?? location.packageDirectory ?? rt.packageDirectory;
    let source: BundledSkill;
    try {
      source = readBundledSkill(pkgDir);
    } catch (err) {
      const reason = `bundled skill unavailable: ${oneLine(errorMessage(err))}`;
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }

    const statePath = skillSyncStatePath(options.configPath, options.cwd);
    const existingState = readSkillSyncState(statePath);
    if (isSkillSyncStateFresh(existingState, rt.currentVersion, source.sha256)) {
      const reason = "skill sync cache is fresh";
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }
    const now = rt.now();
    if (isInFailureBackoff(existingState, now.getTime())) {
      const reason = "skill sync in failure backoff";
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }

    const targets = detectInstalledSkillTargets({
      env: rt.env,
      platform: rt.platform,
      homeDirectory: rt.homeDirectory,
      realpath: rt.realpath,
    });
    const report = syncSkillToTargets(source, targets, {
      dryRun: false,
      version: rt.currentVersion,
      mode: "auto",
      statePath,
    });
    persistStateForReport(statePath, report, existingState, now, rt.emitDebug);
    emitWrittenNotice(report, rt.emitNotice);
    return { kind: "synced", report };
  } catch (err) {
    const reason = oneLine(errorMessage(err));
    rt.emitDebug(`cached skill sync failed: ${reason}`);
    return { kind: "skipped", reason };
  }
}

/** Layer 2 entrypoint: post-upgrade skill sync reading the newly installed package directory (fail-open, zero stdout). */
export function syncSkillAfterUpgrade(
  options: { readonly packageDirectory: string; readonly targetVersion: string; readonly configPath: string; readonly cwd?: string },
  overrides: Partial<SkillSyncRuntime> = {},
): CachedSkillSyncOutcome {
  const rt = buildRuntime(overrides, { includeUpdateDebug: true });
  try {
    if (isSudoRoot(rt.env, rt.platform, rt.geteuid)) {
      const reason = "running as root under sudo";
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }
    const explicit = parseSkillSyncPolicy(rt.env[ENV_SKILL_SYNC]);
    if (explicit === "off") {
      const reason = `${ENV_SKILL_SYNC} is off`;
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }
    if (explicit === undefined) {
      if (rt.env["NODE_ENV"]?.trim().toLowerCase() === "test") {
        const reason = "NODE_ENV is test";
        rt.emitDebug(reason);
        return { kind: "skipped", reason };
      }
      const skip = UPGRADE_SKIP_ENV.find(([key]) => isTruthyFlag(rt.env[key]));
      if (skip !== undefined) {
        rt.emitDebug(skip[1]);
        return { kind: "skipped", reason: skip[1] };
      }
    }

    let source: BundledSkill;
    try {
      source = readBundledSkill(options.packageDirectory);
    } catch (err) {
      const reason = `bundled skill unavailable: ${oneLine(errorMessage(err))}`;
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }

    const statePath = skillSyncStatePath(options.configPath, options.cwd);
    const existingState = readSkillSyncState(statePath);
    const targets = detectInstalledSkillTargets({
      env: rt.env,
      platform: rt.platform,
      homeDirectory: rt.homeDirectory,
      realpath: rt.realpath,
    });
    const report = syncSkillToTargets(source, targets, {
      dryRun: false,
      version: options.targetVersion,
      mode: "auto",
      statePath,
    });
    persistStateForReport(statePath, report, existingState, rt.now(), rt.emitDebug);
    emitWrittenNotice(report, rt.emitNotice);
    return { kind: "synced", report };
  } catch (err) {
    const reason = oneLine(errorMessage(err));
    rt.emitDebug(`post-upgrade skill sync failed: ${reason}`);
    return { kind: "skipped", reason };
  }
}

function isNpmConfigGlobalTrue(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => key.toLowerCase() === "npm_config_global" && value?.trim().toLowerCase() === "true");
}

/** True when `postinstall` is executing for a global package-manager installation (never local, git, or ephemeral). */
export function isGlobalPostinstall(
  packageDirectory: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly realpath?: (p: string) => string;
    readonly exists?: (p: string) => boolean;
  },
): boolean {
  const pathMod = options.platform === "win32" ? win32 : posix;
  const existsFn = options.exists ?? existsSync;
  const realpathFn = options.realpath ?? realpathSync;

  const location = detectInstallLocation({
    binPath: pathMod.join(packageDirectory, "dist", "index.js"),
    packageName: PROGRAM,
    env: options.env,
    platform: options.platform,
    realpath: realpathFn,
    exists: existsFn,
  });
  if (isUpgradableKind(location.kind)) {
    return true;
  }

  if (
    options.platform === "win32" &&
    isNpmConfigGlobalTrue(options.env) &&
    location.kind === "local" &&
    !existsFn(pathMod.join(packageDirectory, ".git"))
  ) {
    let resolvedPkg = packageDirectory;
    try {
      resolvedPkg = realpathFn(packageDirectory);
    } catch {
      // Keep original directory path if realpath is unavailable.
    }
    const nm = pathMod.dirname(resolvedPkg);
    if (pathMod.basename(nm).toLowerCase() === "node_modules") {
      const prefixDir = pathMod.dirname(nm);
      if (!existsFn(pathMod.join(prefixDir, "package.json"))) {
        return true;
      }
    }
  }

  return false;
}

/** Layer 1 entrypoint for `postinstall`: fail-open, zero stdout, silent stderr unless debug is enabled. */
export function runPostinstallSync(overrides: Partial<SkillSyncRuntime> = {}): CachedSkillSyncOutcome {
  const rt = buildRuntime(overrides, { silentNotice: true });
  try {
    if (
      !isGlobalPostinstall(rt.packageDirectory, {
        env: rt.env,
        platform: rt.platform,
        realpath: rt.realpath,
        exists: rt.exists,
      })
    ) {
      const reason = "not a global package install";
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }

    const globalLocation: InstallLocation = {
      kind: "npm-global",
      packageDirectory: rt.packageDirectory,
      prefix: undefined,
      writable: true,
      detail: "global postinstall",
    };
    const decision = resolveSkillSyncPolicy({
      env: rt.env,
      platform: rt.platform,
      location: globalLocation,
      geteuid: rt.geteuid,
    });
    if (decision.policy === "off") {
      rt.emitDebug(decision.reason);
      return { kind: "skipped", reason: decision.reason };
    }

    let source: BundledSkill;
    try {
      source = readBundledSkill(rt.packageDirectory);
    } catch (err) {
      const reason = `bundled skill unavailable: ${oneLine(errorMessage(err))}`;
      rt.emitDebug(reason);
      return { kind: "skipped", reason };
    }

    const home = resolveUserHome(rt.env, rt.platform, rt.homeDirectory);
    const configPath = resolveConfigPath(undefined, { env: rt.env, platform: rt.platform, home });
    const statePath = skillSyncStatePath(configPath);
    const existingState = readSkillSyncState(statePath);
    const targets = detectInstalledSkillTargets({
      env: rt.env,
      platform: rt.platform,
      homeDirectory: home,
      realpath: rt.realpath,
    });
    const report = syncSkillToTargets(source, targets, {
      dryRun: false,
      version: rt.currentVersion,
      mode: "auto",
      statePath,
    });
    persistStateForReport(statePath, report, existingState, rt.now(), rt.emitDebug);
    rt.emitDebug(
      `postinstall synced detected=${report.summary.detected} created=${report.summary.created} updated=${report.summary.updated} unchanged=${report.summary.unchanged} errors=${report.summary.errors}`,
    );
    return { kind: "synced", report };
  } catch (err) {
    const reason = oneLine(errorMessage(err));
    rt.emitDebug(`postinstall skill sync failed: ${reason}`);
    return { kind: "skipped", reason };
  }
}
