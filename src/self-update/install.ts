import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, realpathSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { readBoundedUtf8 } from "../fsutil.js";
import { errorMessage, isObject, nonEmptyString, oneLine, truncate } from "../util.js";
import { ENV_AUTO_UPDATE, ENV_REEXEC_MARKER, trimTrailingSlashes, type InstallKind, type InstallLocation } from "./policy.js";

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
const EPHEMERAL_RE = /(?:^|\/)(?:_npx|pnpm(?:-cache)?\/dlx|dlx-[^/]+|bunx-[^/]+)\//;
const MANAGERS: ReadonlyArray<readonly [RegExp, InstallKind, string, boolean]> = [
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
const PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const UPGRADABLE: ReadonlySet<InstallKind> = new Set(["npm-global", "pnpm-global", "yarn-global", "bun-global", "volta"]);

const pathFor = (platform: NodeJS.Platform): typeof posix => (platform === "win32" ? win32 : posix);
const loc = (
  kind: InstallKind,
  detail: string,
  packageDirectory?: string,
  writable = false,
  prefix?: string,
): InstallLocation => ({ kind, packageDirectory, prefix, writable, detail });

export const isUpgradableKind = (kind: InstallKind): boolean => UPGRADABLE.has(kind);

function normPath(path: string, platform: NodeJS.Platform): string {
  const s = trimTrailingSlashes(path.replaceAll("\\", "/"));
  return `${platform === "win32" ? s.toLowerCase() : s}/`;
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

export const readPackageVersion = (packageDirectory: string, platform: NodeJS.Platform = process.platform): string | undefined =>
  readManifest(pathFor(platform).join(packageDirectory, "package.json"))?.version;

function walkForPackage(
  startDir: string,
  packageName: string,
  platform: NodeJS.Platform,
  existsFn: (path: string) => boolean,
  customExists: boolean,
): { readonly directory: string; readonly version: string | undefined } | undefined {
  const p = pathFor(platform);
  for (let cur = startDir, i = 0; i < 64; i += 1) {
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
  const cand = packageName.startsWith("@") && packageName.includes("/") ? p.dirname(p.dirname(pkgDir)) : p.dirname(pkgDir);
  const base = p.basename(cand);
  return (platform === "win32" ? base.toLowerCase() === "node_modules" : base === "node_modules") ? cand : undefined;
}

export function detectInstallLocation(options: DetectInstallLocationOptions): InstallLocation {
  const platform = options.platform ?? process.platform;
  const p = pathFor(platform);
  const binName = options.binName ?? options.packageName;
  const realpathFn = options.realpath ?? realpathSync;
  const existsFn = options.exists ?? existsSync;
  const isWritableFn = options.isWritable ?? defaultWritable;

  if (options.binPath.trim() === "") {
    return loc("unknown", "binary path is empty");
  }
  let resolvedBin: string;
  try {
    resolvedBin = realpathFn(options.binPath);
  } catch {
    return loc("unknown", "binary path could not be resolved");
  }

  const pkgDir = walkForPackage(p.dirname(resolvedBin), options.packageName, platform, existsFn, options.exists !== undefined)?.directory;
  if (pkgDir === undefined) {
    return loc("unknown", "no matching package.json found above binary");
  }

  const normalized = normPath(pkgDir, platform);
  const nm = findNodeModules(pkgDir, options.packageName, platform);
  const parentDir = p.dirname(pkgDir);
  const writable = (...extra: (string | undefined)[]): boolean => {
    const unique = new Set([pkgDir, parentDir, ...extra].filter((t): t is string => t !== undefined && t !== ""));
    return unique.size > 0 && [...unique].every((t) => isWritableFn(t));
  };

  if (EPHEMERAL_RE.test(normalized)) {
    return loc("npx", "ephemeral package runner cache", pkgDir);
  }
  for (const [pattern, kind, detail, checkNm] of MANAGERS) {
    if (pattern.test(normalized)) {
      return loc(kind, detail, pkgDir, writable(checkNm ? nm : undefined));
    }
  }
  const pnpmHome = nonEmptyString(options.env?.["PNPM_HOME"]);
  if (pnpmHome !== undefined && normalized.startsWith(`${normPath(pnpmHome, platform)}global/`)) {
    return loc("pnpm-global", "pnpm global install", pkgDir, writable(nm));
  }
  if (!normalized.includes("/node_modules/") || existsFn(p.join(pkgDir, ".git"))) {
    return loc("local", "source checkout or linked package", pkgDir);
  }
  if (nm !== undefined && !existsFn(p.join(p.dirname(nm), "package.json"))) {
    const parent = p.dirname(nm);
    const winShims = [`${binName}.cmd`, `${binName}.ps1`, binName, "npm.cmd", "npm"];
    const prefix =
      platform === "win32"
        ? p.basename(parent).toLowerCase() === "npm" || winShims.some((s) => existsFn(p.join(parent, s)))
          ? parent
          : undefined
        : p.basename(parent) === "lib"
          ? p.dirname(parent)
          : undefined;
    if (prefix !== undefined) {
      return loc("npm-global", `npm global install under ${prefix}`, pkgDir, writable(nm, platform === "win32" ? prefix : p.join(prefix, "bin")), prefix);
    }
  }
  return loc("local", "project-local node_modules install", pkgDir);
}

export function resolveInstalledPackage(
  binPath: string,
  fallbackPackageDirectory: string | undefined,
  packageName: string,
  realpathFn: (path: string) => string = realpathSync,
  platform: NodeJS.Platform = process.platform,
): { readonly directory: string; readonly version: string } | undefined {
  try {
    const fresh = findPackageManifest(pathFor(platform).dirname(realpathFn(binPath)), packageName, platform);
    if (fresh !== undefined) {
      return fresh;
    }
  } catch {
    // Fall back to pre-upgrade package directory.
  }
  if (fallbackPackageDirectory === undefined) {
    return undefined;
  }
  const version = readPackageVersion(fallbackPackageDirectory, platform);
  return version === undefined ? undefined : { directory: fallbackPackageDirectory, version };
}

export function resolveInstalledVersion(
  binPath: string,
  fallbackPackageDirectory: string | undefined,
  packageName: string,
  realpathFn: (path: string) => string = realpathSync,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return resolveInstalledPackage(binPath, fallbackPackageDirectory, packageName, realpathFn, platform)?.version;
}

const MANUAL_OVERRIDES: ReadonlyMap<InstallKind, string> = new Map([
  ["pnpm-global", "pnpm add -g"],
  ["yarn-global", "yarn global add"],
  ["bun-global", "bun add -g"],
  ["volta", "volta install"],
]);

export const manualInstallCommand = (kind: InstallKind, packageName: string, version: string): string =>
  `${MANUAL_OVERRIDES.get(kind) ?? "npm install -g"} ${packageName}@${version}`;

export function buildInstallCommand(options: BuildInstallCommandOptions): InstallCommand | undefined {
  const { location, packageName, version, registryUrl } = options;
  const platform = options.platform ?? process.platform;
  const p = pathFor(platform);
  const execPath = options.execPath ?? process.execPath;
  const existsFn = options.exists ?? existsSync;
  const spec = `${packageName}@${version}`;
  const display = manualInstallCommand(location.kind, packageName, version);
  const cmd = (file: string, args: readonly string[]): InstallCommand => ({ file, args, registryUrl, display });
  const regFlags = ["--ignore-scripts", "--registry", registryUrl, spec];

  switch (location.kind) {
    case "npm-global": {
      const { prefix } = location;
      if (prefix === undefined) {
        return undefined;
      }
      const args = [
        "install", "--global", "--prefix", prefix, spec, "--registry", registryUrl,
        "--ignore-scripts", "--no-fund", "--no-audit", "--no-update-notifier", "--loglevel=error",
      ];
      if (platform === "win32") {
        const npmCli = [p.dirname(execPath), prefix]
          .map((base) => p.join(base, "node_modules", "npm", "bin", "npm-cli.js"))
          .find((c) => existsFn(c));
        return npmCli === undefined ? undefined : cmd(execPath, [npmCli, ...args]);
      }
      return cmd("npm", args);
    }
    case "pnpm-global":
      return cmd("pnpm", ["add", "--global", ...regFlags]);
    case "yarn-global":
      return cmd("yarn", ["global", "add", ...regFlags]);
    case "bun-global":
      return cmd("bun", ["add", "--global", "--ignore-scripts", spec]);
    case "volta":
      return cmd("volta", ["install", spec]);
    case "npx":
    case "local":
    case "unknown":
      return undefined;
  }
}

const copyCleanEnv = (env: NodeJS.ProcessEnv, skip?: (key: string) => boolean): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !PROTO_KEYS.has(entry[0]) &&
        !entry[0].includes("\0") &&
        !entry[1].includes("\0") &&
        skip?.(entry[0]) !== true,
    ),
  );

export const sanitizeInstallEnv = (env: NodeJS.ProcessEnv, registryUrl: string): Record<string, string> => ({
  ...copyCleanEnv(env, (k) => SOLTASK_ENV_RE.test(k) || NPM_FOOTGUN_RE.test(k)),
  [ENV_AUTO_UPDATE]: "off",
  npm_config_ignore_scripts: "true",
  npm_config_registry: registryUrl,
});

function lastStderrLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/).reverse()) {
    const clean = oneLine(raw.replace(ANSI_CSI_RE, "")).trim();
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
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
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
      stderrTail = (stderrTail + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-MAX_STDERR_CHARS);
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

export const buildReexecArgv = (request: Pick<ReexecRequest, "execArgv" | "binPath" | "args">): string[] => [
  ...request.execArgv,
  request.binPath,
  ...request.args,
];

export const reexecEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> => ({
  ...copyCleanEnv(env),
  [ENV_REEXEC_MARKER]: "1",
});

export function reexecProcess(request: ReexecRequest, overrides: Partial<ReexecRuntime> = {}): Promise<ReexecResult> {
  const procExecve = (process as { execve?: unknown }).execve;
  const runtime: ReexecRuntime = {
    platform: overrides.platform ?? process.platform,
    execve: "execve" in overrides ? overrides.execve : typeof procExecve === "function" ? (procExecve as ExecveFn).bind(process) : undefined,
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
    const forward = (s: NodeJS.Signals): void => {
      try {
        child.kill(s);
      } catch {
        // Ignore child kill failure.
      }
    };
    for (const sig of SIGNALS) {
      runtime.onSignal(sig, forward);
    }
    const detach = (): void => {
      if (!detached) {
        detached = true;
        for (const sig of SIGNALS) {
          runtime.offSignal(sig, forward);
        }
      }
    };

    child.once("error", (err: Error) => {
      detach();
      reject(err);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      detach();
      const sigs: Readonly<Record<string, number>> = osConstants.signals;
      resolve(signal !== null ? { exitCode: 128 + (sigs[signal] ?? 0), signal } : { exitCode: code ?? 1 });
    });
  });
}
