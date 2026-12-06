import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, realpathSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { readBoundedUtf8 } from "../fsutil.js";
import { errorMessage, isObject, nonEmptyString, oneLine, truncate } from "../util.js";
import { ENV_AUTO_UPDATE, ENV_REEXEC_MARKER, type InstallKind, type InstallLocation } from "./policy.js";

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface DetectInstallLocationOptions {
  readonly binPath: string;
  readonly packageName: string;
  readonly binName?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly realpath?: (path: string) => string;
  readonly isWritable?: (path: string) => boolean;
  readonly exists?: (path: string) => boolean;
}

export interface InstallCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly registryUrl: string;
  readonly display: string;
}

export interface BuildInstallCommandOptions {
  readonly location: InstallLocation;
  readonly packageName: string;
  readonly version: string;
  readonly registryUrl: string;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
}

export type InstallResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface RunInstallOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly spawnImpl: SpawnLike;
}

export interface ReexecRequest {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly binPath: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ReexecResult {
  readonly exitCode: number;
  readonly signal?: NodeJS.Signals;
}

export type ReexecImpl = (request: ReexecRequest) => Promise<ReexecResult>;
type ExecveFn = (file: string, args: readonly string[], env: Record<string, string>) => never;

export interface ReexecRuntime {
  readonly platform: NodeJS.Platform;
  readonly execve: ExecveFn | undefined;
  readonly spawnImpl: SpawnLike;
  readonly onSignal: (signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void) => void;
  readonly offSignal: (signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void) => void;
}

export const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_STDERR_CHARS = 4_000;
const MAX_PARENT_STEPS = 64;
const EPHEMERAL_RE = /(?:^|\/)(?:_npx|pnpm\/dlx|\.cache\/pnpm\/dlx|dlx-[^/]+|bunx-[^/]+)\//;
const MANAGER_PATTERNS: ReadonlyArray<readonly [RegExp, InstallKind, string, boolean]> = [
  [/(?:^|\/)\.?volta\/tools\/image\/packages\//i, "volta", "Volta managed install", false],
  [/(?:^|\/)\.bun\/install\/global\//, "bun-global", "Bun global install", true],
  [/(?:^|\/)(?:\.config\/yarn\/global|yarn\/(?:data\/)?global\/node_modules)\//, "yarn-global", "Yarn global install", true],
  [/(?:^|\/)pnpm\/global\//, "pnpm-global", "pnpm global install", true],
];
const SOLTASK_ENV_RE = /^SOLTASK_/i;
const NPM_FOOTGUN_RE =
  /^npm_config_(?:dry[_-]run|loglevel|ignore[_-]scripts|offline|prefer[_-]offline|fund|audit|update[_-]notifier|registry)$/i;
// eslint-disable-next-line no-control-regex -- stripping ANSI escape sequences from child stderr is intentional
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const pathFor = (platform: NodeJS.Platform): typeof posix => (platform === "win32" ? win32 : posix);

const loc = (
  kind: InstallKind,
  packageDirectory: string | undefined,
  prefix: string | undefined,
  writable: boolean,
  detail: string,
): InstallLocation => ({ kind, packageDirectory, prefix, writable, detail });

export function isUpgradableKind(kind: InstallKind): boolean {
  return kind === "npm-global" || kind === "pnpm-global" || kind === "yarn-global" || kind === "bun-global" || kind === "volta";
}

function normPath(path: string, platform: NodeJS.Platform): string {
  const slashed = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return `${platform === "win32" ? slashed.toLowerCase() : slashed}/`;
}

function defaultWritable(target: string): boolean {
  try {
    accessSync(target, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function readManifest(manifestPath: string): { name: string | undefined; version: string | undefined } | undefined {
  const raw = readBoundedUtf8(manifestPath, MAX_MANIFEST_BYTES);
  if (raw === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed)
      ? { name: nonEmptyString(parsed["name"]), version: nonEmptyString(parsed["version"]) }
      : undefined;
  } catch {
    return undefined;
  }
}

export function readPackageVersion(packageDirectory: string, platform: NodeJS.Platform = process.platform): string | undefined {
  return readManifest(pathFor(platform).join(packageDirectory, "package.json"))?.version;
}

function walkForPackage(
  startDir: string,
  packageName: string,
  platform: NodeJS.Platform,
  existsFn: (path: string) => boolean,
  customExists: boolean,
): { readonly directory: string; readonly version: string | undefined } | undefined {
  const p = pathFor(platform);
  let cur = startDir;
  for (let i = 0; i < MAX_PARENT_STEPS; i += 1) {
    const manifestPath = p.join(cur, "package.json");
    if (existsFn(manifestPath)) {
      const m = readManifest(manifestPath);
      if (m !== undefined) {
        if (m.name === packageName) {
          return { directory: cur, version: m.version };
        }
        if (m.name !== undefined) {
          return undefined;
        }
      } else if (customExists) {
        return { directory: cur, version: undefined };
      }
    }
    const next = p.dirname(cur);
    if (next === cur) {
      break;
    }
    cur = next;
  }
  return undefined;
}

export function findPackageManifest(
  startDir: string,
  packageName: string,
  platform: NodeJS.Platform = process.platform,
): { readonly directory: string; readonly version: string } | undefined {
  const found = walkForPackage(startDir, packageName, platform, existsSync, false);
  return found?.version === undefined ? undefined : { directory: found.directory, version: found.version };
}

function findNodeModules(pkgDir: string, packageName: string, platform: NodeJS.Platform): string | undefined {
  const p = pathFor(platform);
  const candidate =
    packageName.startsWith("@") && packageName.includes("/") ? p.dirname(p.dirname(pkgDir)) : p.dirname(pkgDir);
  const base = p.basename(candidate);
  return (platform === "win32" ? base.toLowerCase() === "node_modules" : base === "node_modules") ? candidate : undefined;
}

function npmPrefixFor(
  pkgDir: string,
  packageName: string,
  platform: NodeJS.Platform,
  binName: string,
  existsFn: (path: string) => boolean,
): { prefix: string; nodeModules: string } | undefined {
  const p = pathFor(platform);
  const nodeModules = findNodeModules(pkgDir, packageName, platform);
  if (nodeModules === undefined) {
    return undefined;
  }
  const parent = p.dirname(nodeModules);
  if (existsFn(p.join(parent, "package.json"))) {
    return undefined;
  }
  if (platform === "win32") {
    const shims = [`${binName}.cmd`, `${binName}.ps1`, binName, "npm.cmd", "npm"];
    return p.basename(parent).toLowerCase() === "npm" || shims.some((s) => existsFn(p.join(parent, s)))
      ? { prefix: parent, nodeModules }
      : undefined;
  }
  return p.basename(parent) === "lib" ? { prefix: p.dirname(parent), nodeModules } : undefined;
}

function allWritable(targets: readonly (string | undefined)[], isWritableFn: (path: string) => boolean): boolean {
  const unique = new Set(targets.filter((t): t is string => t !== undefined && t !== ""));
  return unique.size > 0 && [...unique].every((t) => isWritableFn(t));
}

export function detectInstallLocation(options: DetectInstallLocationOptions): InstallLocation {
  const platform = options.platform ?? process.platform;
  const p = pathFor(platform);
  const binName = options.binName ?? options.packageName;
  const realpathFn = options.realpath ?? realpathSync;
  const existsFn = options.exists ?? existsSync;
  const isWritableFn = options.isWritable ?? defaultWritable;

  if (options.binPath.trim() === "") {
    return loc("unknown", undefined, undefined, false, "binary path is empty");
  }
  let resolvedBin: string;
  try {
    resolvedBin = realpathFn(options.binPath);
  } catch {
    return loc("unknown", undefined, undefined, false, "binary path could not be resolved");
  }

  const pkgDir = walkForPackage(
    p.dirname(resolvedBin),
    options.packageName,
    platform,
    existsFn,
    options.exists !== undefined,
  )?.directory;
  if (pkgDir === undefined) {
    return loc("unknown", undefined, undefined, false, "no matching package.json found above binary");
  }

  const normalized = normPath(pkgDir, platform);
  const nm = findNodeModules(pkgDir, options.packageName, platform);
  const parentDir = p.dirname(pkgDir);

  if (EPHEMERAL_RE.test(normalized)) {
    return loc("npx", pkgDir, undefined, false, "ephemeral package runner cache");
  }
  for (const [pattern, kind, detail, checkNm] of MANAGER_PATTERNS) {
    if (pattern.test(normalized)) {
      return loc(kind, pkgDir, undefined, allWritable([pkgDir, parentDir, checkNm ? nm : undefined], isWritableFn), detail);
    }
  }
  const pnpmHome = nonEmptyString(options.env?.["PNPM_HOME"]);
  if (pnpmHome !== undefined && normalized.startsWith(`${normPath(pnpmHome, platform)}global/`)) {
    return loc("pnpm-global", pkgDir, undefined, allWritable([pkgDir, parentDir, nm], isWritableFn), "pnpm global install");
  }
  if (!normalized.includes("/node_modules/") || existsFn(p.join(pkgDir, ".git"))) {
    return loc("local", pkgDir, undefined, false, "source checkout or linked package");
  }
  const npm = npmPrefixFor(pkgDir, options.packageName, platform, binName, existsFn);
  if (npm !== undefined) {
    const binDir = platform === "win32" ? npm.prefix : p.join(npm.prefix, "bin");
    return loc(
      "npm-global",
      pkgDir,
      npm.prefix,
      allWritable([pkgDir, parentDir, npm.nodeModules, binDir], isWritableFn),
      `npm global install under ${npm.prefix}`,
    );
  }
  return loc("local", pkgDir, undefined, false, "project-local node_modules install");
}

export function resolveInstalledVersion(
  binPath: string,
  fallbackPackageDirectory: string | undefined,
  packageName: string,
  realpathFn: (path: string) => string = realpathSync,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  try {
    const fresh = findPackageManifest(pathFor(platform).dirname(realpathFn(binPath)), packageName, platform);
    if (fresh !== undefined) {
      return fresh.version;
    }
  } catch {
    // Fall back to pre-upgrade package directory.
  }
  return fallbackPackageDirectory === undefined ? undefined : readPackageVersion(fallbackPackageDirectory, platform);
}

const MANUAL_PREFIX: Readonly<Record<InstallKind, string>> = {
  "npm-global": "npm install -g",
  "pnpm-global": "pnpm add -g",
  "yarn-global": "yarn global add",
  "bun-global": "bun add -g",
  volta: "volta install",
  npx: "npm install -g",
  local: "npm install -g",
  unknown: "npm install -g",
};

export function manualInstallCommand(kind: InstallKind, packageName: string, version: string): string {
  return `${MANUAL_PREFIX[kind]} ${packageName}@${version}`;
}

export function buildInstallCommand(options: BuildInstallCommandOptions): InstallCommand | undefined {
  const platform = options.platform ?? process.platform;
  const p = pathFor(platform);
  const execPath = options.execPath ?? process.execPath;
  const existsFn = options.exists ?? existsSync;
  const spec = `${options.packageName}@${options.version}`;
  const { registryUrl } = options;
  const display = manualInstallCommand(options.location.kind, options.packageName, options.version);

  switch (options.location.kind) {
    case "npm-global": {
      const { prefix } = options.location;
      if (prefix === undefined) {
        return undefined;
      }
      const args = [
        "install",
        "--global",
        "--prefix",
        prefix,
        spec,
        "--registry",
        registryUrl,
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        "--no-update-notifier",
        "--loglevel=error",
      ];
      if (platform === "win32") {
        const npmCli = [
          p.join(p.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
          p.join(prefix, "node_modules", "npm", "bin", "npm-cli.js"),
        ].find((c) => existsFn(c));
        return npmCli === undefined ? undefined : { file: execPath, args: [npmCli, ...args], registryUrl, display };
      }
      return { file: "npm", args, registryUrl, display };
    }
    case "pnpm-global":
      return { file: "pnpm", args: ["add", "--global", "--ignore-scripts", "--registry", registryUrl, spec], registryUrl, display };
    case "yarn-global":
      return { file: "yarn", args: ["global", "add", "--ignore-scripts", "--registry", registryUrl, spec], registryUrl, display };
    case "bun-global":
      return { file: "bun", args: ["add", "--global", "--ignore-scripts", spec], registryUrl, display };
    case "volta":
      return { file: "volta", args: ["install", spec], registryUrl, display };
    case "npx":
    case "local":
    case "unknown":
      return undefined;
  }
}

function copyCleanEnv(env: NodeJS.ProcessEnv, skip?: (key: string) => boolean): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.includes("\0") && !value.includes("\0") && skip?.(key) !== true) {
      clean[key] = value;
    }
  }
  return clean;
}

export function sanitizeInstallEnv(env: NodeJS.ProcessEnv, registryUrl: string): Record<string, string> {
  return {
    ...copyCleanEnv(env, (k) => SOLTASK_ENV_RE.test(k) || NPM_FOOTGUN_RE.test(k)),
    [ENV_AUTO_UPDATE]: "off",
    npm_config_ignore_scripts: "true",
    npm_config_registry: registryUrl,
  };
}

function lastStderrLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const clean = oneLine((lines[i] ?? "").replace(ANSI_CSI_RE, "")).trim();
    if (clean !== "") {
      return truncate(clean, 300);
    }
  }
  return undefined;
}

export function runInstall(command: InstallCommand, options: RunInstallOptions): Promise<InstallResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  const env = sanitizeInstallEnv(options.env, command.registryUrl);

  return new Promise<InstallResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = options.spawnImpl(command.file, command.args, {
        cwd: tmpdir(),
        env,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, reason: oneLine(errorMessage(err)) });
      return;
    }

    let settled = false;
    let stderrTail = "";
    const finish = (result: InstallResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
      finish({ ok: false, reason: `installer timed out after ${timeoutMs} ms` });
    }, timeoutMs);

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderrTail.length > MAX_STDERR_CHARS) {
        stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
      }
    });
    child.once("error", (err: Error) => finish({ ok: false, reason: oneLine(errorMessage(err)) }));
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = lastStderrLine(stderrTail);
      const status = signal !== null ? `installer terminated by ${signal}` : `installer exited with code ${code ?? 1}`;
      finish({ ok: false, reason: detail === undefined ? status : `${status}: ${detail}` });
    });
  });
}

