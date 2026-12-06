import { spawn } from "node:child_process";
import { homedir, hostname as osHostname } from "node:os";
import { errOut } from "../output.js";
import { errorMessage, nonEmptyString, oneLine } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import {
  DEFAULT_INSTALL_TIMEOUT_MS,
  buildInstallCommand,
  detectInstallLocation,
  manualInstallCommand,
  reexecProcess,
  resolveInstalledVersion,
  runInstall,
  type InstallCommand,
  type ReexecImpl,
  type SpawnLike,
} from "./install.js";
import {
  ENV_AUTO_UPDATE,
  ENV_UPDATE_DEBUG,
  isNewerRelease,
  isTruthyFlag,
  parsePolicy,
  resolveCheckIntervalMs,
  resolveUpdatePolicy,
  type InstallLocation,
  type PolicyDecision,
} from "./policy.js";
import { DEFAULT_CHECK_TIMEOUT_MS, fetchLatestVersion, readUserNpmrc, resolveRegistryUrl, type LatestVersionResult } from "./registry.js";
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
  readonly packageName: string;
  readonly installed: string;
  readonly binName: string;
  readonly cwd: string;
  readonly emitNotice: (line: string) => void;
  readonly emitDebug: (line: string) => void;
}

function buildRuntime(options: SelfUpdateOptions, overrides: Partial<SelfUpdateRuntime> = {}): ResolvedRuntime {
  const binName = options.binName ?? PROGRAM;
  const env = overrides.env ?? process.env;
  const rawNotice = options.notice ?? ((line: string) => errOut(`${binName}: ${line}`));
  const rawDebug = options.debug ?? ((line: string) => errOut(`${binName}: [self-update] ${line}`));

  return {
    env,
    binPath: process.argv[1] ?? "",
    args: process.argv.slice(2),
    execPath: process.execPath,
    execArgv: process.execArgv,
    platform: process.platform,
    homeDirectory: homedir(),
    hostname: osHostname,
    now: () => new Date(),
    fetchImpl: fetch,
    spawnImpl: spawn,
    reexecImpl: reexecProcess,
    checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
    installTimeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    ...overrides,
    packageName: options.packageName ?? PROGRAM,
    installed: options.currentVersion ?? VERSION,
    binName,
    cwd: options.cwd ?? process.cwd(),
    emitNotice: (line: string) => rawNotice(oneLine(line)),
    emitDebug: isTruthyFlag(env[ENV_UPDATE_DEBUG]) ? (line: string) => rawDebug(oneLine(line)) : () => undefined,
  };
}

function withinWindow(iso: string | undefined, nowMs: number, windowMs: number): boolean {
  if (iso === undefined || windowMs <= 0) {
    return false;
  }
  const ts = Date.parse(iso);
  const elapsed = nowMs - ts;
  return Number.isFinite(ts) && elapsed >= 0 && elapsed < windowMs;
}

function saveState(statePath: string, state: UpdateState, emitDebug: (line: string) => void): void {
  try {
    writeUpdateState(statePath, state);
  } catch (err) {
    emitDebug(`could not persist update state: ${errorMessage(err)}`);
  }
}

const resolveReg = (rt: ResolvedRuntime): string => resolveRegistryUrl(rt.env, readUserNpmrc(rt.homeDirectory));

const checkLatest = (rt: ResolvedRuntime, registryUrl: string): Promise<LatestVersionResult> =>
  fetchLatestVersion(rt.packageName, registryUrl, {
    fetchImpl: rt.fetchImpl,
    timeoutMs: rt.checkTimeoutMs,
    userAgent: `${rt.packageName}/${rt.installed}`,
  });

const detectLoc = (rt: ResolvedRuntime): InstallLocation =>
  detectInstallLocation({
    binPath: rt.binPath,
    packageName: rt.packageName,
    binName: rt.binName,
    platform: rt.platform,
    env: rt.env,
    realpath: rt.realpath,
    isWritable: rt.isWritable,
    exists: rt.exists,
  });

const buildCmd = (rt: ResolvedRuntime, location: InstallLocation, version: string, registryUrl: string): InstallCommand | undefined =>
  buildInstallCommand({
    location,
    packageName: rt.packageName,
    version,
    registryUrl,
    execPath: rt.execPath,
    platform: rt.platform,
    exists: rt.exists,
    realpath: rt.realpath,
  });

function saveCheckFailure(statePath: string, state: UpdateState, now: Date, reason: string, rt: ResolvedRuntime): void {
  saveState(statePath, { ...state, lastFailureAt: now.toISOString(), lastFailureReason: oneLine(reason) }, rt.emitDebug);
}

