export type UpdatePolicy = "on" | "notify" | "off";

export type InstallKind =
  | "npm-global"
  | "pnpm-global"
  | "yarn-global"
  | "bun-global"
  | "volta"
  | "npx"
  | "local"
  | "unknown";

export interface InstallLocation {
  readonly kind: InstallKind;
  readonly packageDirectory: string | undefined;
  readonly prefix: string | undefined;
  readonly writable: boolean;
  readonly detail: string;
}

export const ENV_AUTO_UPDATE = "SOLTASK_AUTO_UPDATE";
export const ENV_UPDATE_INTERVAL_MINUTES = "SOLTASK_UPDATE_INTERVAL_MINUTES";
export const ENV_UPDATE_DEBUG = "SOLTASK_UPDATE_DEBUG";
export const ENV_REEXEC_MARKER = "SOLTASK_SELF_UPDATE_REEXEC";
export const DEFAULT_CHECK_INTERVAL_MINUTES = 60;
export const SELF_UPDATE_COMMAND = "self-update";

export interface PolicyDecision {
  readonly policy: UpdatePolicy;
  readonly reason: string;
  readonly explicit: boolean;
}

export interface ResolvePolicyInput {
  readonly env: NodeJS.ProcessEnv;
  readonly location: InstallLocation;
  readonly commandPath?: string;
  readonly args?: readonly string[];
  readonly skipCommands?: readonly string[];
  readonly dryRun?: boolean;
  readonly manual?: boolean;
}

export interface SemanticVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

const MAX_SEMVER_LEN = 256;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_ID_RE = /^\d+$/;
const LEADING_ZERO_RE = /^0\d+$/;

const POLICY_VALUES: Readonly<Record<string, UpdatePolicy>> = {
  on: "on",
  "1": "on",
  true: "on",
  yes: "on",
  auto: "on",
  always: "on",
  notify: "notify",
  check: "notify",
  off: "off",
  "0": "off",
  false: "off",
  no: "off",
  never: "off",
  disabled: "off",
};
const FALSY_FLAGS: ReadonlySet<string> = new Set(["", "0", "false", "no", "off"]);
const HELP_OR_VERSION: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-V", "-v"]);
const AUTO_OFF_ENV: ReadonlyArray<readonly [string, string]> = [
  ["NO_UPDATE_NOTIFIER", "NO_UPDATE_NOTIFIER is set"],
  ["CI", "running in CI"],
  ["VITEST", "running under Vitest"],
  ["JEST_WORKER_ID", "running under Jest"],
  ["NODE_TEST_CONTEXT", "running under Node test runner"],
];

const decide = (policy: UpdatePolicy, reason: string, explicit = false): PolicyDecision => ({
  policy,
  reason,
  explicit,
});

export function parsePolicy(raw: string | undefined): UpdatePolicy | undefined {
  return raw === undefined ? undefined : POLICY_VALUES[raw.trim().toLowerCase()];
}

export function isTruthyFlag(raw: string | undefined): boolean {
  return raw !== undefined && !FALSY_FLAGS.has(raw.trim().toLowerCase());
}

function hasHelpOrVersionFlag(args: readonly string[] | undefined): boolean {
  for (const arg of args ?? []) {
    if (arg === "--") {
      return false;
    }
    if (HELP_OR_VERSION.has(arg)) {
      return true;
    }
  }
  return false;
}

