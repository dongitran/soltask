import { setTimeout as sleep } from "node:timers/promises";
import type { CommandContext, CommandSpec } from "../context.js";
import { REASONS, createNameResolver, type NameResolver } from "../domain.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_VALIDATION, EXIT_WATCH_STOPPED } from "../errors.js";
import { displayText, emitJsonLine, errOut, formatTimestamp, out } from "../output.js";
import type {
  AgentsResponse,
  ColumnId,
  PeopleResponse,
  ReasonType,
  TaskDetailResponse,
  TaskListResponse,
  TaskSummary,
} from "../types.js";
import { splitCsvList, utcNowIso } from "../util.js";
import { PROGRAM } from "../version.js";
import { parseColumnFilter } from "./read.js";
import { resolveTaskTarget, waitForLiveCommunities } from "./resolve-task.js";

const ALL_COLUMNS: readonly ColumnId[] = ["backlog", "queued", "working", "needs", "shipping", "done", "canceled"];
const COLUMN_SET: ReadonlySet<string> = new Set(ALL_COLUMNS);
const REASON_SET: ReadonlySet<string> = new Set(Object.keys(REASONS));
const INITIAL_BACKOFF_MS = 200;
const MAX_BACKOFF_MS = 2_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_TIMEOUT_SECONDS = 2_147_483;
const STABLE_STREAM_MS = 5_000;
const STARTUP_DETAIL_SKIP_MS = 1_000;
const MAX_SEEN_VERSIONS = 1_000;

function taskStateSignature(task: TaskSummary): string {
  return `${task.col}\0${task.stage ?? ""}\0${task.reason?.type ?? ""}\0${task.last}`;
}

function taskFingerprint(task: TaskSummary): string {
  return `${task.version}\0${taskStateSignature(task)}`;
}

function recordSeenVersion(seen: Map<string, number>, key: string, version: number): void {
  if (seen.has(key)) {
    seen.delete(key);
  }
  seen.set(key, version);
  while (seen.size > MAX_SEEN_VERSIONS) {
    const oldest = seen.keys().next().value;
    if (oldest !== undefined) {
      seen.delete(oldest);
    } else {
      break;
    }
  }
}

type UntilMatcher =
  | { readonly kind: "col"; readonly col: ColumnId }
  | { readonly kind: "reason"; readonly reason: ReasonType }
  | { readonly kind: "for-me" }
  | { readonly kind: "stage"; readonly stage: string };

