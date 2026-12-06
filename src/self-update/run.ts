import { spawn } from "node:child_process";
import { homedir, hostname as osHostname } from "node:os";
import { errOut } from "../output.js";
import { syncSkillAfterUpgrade } from "../skills/sync.js";
import { errorMessage, nonEmptyString, oneLine } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import {
  DEFAULT_INSTALL_TIMEOUT_MS,
  buildInstallCommand,
  detectInstallLocation,
  manualInstallCommand,
  reexecProcess,
  resolveInstalledPackage,
  runInstall,
  type InstallCommand,
  type ReexecImpl,
  type SpawnLike,
} from "./install.js";
import {
  ENV_AUTO_UPDATE,
  ENV_UPDATE_DEBUG,
  isCanonicalSemver,
  isNewerRelease,
  isTruthyFlag,
  parsePolicy,
  resolveCheckIntervalMs,
  resolveUpdatePolicy,
  type InstallLocation,
  type PolicyDecision,
} from "./policy.js";
import { DEFAULT_CHECK_TIMEOUT_MS, fetchLatestVersion, readUserNpmrc, resolveRegistryUrl } from "./registry.js";
import {
  acquireUpdateLock,
  clearFailure,
  readUpdateState,
  updateLockPath,
  updateStatePath,
  writeUpdateState,
  type UpdateState,
} from "./state.js";

export const FAILURE_BACKOFF_MS = 15 * 60_000;
export const NOTIFY_INTERVAL_MS = 24 * 60 * 60_000;
export const INSTALL_RETRY_BACKOFF_MS = 24 * 60 * 60_000;

export interface SelfUpdateOptions {
  readonly packageName?: string;
  readonly currentVersion?: string;
  readonly binName?: string;
  readonly configPath: string;
  readonly cwd?: string;
  readonly commandPath?: string;
  readonly skipCommands?: readonly string[];
  readonly dryRun?: boolean;
  readonly notice?: (line: string) => void;
  readonly debug?: (line: string) => void;
}

export interface SelfUpdateRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly binPath: string;
  readonly args: readonly string[];
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly hostname: () => string;
  readonly now: () => Date;
  readonly fetchImpl: typeof fetch;
  readonly spawnImpl: SpawnLike;
  readonly reexecImpl: ReexecImpl;
  readonly checkTimeoutMs: number;
  readonly installTimeoutMs: number;
  readonly realpath?: (path: string) => string;
  readonly isWritable?: (path: string) => boolean;
  readonly exists?: (path: string) => boolean;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly syncSkillsImpl?: typeof syncSkillAfterUpgrade;
}

export type SelfUpdateOutcome =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "current"; readonly latest: string }
  | { readonly kind: "notified"; readonly latest: string; readonly reason: string; readonly manualCommand: string }
  | { readonly kind: "updated"; readonly from: string; readonly to: string; readonly exitCode?: number }
  | { readonly kind: "failed"; readonly latest: string | undefined; readonly reason: string; readonly manualCommand?: string };

export interface SelfUpdateStatus {
  readonly packageName: string;
  readonly installed: string;
  readonly location: InstallLocation;
  readonly policy: PolicyDecision;
  readonly registryUrl: string;
  readonly statePath: string;
  readonly latest: string | undefined;
  readonly checkError: string | undefined;
}

export interface ManualSelfUpdateOptions extends SelfUpdateOptions {
  readonly checkOnly?: boolean;
}

export interface ManualSelfUpdateReport {
  readonly status: SelfUpdateStatus;
  readonly mode: "check" | "dry-run" | "install";
  readonly updateAvailable: boolean;
  readonly wouldInstall: boolean;
  readonly installCommand: string | undefined;
  readonly outcome: SelfUpdateOutcome;
}