export function buildReexecArgv(request: Pick<ReexecRequest, "execArgv" | "binPath" | "args">): string[] {
  return [...request.execArgv, request.binPath, ...request.args];
}

export function reexecEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return { ...copyCleanEnv(env), [ENV_REEXEC_MARKER]: "1" };
}

function detectExecve(): ExecveFn | undefined {
  const fn = (process as { execve?: unknown }).execve;
  return typeof fn === "function" ? (fn as ExecveFn).bind(process) : undefined;
}

export function reexecProcess(request: ReexecRequest, overrides: Partial<ReexecRuntime> = {}): Promise<ReexecResult> {
  const runtime: ReexecRuntime = {
    platform: overrides.platform ?? process.platform,
    execve: "execve" in overrides ? overrides.execve : detectExecve(),
    spawnImpl: overrides.spawnImpl ?? spawn,
    onSignal: overrides.onSignal ?? ((s, h) => {
      process.on(s, h);
    }),
    offSignal: overrides.offSignal ?? ((s, h) => {
      process.off(s, h);
    }),
  };

  const argv = buildReexecArgv(request);
  const env = reexecEnvironment(request.env);

  if (runtime.platform !== "win32" && runtime.execve !== undefined) {
    try {
      runtime.execve(request.execPath, [request.execPath, ...argv], env);
    } catch {
      // Fall back to child spawn when execve fails.
    }
  }

  return new Promise<ReexecResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = runtime.spawnImpl(request.execPath, argv, { stdio: "inherit", env });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(errorMessage(err)));
      return;
    }

    let detached = false;
    const forwarders = SIGNALS.map((sig): readonly [NodeJS.Signals, (s: NodeJS.Signals) => void] => {
      const handler = (s: NodeJS.Signals): void => {
        try {
          child.kill(s);
        } catch {
          // Ignore child kill failure.
        }
      };
      runtime.onSignal(sig, handler);
      return [sig, handler];
    });
    const detach = (): void => {
      if (detached) {
        return;
      }
      detached = true;
      for (const [sig, handler] of forwarders) {
        runtime.offSignal(sig, handler);
      }
    };

    child.once("error", (err: Error) => {
      detach();
      reject(err);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      detach();
      if (signal !== null) {
        const sigs: Readonly<Record<string, number>> = osConstants.signals;
        resolve({ exitCode: 128 + (sigs[signal] ?? 0), signal });
        return;
      }
      resolve({ exitCode: code ?? 1 });
    });
  });
}