async function installLatest(
  rt: ResolvedRuntime,
  location: InstallLocation,
  statePath: string,
  state: UpdateState,
  latest: string,
  installCmd: InstallCommand,
  manualCommand: string,
  now: Date,
  reexec: boolean,
): Promise<SelfUpdateOutcome> {
  const lock = acquireUpdateLock(updateLockPath(statePath), now, {
    hostname: rt.hostname(),
    isProcessAlive: rt.isProcessAlive,
  });
  if (lock === undefined) {
    rt.emitDebug("another update lock is currently held");
    return { kind: "skipped", reason: "another update is already in progress" };
  }

  const recordFail = (reason: string): SelfUpdateOutcome => {
    saveState(statePath, { ...state, lastInstall: { version: latest, at: now.toISOString(), ok: false, reason: oneLine(reason) } }, rt.emitDebug);
    rt.emitNotice(`update to ${latest} failed (${reason}); run: ${manualCommand}`);
    return { kind: "failed", latest, reason, manualCommand };
  };

  try {
    rt.emitNotice(`updating ${rt.packageName} ${rt.installed} -> ${latest}...`);
    const res = await runInstall(installCmd, { env: rt.env, timeoutMs: rt.installTimeoutMs, spawnImpl: rt.spawnImpl });
    if (!res.ok) {
      return recordFail(res.reason);
    }
    const verified = resolveInstalledVersion(rt.binPath, location.packageDirectory, rt.packageName, rt.realpath, rt.platform);
    if (verified !== latest) {
      return recordFail(
        verified === undefined ? "installed version could not be verified" : `expected ${latest} after install, found ${verified}`,
      );
    }
    saveState(statePath, { ...state, lastInstall: { version: latest, at: now.toISOString(), ok: true } }, rt.emitDebug);
    rt.emitNotice(`updated ${rt.packageName} ${rt.installed} -> ${latest}`);
  } finally {
    lock.release();
  }

  if (reexec) {
    try {
      const re = await rt.reexecImpl({
        execPath: rt.execPath,
        execArgv: rt.execArgv,
        binPath: rt.binPath,
        args: rt.args,
        env: rt.env,
      });
      return { kind: "updated", from: rt.installed, to: latest, exitCode: re.exitCode };
    } catch (err) {
      rt.emitDebug(`re-exec failed (${errorMessage(err)}); continuing in current process`);
    }
  }
  return { kind: "updated", from: rt.installed, to: latest };
}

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
    rt.emitDebug(`already notified about ${latest}`);
    return { kind: "skipped", reason: `already notified about ${latest}` };
  }
  rt.emitNotice(`update available (${rt.installed} -> ${latest}); run: ${manualCommand}`);
  saveState(statePath, { ...state, notifiedVersion: latest, notifiedAt: now.toISOString() }, rt.emitDebug);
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

    const location = detectLoc(rt);
    const decision = resolveUpdatePolicy({
      env: rt.env,
      location,
      args: rt.args,
      commandPath: options.commandPath,
      skipCommands: options.skipCommands,
      dryRun: options.dryRun,
    });
    if (decision.policy === "off") {
      rt.emitDebug(`skipped: ${decision.reason}`);
      return { kind: "skipped", reason: decision.reason };
    }

    const now = rt.now();
    const nowMs = now.getTime();
    const statePath = updateStatePath(options.configPath, rt.cwd);
    let state = readUpdateState(statePath);

    if (withinWindow(state.lastFailureAt, nowMs, FAILURE_BACKOFF_MS)) {
      rt.emitDebug("recent registry check failed; waiting for backoff");
      return { kind: "skipped", reason: "recent registry check failed; waiting for backoff" };
    }

    const intervalMs = resolveCheckIntervalMs(rt.env);
    let latest: string;
    let registryUrl: string | undefined;

    if (intervalMs > 0 && state.latest !== undefined && withinWindow(state.checkedAt, nowMs, intervalMs)) {
      latest = state.latest;
      rt.emitDebug(`using cached latest version ${latest}`);
    } else {
      registryUrl = resolveReg(rt);
      const checked = await checkLatest(rt, registryUrl);
      if (!checked.ok) {
        saveCheckFailure(statePath, state, now, checked.reason, rt);
        rt.emitDebug(`registry check failed: ${checked.reason}`);
        return { kind: "failed", latest: undefined, reason: checked.reason };
      }
      latest = checked.latest;
      state = { ...clearFailure(state), checkedAt: now.toISOString(), latest };
      saveState(statePath, state, rt.emitDebug);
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
      rt.emitDebug(`previous install of ${latest} failed recently; skipping retry`);
      return { kind: "skipped", reason: `previous install of ${latest} failed recently` };
    }

    const installCmd = buildCmd(rt, location, latest, registryUrl ?? resolveReg(rt));
    if (installCmd === undefined) {
      return notifyDedup(rt, statePath, state, latest, "no supported installer command available", manualCommand, now);
    }
    return await installLatest(rt, location, statePath, state, latest, installCmd, manualCommand, now, true);
  } catch (err) {
    return { kind: "skipped", reason: `unexpected error: ${oneLine(errorMessage(err))}` };
  }
}

