import type { CommandContext, CommandSpec, RuntimeIO } from "../context.js";
import { EXIT_OK, EXIT_RUNTIME } from "../errors.js";
import { displayText, emitJson, errOut, formatTable, out } from "../output.js";
import { isSudoRoot, SKILL_COMMAND, SKILL_SYNC_COMMAND } from "../skills/policy.js";
import { runExplicitSkillSync, type SkillSyncRuntime } from "../skills/sync.js";

/** Coalesces `io.skillSync` overrides onto `io` defaults without forwarding explicit `undefined` properties. */
export function skillSyncRuntimeFor(io: RuntimeIO, args?: readonly string[]): Partial<SkillSyncRuntime> {
  const o = io.skillSync;
  const resolvedArgs = o?.args ?? args;
  return {
    env: o?.env ?? io.env,
    platform: o?.platform ?? io.platform,
    ...(o?.binPath !== undefined ? { binPath: o.binPath } : {}),
    ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
    ...(o?.homeDirectory !== undefined ? { homeDirectory: o.homeDirectory } : {}),
    ...(o?.packageDirectory !== undefined ? { packageDirectory: o.packageDirectory } : {}),
    ...(o?.currentVersion !== undefined ? { currentVersion: o.currentVersion } : {}),
    ...(o?.now !== undefined ? { now: o.now } : {}),
    ...(o?.geteuid !== undefined ? { geteuid: o.geteuid } : {}),
    ...(o?.realpath !== undefined ? { realpath: o.realpath } : {}),
    ...(o?.isWritable !== undefined ? { isWritable: o.isWritable } : {}),
    ...(o?.exists !== undefined ? { exists: o.exists } : {}),
    ...(o?.notice !== undefined ? { notice: o.notice } : {}),
    ...(o?.debug !== undefined ? { debug: o.debug } : {}),
  };
}

/** `skill sync [--dir PATH]...`: syncs the bundled `SKILL.md` to detected or explicit directories. */
export function cmdSkillSync(ctx: CommandContext): Promise<number> {
  const rtOverrides = skillSyncRuntimeFor(ctx.io);
  const dirs = ctx.optList("dir");
  const report = runExplicitSkillSync(
    {
      configPath: ctx.configPath,
      cwd: ctx.io.cwd,
      ...(dirs.length > 0 ? { dirs } : {}),
      dryRun: ctx.global.dryRun,
    },
    rtOverrides,
  );

  const env = rtOverrides.env ?? ctx.io.env;
  const platform = rtOverrides.platform ?? ctx.io.platform;
  if (!ctx.global.dryRun && isSudoRoot(env, platform, rtOverrides.geteuid)) {
    errOut("Warning: running skill sync as root under sudo; files created may be owned by root.");
  }

  const ok = report.summary.errors === 0;
  const exitCode = ok ? EXIT_OK : EXIT_RUNTIME;

  if (ctx.global.json) {
    emitJson({
      ok,
      ...(ok
        ? {}
        : {
            error: "skill_sync_failed",
            exit_code: exitCode,
            message: `Failed to sync skill to ${report.summary.errors} target(s)`,
          }),
      action: SKILL_SYNC_COMMAND,
      mode: report.mode,
      dry_run: report.dryRun,
      version: report.version,
      source_path: report.sourcePath,
      source_sha256: report.sourceSha256,
      source_bytes: report.sourceBytes,
      summary: {
        detected: report.summary.detected,
        created: report.summary.created,
        updated: report.summary.updated,
        unchanged: report.summary.unchanged,
        skipped_symlink: report.summary.skippedSymlink,
        errors: report.summary.errors,
      },
      targets: report.targets.map((target) => ({
        agent: target.agent,
        agents: target.agents,
        detection_root: target.detectionRoot,
        skills_dir: target.skillsDir,
        target_path: target.targetPath,
        status: target.status,
        detail: target.detail ?? null,
      })),
      state_path: report.statePath ?? null,
    });
    return Promise.resolve(exitCode);
  }

  out(`source=${displayText(report.sourcePath)}`);
  out(`version=${displayText(report.version)}`);
  out(`sha256=${displayText(report.sourceSha256)}`);
  out(`mode=${report.mode}`);
  out(`dry_run=${report.dryRun ? "yes" : "no"}`);

  if (report.targets.length === 0) {
    out("No installed coding-agent directories detected. Pass --dir PATH to sync to a specific skills directory.");
    return Promise.resolve(exitCode);
  }

  const rows = report.targets.map((target) => [
    target.agents.join(","),
    target.status,
    target.targetPath,
    target.detail ?? "-",
  ]);
  out(formatTable(["AGENT", "STATUS", "PATH", "DETAIL"], rows));
  return Promise.resolve(exitCode);
}

export const skillCommands: readonly CommandSpec[] = [
  {
    name: SKILL_COMMAND,
    summary: "Manage the bundled soltask agent skill",
    usage: `${SKILL_COMMAND} <sync>`,
    subcommands: [
      {
        name: "sync",
        summary: "Sync the bundled soltask SKILL.md to installed coding-agent directories",
        usage: `${SKILL_SYNC_COMMAND} [--dir PATH]...`,
        options: {
          dir: {
            type: "string",
            multiple: true,
            placeholder: "PATH",
            description: "Explicit skills directory to sync into (repeatable; skips auto-detection)",
          },
        },
        positionals: { min: 0, max: 0 },
        handler: cmdSkillSync,
      },
    ],
  },
];
