import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_INSTALL_TIMEOUT_MS,
  buildInstallCommand,
  buildReexecArgv,
  detectInstallLocation,
  findPackageManifest,
  isUpgradableKind,
  manualInstallCommand,
  readPackageVersion,
  reexecEnvironment,
  reexecProcess,
  resolveInstalledPackage,
  resolveInstalledVersion,
  runInstall,
  sanitizeInstallEnv,
  type SpawnLike,
} from "../src/self-update/install.js";
import { ENV_AUTO_UPDATE, ENV_REEXEC_MARKER, type InstallLocation } from "../src/self-update/policy.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-inst-"));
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

function existsSet(paths: readonly string[], win32 = false): (p: string) => boolean {
  const set = new Set(win32 ? paths.map((p) => p.toLowerCase()) : paths);
  return (p: string) => set.has(win32 ? p.toLowerCase() : p);
}

describe("detectInstallLocation (POSIX and Windows)", () => {
  it("detects POSIX npm-global installs, rejects lib/ with package.json, and deduplicates writability checks", () => {
    const pkgDir = "/opt/prefix/lib/node_modules/soltask";
    const binReal = `${pkgDir}/dist/index.js`;
    const checked: string[] = [];

    const loc = detectInstallLocation({
      binPath: "/opt/prefix/bin/soltask",
      packageName: "soltask",
      platform: "linux",
      realpath: () => binReal,
      exists: existsSet([`${pkgDir}/package.json`]),
      isWritable: (target) => {
        checked.push(target);
        return true;
      },
    });
    expect(loc).toEqual({
      kind: "npm-global",
      packageDirectory: pkgDir,
      prefix: "/opt/prefix",
      writable: true,
      detail: "npm global install under /opt/prefix",
    });
    // No duplicate paths checked for writability.
    expect(new Set(checked).size).toBe(checked.length);
    expect(checked).toContain("/opt/prefix/bin");

    // Negative case: package.json inside parent lib/ indicates project-local install.
    const localWithPkg = detectInstallLocation({
      binPath: "/opt/app/lib/node_modules/soltask/dist/index.js",
      packageName: "soltask",
      platform: "linux",
      realpath: (p) => p,
      exists: existsSet([
        "/opt/app/lib/node_modules/soltask/package.json",
        "/opt/app/lib/package.json",
      ]),
      isWritable: () => true,
    });
    expect(localWithPkg.kind).toBe("local");
  });

  it("detects Windows npm-global installs across AppData, nvm-windows, fnm, Scoop, and custom prefixes", () => {
    const cases: Array<{ name: string; prefix: string; shims: string[] }> = [
      { name: "AppData npm", prefix: "C:\\AppData\\Roaming\\npm", shims: [] },
      { name: "nvm-windows", prefix: "C:\\nvm4w\\nodejs", shims: ["C:\\nvm4w\\nodejs\\soltask.cmd"] },
      { name: "fnm", prefix: "C:\\fnm\\v22\\installation", shims: ["C:\\fnm\\v22\\installation\\npm.cmd"] },
      { name: "Scoop", prefix: "C:\\scoop\\apps\\nodejs\\current", shims: ["C:\\scoop\\apps\\nodejs\\current\\soltask.ps1"] },
      { name: "custom prefix", prefix: "D:\\tools\\node-global", shims: ["D:\\tools\\node-global\\soltask"] },
    ];

    for (const tc of cases) {
      const pkgDir = `${tc.prefix}\\node_modules\\soltask`;
      const loc = detectInstallLocation({
        binPath: `${tc.prefix}\\soltask.cmd`,
        packageName: "soltask",
        platform: "win32",
        realpath: () => `${pkgDir}\\dist\\index.js`,
        exists: existsSet([`${pkgDir}\\package.json`, ...tc.shims], true),
        isWritable: () => true,
      });
      expect(loc.kind, tc.name).toBe("npm-global");
      expect(loc.prefix, tc.name).toBe(tc.prefix);
      expect(loc.writable, tc.name).toBe(true);
    }

    // Negative Windows project-local case: parent has package.json or no sibling shims.
    const projPkg = "C:\\work\\my-app\\node_modules\\soltask";
    expect(
      detectInstallLocation({
        binPath: `${projPkg}\\dist\\index.js`,
        packageName: "soltask",
        platform: "win32",
        realpath: (p) => p,
        exists: existsSet([`${projPkg}\\package.json`, "C:\\work\\my-app\\package.json", "C:\\work\\my-app\\soltask.cmd"], true),
        isWritable: () => true,
      }).kind,
    ).toBe("local");

    expect(
      detectInstallLocation({
        binPath: `${projPkg}\\dist\\index.js`,
        packageName: "soltask",
        platform: "win32",
        realpath: (p) => p,
        exists: existsSet([`${projPkg}\\package.json`], true),
        isWritable: () => true,
      }).kind,
    ).toBe("local");
  });

  it("detects pnpm-global, yarn-global, bun-global, volta, npx/dlx/bunx, local checkout, and unknown", () => {
    // pnpm-global (Linux, macOS, PNPM_HOME, Windows)
    for (const [platform, pkgDir, env] of [
      ["linux", "/opt/home/.local/share/pnpm/global/5/.pnpm/soltask@0.2.1/node_modules/soltask", {}],
      ["darwin", "/opt/home/Library/pnpm/global/5/node_modules/soltask", {}],
      ["linux", "/opt/custom-pnpm/global/5/node_modules/soltask", { PNPM_HOME: "/opt/custom-pnpm" }],
      ["win32", "C:\\AppData\\Local\\pnpm\\global\\5\\node_modules\\soltask", {}],
    ] as const) {
      const sep = platform === "win32" ? "\\" : "/";
      const loc = detectInstallLocation({
        binPath: `${pkgDir}${sep}dist${sep}index.js`,
        packageName: "soltask",
        platform,
        env,
        realpath: (p) => p,
        exists: existsSet([`${pkgDir}${sep}package.json`], platform === "win32"),
        isWritable: () => true,
      });
      expect(loc.kind, pkgDir).toBe("pnpm-global");
      expect(isUpgradableKind(loc.kind)).toBe(true);
    }

    // yarn-global (POSIX & Windows)
    for (const [platform, pkgDir] of [
      ["linux", "/opt/home/.config/yarn/global/node_modules/soltask"],
      ["win32", "C:\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\soltask"],
    ] as const) {
      const sep = platform === "win32" ? "\\" : "/";
      const loc = detectInstallLocation({
        binPath: `${pkgDir}${sep}dist${sep}index.js`,
        packageName: "soltask",
        platform,
        realpath: (p) => p,
        exists: existsSet([`${pkgDir}${sep}package.json`], platform === "win32"),
        isWritable: () => true,
      });
      expect(loc.kind, pkgDir).toBe("yarn-global");
    }

    // bun-global
    expect(
      detectInstallLocation({
        binPath: "/opt/home/.bun/install/global/node_modules/soltask/dist/index.js",
        packageName: "soltask",
        platform: "linux",
        realpath: (p) => p,
        exists: existsSet(["/opt/home/.bun/install/global/node_modules/soltask/package.json"]),
        isWritable: () => true,
      }).kind,
    ).toBe("bun-global");

    // volta (POSIX .volta & Windows Volta)
    for (const [platform, pkgDir] of [
      ["linux", "/opt/home/.volta/tools/image/packages/soltask/lib/node_modules/soltask"],
      ["win32", "C:\\AppData\\Local\\Volta\\tools\\image\\packages\\soltask\\node_modules\\soltask"],
    ] as const) {
      const sep = platform === "win32" ? "\\" : "/";
      expect(
        detectInstallLocation({
          binPath: `${pkgDir}${sep}dist${sep}index.js`,
          packageName: "soltask",
          platform,
          realpath: (p) => p,
          exists: existsSet([`${pkgDir}${sep}package.json`], platform === "win32"),
          isWritable: () => true,
        }).kind,
        pkgDir,
      ).toBe("volta");
    }

    // Ephemeral runners: npx, pnpm dlx, Windows pnpm-cache\dlx, bunx
    for (const [platform, pkgDir] of [
      ["linux", "/opt/home/.npm/_npx/abc123/node_modules/soltask"],
      ["linux", "/opt/home/.cache/pnpm/dlx/xyz/node_modules/soltask"],
      ["win32", "C:\\AppData\\Local\\pnpm-cache\\dlx\\abc123\\node_modules\\soltask"],
      ["linux", "/tmp/dlx-12345/node_modules/soltask"],
      ["linux", "/tmp/bunx-1000-soltask@latest/node_modules/soltask"],
    ] as const) {
      const sep = platform === "win32" ? "\\" : "/";
      const loc = detectInstallLocation({
        binPath: `${pkgDir}${sep}dist${sep}index.js`,
        packageName: "soltask",
        platform,
        realpath: (p) => p,
        exists: existsSet([`${pkgDir}${sep}package.json`], platform === "win32"),
        isWritable: () => true,
      });
      expect(loc.kind, pkgDir).toBe("npx");
      expect(isUpgradableKind(loc.kind)).toBe(false);
    }

    // Source checkout / npm link (not under node_modules)
    expect(
      detectInstallLocation({
        binPath: "/opt/prefix/bin/soltask",
        packageName: "soltask",
        platform: "linux",
        realpath: () => "/opt/repos/soltask/dist/index.js",
        exists: existsSet(["/opt/repos/soltask/package.json"]),
        isWritable: () => true,
      }).kind,
    ).toBe("local");

    // Unknown: realpath throws or no package.json found or foreign package
    expect(
      detectInstallLocation({
        binPath: "/nonexistent/soltask",
        packageName: "soltask",
        realpath: () => {
          throw new Error("ENOENT");
        },
      }).kind,
    ).toBe("unknown");

    expect(
      detectInstallLocation({
        binPath: "   ",
        packageName: "soltask",
      }).kind,
    ).toBe("unknown");

    expect(
      detectInstallLocation({
        binPath: "/opt/random/worker.js",
        packageName: "soltask",
        platform: "linux",
        realpath: (p) => p,
        exists: () => false,
      }).kind,
    ).toBe("unknown");
  });

  it("re-resolves realpath(binPath) in resolveInstalledVersion to detect pnpm-global symlink rotation", () => {
    const root = tempDir();
    const vOld = join(root, ".pnpm", "soltask@0.2.1", "node_modules", "soltask");
    const vNew = join(root, ".pnpm", "soltask@0.3.0", "node_modules", "soltask");
    mkdirSync(join(vOld, "dist"), { recursive: true });
    mkdirSync(join(vNew, "dist"), { recursive: true });
    writeFileSync(join(vOld, "package.json"), JSON.stringify({ name: "soltask", version: "0.2.1" }));
    writeFileSync(join(vOld, "dist", "index.js"), "");
    writeFileSync(join(vNew, "package.json"), JSON.stringify({ name: "soltask", version: "0.3.0" }));
    writeFileSync(join(vNew, "dist", "index.js"), "");

    const binLink = join(root, "bin-soltask");
    symlinkSync(join(vNew, "dist", "index.js"), binLink);

    // Even when passed the stale pre-upgrade packageDirectory (0.2.1), re-resolving binPath finds 0.3.0!
    expect(resolveInstalledPackage(binLink, vOld, "soltask")).toEqual({ directory: vNew, version: "0.3.0" });
    expect(resolveInstalledVersion(binLink, vOld, "soltask")).toBe("0.3.0");
    expect(readPackageVersion(vOld)).toBe("0.2.1");
    expect(findPackageManifest(join(vNew, "dist"), "soltask")).toEqual({ directory: vNew, version: "0.3.0" });

    // Falls back to fallbackPackageDirectory if binPath cannot be resolved.
    expect(resolveInstalledPackage(join(root, "missing-bin"), vOld, "soltask")).toEqual({ directory: vOld, version: "0.2.1" });
    expect(resolveInstalledVersion(join(root, "missing-bin"), vOld, "soltask")).toBe("0.2.1");
    expect(resolveInstalledPackage(join(root, "missing-bin"), undefined, "soltask")).toBeUndefined();
    expect(resolveInstalledVersion(join(root, "missing-bin"), undefined, "soltask")).toBeUndefined();
    expect(resolveInstalledPackage(join(root, "missing-bin"), join(root, "no-such-pkg"), "soltask")).toBeUndefined();
  });

  it("ignores foreign packages on real disk (e.g. test runner worker)", () => {
    const root = tempDir();
    const foreign = join(root, "node_modules", "other-tool");
    mkdirSync(join(foreign, "dist"), { recursive: true });
    writeFileSync(join(foreign, "package.json"), JSON.stringify({ name: "other-tool", version: "1.0.0" }));
    writeFileSync(join(foreign, "dist", "worker.js"), "");

    const loc = detectInstallLocation({
      binPath: join(foreign, "dist", "worker.js"),
      packageName: "soltask",
    });
    expect(loc.kind).toBe("unknown");
  });
});