function parseUntilConditions(rawItems: readonly string[]): {
  matchers: UntilMatcher[];
  allowsCanceled: boolean;
  includesBacklog: boolean;
} {
  if (rawItems.length === 0) {
    return { matchers: [], allowsCanceled: false, includesBacklog: false };
  }
  const tokens = splitCsvList(rawItems);
  if (tokens.length === 0 || rawItems.some((item) => item.trim() === "")) {
    throw new CliError("--until cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const matchers: UntilMatcher[] = [];
  let allowsCanceled = false;
  let includesBacklog = false;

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
        if (col === "backlog") {
          includesBacklog = true;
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
      if (col === "backlog") {
        includesBacklog = true;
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

  return { matchers, allowsCanceled, includesBacklog };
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
  if (seconds > MAX_TIMEOUT_SECONDS) {
    throw new CliError(`--timeout must be at most ${MAX_TIMEOUT_SECONDS} seconds.`, { exitCode: EXIT_VALIDATION });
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

function emitTaskUpdate(task: TaskSummary, jsonl: boolean, includeCommunity = false): void {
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
  const keyLabel = includeCommunity
    ? `${displayText(task.community)}:${displayText(task.key)}`
    : displayText(task.key);
  const stagePart = task.stage !== null ? `/${displayText(task.stage)}` : "";
  const reasonPart =
    task.reason !== undefined ? ` (${displayText(task.reason.type)}: ${displayText(task.reason.label)})` : "";
  out(
    `[${formatTimestamp(task.last)}] ${keyLabel} [${displayText(task.col)}${stagePart}] ${displayText(task.title)}${reasonPart}`,
  );
}

function emitCanceledStop(task: TaskSummary, jsonl: boolean): void {
  const message = `Watch stopped: ${displayText(task.key)} was canceled.`;
  if (jsonl) {
    emitJsonLine({
      ok: false,
      event: "stopped",
      error: "task_canceled",
      message,
      exit_code: EXIT_WATCH_STOPPED,
      key: task.key,
      community: task.community,
      root: task.root,
      col: task.col,
    });
  } else {
    errOut(message);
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
  const { matchers: untilMatchers, allowsCanceled, includesBacklog } = parseUntilConditions(ctx.optList("until"));
  const { cols: colFilter } = parseColumnFilter(ctx.optList("col"));
  const timeout = parseTimeoutSeconds(ctx.opt("timeout"));
  const jsonl = ctx.flag("jsonl") || ctx.global.json;
  const includeTyping = ctx.flag("include-typing");
  const sleepFn = ctx.io.sleepFn ?? defaultSleep;
  const addJitter = ctx.io.sleepFn === undefined;

  if (!jsonl && (includesBacklog || colFilter?.has("backlog") === true)) {
    errOut(`Note: Backlog items are stored as drafts and do not stream over SSE; run '${PROGRAM} draft list' to view them.`);
  }

  const client = ctx.client();
  const configuredCommunity = ctx.community();
  const taskRef = ctx.positionals[0];

  const controller = new AbortController();
  const stop: { reason: "timeout" | "signal" | "early_exit" | null; signal: NodeJS.Signals | null; exitCode: number } = {
    reason: null,
    signal: null,
    exitCode: EXIT_OK,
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
  const triggerEarlyExit = (code: number): void => {
    if (stop.reason === null) {
      stop.reason = "early_exit";
      stop.exitCode = code;
      controller.abort(new Error("early_exit"));
    }
  };

  let target: { community: string; root: string; key: string } | null = null;
  let lastEmittedVersion: number | null = null;
  let lastEmittedStateSig: string | null = null;
  let lastEmittedFingerprint: string | null = null;
  let startupDetailFetchedAtMs: number | null = null;
  let connectCount = 0;
  const streamState: { openedAtMs: number | null; retryMs: number | null } = {
    openedAtMs: null,
    retryMs: null,
  };
  const isStreamStable = (): boolean =>
    streamState.openedAtMs !== null && Date.now() - streamState.openedAtMs >= STABLE_STREAM_MS;
  let backoffMs = INITIAL_BACKOFF_MS;
  const seenVersions = new Map<string, number>();
  const boardEtags = new Map<string, string>();

  try {
    // Bound initial task resolution and --wait-live by the same AbortController/timeout/signals.
    try {
      if (taskRef !== undefined) {
        const resolved = await resolveTaskTarget(ctx, taskRef, { signal: controller.signal });
        target = { community: resolved.task.community, root: resolved.task.root, key: resolved.task.key };
        const current = resolved.detail?.task ?? resolved.task;
        if (resolved.detail !== undefined) {
          startupDetailFetchedAtMs = Date.now();
        }
        lastEmittedVersion = current.version;
        lastEmittedStateSig = taskStateSignature(current);
        lastEmittedFingerprint = taskFingerprint(current);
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
        await waitForLiveCommunities(ctx, configuredCommunity !== undefined ? [configuredCommunity] : undefined, {
          signal: controller.signal,
        });
      }
    } catch (err) {
      if (!isAborted()) {
        throw err;
      }
    }

    const communityFilter = target?.community ?? configuredCommunity;
    const showMultiCommunity = target === null && communityFilter === undefined;

    interface TypingLookup {
      resolver: NameResolver;
      channels: Map<string, string>;
    }
    const typingLookups = new Map<string, TypingLookup>();
    const loadTypingLookup = async (communityId: string): Promise<TypingLookup | undefined> => {
      const cached = typingLookups.get(communityId);
      if (cached !== undefined) {
        return cached;
      }
      try {
        const [agentsRes, peopleRes, communities] = await Promise.all([
          client.request<AgentsResponse>("GET", "/api/agents", { query: { community: communityId }, signal: controller.signal }),
          client.request<PeopleResponse>("GET", "/api/people", { query: { community: communityId }, signal: controller.signal }),
          client.communities(controller.signal),
        ]);
        const channelMap = new Map<string, string>();
        const comm = communities.find((c) => c.id === communityId);
        if (comm !== undefined) {
          for (const ch of comm.channels) {
            channelMap.set(ch.id, ch.slug);
          }
        }
        const entry: TypingLookup = {
          resolver: createNameResolver(agentsRes.body.agents, peopleRes.body.people, communityId),
          channels: channelMap,
        };
        typingLookups.set(communityId, entry);
        return entry;
      } catch {
        return undefined;
      }
    };

    const evaluateTargetTask = (task: TaskSummary, onlyIfNewer: boolean): number | null => {
      const sig = taskStateSignature(task);
      const fp = taskFingerprint(task);
      const versionReset = lastEmittedVersion !== null && task.version < lastEmittedVersion;
      const isNewer =
        lastEmittedFingerprint === null ||
        (fp !== lastEmittedFingerprint &&
          (lastEmittedVersion === null || task.version > lastEmittedVersion || sig !== lastEmittedStateSig));
      if (versionReset && !isNewer) {
        lastEmittedVersion = task.version;
        lastEmittedStateSig = sig;
        lastEmittedFingerprint = fp;
      }

      const matched = untilMatchers.length > 0 && matchesUntil(task, untilMatchers);
      const canceledStop = untilMatchers.length > 0 && task.col === "canceled" && !allowsCanceled;

      const shouldDisplay = (colFilter === null || colFilter.has(task.col)) && (!onlyIfNewer || isNewer);
      if (shouldDisplay) {
        emitTaskUpdate(task, jsonl);
        lastEmittedVersion = task.version;
        lastEmittedStateSig = sig;
        lastEmittedFingerprint = fp;
      }
      if (matched) {
        if (!shouldDisplay) {
          emitTaskUpdate(task, jsonl);
          lastEmittedVersion = task.version;
          lastEmittedStateSig = sig;
          lastEmittedFingerprint = fp;
        }
        return EXIT_OK;
      }
      if (canceledStop) {
        if (!shouldDisplay) {
          emitTaskUpdate(task, jsonl);
          lastEmittedVersion = task.version;
          lastEmittedStateSig = sig;
          lastEmittedFingerprint = fp;
        }
        emitCanceledStop(task, jsonl);
        return EXIT_WATCH_STOPPED;
      }
      return null;
    };

    const onOpen = async (): Promise<void> => {
      connectCount += 1;
      streamState.openedAtMs = Date.now();
      if (isAborted()) {
        return;
      }
      if (target !== null) {
        if (
          connectCount === 1 &&
          startupDetailFetchedAtMs !== null &&
          Date.now() - startupDetailFetchedAtMs < STARTUP_DETAIL_SKIP_MS
        ) {
          return;
        }
        const detail = await client.request<TaskDetailResponse>(
          "GET",
          `/api/tasks/${encodeURIComponent(target.community)}/${encodeURIComponent(target.root)}`,
          { signal: controller.signal },
        );
        const exitNow = evaluateTargetTask(detail.body.task, true);
        if (exitNow !== null) {
          triggerEarlyExit(exitNow);
        }
        return;
      }
      if (untilMatchers.length > 0) {
        const targetIds =
          communityFilter !== undefined
            ? [communityFilter]
            : (await client.communities(controller.signal)).map((community) => community.id);
        const lists = await Promise.all(
          targetIds.map(async (id) => {
            const prevEtag = boardEtags.get(id);
            const res = await client.request<TaskListResponse | undefined>("GET", "/api/tasks", {
              query: { community: id },
              ...(prevEtag === undefined ? {} : { etag: prevEtag }),
              signal: controller.signal,
            });
            if (res.etag !== null) {
              boardEtags.set(id, res.etag);
            }
            if (res.status === 304 || res.body === undefined) {
              return [];
            }
            return res.body.tasks;
          }),
        );
        const matchedTask = lists.flat().find((task) => matchesUntil(task, untilMatchers));
        if (matchedTask !== undefined) {
          emitTaskUpdate(matchedTask, jsonl, showMultiCommunity);
          triggerEarlyExit(EXIT_OK);
        }
      }
    };

    while (!isAborted()) {
      streamState.openedAtMs = null;
      let retryAfterOverrideMs: number | null = null;
      try {
        for await (const ev of client.streamEvents({
          signal: controller.signal,
          onOpen,
          onRetryHint: (ms) => {
            streamState.retryMs = ms;
          },
        })) {
          if (isAborted()) {
            break;
          }
          if (isStreamStable()) {
            backoffMs = INITIAL_BACKOFF_MS;
          }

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
                  `[${formatTimestamp(Math.floor(now.getTime() / 1000))}] status ${displayText(ev.data.community)}: ${displayText(ev.data.state)}`,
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
              const lookup = await loadTypingLookup(ev.data.community);
              if (isAborted()) {
                break;
              }
              const actorName = lookup?.resolver.name(ev.data.pubkey) ?? ev.data.pubkey.slice(0, 8);
              const channelSlug = lookup?.channels.get(ev.data.channel);
              const channelDisplay = channelSlug !== undefined ? `#${channelSlug}` : ev.data.channel;
              const now = new Date();
              if (jsonl) {
                emitJsonLine({
                  event: "typing",
                  community: ev.data.community,
                  channel: ev.data.channel,
                  ...(channelSlug === undefined ? {} : { channel_slug: channelSlug }),
                  root: ev.data.root,
                  pubkey: ev.data.pubkey,
                  actor_name: actorName,
                  at: utcNowIso(now),
                });
              } else {
                out(
                  `[${formatTimestamp(Math.floor(now.getTime() / 1000))}] typing ${displayText(ev.data.community)} ${displayText(actorName)} in ${displayText(channelDisplay)}`,
                );
              }
              break;
            }
            case "task": {
              if (target !== null) {
                if (ev.data.community !== target.community || ev.data.root !== target.root) {
                  break;
                }
                if (lastEmittedVersion !== null && ev.data.version === lastEmittedVersion) {
                  break;
                }
                const detail = await client.request<TaskDetailResponse>(
                  "GET",
                  `/api/tasks/${encodeURIComponent(ev.data.community)}/${encodeURIComponent(ev.data.root)}`,
                  { signal: controller.signal },
                );
                const exitNow = evaluateTargetTask(detail.body.task, true);
                if (exitNow !== null) {
                  return exitNow;
                }
                break;
              }

              if (communityFilter !== undefined && ev.data.community !== communityFilter) {
                break;
              }
              const seenKey = `${ev.data.community}:${ev.data.root}`;
              if (seenVersions.get(seenKey) === ev.data.version) {
                break;
              }
              const detail = await client.request<TaskDetailResponse>(
                "GET",
                `/api/tasks/${encodeURIComponent(ev.data.community)}/${encodeURIComponent(ev.data.root)}`,
                { signal: controller.signal, allowStatuses: [404] },
              );
              recordSeenVersion(seenVersions, seenKey, ev.data.version);
              if (detail.status === 404) {
                break;
              }
              const task = detail.body.task;
              const shouldDisplay = colFilter === null || colFilter.has(task.col);
              if (shouldDisplay) {
                emitTaskUpdate(task, jsonl, showMultiCommunity);
              }
              if (untilMatchers.length > 0 && matchesUntil(task, untilMatchers)) {
                if (!shouldDisplay) {
                  emitTaskUpdate(task, jsonl, showMultiCommunity);
                }
                return EXIT_OK;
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
          retryAfterOverrideMs = Math.min(MAX_RETRY_AFTER_MS, err.retryAfter * 1000);
        }
      }

      if (isAborted()) {
        break;
      }
      if (isStreamStable()) {
        backoffMs = INITIAL_BACKOFF_MS;
      }
      const baseDelay = streamState.retryMs !== null ? Math.max(streamState.retryMs, backoffMs) : backoffMs;
      const capDelay = streamState.retryMs !== null ? Math.max(MAX_BACKOFF_MS, streamState.retryMs) : MAX_BACKOFF_MS;
      const jitter = addJitter ? Math.floor(Math.random() * Math.min(200, Math.max(1, Math.floor(baseDelay * 0.25)))) : 0;
      const nextDelayMs = retryAfterOverrideMs ?? Math.min(capDelay, baseDelay + jitter);
      try {
        await sleepFn(nextDelayMs, controller.signal);
      } catch (err) {
        if (isAborted()) {
          break;
        }
        throw err;
      }
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    }
  } finally {
    controller.abort();
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  if (stop.reason === "early_exit") {
    return stop.exitCode;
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
          exit_code: EXIT_WATCH_STOPPED,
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
    const message = `Watch stopped (${stop.signal ?? "interrupted"}).`;
    if (jsonl) {
      emitJsonLine({
        ok: false,
        event: "stopped",
        error: "interrupted",
        message,
        exit_code: EXIT_WATCH_STOPPED,
        signal: stop.signal,
      });
    } else {
      errOut(message);
    }
    return EXIT_WATCH_STOPPED;
  }

  return EXIT_OK;
}

export const watchCommands: readonly CommandSpec[] = [
  {
    name: "watch",
    summary: "Stream realtime SSE task board updates and optionally wait for a condition",
    usage: "watch [TASK_REF] [--until CONDITIONS] [--col COLS] [--timeout SEC] [--jsonl] [--include-typing]",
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