export async function runManualSelfUpdate(
  options: ManualSelfUpdateOptions,
  overrides: Partial<SelfUpdateRuntime> = {},
): Promise<ManualSelfUpdateReport> {
  const rt = buildRuntime(options, overrides);
  const mode: ManualSelfUpdateReport["mode"] =
    options.checkOnly === true ? "check" : options.dryRun === true ? "dry-run" : "install";
  const location = detectLoc(rt);
  const registryUrl = resolveReg(rt);
  const statePath = updateStatePath(options.configPath, rt.cwd);
  const displayPolicy = resolveUpdatePolicy({ env: rt.env, location });
  const manualDecision = resolveUpdatePolicy({ env: rt.env, location, manual: true });

  const checked = await checkLatest(rt, registryUrl);
  const latest = checked.ok ? checked.latest : undefined;
  const checkError = checked.ok ? undefined : checked.reason;
  const updateAvailable = latest !== undefined && isNewerRelease(latest, rt.installed);
  const builtCmd = updateAvailable && manualDecision.policy === "on" ? buildCmd(rt, location, latest, registryUrl) : undefined;
  const manualCommand = updateAvailable ? manualInstallCommand(location.kind, rt.packageName, latest) : undefined;
  const installCommand = builtCmd?.display ?? manualCommand;
  const wouldInstall = updateAvailable && manualDecision.policy === "on" && builtCmd !== undefined;

  const status: SelfUpdateStatus = {
    packageName: rt.packageName,
    installed: rt.installed,
    location,
    policy: displayPolicy,
    registryUrl,
    statePath,
    latest,
    checkError,
  };
  const report = (outcome: SelfUpdateOutcome): ManualSelfUpdateReport => ({
    status,
    mode,
    updateAvailable,
    wouldInstall,
    installCommand,
    outcome,
  });

  const live = mode === "install";
  const now = live ? rt.now() : undefined;
  const liveState = live ? readUpdateState(statePath) : undefined;

  if (!checked.ok) {
    if (now !== undefined && liveState !== undefined) {
      saveCheckFailure(statePath, liveState, now, checked.reason, rt);
    }
    return report({ kind: "failed", latest: undefined, reason: checked.reason });
  }

  let nextState = liveState;
  if (now !== undefined && liveState !== undefined) {
    nextState = { ...clearFailure(liveState), checkedAt: now.toISOString(), latest: checked.latest };
    saveState(statePath, nextState, rt.emitDebug);
  }

  if (!updateAvailable) {
    return report({ kind: "current", latest: checked.latest });
  }
  if (manualDecision.policy === "off") {
    return report({ kind: "skipped", reason: manualDecision.reason });
  }
  const fallback = manualCommand ?? manualInstallCommand(location.kind, rt.packageName, checked.latest);
  if (manualDecision.policy === "notify" || builtCmd === undefined) {
    const reason = manualDecision.policy === "notify" ? manualDecision.reason : "no supported installer command available";
    if (live) {
      rt.emitNotice(`update available (${rt.installed} -> ${checked.latest}); run: ${fallback}`);
    }
    return report({ kind: "notified", latest: checked.latest, reason, manualCommand: fallback });
  }
  if (now === undefined || nextState === undefined) {
    return report({
      kind: "notified",
      latest: checked.latest,
      reason: mode === "check" ? "update available" : "dry-run preview",
      manualCommand: builtCmd.display,
    });
  }
  return report(await installLatest(rt, location, statePath, nextState, checked.latest, builtCmd, fallback, now, false));
}

export function formatSelfUpdateStatusLines(status: SelfUpdateStatus): string[] {
  const latestText =
    status.latest ?? (status.checkError !== undefined ? `unknown (${oneLine(status.checkError)})` : "unknown");
  const installText =
    status.location.packageDirectory !== undefined
      ? `${status.location.kind} ${oneLine(status.location.packageDirectory)}`
      : `${status.location.kind} (${oneLine(status.location.detail)})`;
  return [
    `package=${status.packageName}`,
    `installed=${status.installed}`,
    `latest=${latestText}`,
    `policy=${status.policy.policy} (${oneLine(status.policy.reason)})`,
    `install=${installText}`,
    `writable=${status.location.writable ? "yes" : "no"}`,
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
