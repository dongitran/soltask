import { CliError, EXIT_VALIDATION } from "../../errors.js";
import type { TaskKindId } from "../../types.js";

export const HEX64 = /^[0-9a-f]{64}$/i;
export const DRAFT_ID_RE = /^[\w-]{16}$/;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 60_000;
export const MAX_MESSAGE_CHARS = 65_536;
export const MAX_DECIDE_REASON_CHARS = 65_000;
export const MAX_SHORT_REASON_CHARS = 2_000;
export const MAX_LABELS = 10;
export const MAX_LABEL_LEN = 40;
export const MAX_MENTIONS = 50;

export const CLI_TASK_KIND_CHOICES = [
  "brainstorm",
  "canon",
  "hackathons",
  "implementation",
  "bug",
  "ask",
  "agent",
  "plan",
] as const;

export type CliTaskKind = (typeof CLI_TASK_KIND_CHOICES)[number];

/** Validates label count (<= 10) and individual label lengths (1..40). */
export function validateLabels(labels: readonly string[]): void {
  if (labels.length > MAX_LABELS) {
    throw new CliError(`At most ${MAX_LABELS} labels are allowed (got ${labels.length}).`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  for (const label of labels) {
    if (label.length === 0) {
      throw new CliError("Labels cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    if (label.length > MAX_LABEL_LEN) {
      throw new CliError(`Each label must be at most ${MAX_LABEL_LEN} characters (got '${label}').`, {
        exitCode: EXIT_VALIDATION,
      });
    }
  }
}

/** Validates task title and body lengths against server limits. */
export function validateTaskTextLimits(title: string, body: string): void {
  if (title.length > MAX_TITLE_CHARS) {
    throw new CliError(`Task title must be at most ${MAX_TITLE_CHARS} characters.`, { exitCode: EXIT_VALIDATION });
  }
  if (body.length > MAX_BODY_CHARS) {
    throw new CliError(`Task body must be at most ${MAX_BODY_CHARS.toLocaleString("en-US")} characters.`, {
      exitCode: EXIT_VALIDATION,
    });
  }
}

/**
 * Resolves CLI `--kind` aliases (`agent`, `plan`) to wire-valid `TaskKindId` (`"ask"`) with default channel/entry.
 * The server's `POST /api/tasks` only accepts `brainstorm | canon | hackathons | implementation | bug | ask`.
 */
export function resolveCliKind(
  rawKind: CliTaskKind | undefined,
  channelOpt: string | undefined,
  entryOpt: string | undefined,
): { wireKind: TaskKindId | undefined; channel: string | undefined; entry: string | undefined } {
  if (rawKind === "agent") {
    return {
      wireKind: "ask",
      channel: channelOpt ?? "general",
      entry: entryOpt ?? "agent-lead",
    };
  }
  if (rawKind === "plan") {
    return {
      wireKind: "ask",
      channel: channelOpt ?? "plan",
      entry: entryOpt ?? "plan-agent",
    };
  }
  return {
    wireKind: rawKind,
    channel: channelOpt,
    entry: entryOpt,
  };
}
