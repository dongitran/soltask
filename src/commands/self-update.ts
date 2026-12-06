import type { CommandContext, CommandSpec, RuntimeIO } from "../context.js";
import { EXIT_OK, EXIT_RUNTIME } from "../errors.js";
import { emitJson, out } from "../output.js";
import { SELF_UPDATE_COMMAND } from "../self-update/policy.js";
import {
  describeOutcome,
  formatSelfUpdateStatusLines,
  runManualSelfUpdate,
  type ManualSelfUpdateReport,
  type SelfUpdateRuntime,
} from "../self-update/run.js";
import { oneLine } from "../util.js";

export function selfUpdateRuntimeFor(io: RuntimeIO, args?: readonly string[]): Partial<SelfUpdateRuntime> {
  const o = io.selfUpdate;
  return {
    ...o,
    env: o?.env ?? io.env,
    platform: o?.platform ?? io.platform,
    hostname: o?.hostname ?? io.hostname,
    ...(o?.args !== undefined ? { args: o.args } : args !== undefined ? { args } : {}),
  };
}

function dryRunResult(report: ManualSelfUpdateReport): string {
  const { status, outcome } = report;
  if (outcome.kind === "failed") {
    return describeOutcome(outcome);
  }
  if (!report.updateAvailable) {
    return `dry-run (current: ${status.installed} is the newest release)`;
  }
  if (report.wouldInstall && report.installCommand !== undefined && status.latest !== undefined) {
    return `dry-run (would install ${status.installed} -> ${status.latest} via: ${oneLine(report.installCommand)})`;
  }
  const reason = outcome.kind === "skipped" || outcome.kind === "notified" ? outcome.reason : "update unavailable";
  return `dry-run (would not install: ${oneLine(reason)})`;
}

function resultSummary(report: ManualSelfUpdateReport): { readonly result: string; readonly text: string } {
  const { status, mode, outcome } = report;
  if (mode === "check") {
    const result = status.latest === undefined ? "unknown" : report.updateAvailable ? "update-available" : "current";
    return { result, text: result };
  }
  if (mode === "dry-run") {
    const text = dryRunResult(report);
    return { result: outcome.kind === "failed" ? "failed" : "dry-run", text };
  }
  return { result: outcome.kind, text: describeOutcome(outcome) };
}

export async function cmdSelfUpdate(ctx: CommandContext): Promise<number> {
  const report = await runManualSelfUpdate(
    {
      configPath: ctx.configPath,
      cwd: ctx.io.cwd,
      checkOnly: ctx.flag("check"),
      dryRun: ctx.global.dryRun,
    },
    selfUpdateRuntimeFor(ctx.io),
  );
  const { status, outcome } = report;
  const ok = outcome.kind !== "failed";
  const exitCode = ok ? EXIT_OK : EXIT_RUNTIME;
  const { result, text } = resultSummary(report);

  if (ctx.global.json) {
    const message = report.mode === "dry-run" ? text : describeOutcome(outcome);
    emitJson({
      ok,
      ...(ok
        ? {}
        : {
            error: status.checkError !== undefined ? "update_check_failed" : "self_update_failed",
            exit_code: exitCode,
          }),
      action: SELF_UPDATE_COMMAND,
      mode: report.mode,
      dry_run: ctx.global.dryRun,
      package: status.packageName,
      installed: status.installed,
      latest: status.latest ?? null,
      check_error: status.checkError ?? null,
      update_available: report.updateAvailable,
      would_install: report.wouldInstall,
      policy: { mode: status.policy.policy, reason: status.policy.reason, explicit: status.policy.explicit },
      install: {
        kind: status.location.kind,
        package_directory: status.location.packageDirectory ?? null,
        prefix: status.location.prefix ?? null,
        writable: status.location.writable,
        detail: status.location.detail,
      },
      registry: status.registryUrl,
      state_path: status.statePath,
      install_command: report.installCommand ?? null,
      result,
      message,
      ...(outcome.kind === "updated" ? { from: outcome.from, to: outcome.to } : {}),
      ...(outcome.kind === "notified" || (outcome.kind === "failed" && outcome.manualCommand !== undefined)
        ? { manual_command: outcome.manualCommand }
        : {}),
    });
    return exitCode;
  }

  for (const line of formatSelfUpdateStatusLines(status)) {
    out(line);
  }
  out(`result=${text}`);
  return exitCode;
}

export const selfUpdateCommands: readonly CommandSpec[] = [
  {
    name: SELF_UPDATE_COMMAND,
    summary: "Check for a newer release or upgrade the global soltask install",
    usage: `${SELF_UPDATE_COMMAND} [--check]`,
    options: {
      check: { type: "boolean", description: "Check the latest version and install details without upgrading" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdSelfUpdate,
  },
];
