import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { withOutputSinks } from "../src/output.js";
import type { SpawnLike } from "../src/self-update/install.js";
import { ENV_AUTO_UPDATE, ENV_REEXEC_MARKER, ENV_UPDATE_DEBUG, ENV_UPDATE_INTERVAL_MINUTES } from "../src/self-update/policy.js";
import {
  FAILURE_BACKOFF_MS,
  INSTALL_RETRY_BACKOFF_MS,
  NOTIFY_INTERVAL_MS,
  describeOutcome,
  formatSelfUpdateStatusLines,
  runManualSelfUpdate,
  runSelfUpdate,
  type SelfUpdateRuntime,
} from "../src/self-update/run.js";
import { acquireUpdateLock, readUpdateState, updateLockPath, updateStatePath, writeUpdateState } from "../src/self-update/state.js";
import type { CachedSkillSyncOutcome, SkillSyncRuntime } from "../src/skills/sync.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-run-"));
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

interface Fixture {
  readonly root: string;
  readonly configPath: string;
  readonly statePath: string;
  readonly binPath: string;
  readonly pkgDir: string;
  readonly homeDir: string;
  readonly setInstalledVersion: (version: string) => void;
}

function makeGlobalFixture(initialVersion = "0.2.1"): Fixture {
  const root = tempDir();
  const prefix = join(root, "prefix");
  const isWin = process.platform === "win32";
  const pkgDir = isWin ? join(prefix, "node_modules", "soltask") : join(prefix, "lib", "node_modules", "soltask");
  const homeDir = join(root, "home");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const setInstalledVersion = (version: string): void => {
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "soltask", version }));
  };
  setInstalledVersion(initialVersion);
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

  const configPath = join(root, "cfg", "config.json");
  const statePath = updateStatePath(configPath);
  return { root, configPath, statePath, binPath, pkgDir, homeDir, setInstalledVersion };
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

function baseRuntime(fixture: Fixture, overrides: Partial<SelfUpdateRuntime> = {}): Partial<SelfUpdateRuntime> {
  return {
    env: {},
    binPath: fixture.binPath,
    args: ["templates", "--json"],
    execPath: process.execPath,
    execArgv: [],
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    hostname: () => "test-host",
    now: () => new Date("2026-12-06T12:00:00.000Z"),
    checkTimeoutMs: 1_000,
    installTimeoutMs: 5_000,
    ...overrides,
  };
}

