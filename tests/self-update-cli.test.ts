import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import type { SpawnLike } from "../src/self-update/install.js";
import { ENV_AUTO_UPDATE, ENV_REEXEC_MARKER, ENV_UPDATE_DEBUG } from "../src/self-update/policy.js";
import type { SelfUpdateRuntime } from "../src/self-update/run.js";
import { readUpdateState, updateStatePath } from "../src/self-update/state.js";
import { VERSION } from "../src/version.js";
import { Sandbox, run } from "./helpers/run-cli.js";

const extraDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-cli-upd-"));
  extraDirs.push(dir);
  return dir;
}

interface GlobalInstallFixture {
  readonly root: string;
  readonly binPath: string;
  readonly pkgDir: string;
  readonly homeDir: string;
  readonly setVersion: (version: string) => void;
}

function makeGlobalInstall(initialVersion = VERSION): GlobalInstallFixture {
  const root = tempDir();
  const prefix = join(root, "prefix");
  const isWin = process.platform === "win32";
  const pkgDir = isWin ? join(prefix, "node_modules", "soltask") : join(prefix, "lib", "node_modules", "soltask");
  const homeDir = join(root, "home");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const setVersion = (version: string): void => {
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "soltask", version }));
  };
  setVersion(initialVersion);
  writeFileSync(join(pkgDir, "dist", "index.js"), "#!/usr/bin/env node\n");

  let binPath: string;
  if (isWin) {
    writeFileSync(join(prefix, "soltask.cmd"), "@echo off\r\n");
    const npmBinDir = join(prefix, "node_modules", "npm", "bin");
    mkdirSync(npmBinDir, { recursive: true });
    writeFileSync(join(npmBinDir, "npm-cli.js"), "");
    binPath = join(pkgDir, "dist", "index.js");
  } else {
    const binDir = join(prefix, "bin");
    mkdirSync(binDir, { recursive: true });
    binPath = join(binDir, "soltask");
    symlinkSync(join(pkgDir, "dist", "index.js"), binPath);
  }
  return { root, binPath, pkgDir, homeDir, setVersion };
}

function mockSpawn(onRun: () => { code: number; stderr?: string }): SpawnLike {
  return () => {
    const child = new EventEmitter() as ChildProcess;
    const stderr = new PassThrough();
    (child as unknown as { stderr: PassThrough }).stderr = stderr;
    queueMicrotask(() => {
      const outcome = onRun();
      if (outcome.stderr !== undefined) {
        stderr.write(outcome.stderr);
      }
      stderr.end();
      child.emit("close", outcome.code, null);
    });
    return child;
  };
}

function runtimeFor(fixture: GlobalInstallFixture, overrides: Partial<SelfUpdateRuntime> = {}): Partial<SelfUpdateRuntime> {
  return {
    binPath: fixture.binPath,
    execPath: process.execPath,
    execArgv: [],
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    hostname: () => "testhost",
    now: () => new Date("2026-12-07T00:00:00.000Z"),
    checkTimeoutMs: 1_000,
    installTimeoutMs: 5_000,
    ...overrides,
  };
}

