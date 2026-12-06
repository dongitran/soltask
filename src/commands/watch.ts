import { setTimeout as sleep } from "node:timers/promises";
import type { CommandContext, CommandSpec } from "../context.js";
import { REASONS } from "../domain.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_VALIDATION, EXIT_WATCH_STOPPED } from "../errors.js";
import { displayText, emitJsonLine, errOut, formatTimestamp, out } from "../output.js";
import type { ColumnId, ReasonType, TaskDetailResponse, TaskSummary } from "../types.js";
import { splitCsvList, utcNowIso } from "../util.js";
import { parseColumnFilter, resolveTaskAcrossCommunities } from "./read.js";

const ALL_COLUMNS: readonly ColumnId[] = ["backlog", "queued", "working", "needs", "shipping", "done", "canceled"];
const COLUMN_SET: ReadonlySet<string> = new Set(ALL_COLUMNS);
const REASON_SET: ReadonlySet<string> = new Set(Object.keys(REASONS));
const INITIAL_BACKOFF_MS = 200;
const MAX_BACKOFF_MS = 2_000;

type UntilMatcher =
  | { readonly kind: "col"; readonly col: ColumnId }
  | { readonly kind: "reason"; readonly reason: ReasonType }
  | { readonly kind: "for-me" }
  | { readonly kind: "stage"; readonly stage: string };