interface ResolvedRuntime extends SelfUpdateRuntime {
  readonly syncSkillsImpl: typeof syncSkillAfterUpgrade;
  readonly explicitHomeDirectory: string | undefined;
  readonly packageName: string;
  readonly installed: string;
  readonly binName: string;
  readonly configPath: string;
  readonly cwd: string;
  readonly rawNotice: ((line: string) => void) | undefined;
  readonly rawDebug: ((line: string) => void) | undefined;
  readonly emitNotice: (line: string) => void;
  readonly emitDebug: (line: string) => void;
}

function buildRuntime(options: SelfUpdateOptions, o: Partial<SelfUpdateRuntime> = {}): ResolvedRuntime {
  const binName = options.binName ?? PROGRAM;
  const env = o.env ?? process.env;
  const rawNotice = options.notice ?? ((line: string) => errOut(`${binName}: ${line}`));
  const rawDebug = options.debug ?? ((line: string) => errOut(`${binName}: [self-update] ${line}`));
  return {
    env,
    binPath: o.binPath ?? process.argv[1] ?? "",
    args: o.args ?? process.argv.slice(2),
    execPath: o.execPath ?? process.execPath,
    execArgv: o.execArgv ?? process.execArgv,
    platform: o.platform ?? process.platform,
    homeDirectory: o.homeDirectory ?? homedir(),
    explicitHomeDirectory: o.homeDirectory,
    hostname: o.hostname ?? osHostname,
    now: o.now ?? (() => new Date()),
    fetchImpl: o.fetchImpl ?? fetch,
    spawnImpl: o.spawnImpl ?? spawn,
    reexecImpl: o.reexecImpl ?? reexecProcess,
    checkTimeoutMs: o.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    installTimeoutMs: o.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    realpath: o.realpath,
    isWritable: o.isWritable,
    exists: o.exists,
    isProcessAlive: o.isProcessAlive,
    syncSkillsImpl: o.syncSkillsImpl ?? syncSkillAfterUpgrade,
    packageName: options.packageName ?? PROGRAM,
    installed: options.currentVersion ?? VERSION,
    binName,
    configPath: options.configPath,
    cwd: options.cwd ?? process.cwd(),
    rawNotice: options.notice,
    rawDebug: options.debug,
    emitNotice: (line: string) => rawNotice(oneLine(line)),
    emitDebug: isTruthyFlag(env[ENV_UPDATE_DEBUG]) ? (line: string) => rawDebug(oneLine(line)) : () => undefined,
  };
}

function withinWindow(iso: string | undefined, nowMs: number, windowMs: number): boolean {
  if (iso === undefined || windowMs <= 0) {
    return false;
  }
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts < windowMs;
}

function saveState(statePath: string, state: UpdateState, rt: ResolvedRuntime): void {
  try {
    writeUpdateState(statePath, state);
  } catch (err) {
    rt.emitDebug(`could not persist update state: ${errorMessage(err)}`);
  }
}

const skipOutcome = (rt: ResolvedRuntime, reason: string): SelfUpdateOutcome => {
  rt.emitDebug(reason);
  return { kind: "skipped", reason };
};

const regFor = (rt: ResolvedRuntime): string => resolveRegistryUrl(rt.env, readUserNpmrc(rt.homeDirectory));

const fetchReg = (rt: ResolvedRuntime, registryUrl: string): ReturnType<typeof fetchLatestVersion> =>
  fetchLatestVersion(rt.packageName, registryUrl, {
    fetchImpl: rt.fetchImpl,
    timeoutMs: rt.checkTimeoutMs,
    userAgent: `${rt.packageName}/${rt.installed}`,
  });

const cmdFor = (rt: ResolvedRuntime, location: InstallLocation, version: string, registryUrl: string): InstallCommand | undefined =>
  buildInstallCommand({
    location,
    packageName: rt.packageName,
    version,
    registryUrl,
    execPath: rt.execPath,
    platform: rt.platform,
    exists: rt.exists,
  });

const recordCheckFail = (statePath: string, state: UpdateState, now: Date, reason: string, rt: ResolvedRuntime): void =>
  saveState(statePath, { ...state, lastFailureAt: now.toISOString(), lastFailureReason: oneLine(reason) }, rt);

