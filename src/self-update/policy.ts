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
const ON_VALS: ReadonlySet<string> = new Set(["on", "1", "true", "yes", "auto", "always"]);
const OFF_VALS: ReadonlySet<string> = new Set(["off", "0", "false", "no", "never", "disabled"]);
const FALSY_FLAGS: ReadonlySet<string> = new Set(["", "0", "false", "no", "off"]);
const HELP_OR_VERSION: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-V", "-v"]);
const AUTO_OFF_ENV: ReadonlyArray<readonly [string, string]> = [
  ["NO_UPDATE_NOTIFIER", "NO_UPDATE_NOTIFIER is set"],
  ["CI", "running in CI"],
  ["VITEST", "running under Vitest"],
  ["JEST_WORKER_ID", "running under Jest"],
  ["NODE_TEST_CONTEXT", "running under Node test runner"],
];

const decide = (policy: UpdatePolicy, reason: string, explicit = false): PolicyDecision => ({ policy, reason, explicit });

export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") {
    end -= 1;
  }
  return text.slice(0, end);
}

export function parsePolicy(raw: string | undefined): UpdatePolicy | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === undefined) {
    return undefined;
  }
  if (ON_VALS.has(v)) {
    return "on";
  }
  if (v === "notify" || v === "check") {
    return "notify";
  }
  return OFF_VALS.has(v) ? "off" : undefined;
}

export function isTruthyFlag(raw: string | undefined): boolean {
  return raw !== undefined && !FALSY_FLAGS.has(raw.trim().toLowerCase());
}

export function resolveUpdatePolicy(input: ResolvePolicyInput): PolicyDecision {
  const { env, location, commandPath: cmd, args, skipCommands, dryRun } = input;
  const manual = input.manual === true;
  const explicit = parsePolicy(env[ENV_AUTO_UPDATE]);

  if (!manual) {
    if (isTruthyFlag(env[ENV_REEXEC_MARKER])) {
      return decide("off", "already re-executed after an update");
    }
    if (cmd !== undefined && (cmd === SELF_UPDATE_COMMAND || cmd === "help" || skipCommands?.includes(cmd) === true)) {
      return decide("off", `the "${cmd}" command is excluded from automatic updates`);
    }
    if (args !== undefined) {
      const sep = args.indexOf("--");
      const head = sep === -1 ? args : args.slice(0, sep);
      if (head.some((a) => HELP_OR_VERSION.has(a))) {
        return decide("off", "help or version flag is set");
      }
    }
    if (dryRun === true) {
      return decide("off", "--dry-run is set");
    }
    if (explicit === "off") {
      return decide("off", `${ENV_AUTO_UPDATE} is off`, true);
    }
    if (explicit === undefined) {
      if (env["NODE_ENV"]?.trim().toLowerCase() === "test") {
        return decide("off", "NODE_ENV is test");
      }
      const skip = AUTO_OFF_ENV.find(([k]) => isTruthyFlag(env[k]));
      if (skip !== undefined) {
        return decide("off", skip[1]);
      }
    }
  }

  const hasExplicit = explicit !== undefined;
  const { kind, detail, writable } = location;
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
  const minutes = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return !Number.isFinite(minutes) || minutes < 0
    ? defaultMs
    : Math.min(Math.round(minutes * 60_000), Number.MAX_SAFE_INTEGER);
}

export function parseSemver(text: string): SemanticVersion | undefined {
  if (text.length > MAX_SEMVER_LEN) {
    return undefined;
  }
  const m = SEMVER_RE.exec(text.trim());
  if (m === null) {
    return undefined;
  }
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  const prerelease = m[4] === undefined ? [] : m[4].split(".");
  return prerelease.some((id) => LEADING_ZERO_RE.test(id)) ? undefined : { major, minor, patch, prerelease };
}

export function isCanonicalSemver(text: string): boolean {
  const t = text.trim();
  return !t.startsWith("v") && parseSemver(t) !== undefined;
}

const cmp = (a: number | bigint | string, b: number | bigint | string): number => (a < b ? -1 : a > b ? 1 : 0);

export function compareSemver(left: SemanticVersion, right: SemanticVersion): number {
  const core = cmp(left.major, right.major) || cmp(left.minor, right.minor) || cmp(left.patch, right.patch);
  if (core !== 0) {
    return core;
  }
  const [lp, rp] = [left.prerelease, right.prerelease];
  if (lp.length === 0 || rp.length === 0) {
    return cmp(lp.length === 0 ? 1 : 0, rp.length === 0 ? 1 : 0);
  }
  for (let i = 0; i < Math.min(lp.length, rp.length); i += 1) {
    const [a, b] = [lp[i], rp[i]];
    if (a === undefined || b === undefined || a === b) {
      continue;
    }
    const [aNum, bNum] = [NUMERIC_ID_RE.test(a), NUMERIC_ID_RE.test(b)];
    return aNum && bNum ? cmp(BigInt(a), BigInt(b)) : aNum !== bNum ? (aNum ? -1 : 1) : cmp(a, b);
  }
  return cmp(lp.length, rp.length);
}

export function isNewerRelease(candidate: string, current: string): boolean {
  const [c, cur] = [parseSemver(candidate), parseSemver(current)];
  return c !== undefined && cur !== undefined && c.prerelease.length === 0 && compareSemver(c, cur) > 0;
}
