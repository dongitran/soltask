import { isUpgradableKind } from "../self-update/install.js";
import { isTruthyFlag, SELF_UPDATE_COMMAND, type InstallLocation } from "../self-update/policy.js";
import { nonEmptyString } from "../util.js";

export const ENV_SKILL_SYNC = "SOLTASK_SKILL_SYNC";
export const ENV_SKILL_SYNC_DEBUG = "SOLTASK_SKILL_SYNC_DEBUG";
export const SKILL_COMMAND = "skill";
export const SKILL_SYNC_COMMAND = "skill sync";

export type SkillSyncPolicyMode = "on" | "off";

export interface SkillSyncPolicyDecision {
  readonly policy: SkillSyncPolicyMode;
  readonly reason: string;
  readonly explicit: boolean;
}

export interface ResolveSkillSyncPolicyInput {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly location: InstallLocation;
  readonly commandPath?: string;
  readonly args?: readonly string[];
  readonly dryRun?: boolean;
  readonly geteuid?: () => number;
}

const ON_VALS: ReadonlySet<string> = new Set(["on", "1", "true", "yes", "auto", "always"]);
const OFF_VALS: ReadonlySet<string> = new Set(["off", "0", "false", "no", "never", "disabled"]);
const SKIP_COMMANDS: ReadonlySet<string> = new Set([SELF_UPDATE_COMMAND, SKILL_SYNC_COMMAND, "help"]);
const HELP_OR_VERSION: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-V", "-v"]);
const NPM_DRY_RUN_ENV_RE = /^npm_config_dry[_-]run$/i;
const AUTO_OFF_ENV: ReadonlyArray<readonly [string, string]> = [
  ["CI", "running in CI"],
  ["VITEST", "running under Vitest"],
  ["JEST_WORKER_ID", "running under Jest"],
  ["NODE_TEST_CONTEXT", "running under Node test runner"],
];

const decide = (policy: SkillSyncPolicyMode, reason: string, explicit = false): SkillSyncPolicyDecision => ({
  policy,
  reason,
  explicit,
});

function isNpmDryRun(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => NPM_DRY_RUN_ENV_RE.test(key) && isTruthyFlag(value));
}

/** Parses `SOLTASK_SKILL_SYNC` into `"on"`, `"off"`, or `undefined` when unset/unrecognized. */
export function parseSkillSyncPolicy(raw: string | undefined): SkillSyncPolicyMode | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === undefined) {
    return undefined;
  }
  if (ON_VALS.has(value)) {
    return "on";
  }
  return OFF_VALS.has(value) ? "off" : undefined;
}

/** True when running as POSIX root under `sudo`, so automatic sync does not leave root-owned files in a user home. */
export function isSudoRoot(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  geteuid?: () => number,
): boolean {
  if (platform === "win32") {
    return false;
  }
  const euid = (geteuid ?? process.geteuid)?.();
  if (euid !== 0) {
    return false;
  }
  return nonEmptyString(env["SUDO_UID"]) !== undefined || nonEmptyString(env["SUDO_USER"]) !== undefined;
}

/** Evaluates `SOLTASK_SKILL_SYNC` and automatic CI/test environment skip gates. */
export function resolveSkillSyncEnvGate(env: NodeJS.ProcessEnv): {
  readonly blocked?: SkillSyncPolicyDecision;
  readonly explicit: SkillSyncPolicyMode | undefined;
} {
  const explicit = parseSkillSyncPolicy(env[ENV_SKILL_SYNC]);
  if (explicit === "off") {
    return { blocked: decide("off", `${ENV_SKILL_SYNC} is off`, true), explicit };
  }
  if (explicit === undefined) {
    if (env["NODE_ENV"]?.trim().toLowerCase() === "test") {
      return { blocked: decide("off", "NODE_ENV is test"), explicit };
    }
    const skip = AUTO_OFF_ENV.find(([key]) => isTruthyFlag(env[key]));
    if (skip !== undefined) {
      return { blocked: decide("off", skip[1]), explicit };
    }
  }
  return { explicit };
}

/** Resolves whether automatic skill synchronization should run for this invocation. */
export function resolveSkillSyncPolicy(input: ResolveSkillSyncPolicyInput): SkillSyncPolicyDecision {
  const { env, platform, location, commandPath, args, dryRun, geteuid } = input;

  if (isSudoRoot(env, platform, geteuid)) {
    return decide("off", "running as root under sudo");
  }
  if (dryRun === true || isNpmDryRun(env)) {
    return decide("off", "--dry-run is set");
  }
  if (commandPath !== undefined && SKIP_COMMANDS.has(commandPath)) {
    return decide("off", `the "${commandPath}" command is excluded from automatic skill sync`);
  }
  if (args !== undefined) {
    const sep = args.indexOf("--");
    const head = sep === -1 ? args : args.slice(0, sep);
    if (head.some((arg) => HELP_OR_VERSION.has(arg))) {
      return decide("off", "help or version flag is set");
    }
  }

  const { blocked, explicit } = resolveSkillSyncEnvGate(env);
  if (blocked !== undefined) {
    return blocked;
  }

  if (!isUpgradableKind(location.kind)) {
    return decide("off", `install kind "${location.kind}" does not trigger automatic skill sync`, explicit !== undefined);
  }

  return explicit === "on" ? decide("on", `${ENV_SKILL_SYNC} is on`, true) : decide("on", "default");
}