describe("buildInstallCommand and manualInstallCommand", () => {
  const baseLoc = (kind: InstallLocation["kind"], prefix?: string): InstallLocation => ({
    kind,
    packageDirectory: "/opt/pkg",
    prefix,
    writable: true,
    detail: kind,
  });

  it("passes --ignore-scripts and --registry across supported package managers with zero shell usage", () => {
    const reg = "https://mirror.example.org/npm";

    const npmPosix = buildInstallCommand({
      location: baseLoc("npm-global", "/opt/prefix"),
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "linux",
    });
    expect(npmPosix).toEqual({
      file: "npm",
      args: [
        "install",
        "--global",
        "--prefix",
        "/opt/prefix",
        "soltask@0.3.0",
        "--registry",
        reg,
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        "--no-update-notifier",
        "--loglevel=error",
      ],
      registryUrl: reg,
      display: "npm install -g soltask@0.3.0",
    });

    const pnpmCmd = buildInstallCommand({
      location: baseLoc("pnpm-global"),
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "linux",
    });
    expect(pnpmCmd?.file).toBe("pnpm");
    expect(pnpmCmd?.args).toEqual(["add", "--global", "--ignore-scripts", "--registry", reg, "soltask@0.3.0"]);
    expect(pnpmCmd?.display).toBe("pnpm add -g soltask@0.3.0");

    const yarnCmd = buildInstallCommand({
      location: baseLoc("yarn-global"),
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "linux",
    });
    expect(yarnCmd?.file).toBe("yarn");
    expect(yarnCmd?.args).toEqual(["global", "add", "--ignore-scripts", "--registry", reg, "soltask@0.3.0"]);

    const bunCmd = buildInstallCommand({
      location: baseLoc("bun-global"),
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "linux",
    });
    expect(bunCmd?.file).toBe("bun");
    expect(bunCmd?.args).toEqual(["add", "--global", "--ignore-scripts", "soltask@0.3.0"]);

    const voltaCmd = buildInstallCommand({
      location: baseLoc("volta"),
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "linux",
    });
    expect(voltaCmd?.file).toBe("volta");
    expect(voltaCmd?.args).toEqual(["install", "soltask@0.3.0"]);

    expect(
      buildInstallCommand({
        location: baseLoc("npm-global", undefined),
        packageName: "soltask",
        version: "0.3.0",
        registryUrl: reg,
      }),
    ).toBeUndefined();

    for (const nonUpgradable of ["npx", "local", "unknown"] as const) {
      expect(
        buildInstallCommand({
          location: baseLoc(nonUpgradable),
          packageName: "soltask",
          version: "0.3.0",
          registryUrl: reg,
        }),
      ).toBeUndefined();
      expect(manualInstallCommand(nonUpgradable, "soltask", "0.3.0")).toBe("npm install -g soltask@0.3.0");
    }
  });

  it("resolves Windows npm-cli.js from execPath sibling first, then prefix sibling, else returns undefined", () => {
    const reg = "https://registry.npmjs.org";
    const winLoc = baseLoc("npm-global", "C:\\AppData\\Roaming\\npm");
    const execPath = "C:\\Program Files\\nodejs\\node.exe";
    const execNpmCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    const prefixNpmCli = "C:\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js";

    const fromExec = buildInstallCommand({
      location: winLoc,
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "win32",
      execPath,
      exists: existsSet([execNpmCli, prefixNpmCli], true),
    });
    expect(fromExec?.file).toBe(execPath);
    expect(fromExec?.args[0]).toBe(execNpmCli);
    expect(fromExec?.args).toContain("--ignore-scripts");

    const fromPrefix = buildInstallCommand({
      location: winLoc,
      packageName: "soltask",
      version: "0.3.0",
      registryUrl: reg,
      platform: "win32",
      execPath,
      exists: existsSet([prefixNpmCli], true),
    });
    expect(fromPrefix?.file).toBe(execPath);
    expect(fromPrefix?.args[0]).toBe(prefixNpmCli);

    // When neither npm-cli.js exists on Windows, refuse to fall back to shell-based npm.cmd.
    expect(
      buildInstallCommand({
        location: winLoc,
        packageName: "soltask",
        version: "0.3.0",
        registryUrl: reg,
        platform: "win32",
        execPath,
        exists: () => false,
      }),
    ).toBeUndefined();
  });
});