function parseUntilConditions(rawItems: readonly string[]): {
  matchers: UntilMatcher[];
  allowsCanceled: boolean;
} {
  const tokens = splitCsvList(rawItems);
  const matchers: UntilMatcher[] = [];
  let allowsCanceled = false;

  for (const raw of tokens) {
    const colon = raw.indexOf(":");
    if (colon !== -1) {
      const prefix = raw.slice(0, colon).trim().toLowerCase();
      const value = raw.slice(colon + 1).trim();
      if (prefix === "col") {
        const lower = value.toLowerCase();
        if (!COLUMN_SET.has(lower)) {
          throw new CliError(`Invalid --until column '${value}'. Valid columns: ${ALL_COLUMNS.join(", ")}.`, {
            exitCode: EXIT_VALIDATION,
          });
        }
        const col = lower as ColumnId;
        if (col === "canceled") {
          allowsCanceled = true;
        }
        matchers.push({ kind: "col", col });
        continue;
      }
      if (prefix === "reason") {
        const lower = value.toLowerCase();
        if (!REASON_SET.has(lower)) {
          throw new CliError(
            `Invalid --until reason '${value}'. Valid reasons: ${Object.keys(REASONS).join(", ")}.`,
            { exitCode: EXIT_VALIDATION },
          );
        }
        matchers.push({ kind: "reason", reason: lower as ReasonType });
        continue;
      }
      if (prefix === "stage") {
        if (value === "") {
          throw new CliError("--until stage:<id> requires a non-empty stage ID.", { exitCode: EXIT_VALIDATION });
        }
        matchers.push({ kind: "stage", stage: value });
        continue;
      }
      throw new CliError(
        `Invalid --until condition '${raw}'. Use col:<name>, reason:<type>, stage:<id>, for-me, or a column/reason name.`,
        { exitCode: EXIT_VALIDATION },
      );
    }

    const lower = raw.toLowerCase();
    if (lower === "for-me") {
      matchers.push({ kind: "for-me" });
    } else if (COLUMN_SET.has(lower)) {
      const col = lower as ColumnId;
      if (col === "canceled") {
        allowsCanceled = true;
      }
      matchers.push({ kind: "col", col });
    } else if (REASON_SET.has(lower)) {
      matchers.push({ kind: "reason", reason: lower as ReasonType });
    } else {
      throw new CliError(
        `Invalid --until condition '${raw}'. Valid tokens: ${[...ALL_COLUMNS, ...Object.keys(REASONS), "for-me", "stage:<id>"].join(", ")}.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
  }

  return { matchers, allowsCanceled };
}

function parseTimeoutSeconds(raw: string | undefined): { seconds: number; ms: number } | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new CliError("--timeout must be a positive number of seconds.", { exitCode: EXIT_VALIDATION });
  }
  return { seconds, ms: Math.max(1, Math.round(seconds * 1000)) };
}

function matchesUntil(task: TaskSummary, matchers: readonly UntilMatcher[]): boolean {
  return matchers.some((matcher) => {
    switch (matcher.kind) {
      case "col":
        return task.col === matcher.col;
      case "reason":
        return task.reason?.type === matcher.reason;
      case "for-me":
        return task.forMe;
      case "stage":
        return task.stage === matcher.stage;
    }
  });
}

function emitTaskUpdate(task: TaskSummary, jsonl: boolean): void {
  if (jsonl) {
    emitJsonLine({
      event: "task",
      community: task.community,
      root: task.root,
      key: task.key,
      col: task.col,
      stage: task.stage,
      stageLabel: task.stageLabel,
      reason: task.reason ?? null,
      forMe: task.forMe,
      title: task.title,
      version: task.version,
    });
    return;
  }
  const stagePart = task.stage !== null ? `/${displayText(task.stage)}` : "";
  const reasonPart =
    task.reason !== undefined ? ` (${task.reason.type}: ${displayText(task.reason.label)})` : "";
  out(
    `[${formatTimestamp(task.last)}] ${displayText(task.key)} [${task.col}${stagePart}] ${displayText(task.title)}${reasonPart}`,
  );
}

function emitCanceledStop(task: TaskSummary, jsonl: boolean): void {
  if (jsonl) {
    emitJsonLine({
      ok: false,
      event: "stopped",
      error: "task_canceled",
      key: task.key,
      community: task.community,
      root: task.root,
      col: task.col,
    });
  } else {
    errOut(`Watch stopped: ${displayText(task.key)} was canceled.`);
  }
}

function isRetryableWatchError(err: unknown): boolean {
  if (err instanceof CliError) {
    if (err.exitCode === EXIT_AUTH || err.payload["error"] === "redirect_refused") {
      return false;
    }
    return err.retryable;
  }
  return false;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

/** `watch [TASK_REF] [--until CONDITIONS] [--col COLS] [--timeout SEC] [--jsonl]` */
async function cmdWatch(ctx: CommandContext): Promise<number> {
  const { matchers: untilMatchers, allowsCanceled } = parseUntilConditions(ctx.optList("until"));
  const { cols: colFilter } = parseColumnFilter(ctx.optList("col"));
  const timeout = parseTimeoutSeconds(ctx.opt("timeout"));
  const jsonl = ctx.flag("jsonl") || ctx.global.json;
  const includeTyping = ctx.flag("include-typing");
  const sleepFn = ctx.io.sleepFn ?? defaultSleep;

  const client = ctx.client();
  const configuredCommunity = ctx.community();
  const taskRef = ctx.positionals[0];
  let target: { community: string; root: string; key: string } | null = null;

  if (taskRef !== undefined) {
    const resolved = await resolveTaskAcrossCommunities(ctx, taskRef);
    target = { community: resolved.task.community, root: resolved.task.root, key: resolved.task.key };
    const detail = await client.request<TaskDetailResponse>(
      "GET",
      `/api/tasks/${encodeURIComponent(target.community)}/${encodeURIComponent(target.root)}`,
    );
    const current = detail.body.task;
    if (untilMatchers.length > 0) {
      if (matchesUntil(current, untilMatchers)) {
        emitTaskUpdate(current, jsonl);
        return EXIT_OK;
      }
      if (!allowsCanceled && current.col === "canceled") {
        emitTaskUpdate(current, jsonl);
        emitCanceledStop(current, jsonl);
        return EXIT_WATCH_STOPPED;
      }
    }
  } else if (ctx.global.waitLive) {
    await client.waitUntilLive(configuredCommunity !== undefined ? [configuredCommunity] : undefined);
  }

  const communityFilter = target?.community ?? configuredCommunity;
  const controller = new AbortController();
  const stop: { reason: "timeout" | "signal" | null; signal: NodeJS.Signals | null } = {
    reason: null,
    signal: null,
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    if (stop.reason === null) {
      stop.reason = "signal";
      stop.signal = sig;
      controller.abort(new Error(sig));
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeout !== null) {
    timer = setTimeout(() => {
      if (stop.reason === null) {
        stop.reason = "timeout";
        controller.abort(new Error("timeout"));
      }
    }, timeout.ms);
  }

  const isAborted = (): boolean => controller.signal.aborted;
  let backoffMs = INITIAL_BACKOFF_MS;

  try {
    while (!isAborted()) {
      let nextDelayMs = backoffMs;
      try {
        for await (const ev of client.streamEvents({ signal: controller.signal })) {
          if (isAborted()) {
            break;
          }
          backoffMs = INITIAL_BACKOFF_MS;

          switch (ev.event) {
            case "status": {
              if (communityFilter !== undefined && ev.data.community !== communityFilter) {
                break;
              }
              const now = new Date();
              if (jsonl) {
                emitJsonLine({
                  event: "status",
                  community: ev.data.community,
                  state: ev.data.state,
                  degradedSince: ev.data.degradedSince,
                  at: utcNowIso(now),
                });
              } else {
                out(
                  `[${formatTimestamp(Math.floor(now.getTime() / 1000))}] status ${displayText(ev.data.community)}: ${ev.data.state}`,
                );
              }
              break;
            }
            case "typing": {
              if (!includeTyping) {
                break;
              }
              if (communityFilter !== undefined && ev.data.community !== communityFilter) {
                break;
              }
              if (target !== null && ev.data.root !== target.root) {
                break;
              }
              const now = new Date();
              if (jsonl) {
                emitJsonLine({
                  event: "typing",
                  community: ev.data.community,
                  channel: ev.data.channel,
                  root: ev.data.root,
                  pubkey: ev.data.pubkey,
                  at: utcNowIso(now),
                });
              } else {
                out(
                  `[${formatTimestamp(Math.floor(now.getTime() / 1000))}] typing ${displayText(ev.data.community)} ${displayText(ev.data.pubkey.slice(0, 8))} in ${displayText(ev.data.channel)}`,
                );
              }
              break;
            }
            case "task": {
              if (target !== null) {
                if (ev.data.community !== target.community || ev.data.root !== target.root) {
                  break;
                }
              } else if (communityFilter !== undefined && ev.data.community !== communityFilter) {
                break;
              }

              const detail = await client.request<TaskDetailResponse>(
                "GET",
                `/api/tasks/${encodeURIComponent(ev.data.community)}/${encodeURIComponent(ev.data.root)}`,
                { signal: controller.signal },
              );
              const task = detail.body.task;
              const shouldDisplay = colFilter === null || colFilter.has(task.col);
              if (shouldDisplay) {
                emitTaskUpdate(task, jsonl);
              }

              if (untilMatchers.length > 0) {
                if (matchesUntil(task, untilMatchers)) {
                  if (!shouldDisplay) {
                    emitTaskUpdate(task, jsonl);
                  }
                  return EXIT_OK;
                }
                if (target !== null && task.col === "canceled" && !allowsCanceled) {
                  if (!shouldDisplay) {
                    emitTaskUpdate(task, jsonl);
                  }
                  emitCanceledStop(task, jsonl);
                  return EXIT_WATCH_STOPPED;
                }
              }
              break;
            }
          }
        }
      } catch (err) {
        if (isAborted()) {
          break;
        }
        if (!isRetryableWatchError(err)) {
          throw err;
        }
        if (err instanceof CliError && err.retryAfter !== null && err.retryAfter > 0) {
          nextDelayMs = Math.min(MAX_BACKOFF_MS, err.retryAfter * 1000);
        }
      }

      if (isAborted()) {
        break;
      }
      try {
        await sleepFn(nextDelayMs, controller.signal);
      } catch {
        if (isAborted()) {
          break;
        }
      }
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  if (stop.reason === "timeout") {
    if (untilMatchers.length > 0) {
      const secs = timeout?.seconds ?? 0;
      const msg = `Watch timed out after ${secs}s before condition matched.`;
      if (jsonl) {
        emitJsonLine({
          ok: false,
          event: "timeout",
          error: "watch_timeout",
          message: msg,
          ...(target !== null ? { key: target.key, community: target.community, root: target.root } : {}),
        });
      } else {
        errOut(msg);
      }
      return EXIT_WATCH_STOPPED;
    }
    return EXIT_OK;
  }

  if (stop.reason === "signal") {
    if (jsonl) {
      emitJsonLine({
        ok: false,
        event: "stopped",
        error: "interrupted",
        signal: stop.signal,
      });
    } else {
      errOut(`Watch stopped (${stop.signal ?? "interrupted"}).`);
    }
    return EXIT_WATCH_STOPPED;
  }

  return EXIT_OK;
}

export const watchCommands: readonly CommandSpec[] = [
  {
    name: "watch",
    summary: "Stream realtime SSE task board updates and optionally wait for a condition",
    usage: "watch [TASK_REF] [--until CONDITIONS] [--col COLS] [--timeout SEC] [--jsonl]",
    options: {
      until: {
        type: "string",
        multiple: true,
        placeholder: "CONDITIONS",
        description: "Exit 0 when a matching column, reason, for-me, or stage:<id> is reached",
      },
      col: {
        type: "string",
        multiple: true,
        placeholder: "COLS",
        description: "Filter displayed task updates by column (backlog..canceled, open)",
      },
      timeout: {
        type: "string",
        placeholder: "SEC",
        description: "Stop watching after SEC seconds",
      },
      jsonl: {
        type: "boolean",
        description: "Emit newline-delimited JSON events",
      },
      "include-typing": {
        type: "boolean",
        description: "Include noisy typing indicator events in output",
      },
    },
    positionals: { min: 0, max: 1 },
    handler: cmdWatch,
  },
];