describe("soltask self-update command", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = new Sandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
    while (extraDirs.length > 0) {
      const dir = extraDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("registers self-update in help output and validates flags and positionals", async () => {
    const rootHelp = await run(["--help"], sandbox);
    expect(rootHelp.code).toBe(EXIT_OK);
    expect(rootHelp.stdout).toContain("self-update");

    const cmdHelp = await run(["self-update", "--help"], sandbox);
    expect(cmdHelp.code).toBe(EXIT_OK);
    expect(cmdHelp.stdout).toContain("Usage: soltask [global options] self-update [--check]");
    expect(cmdHelp.stdout).toContain("--check");
    expect(cmdHelp.stdout).toContain("--dry-run");
    expect(cmdHelp.stdout).toContain("--json");

    const helpCmd = await run(["help", "self-update"], sandbox);
    expect(helpCmd.code).toBe(EXIT_OK);
    expect(helpCmd.stdout).toContain("--check");

    const extraPos = await run(["self-update", "extra"], sandbox);
    expect(extraPos.code).toBe(EXIT_VALIDATION);
    expect(extraPos.stderr).toContain("Usage:");

    const bogusFlag = await run(["self-update", "--bogus"], sandbox);
    expect(bogusFlag.code).toBe(EXIT_VALIDATION);
    expect(bogusFlag.stderr).toContain("--help");
  });

  it("reports current version in text and JSON modes with exactly 1 HTTP request and custom --config isolation", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let fetches = 0;
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: VERSION }), { status: 200 }));
    };

    const customCfg = join(sandbox.dir, "custom-profile", "config.json");
    const textRes = await run(["self-update", "--config", customCfg], sandbox, {
      selfUpdate: runtimeFor(fixture, { fetchImpl }),
    });
    expect(textRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(1);
    expect(textRes.stdout).toContain("package=soltask");
    expect(textRes.stdout).toContain(`installed=${VERSION}`);
    expect(textRes.stdout).toContain(`latest=${VERSION}`);
    expect(textRes.stdout).toContain(`state=${updateStatePath(customCfg, sandbox.dir)}`);
    expect(textRes.stdout).toContain(`result=current (${VERSION})`);
    expect(readUpdateState(updateStatePath(customCfg, sandbox.dir)).latest).toBe(VERSION);

    const jsonRes = await run(["self-update", "--config", customCfg, "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, { fetchImpl }),
    });
    expect(jsonRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(2);
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      ok: true,
      action: "self-update",
      mode: "install",
      dry_run: false,
      package: "soltask",
      installed: VERSION,
      latest: VERSION,
      check_error: null,
      update_available: false,
      would_install: false,
      result: "current",
      state_path: updateStatePath(customCfg, sandbox.dir),
    });
  });

  it("upgrades in live install mode with exactly 1 HTTP request, no re-exec, pure JSON stdout, and notices on stderr", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let fetches = 0;
    let reexecCalled = false;

    const res = await run(["self-update", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => {
          fetches += 1;
          return Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 }));
        },
        spawnImpl: mockSpawn(() => {
          fixture.setVersion("9.9.9");
          return { code: 0 };
        }),
        reexecImpl: () => {
          reexecCalled = true;
          return Promise.resolve({ exitCode: 0 });
        },
      }),
    });

    expect(res.code).toBe(EXIT_OK);
    expect(fetches).toBe(1);
    expect(reexecCalled).toBe(false);
    expect(res.stderr).toContain(`updating soltask ${VERSION} -> 9.9.9`);
    expect(res.stderr).toContain(`updated soltask ${VERSION} -> 9.9.9`);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: true,
      action: "self-update",
      mode: "install",
      dry_run: false,
      package: "soltask",
      installed: VERSION,
      latest: "9.9.9",
      check_error: null,
      update_available: true,
      would_install: true,
      install_command: "npm install -g soltask@9.9.9",
      result: "updated",
      message: `updated ${VERSION} -> 9.9.9`,
      from: VERSION,
      to: "9.9.9",
    });
  });

  it("supports --check across current, update-available, and registry error without writing state", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let fetches = 0;

    // 1. Update available (text)
    const availText = await run(["self-update", "--check"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => {
          fetches += 1;
          return Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 }));
        },
      }),
    });
    expect(availText.code).toBe(EXIT_OK);
    expect(fetches).toBe(1);
    expect(availText.stdout).toContain("latest=9.9.9");
    expect(availText.stdout).toContain("result=update-available");
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);

    // 2. Update available (JSON)
    const availJson = await run(["self-update", "--check", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => {
          fetches += 1;
          return Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 }));
        },
      }),
    });
    expect(availJson.code).toBe(EXIT_OK);
    expect(fetches).toBe(2);
    expect(JSON.parse(availJson.stdout)).toMatchObject({
      ok: true,
      mode: "check",
      update_available: true,
      would_install: true,
      install_command: "npm install -g soltask@9.9.9",
      result: "update-available",
    });
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);

    // 3. Current (text)
    const curText = await run(["self-update", "--check"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: VERSION }), { status: 200 })),
      }),
    });
    expect(curText.code).toBe(EXIT_OK);
    expect(curText.stdout).toContain("result=current");

    // 4. Registry failure -> exit 1, result=unknown, zero disk writes
    const errText = await run(["self-update", "--check"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.reject(new Error("registry unreachable")),
      }),
    });
    expect(errText.code).toBe(EXIT_RUNTIME);
    expect(errText.stdout).toContain("latest=unknown (registry unreachable)");
    expect(errText.stdout).toContain("result=unknown");

    const errJson = await run(["self-update", "--check", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.reject(new Error("registry unreachable")),
      }),
    });
    expect(errJson.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(errJson.stdout)).toMatchObject({
      ok: false,
      error: "update_check_failed",
      exit_code: EXIT_RUNTIME,
      mode: "check",
      latest: null,
      check_error: "registry unreachable",
      result: "unknown",
    });
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);
  });

  it("supports --dry-run preview without spawning installers or mutating state", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let spawned = false;
    const spawnImpl = mockSpawn(() => {
      spawned = true;
      return { code: 0 };
    });

    // Would install
    const preview = await run(["self-update", "--dry-run"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
        spawnImpl,
      }),
    });
    expect(preview.code).toBe(EXIT_OK);
    expect(spawned).toBe(false);
    expect(preview.stdout).toContain(`result=dry-run (would install ${VERSION} -> 9.9.9 via: npm install -g soltask@9.9.9)`);
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);

    // JSON preview
    const previewJson = await run(["self-update", "--dry-run", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
        spawnImpl,
      }),
    });
    expect(previewJson.code).toBe(EXIT_OK);
    expect(JSON.parse(previewJson.stdout)).toMatchObject({
      ok: true,
      mode: "dry-run",
      dry_run: true,
      update_available: true,
      would_install: true,
      result: "dry-run",
      install_command: "npm install -g soltask@9.9.9",
    });

    // Current dry-run
    const currentDry = await run(["self-update", "--dry-run"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: VERSION }), { status: 200 })),
      }),
    });
    expect(currentDry.code).toBe(EXIT_OK);
    expect(currentDry.stdout).toContain(`result=dry-run (current: ${VERSION} is the newest release)`);

    // Would not install (local checkout)
    const localDry = await run(["self-update", "--dry-run"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        platform: "linux",
        binPath: "/opt/repos/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/repos/soltask/package.json",
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(localDry.code).toBe(EXIT_OK);
    expect(localDry.stdout).toContain("result=dry-run (would not install:");

    // Registry failure under --dry-run -> exit 1
    const failedDry = await run(["self-update", "--dry-run", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.reject(new Error("dns timeout")),
      }),
    });
    expect(failedDry.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(failedDry.stdout)).toMatchObject({
      ok: false,
      mode: "dry-run",
      result: "failed",
      exit_code: EXIT_RUNTIME,
    });
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);
  });

  it("handles local checkout, npx runner, read-only install, install failure, and macOS/Windows layouts cleanly", async () => {
    const fixture = makeGlobalInstall(VERSION);

    // Local checkout -> skipped (exit 0)
    const localRes = await run(["self-update", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        platform: "linux",
        binPath: "/opt/repos/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/repos/soltask/package.json",
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(localRes.code).toBe(EXIT_OK);
    expect(JSON.parse(localRes.stdout)).toMatchObject({
      ok: true,
      result: "skipped",
      would_install: false,
      install: { kind: "local" },
    });

    // npx ephemeral runner -> skipped (exit 0)
    const npxRes = await run(["self-update", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        platform: "linux",
        binPath: "/opt/cache/_npx/abc123/node_modules/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/cache/_npx/abc123/node_modules/soltask/package.json",
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(npxRes.code).toBe(EXIT_OK);
    expect(JSON.parse(npxRes.stdout)).toMatchObject({
      ok: true,
      result: "skipped",
      would_install: false,
      install: { kind: "npx" },
    });

    // Read-only global install -> notified (exit 0) with stderr notice
    const roRes = await run(["self-update", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        isWritable: () => false,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(roRes.code).toBe(EXIT_OK);
    expect(roRes.stderr).toContain("update available");
    expect(JSON.parse(roRes.stdout)).toMatchObject({
      ok: true,
      result: "notified",
      would_install: false,
      manual_command: "npm install -g soltask@9.9.9",
    });

    // Installer failure -> exit 1 with structured error payload
    const failRes = await run(["self-update", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
        spawnImpl: mockSpawn(() => ({ code: 1, stderr: "ERR! permission denied\n" })),
      }),
    });
    expect(failRes.code).toBe(EXIT_RUNTIME);
    expect(failRes.stderr).toContain("update to 9.9.9 failed");
    expect(JSON.parse(failRes.stdout)).toMatchObject({
      ok: false,
      error: "self_update_failed",
      exit_code: EXIT_RUNTIME,
      result: "failed",
      manual_command: "npm install -g soltask@9.9.9",
    });

    // macOS pnpm-global layout (--check --json)
    const macRes = await run(["self-update", "--check", "--json"], sandbox, {
      platform: "darwin",
      selfUpdate: runtimeFor(fixture, {
        platform: "darwin",
        binPath: "/opt/pnpm/global/5/.pnpm/soltask@0.2.1/node_modules/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/pnpm/global/5/.pnpm/soltask@0.2.1/node_modules/soltask/package.json",
        isWritable: () => true,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(macRes.code).toBe(EXIT_OK);
    expect(JSON.parse(macRes.stdout)).toMatchObject({
      ok: true,
      install: { kind: "pnpm-global", writable: true },
      would_install: true,
      install_command: "pnpm add -g soltask@9.9.9",
    });

    // Windows %APPDATA%\npm layout without npm-cli.js -> notified preview
    const winRes = await run(["self-update", "--check", "--json"], sandbox, {
      platform: "win32",
      selfUpdate: runtimeFor(fixture, {
        platform: "win32",
        binPath: "C:\\AppData\\Roaming\\npm\\soltask.cmd",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        realpath: () => "C:\\AppData\\Roaming\\npm\\node_modules\\soltask\\dist\\index.js",
        exists: (p) => p.toLowerCase() === "c:\\appdata\\roaming\\npm\\node_modules\\soltask\\package.json",
        isWritable: () => true,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(winRes.code).toBe(EXIT_OK);
    expect(JSON.parse(winRes.stdout)).toMatchObject({
      ok: true,
      install: { kind: "npm-global", writable: true },
      would_install: false,
      install_command: "npm install -g soltask@9.9.9",
    });
  });
});

describe("automatic pre-command update hook in runCli", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = new Sandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
    while (extraDirs.length > 0) {
      const dir = extraDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("upgrades and returns re-exec child exitCode without executing the command handler a second time", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let apiCalls = 0;
    let reexecArgs: readonly string[] = [];

    const res = await run(["list", "--json"], sandbox, {
      env: { SOLTASK_SERVER: "https://board.example.com", SOLTASK_TOKEN: "tok_example123" },
      clientOptions: {
        fetchFn: () => {
          apiCalls += 1;
          return Promise.resolve(new Response(JSON.stringify({ tasks: [] }), { status: 200 }));
        },
      },
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          fixture.setVersion("9.9.9");
          return { code: 0 };
        }),
        reexecImpl: (req) => {
          reexecArgs = req.args;
          return Promise.resolve({ exitCode: 42 });
        },
      }),
    });

    expect(res.code).toBe(42);
    expect(apiCalls).toBe(0);
    expect(reexecArgs).toEqual(["list", "--json"]);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(`updating soltask ${VERSION} -> 9.9.9`);
    expect(res.stderr).toContain(`updated soltask ${VERSION} -> 9.9.9`);
  });

  it("keeps --json stdout pure when auto-update emits notify and debug notices on stderr", async () => {
    const fixture = makeGlobalInstall(VERSION);

    const res = await run(["templates", "--json"], sandbox, {
      env: { [ENV_AUTO_UPDATE]: "notify", [ENV_UPDATE_DEBUG]: "1" },
      selfUpdate: runtimeFor(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });

    expect(res.code).toBe(EXIT_OK);
    expect(res.stderr).toContain("update available");
    const parsed = JSON.parse(res.stdout) as { templates: unknown[] };
    expect(Array.isArray(parsed.templates)).toBe(true);
  });

  it("skips the pre-command hook on help, version, invalid usage, --dry-run, opt-out, re-exec, and self-update", async () => {
    const fixture = makeGlobalInstall(VERSION);
    let fetches = 0;
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 }));
    };
    const selfUpdate = runtimeFor(fixture, { fetchImpl });

    // Early exits and validation errors never reach the hook.
    for (const argv of [
      ["--help"],
      ["-h"],
      ["help"],
      ["help", "templates"],
      ["--version"],
      ["-V"],
      [],
      ["unknown-cmd"],
      ["templates", "--bogus"],
      ["list", "--sort", "bogus"],
      ["whoami", "extra-pos"],
    ]) {
      await run(argv, sandbox, { selfUpdate });
    }
    expect(fetches).toBe(0);

    // --dry-run on a normal command skips install and makes zero registry calls.
    const dryNormal = await run(["config", "set", "community", "team", "--dry-run", "--json"], sandbox, {
      env: { [ENV_AUTO_UPDATE]: "on" },
      selfUpdate,
    });
    expect(dryNormal.code).toBe(EXIT_OK);
    expect(fetches).toBe(0);

    // SOLTASK_AUTO_UPDATE=off skips hook.
    const offRes = await run(["templates", "--json"], sandbox, {
      env: { [ENV_AUTO_UPDATE]: "off" },
      selfUpdate,
    });
    expect(offRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(0);

    // Explicit undefined key in io.selfUpdate must NOT clobber io.env.
    const undefEnvRes = await run(["templates", "--json"], sandbox, {
      env: { [ENV_AUTO_UPDATE]: "off" },
      selfUpdate: runtimeFor(fixture, { env: undefined, fetchImpl }),
    });
    expect(undefEnvRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(0);

    // Re-exec marker skips hook.
    const reexecRes = await run(["templates", "--json"], sandbox, {
      env: { [ENV_REEXEC_MARKER]: "1" },
      selfUpdate,
    });
    expect(reexecRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(0);
    expect(existsSync(join(sandbox.dir, "cfg", "updates"))).toBe(false);

    // self-update skips the pre-hook so only 1 registry request occurs.
    const manualRes = await run(["self-update", "--check", "--json"], sandbox, { selfUpdate });
    expect(manualRes.code).toBe(EXIT_OK);
    expect(fetches).toBe(1);
  });

  it("fails open and executes the requested command when self-update throws unexpectedly", async () => {
    const fixture = makeGlobalInstall(VERSION);

    // Internal runtime throw caught inside runSelfUpdate.
    let nowCalled = false;
    const innerThrow = await run(["templates", "--json"], sandbox, {
      selfUpdate: runtimeFor(fixture, {
        now: () => {
          nowCalled = true;
          throw new Error("clock broken");
        },
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "9.9.9" }), { status: 200 })),
      }),
    });
    expect(nowCalled).toBe(true);
    expect(innerThrow.code).toBe(EXIT_OK);
    expect(Array.isArray((JSON.parse(innerThrow.stdout) as { templates: unknown[] }).templates)).toBe(true);

    // Faulty override object throwing during runtime construction caught by CLI fail-open guard.
    let getterCalled = false;
    const faultyOverrides: Partial<SelfUpdateRuntime> = {};
    Object.defineProperty(faultyOverrides, "fetchImpl", {
      enumerable: true,
      get() {
        getterCalled = true;
        throw new Error("override getter boom");
      },
    });
    const outerThrow = await run(["templates", "--json"], sandbox, {
      selfUpdate: faultyOverrides,
    });
    expect(getterCalled).toBe(true);
    expect(outerThrow.code).toBe(EXIT_OK);
    expect(Array.isArray((JSON.parse(outerThrow.stdout) as { templates: unknown[] }).templates)).toBe(true);
  });
});
