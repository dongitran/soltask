import { describe, expect, it } from "vitest";
import { ENV_REEXEC_MARKER, SELF_UPDATE_COMMAND, type InstallKind, type InstallLocation } from "../src/self-update/policy.js";
import {
  ENV_SKILL_SYNC,
  ENV_SKILL_SYNC_DEBUG,
  SKILL_COMMAND,
  SKILL_SYNC_COMMAND,
  isSudoRoot,
  parseSkillSyncPolicy,
  resolveSkillSyncPolicy,
} from "../src/skills/policy.js";

const loc = (kind: InstallKind, writable = true): InstallLocation => ({
  kind,
  packageDirectory: kind === "unknown" ? undefined : "/opt/pkg/soltask",
  prefix: kind === "npm-global" ? "/opt/pkg" : undefined,
  writable,
  detail: `test ${kind}`,
});

describe("parseSkillSyncPolicy and constants", () => {
  it("exports expected constant names and parses on/off policy values", () => {
    expect(ENV_SKILL_SYNC).toBe("SOLTASK_SKILL_SYNC");
    expect(ENV_SKILL_SYNC_DEBUG).toBe("SOLTASK_SKILL_SYNC_DEBUG");
    expect(SKILL_COMMAND).toBe("skill");
    expect(SKILL_SYNC_COMMAND).toBe("skill sync");

    for (const onVal of ["on", "1", "true", "yes", "auto", "always", " ON ", "True"]) {
      expect(parseSkillSyncPolicy(onVal), onVal).toBe("on");
    }
    for (const offVal of ["off", "0", "false", "no", "never", "disabled", " OFF ", "Disabled"]) {
      expect(parseSkillSyncPolicy(offVal), offVal).toBe("off");
    }
    for (const unknown of [undefined, "", "   ", "notify", "maybe", "constructor", "__proto__", "toString"]) {
      expect(parseSkillSyncPolicy(unknown), String(unknown)).toBeUndefined();
    }
  });
});

describe("isSudoRoot", () => {
  it("detects POSIX root running under sudo and returns false on win32 or non-sudo", () => {
    expect(isSudoRoot({ SUDO_UID: "1000" }, "linux", () => 0)).toBe(true);
    expect(isSudoRoot({ SUDO_USER: "dev" }, "darwin", () => 0)).toBe(true);
    expect(isSudoRoot({ SUDO_UID: "1000" }, "linux", () => 1000)).toBe(false);
    expect(isSudoRoot({}, "linux", () => 0)).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "   ", SUDO_USER: "" }, "linux", () => 0)).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "1000" }, "win32", () => 0)).toBe(false);
  });
});

describe("resolveSkillSyncPolicy", () => {
  it("skips unconditionally under POSIX sudo even when SOLTASK_SKILL_SYNC=on", () => {
    const decision = resolveSkillSyncPolicy({
      env: { [ENV_SKILL_SYNC]: "on", SUDO_UID: "1000" },
      platform: "linux",
      location: loc("npm-global"),
      geteuid: () => 0,
    });
    expect(decision).toEqual({ policy: "off", reason: "running as root under sudo", explicit: false });
  });

  it("skips on dryRun flag or case-insensitive truthy npm_config_dry_run / npm_config_dry-run", () => {
    expect(
      resolveSkillSyncPolicy({
        env: { [ENV_SKILL_SYNC]: "on" },
        platform: "linux",
        location: loc("npm-global"),
        dryRun: true,
        geteuid: () => 1000,
      }),
    ).toMatchObject({ policy: "off", reason: "--dry-run is set" });

    for (const env of [
      { npm_config_dry_run: "true" },
      { NPM_CONFIG_DRY_RUN: "1" },
      { "npm_config_dry-run": "yes" },
    ]) {
      expect(
        resolveSkillSyncPolicy({
          env: { [ENV_SKILL_SYNC]: "on", ...env },
          platform: "linux",
          location: loc("npm-global"),
          geteuid: () => 1000,
        }).policy,
      ).toBe("off");
    }

    // Falsy npm_config_dry_run does NOT skip
    expect(
      resolveSkillSyncPolicy({
        env: { npm_config_dry_run: "false" },
        platform: "linux",
        location: loc("npm-global"),
        geteuid: () => 1000,
      }).policy,
    ).toBe("on");
  });

  it("skips excluded commands and help/version args before --", () => {
    for (const commandPath of [SELF_UPDATE_COMMAND, SKILL_SYNC_COMMAND, "help"]) {
      expect(
        resolveSkillSyncPolicy({
          env: {},
          platform: "linux",
          location: loc("npm-global"),
          commandPath,
          geteuid: () => 1000,
        }).policy,
      ).toBe("off");
    }

    for (const flag of ["--help", "-h", "--version", "-V", "-v"]) {
      expect(
        resolveSkillSyncPolicy({
          env: {},
          platform: "linux",
          location: loc("npm-global"),
          args: ["templates", flag],
          geteuid: () => 1000,
        }).policy,
      ).toBe("off");
    }

    // Flags after -- do NOT suppress skill sync
    expect(
      resolveSkillSyncPolicy({
        env: {},
        platform: "linux",
        location: loc("npm-global"),
        args: ["task", "--", "--help"],
        geteuid: () => 1000,
      }).policy,
    ).toBe("on");
  });

  it("honors explicit SOLTASK_SKILL_SYNC=off and skips CI/test environments unless explicitly enabled", () => {
    expect(
      resolveSkillSyncPolicy({
        env: { [ENV_SKILL_SYNC]: "off" },
        platform: "linux",
        location: loc("npm-global"),
        geteuid: () => 1000,
      }),
    ).toEqual({ policy: "off", reason: `${ENV_SKILL_SYNC} is off`, explicit: true });

    for (const env of [
      { NODE_ENV: "test" },
      { NODE_ENV: " TEST " },
      { CI: "true" },
      { VITEST: "true" },
      { JEST_WORKER_ID: "1" },
      { NODE_TEST_CONTEXT: "child-v8" },
    ]) {
      expect(
        resolveSkillSyncPolicy({
          env,
          platform: "linux",
          location: loc("npm-global"),
          geteuid: () => 1000,
        }).policy,
      ).toBe("off");

      // Explicit SOLTASK_SKILL_SYNC=on overrides CI/test env gates on a global install
      expect(
        resolveSkillSyncPolicy({
          env: { ...env, [ENV_SKILL_SYNC]: "on" },
          platform: "linux",
          location: loc("npm-global"),
          geteuid: () => 1000,
        }),
      ).toEqual({ policy: "on", reason: `${ENV_SKILL_SYNC} is on`, explicit: true });
    }
  });

  it("allows all global upgradable kinds even when read-only and when re-executed after self-update", () => {
    for (const kind of ["npm-global", "pnpm-global", "yarn-global", "bun-global", "volta"] as const) {
      expect(
        resolveSkillSyncPolicy({
          env: { [ENV_REEXEC_MARKER]: "1" },
          platform: "linux",
          location: loc(kind, false),
          commandPath: "templates",
          geteuid: () => 1000,
        }),
      ).toEqual({ policy: "on", reason: "default", explicit: false });
    }

    for (const kind of ["local", "npx", "unknown"] as const) {
      expect(
        resolveSkillSyncPolicy({
          env: { [ENV_SKILL_SYNC]: "on" },
          platform: "linux",
          location: loc(kind, true),
          geteuid: () => 1000,
        }).policy,
      ).toBe("off");
    }
  });
});