export function resolveUpdatePolicy(input: ResolvePolicyInput): PolicyDecision {
  const manual = input.manual === true;
  const explicit = parsePolicy(input.env[ENV_AUTO_UPDATE]);

  if (!manual) {
    if (isTruthyFlag(input.env[ENV_REEXEC_MARKER])) {
      return decide("off", "already re-executed after an update");
    }
    const cmd = input.commandPath;
    if (cmd !== undefined && (cmd === SELF_UPDATE_COMMAND || cmd === "help" || input.skipCommands?.includes(cmd) === true)) {
      return decide("off", `the "${cmd}" command is excluded from automatic updates`);
    }
    if (hasHelpOrVersionFlag(input.args)) {
      return decide("off", "help or version flag is set");
    }
    if (input.dryRun === true) {
      return decide("off", "--dry-run is set");
    }
    if (explicit === "off") {
      return decide("off", `${ENV_AUTO_UPDATE} is off`, true);
    }
    if (explicit === undefined) {
      if (input.env["NODE_ENV"]?.trim().toLowerCase() === "test") {
        return decide("off", "NODE_ENV is test");
      }
      for (const [key, reason] of AUTO_OFF_ENV) {
        if (isTruthyFlag(input.env[key])) {
          return decide("off", reason);
        }
      }
    }
  }

  const hasExplicit = explicit !== undefined;
  const { kind, detail, writable } = input.location;
  if (kind === "local") {
    return decide("off", "running from a source checkout or linked package, not a package-manager install", hasExplicit);
  }
  if (kind === "npx") {
    return decide("off", "running through npx or dlx, which resolves the version on its own", hasExplicit);
  }
  if (kind === "unknown") {
    const reason = `install location not recognized (${detail})`;
    return !manual && !hasExplicit ? decide("off", reason) : decide("notify", reason, true);
  }
  if (!writable) {
    return decide("notify", "the install directory is not writable by this user", hasExplicit || manual);
  }
  if (manual) {
    return decide("on", "requested explicitly", true);
  }
  return explicit === undefined ? decide("on", "default") : decide(explicit, `${ENV_AUTO_UPDATE} is ${explicit}`, true);
}

export function resolveCheckIntervalMs(env: NodeJS.ProcessEnv): number {
  const defaultMs = DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
  const raw = env[ENV_UPDATE_INTERVAL_MINUTES]?.trim();
  if (raw === undefined || raw === "") {
    return defaultMs;
  }
  const minutes = Number(raw);
  return !Number.isFinite(minutes) || minutes < 0
    ? defaultMs
    : Math.min(Math.round(minutes * 60_000), Number.MAX_SAFE_INTEGER);
}

export function parseSemver(text: string): SemanticVersion | undefined {
  if (text.length > MAX_SEMVER_LEN) {
    return undefined;
  }
  const match = SEMVER_RE.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  const prerelease = match[4] === undefined ? [] : match[4].split(".");
  if (prerelease.some((id) => LEADING_ZERO_RE.test(id))) {
    return undefined;
  }
  return { major, minor, patch, prerelease };
}

const cmp = (a: number | bigint | string, b: number | bigint | string): number => (a < b ? -1 : a > b ? 1 : 0);

export function compareSemver(left: SemanticVersion, right: SemanticVersion): number {
  const core = cmp(left.major, right.major) || cmp(left.minor, right.minor) || cmp(left.patch, right.patch);
  if (core !== 0) {
    return core;
  }
  const lp = left.prerelease;
  const rp = right.prerelease;
  if (lp.length === 0 || rp.length === 0) {
    return cmp(lp.length === 0 ? 1 : 0, rp.length === 0 ? 1 : 0);
  }
  const len = Math.min(lp.length, rp.length);
  for (let i = 0; i < len; i += 1) {
    const a = lp[i];
    const b = rp[i];
    if (a === undefined || b === undefined || a === b) {
      continue;
    }
    const aNum = NUMERIC_ID_RE.test(a);
    const bNum = NUMERIC_ID_RE.test(b);
    if (aNum && bNum) {
      return cmp(BigInt(a), BigInt(b));
    }
    return aNum !== bNum ? (aNum ? -1 : 1) : cmp(a, b);
  }
  return cmp(lp.length, rp.length);
}

export function isNewerRelease(candidate: string, current: string): boolean {
  const c = parseSemver(candidate);
  const cur = parseSemver(current);
  return c !== undefined && cur !== undefined && c.prerelease.length === 0 && compareSemver(c, cur) > 0;
}