describe("sanitizeInstallEnv and runInstall", () => {
  it("scrubs all SOLTASK_* secrets and npm footgun env vars while preserving proxy/CA/PATH vars", () => {
    expect(DEFAULT_INSTALL_TIMEOUT_MS).toBe(180_000);
    const clean = sanitizeInstallEnv(
      {
        PATH: "/usr/bin",
        HTTPS_PROXY: "https://proxy.example.com:8443",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem",
        npm_config_userconfig: "/opt/cfg/.npmrc",
        SOLTASK_NSEC: "nsec1secret",
        SOLTASK_COOKIE: "sid=secret",
        SOLTASK_UNLOCK_KEY: "unlock-secret",
        SOLTASK_TOKEN: "tok-secret",
        soltask_future_secret: "leak",
        npm_config_dry_run: "true",
        NPM_CONFIG_DRY_RUN: "true",
        "npm_config_dry-run": "true",
        npm_config_ignore_scripts: "false",
        npm_config_loglevel: "verbose",
        npm_config_offline: "true",
        npm_config_prefer_offline: "true",
        npm_config_fund: "true",
        npm_config_audit: "true",
        npm_config_update_notifier: "true",
        npm_config_registry: "https://old.example.org",
        BAD_NUL: "has\0nul",
        UNDEF: undefined,
        constructor: "polluted",
        prototype: "polluted",
      },
      "https://mirror.example.org",
    );

    expect(clean["PATH"]).toBe("/usr/bin");
    expect(clean["HTTPS_PROXY"]).toBe("https://proxy.example.com:8443");
    expect(clean["NODE_EXTRA_CA_CERTS"]).toBe("/etc/ssl/ca.pem");
    expect(clean["npm_config_userconfig"]).toBe("/opt/cfg/.npmrc");
    expect(clean[ENV_AUTO_UPDATE]).toBe("off");
    expect(clean["npm_config_ignore_scripts"]).toBe("true");
    expect(clean["npm_config_registry"]).toBe("https://mirror.example.org");

    for (const forbidden of [
      "SOLTASK_NSEC",
      "SOLTASK_COOKIE",
      "SOLTASK_UNLOCK_KEY",
      "SOLTASK_TOKEN",
      "soltask_future_secret",
      "npm_config_dry_run",
      "NPM_CONFIG_DRY_RUN",
      "npm_config_dry-run",
      "npm_config_loglevel",
      "npm_config_offline",
      "npm_config_prefer_offline",
      "npm_config_fund",
      "npm_config_audit",
      "npm_config_update_notifier",
      "BAD_NUL",
      "UNDEF",
      "constructor",
      "prototype",
      "__proto__",
    ]) {
      expect(Object.hasOwn(clean, forbidden), forbidden).toBe(false);
    }
  });

  it("drains >128 KiB child stdout and stderr without 64 KiB pipe deadlock", async () => {
    // Real Node subprocess writing 256 KiB to BOTH stdout and stderr.
    const script =
      'process.stdout.write("O".repeat(256 * 1024)); process.stderr.write("E".repeat(256 * 1024) + "\\n");';
    const result = await runInstall(
      {
        file: process.execPath,
        args: ["-e", script],
        registryUrl: "https://registry.npmjs.org",
        display: "test-install",
      },
      {
        env: process.env,
        timeoutMs: 10_000,
        spawnImpl: spawn,
      },
    );
    expect(result).toEqual({ ok: true });

    // Non-zero exit with >128 KiB stderr + ANSI control chars reports sanitized last line cleanly.
    const failScript =
      'process.stderr.write("A".repeat(200 * 1024) + "\\n\\x1b[31mERR! permission denied\\x1b[0m\\n"); process.exitCode = 1;';
    const failRes = await runInstall(
      {
        file: process.execPath,
        args: ["-e", failScript],
        registryUrl: "https://registry.npmjs.org",
        display: "test-install",
      },
      {
        env: process.env,
        timeoutMs: 10_000,
        spawnImpl: spawn,
      },
    );
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.reason).toContain("ERR! permission denied");
      expect(failRes.reason).not.toContain("\x1b");
    }
  });

  it("passes safe spawn options (no shell, tmpdir cwd, windowsHide, ignore/ignore/pipe) and handles timeout and spawn errors", async () => {
    let seenOpts: Parameters<SpawnLike>[2] | undefined;
    const mockSpawn: SpawnLike = (_cmd, _args, opts) => {
      seenOpts = opts;
      const child = new EventEmitter() as ChildProcess;
      const stderr = new PassThrough();
      (child as unknown as { stderr: PassThrough }).stderr = stderr;
      queueMicrotask(() => {
        stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    };

    const ok = await runInstall(
      { file: "npm", args: ["install"], registryUrl: "https://registry.npmjs.org", display: "npm" },
      { env: { PATH: "/usr/bin", SOLTASK_TOKEN: "secret" }, spawnImpl: mockSpawn },
    );
    expect(ok).toEqual({ ok: true });
    expect(seenOpts?.cwd).toBe(tmpdir());
    expect(seenOpts?.stdio).toEqual(["ignore", "ignore", "pipe"]);
    expect(seenOpts?.windowsHide).toBe(true);
    expect(seenOpts?.shell).toBeUndefined();
    expect(seenOpts?.env?.["SOLTASK_TOKEN"]).toBeUndefined();

    // Timeout sends SIGKILL.
    let killedWith: NodeJS.Signals | number | undefined;
    const hangingSpawn: SpawnLike = () => {
      const child = new EventEmitter() as ChildProcess;
      (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
      child.kill = ((sig?: NodeJS.Signals | number) => {
        killedWith = sig;
        return true;
      }) as ChildProcess["kill"];
      return child;
    };
    const timedOut = await runInstall(
      { file: "npm", args: ["install"], registryUrl: "https://registry.npmjs.org", display: "npm" },
      { env: {}, timeoutMs: 25, spawnImpl: hangingSpawn },
    );
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.reason).toContain("timed out");
    }
    expect(killedWith).toBe("SIGKILL");

    // Child terminated by signal reports signal name.
    const sigSpawn: SpawnLike = () => {
      const child = new EventEmitter() as ChildProcess;
      queueMicrotask(() => child.emit("close", null, "SIGKILL"));
      return child;
    };
    const sigRes = await runInstall(
      { file: "npm", args: [], registryUrl: "https://registry.npmjs.org", display: "npm" },
      { env: {}, spawnImpl: sigSpawn },
    );
    expect(sigRes).toEqual({ ok: false, reason: "installer terminated by SIGKILL" });

    // Async error event and synchronous throw are handled without rejecting.
    const errSpawn: SpawnLike = () => {
      const child = new EventEmitter() as ChildProcess;
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    };
    const errRes = await runInstall(
      { file: "npm", args: [], registryUrl: "https://registry.npmjs.org", display: "npm" },
      { env: {}, spawnImpl: errSpawn },
    );
    expect(errRes).toEqual({ ok: false, reason: "spawn ENOENT" });

    const throwSpawn: SpawnLike = () => {
      throw new Error("EACCES");
    };
    const throwRes = await runInstall(
      { file: "npm", args: [], registryUrl: "https://registry.npmjs.org", display: "npm" },
      { env: {}, spawnImpl: throwSpawn },
    );
    expect(throwRes).toEqual({ ok: false, reason: "EACCES" });
  });
});

