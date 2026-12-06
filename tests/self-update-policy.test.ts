import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHECK_INTERVAL_MINUTES,
  ENV_AUTO_UPDATE,
  ENV_REEXEC_MARKER,
  ENV_UPDATE_DEBUG,
  ENV_UPDATE_INTERVAL_MINUTES,
  SELF_UPDATE_COMMAND,
  compareSemver,
  isNewerRelease,
  isTruthyFlag,
  parsePolicy,
  parseSemver,
  resolveCheckIntervalMs,
  resolveUpdatePolicy,
  type InstallLocation,
} from "../src/self-update/policy.js";

function location(overrides: Partial<InstallLocation> = {}): InstallLocation {
  return {
    kind: "npm-global",
    packageDirectory: "/opt/prefix/lib/node_modules/soltask",
    prefix: "/opt/prefix",
    writable: true,
    detail: "npm global install under /opt/prefix",
    ...overrides,
  };
}

describe("self-update semver", () => {
  it("parses valid SemVer 2.0.0 strings with optional v prefix, prerelease, and build metadata", () => {
    expect(parseSemver("0.2.1")).toEqual({ major: 0, minor: 2, patch: 1, prerelease: [] });
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver(" 1.0.0-alpha.1+build.42 ")).toEqual({
      major: 1,
      minor: 0,
      patch: 0,
      prerelease: ["alpha", "1"],
    });
    expect(parseSemver("2.0.0-0.01a-x")).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: ["0", "01a-x"],
    });
  });

  it("rejects malformed, oversized, leading-zero numeric, and overflow versions", () => {
    for (const invalid of [
      "",
      "   ",
      "1.2",
      "v1.2.3.4",
      "1.2.3.400",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.2.3-01",
      "1.2.3-",
      "1.2.3+",
      "1.2.3-alpha..1",
      "1.2.3+build..1",
      "V1.2.3",
      "1.2.3-alpha_1",
      "99999999999999999999.0.0",
      "0.99999999999999999999.0",
      "0.0.99999999999999999999",
      `1.0.0-${"a".repeat(252)}`,
    ]) {
      expect(parseSemver(invalid), invalid).toBeUndefined();
    }
    expect(parseSemver(`1.0.0-${"a".repeat(250)}`)).toBeDefined();
  });

  it("compares SemVer according to SemVer 2.0.0 precedence including BigInt prerelease numbers", () => {
    const ordered = [
      "0.1.0",
      "0.2.0",
      "0.2.1",
      "1.0.0-0",
      "1.0.0-1",
      "1.0.0-2",
      "1.0.0-10",
      "1.0.0-9007199254740992",
      "1.0.0-9007199254740993",
      "1.0.0-999999999999999999999999",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "2.0.0",
    ];
    for (let i = 0; i < ordered.length; i += 1) {
      const left = parseSemver(ordered[i] ?? "");
      expect(left).toBeDefined();
      expect(compareSemver(left!, left!)).toBe(0);
      for (let j = i + 1; j < ordered.length; j += 1) {
        const right = parseSemver(ordered[j] ?? "");
        expect(right).toBeDefined();
        expect(compareSemver(left!, right!), `${ordered[i]} < ${ordered[j]}`).toBeLessThan(0);
        expect(compareSemver(right!, left!), `${ordered[j]} > ${ordered[i]}`).toBeGreaterThan(0);
      }
    }
    // Build metadata does not affect precedence.
    expect(compareSemver(parseSemver("1.0.0+a")!, parseSemver("1.0.0+b")!)).toBe(0);
  });

  it("allows only strictly newer stable releases in isNewerRelease", () => {
    expect(isNewerRelease("0.3.0", "0.2.1")).toBe(true);
    expect(isNewerRelease("0.3.0", "0.3.0-rc.1")).toBe(true);
    expect(isNewerRelease("0.3.0", "0.3.0")).toBe(false);
    expect(isNewerRelease("0.2.0", "0.2.1")).toBe(false);
    expect(isNewerRelease("0.3.0-rc.1", "0.2.1")).toBe(false);
    expect(isNewerRelease("not-a-version", "0.2.1")).toBe(false);
    expect(isNewerRelease("0.3.0", "not-a-version")).toBe(false);
  });
});