describe("runSelfUpdate (automatic pre-command hook)", () => {
  it("skips with zero network and zero disk touch when disabled, in checkout, re-exec, or --dry-run", async () => {
    const fixture = makeGlobalFixture();
    let fetches = 0;
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 }));
    };

    const offRes = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, { env: { [ENV_AUTO_UPDATE]: "off" }, fetchImpl }),
    );
    expect(offRes.kind).toBe("skipped");

    const dryRes = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", dryRun: true },
      baseRuntime(fixture, { env: { [ENV_AUTO_UPDATE]: "on" }, fetchImpl }),
    );
    expect(dryRes).toEqual({ kind: "skipped", reason: "--dry-run is set" });

    const reexecRes = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, { env: { [ENV_REEXEC_MARKER]: "1" }, fetchImpl }),
    );
    expect(reexecRes.kind).toBe("skipped");

    // Prototype property names in SOLTASK_AUTO_UPDATE must NOT bypass CI/test gates.
    for (const protoKey of ["constructor", "__proto__", "toString"]) {
      const protoRes = await runSelfUpdate(
        { configPath: fixture.configPath, currentVersion: "0.2.1" },
        baseRuntime(fixture, {
          env: { CI: "1", VITEST: "true", NODE_ENV: "test", [ENV_AUTO_UPDATE]: protoKey },
          fetchImpl,
        }),
      );
      expect(protoRes.kind, protoKey).toBe("skipped");
    }

    expect(fetches).toBe(0);
    expect(existsSync(join(fixture.root, "cfg", "updates"))).toBe(false);
  });

  it("caches current version within check interval, re-checks after interval, and honors interval=0", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let fetches = 0;
    let nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: "0.2.1" }), { status: 200 }));
    };

    const rt = (env: NodeJS.ProcessEnv = {}): Partial<SelfUpdateRuntime> =>
      baseRuntime(fixture, { env, now: () => new Date(nowMs), fetchImpl });

    // 1. First check hits network and caches state.
    expect(await runSelfUpdate({ configPath: fixture.configPath, currentVersion: "0.2.1" }, rt())).toEqual({
      kind: "current",
      latest: "0.2.1",
    });
    expect(fetches).toBe(1);
    expect(readUpdateState(fixture.statePath).latest).toBe("0.2.1");

    // 2. 30 minutes later -> cache hit, zero HTTP calls.
    nowMs += 30 * 60_000;
    expect(await runSelfUpdate({ configPath: fixture.configPath, currentVersion: "0.2.1" }, rt())).toEqual({
      kind: "current",
      latest: "0.2.1",
    });
    expect(fetches).toBe(1);

    // 3. 61 minutes after initial check -> re-checks network.
    nowMs += 31 * 60_000;
    expect(await runSelfUpdate({ configPath: fixture.configPath, currentVersion: "0.2.1" }, rt())).toEqual({
      kind: "current",
      latest: "0.2.1",
    });
    expect(fetches).toBe(2);

    // 4. interval=0 always checks live.
    expect(
      await runSelfUpdate(
        { configPath: fixture.configPath, currentVersion: "0.2.1" },
        rt({ [ENV_UPDATE_INTERVAL_MINUTES]: "0" }),
      ),
    ).toEqual({ kind: "current", latest: "0.2.1" });
    expect(fetches).toBe(3);
  });

  it("enters 15-minute failure backoff on offline errors and NEVER attempts an install from stale cached latest", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let nowMs = Date.parse("2026-12-06T12:00:00.000Z");

    // Seed stale cached state claiming 0.3.0 was latest 2 hours ago.
    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
      latest: "0.3.0",
    });

    let fetches = 0;
    let installs = 0;
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.reject(new Error("ENOTFOUND registry.npmjs.org"));
    };
    const spawnImpl = mockSpawn(() => {
      installs += 1;
      return { code: 0 };
    });

    // Live check fails -> returns failed, zero installs attempted!
    const first = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, { now: () => new Date(nowMs), fetchImpl, spawnImpl }),
    );
    expect(first.kind).toBe("failed");
    expect(fetches).toBe(1);
    expect(installs).toBe(0);

    // 5 minutes later -> inside 15-minute backoff -> skips with zero fetches and zero installs!
    nowMs += 5 * 60_000;
    const backedOff = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, { now: () => new Date(nowMs), fetchImpl, spawnImpl }),
    );
    expect(backedOff.kind).toBe("skipped");
    expect(fetches).toBe(1);
    expect(installs).toBe(0);

    // Past 15-minute backoff -> retries fetch.
    nowMs += FAILURE_BACKOFF_MS;
    await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, { now: () => new Date(nowMs), fetchImpl, spawnImpl }),
    );
    expect(fetches).toBe(2);
    expect(installs).toBe(0);
  });

  it("installs newer release, verifies freshly resolved version, releases lock before re-exec, and returns exitCode", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    const notices: string[] = [];
    let lockExistedDuringReexec = true;

    const outcome = await runSelfUpdate(
      {
        configPath: fixture.configPath,
        currentVersion: "0.2.1",
        notice: (line) => notices.push(line),
      },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          fixture.setInstalledVersion("0.3.0");
          return { code: 0 };
        }),
        reexecImpl: () => {
          lockExistedDuringReexec = existsSync(updateLockPath(fixture.statePath));
          return Promise.resolve({ exitCode: 42 });
        },
      }),
    );

    expect(outcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.0", exitCode: 42 });
    expect(lockExistedDuringReexec).toBe(false);
    expect(notices.some((line) => line.includes("updating soltask 0.2.1 -> 0.3.0"))).toBe(true);
    expect(notices.some((line) => line.includes("updated soltask 0.2.1 -> 0.3.0"))).toBe(true);
    expect(readUpdateState(fixture.statePath).lastInstall?.ok).toBe(true);
  });

  it("falls back gracefully without exitCode when reexecImpl throws", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    const outcome = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          fixture.setInstalledVersion("0.3.0");
          return { code: 0 };
        }),
        reexecImpl: () => Promise.reject(new Error("spawn EACCES")),
      }),
    );
    expect(outcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.0" });
  });

  it("handles install failure with 24h retry backoff, next-day retry, and stale installed version detection", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    let spawns = 0;

    // 1. Installer exits non-zero.
    const failed = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          spawns += 1;
          return { code: 1, stderr: "ERR! EACCES\n" };
        }),
      }),
    );
    expect(failed.kind).toBe("failed");
    expect(spawns).toBe(1);
    expect(readUpdateState(fixture.statePath).lastInstall?.ok).toBe(false);

    // 2. Within 24h -> skipped without spawning again.
    nowMs += 2 * 60 * 60_000;
    const skipped = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          spawns += 1;
          return { code: 0 };
        }),
      }),
    );
    expect(skipped.kind).toBe("skipped");
    expect(spawns).toBe(1);

    // 3. Past 24h -> retries; installer exits 0 BUT leaves package.json at 0.2.1 -> detected as failure!
    nowMs += INSTALL_RETRY_BACKOFF_MS;
    const staleVerify = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          spawns += 1;
          return { code: 0 };
        }),
      }),
    );
    expect(staleVerify.kind).toBe("failed");
    if (staleVerify.kind === "failed") {
      expect(staleVerify.reason).toContain("expected 0.3.0");
      expect(staleVerify.reason).toContain("0.2.1");
    }
    expect(spawns).toBe(2);
  });

  it("deduplicates notify alerts for 24h, re-notifies on newer version, handles lock contention and read-only fallback", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const notices: string[] = [];

    // Notify mode announces once, then skips within 24h, then re-announces when 0.3.1 arrives.
    const n1 = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: (l) => notices.push(l) },
      baseRuntime(fixture, {
        env: { [ENV_AUTO_UPDATE]: "notify" },
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(n1.kind).toBe("notified");
    expect(notices).toHaveLength(1);

    nowMs += 60 * 60_000;
    const n2 = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: (l) => notices.push(l) },
      baseRuntime(fixture, {
        env: { [ENV_AUTO_UPDATE]: "notify" },
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(n2.kind).toBe("skipped");
    expect(notices).toHaveLength(1);

    // Newer version 0.3.1 re-notifies immediately!
    nowMs += 60 * 60_000;
    const n3 = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: (l) => notices.push(l) },
      baseRuntime(fixture, {
        env: { [ENV_AUTO_UPDATE]: "notify" },
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.1" }), { status: 200 })),
      }),
    );
    expect(n3.kind).toBe("notified");
    expect(notices).toHaveLength(2);

    // Past 24h -> re-notifies same version.
    nowMs += NOTIFY_INTERVAL_MS + 1_000;
    const n4 = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: (l) => notices.push(l) },
      baseRuntime(fixture, {
        env: { [ENV_AUTO_UPDATE]: "notify" },
        now: () => new Date(nowMs),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.1" }), { status: 200 })),
      }),
    );
    expect(n4.kind).toBe("notified");

    // Lock contention skips cleanly without running installer.
    const held = acquireUpdateLock(updateLockPath(fixture.statePath), new Date(nowMs), { hostname: "test-host" });
    expect(held).toBeDefined();
    try {
      const contended = await runSelfUpdate(
        { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
        baseRuntime(fixture, {
          env: { [ENV_UPDATE_INTERVAL_MINUTES]: "0" },
          now: () => new Date(nowMs),
          fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.2" }), { status: 200 })),
          spawnImpl: mockSpawn(() => {
            throw new Error("should not spawn while lock held");
          }),
        }),
      );
      expect(contended).toEqual({ kind: "skipped", reason: "another update is already in progress" });
    } finally {
      held!.release();
    }
  });

  it("writes notices and debug strictly to stderr (zero stdout), sanitizes control chars, and never throws", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let stdout = "";
    let stderr = "";

    const outcome = await withOutputSinks(
      {
        stdout: { write: (s) => (stdout += s) },
        stderr: { write: (s) => (stderr += s) },
      },
      () =>
        runSelfUpdate(
          { configPath: fixture.configPath, currentVersion: "0.2.1" },
          baseRuntime(fixture, {
            env: { [ENV_AUTO_UPDATE]: "bogus-val", [ENV_UPDATE_DEBUG]: "1" },
            isWritable: () => false,
            fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
          }),
        ),
    );
    expect(outcome.kind).toBe("notified");
    expect(stdout).toBe("");
    expect(stderr).toContain("[self-update]");
    expect(stderr).toContain("update available");

    // Unexpected thrown error inside runtime override is caught and returns skipped without throwing.
    const caught = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, {
        now: () => {
          throw new Error("clock\u001b[31mexploded\r\n");
        },
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(caught.kind).toBe("skipped");
    if (caught.kind === "skipped") {
      expect(caught.reason).not.toContain("\u001b");
      expect(caught.reason).not.toContain("\r");
      expect(caught.reason).not.toContain("\n");
    }
  });
});