describe("reexecProcess", () => {
  it("strips undefined and NUL env entries and sets SOLTASK_SELF_UPDATE_REEXEC=1", () => {
    const clean = reexecEnvironment({
      PATH: "/usr/bin",
      EMPTY: "",
      UNDEF: undefined,
      BAD_VAL: "abc\0def",
      "BAD\0KEY": "val",
    });
    expect(clean).toEqual({
      PATH: "/usr/bin",
      EMPTY: "",
      [ENV_REEXEC_MARKER]: "1",
    });

    expect(
      buildReexecArgv({
        execArgv: ["--no-warnings"],
        binPath: "/opt/prefix/bin/soltask",
        args: ["templates", "--json"],
      }),
    ).toEqual(["--no-warnings", "/opt/prefix/bin/soltask", "templates", "--json"]);
  });

  it("calls POSIX execve with [execPath, ...argv] and sanitized env, falling back to spawn on execve error or win32", async () => {
    let execveCall: { file: string; args: readonly string[]; env: Record<string, string> } | undefined;
    const stopSentinel = new Error("execve-replaced");

    await expect(
      reexecProcess(
        {
          execPath: "/usr/bin/node",
          execArgv: [],
          binPath: "/opt/prefix/bin/soltask",
          args: ["templates", "--json"],
          env: { PATH: "/usr/bin", DROP_ME: undefined },
        },
        {
          platform: "linux",
          execve: (file, args, env) => {
            execveCall = { file, args, env };
            // Simulate execve error -> falls back to spawn below unless we inspect execveCall.
            throw stopSentinel;
          },
          spawnImpl: () => {
            throw new Error("spawn-fallback-reached");
          },
        },
      ),
    ).rejects.toThrow("spawn-fallback-reached");

    expect(execveCall).toEqual({
      file: "/usr/bin/node",
      args: ["/usr/bin/node", "/opt/prefix/bin/soltask", "templates", "--json"],
      env: { PATH: "/usr/bin", [ENV_REEXEC_MARKER]: "1" },
    });

    // Fallback spawn on win32 forwards signals, detaches handlers, and returns { exitCode } without process.exit.
    const listeners = new Map<NodeJS.Signals, Set<(sig: NodeJS.Signals) => void>>();
    const forwarded: Array<NodeJS.Signals | number | undefined> = [];
    let spawnCalled = false;

    const result = await reexecProcess(
      {
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        execArgv: [],
        binPath: "C:\\AppData\\Roaming\\npm\\node_modules\\soltask\\dist\\index.js",
        args: ["whoami"],
        env: { PATH: "C:\\Windows" },
      },
      {
        platform: "win32",
        execve: () => {
          throw new Error("must not call execve on win32");
        },
        onSignal: (sig, fn) => {
          const set = listeners.get(sig) ?? new Set();
          set.add(fn);
          listeners.set(sig, set);
        },
        offSignal: (sig, fn) => {
          listeners.get(sig)?.delete(fn);
        },
        spawnImpl: () => {
          spawnCalled = true;
          const child = new EventEmitter() as ChildProcess;
          child.kill = ((sig?: NodeJS.Signals | number) => {
            forwarded.push(sig);
            return true;
          }) as ChildProcess["kill"];
          queueMicrotask(() => {
            for (const fn of listeners.get("SIGINT") ?? []) {
              fn("SIGINT");
            }
            child.emit("exit", 42, null);
          });
          return child;
        },
      },
    );

    expect(spawnCalled).toBe(true);
    expect(result).toEqual({ exitCode: 42 });
    expect(forwarded).toEqual(["SIGINT"]);
    // All signal handlers detached after child exit.
    for (const set of listeners.values()) {
      expect(set.size).toBe(0);
    }

    // Signal exit resolves to 128 + signal number.
    const sigRes = await reexecProcess(
      {
        execPath: "/usr/bin/node",
        execArgv: [],
        binPath: "/opt/bin/soltask",
        args: [],
        env: {},
      },
      {
        platform: "linux",
        execve: undefined,
        onSignal: () => undefined,
        offSignal: () => undefined,
        spawnImpl: () => {
          const child = new EventEmitter() as ChildProcess;
          queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
          return child;
        },
      },
    );
    expect(sigRes).toEqual({ exitCode: 128 + osConstants.signals.SIGTERM, signal: "SIGTERM" });

    // Child error event rejects cleanly and detaches signal handlers.
    const errListeners = new Map<NodeJS.Signals, Set<(sig: NodeJS.Signals) => void>>();
    await expect(
      reexecProcess(
        { execPath: "/usr/bin/node", execArgv: [], binPath: "/opt/bin/soltask", args: [], env: {} },
        {
          platform: "linux",
          execve: undefined,
          onSignal: (sig, fn) => {
            const set = errListeners.get(sig) ?? new Set();
            set.add(fn);
            errListeners.set(sig, set);
          },
          offSignal: (sig, fn) => {
            errListeners.get(sig)?.delete(fn);
          },
          spawnImpl: () => {
            const child = new EventEmitter() as ChildProcess;
            queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
            return child;
          },
        },
      ),
    ).rejects.toThrow("spawn ENOENT");
    for (const set of errListeners.values()) {
      expect(set.size).toBe(0);
    }
  });
});