async function installLatest(
  rt: ResolvedRuntime,
  location: InstallLocation,
  statePath: string,
  state: UpdateState,
  latest: string,
  installCmd: InstallCommand,
  now: Date,
  reexec: boolean,
): Promise<SelfUpdateOutcome> {
  const manualCommand = installCmd.display;
  const lock = acquireUpdateLock(updateLockPath(statePath), now, { hostname: rt.hostname(), isProcessAlive: rt.isProcessAlive });
  if (lock === undefined) {
    return skipOutcome(rt, "another update is already in progress");
  }

  const at = now.toISOString();
  const failInstall = (reason: string): SelfUpdateOutcome => {
    saveState(statePath, { ...state, lastInstall: { version: latest, at, ok: false, reason: oneLine(reason) } }, rt);
    rt.emitNotice(`update to ${latest} failed (${reason}); run: ${manualCommand}`);
    return { kind: "failed", latest, reason, manualCommand };
  };

  let verifiedPkg: { readonly directory: string; readonly version: string };
  try {
    rt.emitNotice(`updating ${rt.packageName} ${rt.installed} -> ${latest}...`);
    const res = await runInstall(installCmd, { env: rt.env, timeoutMs: rt.installTimeoutMs, spawnImpl: rt.spawnImpl });
    if (!res.ok) {
      return failInstall(res.reason);
    }
    const resolved = resolveInstalledPackage(rt.binPath, location.packageDirectory, rt.packageName, rt.realpath, rt.platform);
    if (resolved?.version !== latest) {
      return failInstall(
        resolved === undefined
          ? "installed version could not be verified"
          : `expected ${latest} after install, found ${resolved.version}`,
      );
    }
    verifiedPkg = resolved;
    saveState(statePath, { ...state, lastInstall: { version: latest, at, ok: true } }, rt);
    rt.emitNotice(`updated ${rt.packageName} ${rt.installed} -> ${latest}`);
  } finally {
    lock.release();
  }

  try {
    rt.syncSkillsImpl(
      {
        packageDirectory: verifiedPkg.directory,
        targetVersion: latest,
        configPath: rt.configPath,
        cwd: rt.cwd,
      },
      {
        env: rt.env,
        platform: rt.platform,
        ...(rt.explicitHomeDirectory !== undefined ? { homeDirectory: rt.explicitHomeDirectory } : {}),
        now: rt.now,
        ...(rt.realpath !== undefined ? { realpath: rt.realpath } : {}),
        ...(rt.exists !== undefined ? { exists: rt.exists } : {}),
        ...(rt.rawNotice !== undefined ? { notice: rt.rawNotice } : {}),
        ...(rt.rawDebug !== undefined ? { debug: rt.rawDebug } : {}),
      },
    );
  } catch (err) {
    rt.emitDebug(`post-upgrade skill sync failed: ${errorMessage(err)}`);
  }

  if (reexec) {
    try {
      const re = await rt.reexecImpl({ execPath: rt.execPath, execArgv: rt.execArgv, binPath: rt.binPath, args: rt.args, env: rt.env });
      return { kind: "updated", from: rt.installed, to: latest, exitCode: re.exitCode };
    } catch (err) {
      rt.emitDebug(`re-exec failed (${errorMessage(err)}); continuing in current process`);
    }
  }
  return { kind: "updated", from: rt.installed, to: latest };
}

const emitAvailable = (rt: ResolvedRuntime, latest: string, cmd: string): void => {
  rt.emitNotice(`update available (${rt.installed} -> ${latest}); run: ${cmd}`);
};

function notifyDedup(
  rt: ResolvedRuntime,
  statePath: string,
  state: UpdateState,
  latest: string,
  reason: string,
  manualCommand: string,
  now: Date,
): SelfUpdateOutcome {
  if (state.notifiedVersion === latest && withinWindow(state.notifiedAt, now.getTime(), NOTIFY_INTERVAL_MS)) {
    return skipOutcome(rt, `already notified about ${latest}`);
  }
  emitAvailable(rt, latest, manualCommand);
  saveState(statePath, { ...state, notifiedVersion: latest, notifiedAt: now.toISOString() }, rt);
  return { kind: "notified", latest, reason, manualCommand };
}