describe("runManualSelfUpdate, formatSelfUpdateStatusLines, and describeOutcome", () => {
  it("performs exactly 1 HTTP request and 0 disk writes in --check and --dry-run modes", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let fetches = 0;
    const fetchImpl: typeof fetch = () => {
      fetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 }));
    };

    const checkReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", checkOnly: true },
      baseRuntime(fixture, { fetchImpl }),
    );
    expect(fetches).toBe(1);
    expect(checkReport.mode).toBe("check");
    expect(checkReport.updateAvailable).toBe(true);
    expect(checkReport.wouldInstall).toBe(true);
    expect(checkReport.installCommand).toBe("npm install -g soltask@0.3.0");
    expect(existsSync(join(fixture.root, "cfg", "updates"))).toBe(false);

    const dryReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", dryRun: true },
      baseRuntime(fixture, { fetchImpl }),
    );
    expect(fetches).toBe(2);
    expect(dryReport.mode).toBe("dry-run");
    expect(dryReport.wouldInstall).toBe(true);
    expect(existsSync(join(fixture.root, "cfg", "updates"))).toBe(false);

    const lines = formatSelfUpdateStatusLines(dryReport.status);
    expect(lines).toContain("package=soltask");
    expect(lines).toContain("installed=0.2.1");
    expect(lines).toContain("latest=0.3.0");
    expect(lines).toContain("writable=yes");
    expect(lines.some((line) => line.startsWith("install=npm-global "))).toBe(true);
  });

  it("performs exactly 1 HTTP request in live manual install mode without re-execing", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    let fetches = 0;
    let reexecCalled = false;

    const report = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        fetchImpl: () => {
          fetches += 1;
          return Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 }));
        },
        spawnImpl: mockSpawn(() => {
          fixture.setInstalledVersion("0.3.0");
          return { code: 0 };
        }),
        reexecImpl: () => {
          reexecCalled = true;
          return Promise.resolve({ exitCode: 0 });
        },
      }),
    );

    expect(fetches).toBe(1);
    expect(reexecCalled).toBe(false);
    expect(report.mode).toBe("install");
    expect(report.outcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.0" });
    expect(describeOutcome(report.outcome)).toBe("updated 0.2.1 -> 0.3.0");
  });

  it("reports local checkout, read-only install, check errors, and formats every outcome cleanly", async () => {
    const fixture = makeGlobalFixture("0.2.1");

    // Local checkout -> skipped even in manual mode.
    const localReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, {
        platform: "linux",
        binPath: "/opt/repos/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/repos/soltask/package.json",
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(localReport.wouldInstall).toBe(false);
    expect(localReport.outcome.kind).toBe("skipped");
    expect(describeOutcome(localReport.outcome)).toContain("skipped");

    // Read-only install -> notified in manual mode.
    const roNotices: string[] = [];
    const roReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", notice: (l) => roNotices.push(l) },
      baseRuntime(fixture, {
        isWritable: () => false,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(roReport.wouldInstall).toBe(false);
    expect(roReport.outcome.kind).toBe("notified");
    expect(roNotices).toHaveLength(1);
    expect(describeOutcome(roReport.outcome)).toContain("0.3.0");

    // Registry error -> failed with checkError.
    const errReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1" },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.reject(new Error("network unreachable")),
      }),
    );
    expect(errReport.status.latest).toBeUndefined();
    expect(errReport.status.checkError).toContain("network unreachable");
    expect(errReport.outcome.kind).toBe("failed");
    expect(describeOutcome(errReport.outcome)).toContain("failed");
    expect(formatSelfUpdateStatusLines(errReport.status).some((l) => l.startsWith("latest=unknown"))).toBe(true);

    // Current version report.
    const curReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.3.0" },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(curReport.updateAvailable).toBe(false);
    expect(curReport.outcome).toEqual({ kind: "current", latest: "0.3.0" });
    expect(describeOutcome(curReport.outcome)).toBe("current (0.3.0)");

    // --check / --dry-run across error, current, local, and read-only states write zero files.
    const checkErr = await runManualSelfUpdate(
      { configPath: join(fixture.root, "ro-check", "config.json"), currentVersion: "0.2.1", checkOnly: true },
      baseRuntime(fixture, { fetchImpl: () => Promise.reject(new Error("dns failure")) }),
    );
    expect(checkErr.outcome.kind).toBe("failed");

    const checkCurrent = await runManualSelfUpdate(
      { configPath: join(fixture.root, "ro-check", "config.json"), currentVersion: "0.3.0", checkOnly: true },
      baseRuntime(fixture, { fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })) }),
    );
    expect(checkCurrent.outcome).toEqual({ kind: "current", latest: "0.3.0" });

    const checkLocal = await runManualSelfUpdate(
      { configPath: join(fixture.root, "ro-check", "config.json"), currentVersion: "0.2.1", dryRun: true },
      baseRuntime(fixture, {
        platform: "linux",
        binPath: "/opt/repos/soltask/dist/index.js",
        realpath: (p) => p,
        exists: (p) => p === "/opt/repos/soltask/package.json",
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(checkLocal.outcome.kind).toBe("skipped");

    const checkUnknown = await runManualSelfUpdate(
      { configPath: join(fixture.root, "ro-check", "config.json"), currentVersion: "0.2.1", checkOnly: true },
      baseRuntime(fixture, {
        platform: "linux",
        binPath: "/nonexistent/bin",
        realpath: () => {
          throw new Error("ENOENT");
        },
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(checkUnknown.outcome.kind).toBe("notified");
    expect(formatSelfUpdateStatusLines(checkUnknown.status).some((l) => l.startsWith("install=unknown ("))).toBe(true);
    expect(existsSync(join(fixture.root, "ro-check", "updates"))).toBe(false);

    // Automatic cache-hit install resolves registry on demand and falls back to notify when installer is unavailable (e.g. Windows without npm-cli.js).
    const winStatePath = updateStatePath(join(fixture.root, "win-cfg", "config.json"));
    const now = new Date("2026-12-06T12:00:00.000Z");
    writeUpdateState(winStatePath, { version: 1, checkedAt: now.toISOString(), latest: "0.3.0" });
    const winFallback = await runSelfUpdate(
      { configPath: join(fixture.root, "win-cfg", "config.json"), currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(fixture, {
        platform: "win32",
        binPath: "C:\\AppData\\Roaming\\npm\\soltask.cmd",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        now: () => new Date(now.getTime() + 60_000),
        realpath: () => "C:\\AppData\\Roaming\\npm\\node_modules\\soltask\\dist\\index.js",
        exists: (p) => p.toLowerCase() === "c:\\appdata\\roaming\\npm\\node_modules\\soltask\\package.json",
        isWritable: () => true,
        fetchImpl: () => Promise.reject(new Error("cache hit must not call fetch")),
      }),
    );
    expect(winFallback.kind).toBe("notified");

    // Explicit undefined overrides must not clobber runtime defaults (e.g. env).
    const undefEnvManual = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.3.0", checkOnly: true },
      baseRuntime(fixture, {
        env: undefined,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(undefEnvManual.outcome).toEqual({ kind: "current", latest: "0.3.0" });

    // ENOTDIR (<configDir>/updates is a regular file) must not crash runManualSelfUpdate.
    const blockerCfg = join(fixture.root, "enotdir-cfg", "config.json");
    mkdirSync(join(fixture.root, "enotdir-cfg"), { recursive: true });
    writeFileSync(join(fixture.root, "enotdir-cfg", "updates"), "file-blocking-dir");
    const enotdirReport = await runManualSelfUpdate(
      { configPath: blockerCfg, currentVersion: "0.3.0" },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 })),
      }),
    );
    expect(enotdirReport.outcome).toEqual({ kind: "current", latest: "0.3.0" });

    // Hand-edited invalid or v-prefixed cached latest in soltask.json is ignored in favor of a live registry check.
    const dirtyCfg = join(fixture.root, "dirty-cache", "config.json");
    const dirtyState = updateStatePath(dirtyCfg);
    for (const badCached of ["not-semver", "v0.3.0"]) {
      writeUpdateState(dirtyState, { version: 1, checkedAt: now.toISOString(), latest: badCached });
      let dirtyFetches = 0;
      const dirtyRes = await runSelfUpdate(
        { configPath: dirtyCfg, currentVersion: "0.3.0" },
        baseRuntime(fixture, {
          now: () => new Date(now.getTime() + 60_000),
          fetchImpl: () => {
            dirtyFetches += 1;
            return Promise.resolve(new Response(JSON.stringify({ latest: "0.3.0" }), { status: 200 }));
          },
        }),
      );
      expect(dirtyFetches, badCached).toBe(1);
      expect(dirtyRes, badCached).toEqual({ kind: "current", latest: "0.3.0" });
    }
  });

  it("invokes syncSkillsImpl after lock release with the freshly resolved package directory on auto and manual upgrades", async () => {
    const fixture = makeGlobalFixture("0.2.1");
    const newPkgDir = join(fixture.root, "rotated-pkg", "soltask");
    mkdirSync(join(newPkgDir, "dist"), { recursive: true });
    writeFileSync(join(newPkgDir, "package.json"), JSON.stringify({ name: "soltask", version: "0.3.3" }));
    writeFileSync(join(newPkgDir, "dist", "index.js"), "#!/usr/bin/env node\n");

    let upgraded = false;
    const events: string[] = [];
    const syncCalls: Array<{
      readonly options: { readonly packageDirectory: string; readonly targetVersion: string; readonly configPath: string; readonly cwd?: string };
      readonly overrides: Partial<SkillSyncRuntime> | undefined;
      readonly lockExists: boolean;
    }> = [];

    const syncSkillsImpl = (
      options: { readonly packageDirectory: string; readonly targetVersion: string; readonly configPath: string; readonly cwd?: string },
      overrides?: Partial<SkillSyncRuntime>,
    ): CachedSkillSyncOutcome => {
      events.push("sync");
      syncCalls.push({ options, overrides, lockExists: existsSync(updateLockPath(fixture.statePath)) });
      return { kind: "skipped", reason: "stub" };
    };

    // 1. Auto-update: symlink rotates to newPkgDir -> syncSkillsImpl runs AFTER lock.release() and BEFORE reexecImpl.
    const autoOutcome = await runSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", cwd: fixture.root, notice: () => undefined },
      baseRuntime(fixture, {
        realpath: () => (upgraded ? join(newPkgDir, "dist", "index.js") : join(fixture.pkgDir, "dist", "index.js")),
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.3" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          upgraded = true;
          return { code: 0 };
        }),
        syncSkillsImpl,
        reexecImpl: () => {
          events.push("reexec");
          return Promise.resolve({ exitCode: 0 });
        },
      }),
    );
    expect(autoOutcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.3", exitCode: 0 });
    expect(events).toEqual(["sync", "reexec"]);
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0]?.lockExists).toBe(false);
    expect(syncCalls[0]?.options).toEqual({
      packageDirectory: newPkgDir,
      targetVersion: "0.3.3",
      configPath: fixture.configPath,
      cwd: fixture.root,
    });
    expect(syncCalls[0]?.overrides?.homeDirectory).toBe(fixture.homeDir);

    // 2. Manual --check and --dry-run NEVER invoke syncSkillsImpl.
    const checkReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", checkOnly: true },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.4" }), { status: 200 })),
        syncSkillsImpl,
      }),
    );
    expect(checkReport.mode).toBe("check");
    const dryReport = await runManualSelfUpdate(
      { configPath: fixture.configPath, currentVersion: "0.2.1", dryRun: true },
      baseRuntime(fixture, {
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.4" }), { status: 200 })),
        syncSkillsImpl,
      }),
    );
    expect(dryReport.mode).toBe("dry-run");
    expect(syncCalls).toHaveLength(1);

    // 3. Manual install invokes syncSkillsImpl with new package directory and fails open if syncSkillsImpl throws.
    const debugLines: string[] = [];
    const manualReport = await runManualSelfUpdate(
      {
        configPath: fixture.configPath,
        currentVersion: "0.2.1",
        cwd: fixture.root,
        notice: () => undefined,
        debug: (line) => debugLines.push(line),
      },
      baseRuntime(fixture, {
        env: { [ENV_UPDATE_DEBUG]: "1" },
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.4" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          fixture.setInstalledVersion("0.3.4");
          return { code: 0 };
        }),
        syncSkillsImpl: (opts) => {
          syncCalls.push({ options: opts, overrides: undefined, lockExists: existsSync(updateLockPath(fixture.statePath)) });
          throw new Error("disk full during skill sync");
        },
      }),
    );
    expect(manualReport.outcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.4" });
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1]?.lockExists).toBe(false);
    expect(syncCalls[1]?.options.targetVersion).toBe("0.3.4");
    expect(debugLines.some((line) => line.includes("post-upgrade skill sync failed"))).toBe(true);

    // 4. Explicit `{ syncSkillsImpl: undefined }` coalesces safely to the default implementation.
    const undefSyncFixture = makeGlobalFixture("0.2.1");
    const undefSyncReport = await runManualSelfUpdate(
      { configPath: undefSyncFixture.configPath, currentVersion: "0.2.1", notice: () => undefined },
      baseRuntime(undefSyncFixture, {
        syncSkillsImpl: undefined,
        fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ latest: "0.3.5" }), { status: 200 })),
        spawnImpl: mockSpawn(() => {
          undefSyncFixture.setInstalledVersion("0.3.5");
          return { code: 0 };
        }),
      }),
    );
    expect(undefSyncReport.outcome).toEqual({ kind: "updated", from: "0.2.1", to: "0.3.5" });
  });
});