describe("self-update policy parsing and interval", () => {
  it("exports expected environment variable and command constants", () => {
    expect(ENV_AUTO_UPDATE).toBe("SOLTASK_AUTO_UPDATE");
    expect(ENV_UPDATE_INTERVAL_MINUTES).toBe("SOLTASK_UPDATE_INTERVAL_MINUTES");
    expect(ENV_UPDATE_DEBUG).toBe("SOLTASK_UPDATE_DEBUG");
    expect(ENV_REEXEC_MARKER).toBe("SOLTASK_SELF_UPDATE_REEXEC");
    expect(DEFAULT_CHECK_INTERVAL_MINUTES).toBe(60);
    expect(SELF_UPDATE_COMMAND).toBe("self-update");
  });

  it("parses all policy spellings and rejects unknown strings", () => {
    for (const raw of ["on", "ON", " 1 ", "true", "yes", "auto", "always"]) {
      expect(parsePolicy(raw), raw).toBe("on");
    }
    for (const raw of ["notify", "NOTIFY", "check", " Check "]) {
      expect(parsePolicy(raw), raw).toBe("notify");
    }
    for (const raw of ["off", "0", "false", "no", "never", "disabled"]) {
      expect(parsePolicy(raw), raw).toBe("off");
    }
    for (const raw of [undefined, "", "   ", "maybe", "2", "constructor", "__proto__", "toString", "valueOf"]) {
      expect(parsePolicy(raw), String(raw)).toBeUndefined();
    }
  });

  it("evaluates truthy flags consistently", () => {
    for (const falsy of [undefined, "", "   ", "0", "false", "FALSE", "no", "No", "off", "OFF"]) {
      expect(isTruthyFlag(falsy), String(falsy)).toBe(false);
    }
    for (const truthy of ["1", "true", "yes", "on", "github", "child", "anything"]) {
      expect(isTruthyFlag(truthy), truthy).toBe(true);
    }
  });

  it("resolves check interval minutes with default, zero, float, invalid fallback, and overflow clamp", () => {
    const defaultMs = DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
    expect(resolveCheckIntervalMs({})).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "0" })).toBe(0);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "0.5" })).toBe(30_000);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "15" })).toBe(900_000);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "-5" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "NaN" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "Infinity" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "abc" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL_MINUTES]: "1e30" })).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("resolveUpdatePolicy precedence", () => {
  it("defaults to on for writable global package-manager installs including --json commands", () => {
    expect(
      resolveUpdatePolicy({
        env: {},
        location: location(),
        commandPath: "templates",
        args: ["templates", "--json"],
      }),
    ).toEqual({ policy: "on", reason: "default", explicit: false });
  });

  it("enforces re-exec marker unconditionally in automatic mode even with SOLTASK_AUTO_UPDATE=on", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_REEXEC_MARKER]: "1", [ENV_AUTO_UPDATE]: "on" },
        location: location(),
      }),
    ).toEqual({ policy: "off", reason: "already re-executed after an update", explicit: false });
  });

  it("excludes self-update, skipCommands, and defensive help/version flags in automatic mode", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "on" },
        location: location(),
        commandPath: SELF_UPDATE_COMMAND,
      }),
    ).toEqual({
      policy: "off",
      reason: 'the "self-update" command is excluded from automatic updates',
      explicit: false,
    });

    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "on" },
        location: location(),
        commandPath: "doctor",
        skipCommands: ["doctor"],
      }),
    ).toEqual({
      policy: "off",
      reason: 'the "doctor" command is excluded from automatic updates',
      explicit: false,
    });

    for (const flag of ["--help", "-h", "--version", "-V", "-v"]) {
      const decision = resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "on" },
        location: location(),
        args: ["templates", flag],
      });
      expect(decision.policy, flag).toBe("off");
    }

    // Flags after "--" are positional data, not CLI flags.
    expect(
      resolveUpdatePolicy({
        env: {},
        location: location(),
        commandPath: "show",
        args: ["show", "--", "--help"],
      }).policy,
    ).toBe("on");
  });

  it("disables automatic updates when --dry-run is set even if SOLTASK_AUTO_UPDATE=on", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "on" },
        location: location(),
        dryRun: true,
      }),
    ).toEqual({ policy: "off", reason: "--dry-run is set", explicit: false });
  });

  it("respects explicit SOLTASK_AUTO_UPDATE=off unconditionally in automatic mode", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "off" },
        location: location(),
      }),
    ).toEqual({ policy: "off", reason: "SOLTASK_AUTO_UPDATE is off", explicit: true });
  });

  it("disables automatic updates implicitly under NO_UPDATE_NOTIFIER, CI, NODE_ENV=test, VITEST, JEST, and Node test", () => {
    expect(resolveUpdatePolicy({ env: { NO_UPDATE_NOTIFIER: "1" }, location: location() })).toEqual({
      policy: "off",
      reason: "NO_UPDATE_NOTIFIER is set",
      explicit: false,
    });
    expect(resolveUpdatePolicy({ env: { CI: "true" }, location: location() })).toEqual({
      policy: "off",
      reason: "running in CI",
      explicit: false,
    });
    // Falsy CI values must NOT disable updates.
    expect(resolveUpdatePolicy({ env: { CI: "false" }, location: location() }).policy).toBe("on");
    expect(resolveUpdatePolicy({ env: { CI: "0" }, location: location() }).policy).toBe("on");
    expect(resolveUpdatePolicy({ env: { CI: "" }, location: location() }).policy).toBe("on");

    expect(resolveUpdatePolicy({ env: { NODE_ENV: " TEST " }, location: location() })).toEqual({
      policy: "off",
      reason: "NODE_ENV is test",
      explicit: false,
    });
    expect(resolveUpdatePolicy({ env: { VITEST: "true" }, location: location() })).toEqual({
      policy: "off",
      reason: "running under Vitest",
      explicit: false,
    });
    expect(resolveUpdatePolicy({ env: { JEST_WORKER_ID: "1" }, location: location() })).toEqual({
      policy: "off",
      reason: "running under Jest",
      explicit: false,
    });
    expect(resolveUpdatePolicy({ env: { NODE_TEST_CONTEXT: "child-v8" }, location: location() })).toEqual({
      policy: "off",
      reason: "running under Node test runner",
      explicit: false,
    });
  });

  it("allows explicit SOLTASK_AUTO_UPDATE=on or notify to override CI and test runner env vars", () => {
    const env = { CI: "1", NODE_ENV: "test", VITEST: "true", NO_UPDATE_NOTIFIER: "1" };
    expect(resolveUpdatePolicy({ env: { ...env, [ENV_AUTO_UPDATE]: "on" }, location: location() })).toEqual({
      policy: "on",
      reason: "SOLTASK_AUTO_UPDATE is on",
      explicit: true,
    });
    expect(resolveUpdatePolicy({ env: { ...env, [ENV_AUTO_UPDATE]: "notify" }, location: location() })).toEqual({
      policy: "notify",
      reason: "SOLTASK_AUTO_UPDATE is notify",
      explicit: true,
    });
  });

  it("enforces install-location facts (local, npx, unknown, read-only) across automatic and manual modes", () => {
    const local = location({ kind: "local", detail: "source checkout" });
    expect(resolveUpdatePolicy({ env: { [ENV_AUTO_UPDATE]: "on" }, location: local })).toEqual({
      policy: "off",
      reason: "running from a source checkout or linked package, not a package-manager install",
      explicit: true,
    });
    expect(resolveUpdatePolicy({ env: {}, location: local, manual: true }).policy).toBe("off");

    const npx = location({ kind: "npx", detail: "ephemeral runner" });
    expect(resolveUpdatePolicy({ env: { [ENV_AUTO_UPDATE]: "on" }, location: npx })).toEqual({
      policy: "off",
      reason: "running through npx or dlx, which resolves the version on its own",
      explicit: true,
    });
    expect(resolveUpdatePolicy({ env: {}, location: npx, manual: true }).policy).toBe("off");

    const unknown = location({ kind: "unknown", packageDirectory: undefined, prefix: undefined, writable: false, detail: "not in package" });
    // Implicit automatic mode maps unknown -> off (prevents test runners from hitting network).
    expect(resolveUpdatePolicy({ env: {}, location: unknown })).toEqual({
      policy: "off",
      reason: "install location not recognized (not in package)",
      explicit: false,
    });
    // Explicit or manual mode maps unknown -> notify.
    expect(resolveUpdatePolicy({ env: { [ENV_AUTO_UPDATE]: "on" }, location: unknown })).toEqual({
      policy: "notify",
      reason: "install location not recognized (not in package)",
      explicit: true,
    });
    expect(resolveUpdatePolicy({ env: {}, location: unknown, manual: true })).toEqual({
      policy: "notify",
      reason: "install location not recognized (not in package)",
      explicit: true,
    });

    // Read-only global install downgrades to notify even when explicit or manual.
    const readonlyLoc = location({ writable: false });
    expect(resolveUpdatePolicy({ env: {}, location: readonlyLoc })).toEqual({
      policy: "notify",
      reason: "the install directory is not writable by this user",
      explicit: false,
    });
    expect(resolveUpdatePolicy({ env: {}, location: readonlyLoc, manual: true })).toEqual({
      policy: "notify",
      reason: "the install directory is not writable by this user",
      explicit: true,
    });
  });

  it("ignores prototype property names in SOLTASK_AUTO_UPDATE and preserves CI and test gates", () => {
    for (const bad of ["constructor", "__proto__", "toString"]) {
      const decision = resolveUpdatePolicy({
        env: { CI: "1", VITEST: "true", NODE_ENV: "test", [ENV_AUTO_UPDATE]: bad },
        location: location(),
      });
      expect(decision.policy, bad).toBe("off");
      expect(decision.explicit, bad).toBe(false);
    }
  });

  it("ignores invalid SOLTASK_AUTO_UPDATE values and supports manual mode override of CI/off", () => {
    expect(resolveUpdatePolicy({ env: { [ENV_AUTO_UPDATE]: "bogus" }, location: location() })).toEqual({
      policy: "on",
      reason: "default",
      explicit: false,
    });
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "off", CI: "1", [ENV_REEXEC_MARKER]: "1" },
        location: location(),
        manual: true,
        dryRun: true,
        commandPath: SELF_UPDATE_COMMAND,
      }),
    ).toEqual({
      policy: "on",
      reason: "requested explicitly",
      explicit: true,
    });
  });
});