export async function runSelfUpdate(
  options: SelfUpdateOptions,
  overrides: Partial<SelfUpdateRuntime> = {},
): Promise<SelfUpdateOutcome> {
  try {
    const rt = buildRuntime(options, overrides);
    const rawPolicy = nonEmptyString(rt.env[ENV_AUTO_UPDATE]);
    if (rawPolicy !== undefined && parsePolicy(rawPolicy) === undefined) {
      rt.emitDebug(`ignoring invalid ${ENV_AUTO_UPDATE} value`);
    }

    const location = detectInstallLocation(rt);
    const decision = resolveUpdatePolicy({
      env: rt.env,
      location,
      args: rt.args,
      commandPath: options.commandPath,
      skipCommands: options.skipCommands,
      dryRun: options.dryRun,
    });
    if (decision.policy === "off") {
      return skipOutcome(rt, decision.reason);
    }

    const now = rt.now();
    const nowMs = now.getTime();
    const statePath = updateStatePath(options.configPath, rt.cwd);
    let state = readUpdateState(statePath);

    if (withinWindow(state.lastFailureAt, nowMs, FAILURE_BACKOFF_MS)) {
      return skipOutcome(rt, "recent registry check failed; waiting for backoff");
    }

    const intervalMs = resolveCheckIntervalMs(rt.env);
    let latest: string;
    let registryUrl: string | undefined;

    if (intervalMs > 0 && state.latest !== undefined && isCanonicalSemver(state.latest) && withinWindow(state.checkedAt, nowMs, intervalMs)) {
      latest = state.latest.trim();
      rt.emitDebug(`using cached latest version ${latest}`);
    } else {
      registryUrl = regFor(rt);
      const checked = await fetchReg(rt, registryUrl);
      if (!checked.ok) {
        recordCheckFail(statePath, state, now, checked.reason, rt);
        rt.emitDebug(`registry check failed: ${checked.reason}`);
        return { kind: "failed", latest: undefined, reason: checked.reason };
      }
      latest = checked.latest;
      state = { ...clearFailure(state), checkedAt: now.toISOString(), latest };
      saveState(statePath, state, rt);
    }

    if (!isNewerRelease(latest, rt.installed)) {
      return { kind: "current", latest };
    }

    const manualCommand = manualInstallCommand(location.kind, rt.packageName, latest);
    if (decision.policy === "notify") {
      return notifyDedup(rt, statePath, state, latest, decision.reason, manualCommand, now);
    }
    if (
      state.lastInstall !== undefined &&
      !state.lastInstall.ok &&
      state.lastInstall.version === latest &&
      withinWindow(state.lastInstall.at, nowMs, INSTALL_RETRY_BACKOFF_MS)
    ) {
      return skipOutcome(rt, `previous install of ${latest} failed recently`);
    }

    const installCmd = cmdFor(rt, location, latest, registryUrl ?? regFor(rt));
    return installCmd === undefined
      ? notifyDedup(rt, statePath, state, latest, "no supported installer command available", manualCommand, now)
      : await installLatest(rt, location, statePath, state, latest, installCmd, now, true);
  } catch (err) {
    return { kind: "skipped", reason: `unexpected error: ${oneLine(errorMessage(err))}` };
  }
}

