import {
  HACKATHON_DRAFTER_HINT,
  hackathonDrafters,
  preflightNewTask,
  type PreflightNewTaskResult,
} from "../../domain.js";
import type { AgentView, ChannelView, DraftDelivery, TaskKindId, TaskSummary } from "../../types.js";
import { assertEventContentBytes } from "../create-helpers.js";
import { resolveCliKind, type CliTaskKind } from "./constants.js";

export interface RunTaskPreflightInput {
  community: string;
  title: string;
  body: string;
  rawKind?: CliTaskKind;
  channel?: string;
  entry?: string;
  channels: readonly ChannelView[];
  agents: readonly AgentView[];
  tasks: readonly TaskSummary[];
  delivery?: DraftDelivery;
  force: boolean;
}

export interface RunTaskPreflightResult {
  preflight: PreflightNewTaskResult;
  wireKind: TaskKindId | undefined;
  blockers: string[];
  warnings: string[];
  ready: boolean;
}

function isOfflineBlocker(message: string): boolean {
  return message.endsWith(" is down. Send it once the agent is back.");
}

/**
 * Shared preflight + `--force` offline-agent bypass runner for both `create` and `draft send`.
 * Preserves structural blockers (such as missing hackathon drafters) even under `--force`,
 * maps `--kind agent`/`plan` CLI aliases to wire `kind: "ask"`, and enforces UTF-8 byte limits.
 */
export function runTaskPreflight(input: RunTaskPreflightInput): RunTaskPreflightResult {
  const { wireKind, channel, entry } = resolveCliKind(input.rawKind, input.channel, input.entry);
  const preflight = preflightNewTask({
    community: input.community,
    title: input.title,
    body: input.body,
    ...(wireKind === undefined ? {} : { kind: wireKind }),
    ...(channel === undefined ? {} : { channel }),
    ...(entry === undefined ? {} : { entry }),
    channels: input.channels,
    agents: input.agents,
    tasks: input.tasks,
    ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
  });

  const warnings = [...preflight.warnings];
  let blockers: string[];

  if (input.force && preflight.channel !== null && preflight.entry !== null) {
    let bypassedOffline = false;
    blockers = [];
    for (const blocker of preflight.blockers) {
      if (isOfflineBlocker(blocker)) {
        bypassedOffline = true;
        warnings.push(`${blocker} (bypassed with --force)`);
      } else {
        blockers.push(blocker);
      }
    }
    if (
      bypassedOffline &&
      input.delivery === undefined &&
      wireKind !== "implementation" &&
      preflight.template?.id === "hackathons"
    ) {
      const message = input.body !== "" ? `${input.title}\n\n${input.body}` : input.title;
      const [drafter, second] = hackathonDrafters(message);
      if (drafter === undefined || second !== undefined) {
        blockers.push(HACKATHON_DRAFTER_HINT);
      } else {
        const drafterAgent = input.agents.find((a) => a.id === drafter && a.pubkey !== null);
        if (!Object.hasOwn(preflight.channel.people, drafter) || drafterAgent === undefined) {
          blockers.push("The named drafter is unavailable in #hackathons.");
        }
      }
    }
  } else {
    blockers = [...preflight.blockers];
  }

  if (preflight.entry !== null) {
    assertEventContentBytes(preflight.previewText, "Composed task message");
  } else {
    const rawMsg = input.body !== "" ? `${input.title}\n\n${input.body}` : input.title;
    assertEventContentBytes(rawMsg, "Task content");
  }

  const ready = blockers.length === 0 && preflight.channel !== null && preflight.entry !== null;
  return { preflight, wireKind, blockers, warnings, ready };
}