export async function runManualSelfUpdate(
  options: ManualSelfUpdateOptions,
  overrides: Partial<SelfUpdateRuntime> = {},
): Promise<ManualSelfUpdateReport> {
  const rt = buildRuntime(options, overrides);
  const mode: ManualSelfUpdateReport["mode"] = options.checkOnly === true ? "check" : options.dryRun === true ? "dry-run" : "install";
  const location = detectInstallLocation(rt);
  const registryUrl = regFor(rt);
  const statePath = updateStatePath(options.configPath, rt.cwd);
  const manualDecision = resolveUpdatePolicy({ env: rt.env, location, manual: true });
  const checked = await fetchReg(rt, registryUrl);

  const latest = checked.ok ? checked.latest : undefined;
  const updateAvailable = latest !== undefined && isNewerRelease(latest, rt.installed);
  const builtCmd = updateAvailable && manualDecision.policy === "on" ? cmdFor(rt, location, latest, registryUrl) : undefined;
  const manualCmd = updateAvailable ? manualInstallCommand(location.kind, rt.packageName, latest) : undefined;
  const installCommand = builtCmd?.display ?? manualCmd;
  const wouldInstall = updateAvailable && manualDecision.policy === "on" && builtCmd !== undefined;
  const status: SelfUpdateStatus = {
    packageName: rt.packageName,
    installed: rt.installed,
    location,
    policy: resolveUpdatePolicy({ env: rt.env, location }),
    registryUrl,
    statePath,
    latest,
    checkError: checked.ok ? undefined : checked.reason,
  };
  const report = (outcome: SelfUpdateOutcome): ManualSelfUpdateReport => ({
    status,
    mode,
    updateAvailable,
    wouldInstall,
    installCommand,
    outcome,
  });

  const live = mode === "install" ? { now: rt.now(), state: readUpdateState(statePath) } : undefined;
  if (!checked.ok) {
    if (live !== undefined) {
      recordCheckFail(statePath, live.state, live.now, checked.reason, rt);
    }
    return report({ kind: "failed", latest: undefined, reason: checked.reason });
  }

  let nextState = live?.state;
  if (live !== undefined) {
    nextState = { ...clearFailure(live.state), checkedAt: live.now.toISOString(), latest: checked.latest };
    saveState(statePath, nextState, rt);
  }
  if (!updateAvailable || manualCmd === undefined) {
    return report({ kind: "current", latest: checked.latest });
  }
  if (manualDecision.policy === "off") {
    return report({ kind: "skipped", reason: manualDecision.reason });
  }
  if (manualDecision.policy === "notify" || builtCmd === undefined) {
    const reason = manualDecision.policy === "notify" ? manualDecision.reason : "no supported installer command available";
    if (live !== undefined) {
      emitAvailable(rt, checked.latest, manualCmd);
    }
    return report({ kind: "notified", latest: checked.latest, reason, manualCommand: manualCmd });
  }
  if (live === undefined || nextState === undefined) {
    return report({ kind: "notified", latest: checked.latest, reason: mode === "check" ? "update available" : "dry-run preview", manualCommand: builtCmd.display });
  }
  return report(await installLatest(rt, location, statePath, nextState, checked.latest, builtCmd, live.now, false));
}

export function formatSelfUpdateStatusLines(status: SelfUpdateStatus): string[] {
  const { location } = status;
  const latestText = status.latest ?? (status.checkError !== undefined ? `unknown (${oneLine(status.checkError)})` : "unknown");
  const installText =
    location.packageDirectory !== undefined
      ? `${location.kind} ${oneLine(location.packageDirectory)}`
      : `${location.kind} (${oneLine(location.detail)})`;
  return [
    `package=${status.packageName}`,
    `installed=${status.installed}`,
    `latest=${latestText}`,
    `policy=${status.policy.policy} (${oneLine(status.policy.reason)})`,
    `install=${installText}`,
    `writable=${location.writable ? "yes" : "no"}`,
    `registry=${status.registryUrl}`,
    `state=${oneLine(status.statePath)}`,
  ];
}

export function describeOutcome(outcome: SelfUpdateOutcome): string {
  switch (outcome.kind) {
    case "skipped":
      return `skipped (${oneLine(outcome.reason)})`;
    case "current":
      return `current (${outcome.latest})`;
    case "notified":
      return `update available (${outcome.latest}; ${oneLine(outcome.reason)}; run: ${oneLine(outcome.manualCommand)})`;
    case "updated":
      return `updated ${outcome.from} -> ${outcome.to}`;
    case "failed":
      return `failed (${oneLine(outcome.reason)})`;
  }
}
