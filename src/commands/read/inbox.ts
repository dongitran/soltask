import type { CommandContext } from "../../context.js";
import { nextCommandForTask } from "../../domain.js";
import { EXIT_OK } from "../../errors.js";
import { emitJson, formatTable, formatTimestamp, out } from "../../output.js";
import type { TaskListResponse, TaskSummary } from "../../types.js";
import { formatRelativeAge, oneLine, parsePositiveInt, truncate } from "../../util.js";
import { fetchCommunities, waitForLiveCommunities, type CommunitySyncSummary } from "../resolve-task.js";
import {
  compareNaturalKey,
  fetchDirectories,
  warnUnhealthyCommunities,
  type CommunityDirectory,
} from "./filters.js";

/** `inbox [--for-me] [--compact] [--limit N]` */
export async function cmdInbox(ctx: CommandContext): Promise<number> {
  const forMeOnly = ctx.flag("for-me");
  const compact = ctx.flag("compact");
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : undefined;

  const client = ctx.client();
  const configured = ctx.community();
  let targetIds: string[];
  let responses: Array<{ id: string; body: TaskListResponse }>;
  let directories: Map<string, CommunityDirectory>;

  if (configured !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization: fetch needs tasks + agents + people concurrently
    targetIds = [configured];
    const [taskRes, dirs] = await Promise.all([
      client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: configured, col: "needs" } }),
      fetchDirectories(ctx, [configured]),
    ]);
    responses = [{ id: configured, body: taskRes.body }];
    directories = dirs;
  } else {
    if (configured !== undefined) {
      await waitForLiveCommunities(ctx, [configured]);
      targetIds = [configured];
    } else {
      const communities = await fetchCommunities(ctx);
      targetIds = communities.map((c) => c.id);
    }

    const [taskResponses, dirs] = await Promise.all([
      Promise.all(
        targetIds.map(async (id) => {
          const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
            query: { community: id, col: "needs" },
          });
          return { id, body: res.body };
        }),
      ),
      fetchDirectories(ctx, targetIds),
    ]);
    responses = taskResponses;
    directories = dirs;
  }

  const syncSummaries: CommunitySyncSummary[] = responses.map(({ id, body }) => ({
    id,
    status: body.status.state,
    lagSeconds: body.status.lagSeconds,
  }));
  warnUnhealthyCommunities(ctx, syncSummaries);

  const needsTasks = responses
    .flatMap((entry) => entry.body.tasks)
    .filter((task) => task.col === "needs" && (!forMeOnly || task.forMe));

  const waitingAt = (task: TaskSummary): number => task.reason?.at ?? task.since;
  const sortOldestFirst = (a: TaskSummary, b: TaskSummary): number =>
    waitingAt(a) - waitingAt(b) || compareNaturalKey(a.key, b.key);

  const forMeAll = needsTasks.filter((task) => task.forMe).sort(sortOldestFirst);
  const waitingAll = forMeOnly ? [] : needsTasks.filter((task) => !task.forMe).sort(sortOldestFirst);

  const forMeSlice = limit !== undefined ? forMeAll.slice(0, limit) : forMeAll;
  const remaining = limit !== undefined ? Math.max(0, limit - forMeSlice.length) : undefined;
  const waitingSlice = remaining !== undefined ? waitingAll.slice(0, remaining) : waitingAll;

  const nowSeconds = Math.floor(Date.now() / 1000);
  const multiCommunity = targetIds.length > 1;
  const enrich = (task: TaskSummary) => {
    const dir = directories.get(task.community);
    const resolver = dir?.resolver;
    const byName = task.reason !== undefined ? (resolver?.name(task.reason.by) ?? task.reason.by) : null;
    const waitingOn =
      task.reason !== undefined ? task.reason.forWho.map((actor) => resolver?.name(actor) ?? actor) : [];
    const blockedUntil =
      task.reason?.type === "retry" && task.reason.until !== undefined && task.reason.until > nowSeconds
        ? task.reason.until
        : undefined;
    return {
      ...task,
      by_name: byName,
      waiting_on: waitingOn,
      waiting_since: waitingAt(task),
      next_command: nextCommandForTask(task, nowSeconds, multiCommunity, dir?.agents ?? []),
      ...(blockedUntil === undefined ? {} : { blocked_until: blockedUntil }),
    };
  };

  const forMeItems = forMeSlice.map(enrich);
  const waitingItems = waitingSlice.map(enrich);
  const total = forMeAll.length + waitingAll.length;
  const returned = forMeItems.length + waitingItems.length;
  const truncated = returned < total;

  if (ctx.global.json) {
    emitJson({
      for_me: forMeItems,
      waiting_on_others: waitingItems,
      total,
      returned,
      total_for_me: forMeAll.length,
      total_waiting: waitingAll.length,
      truncated,
      communities: syncSummaries,
    });
    return EXIT_OK;
  }

  if (total === 0) {
    out("Inbox is clear.");
    return EXIT_OK;
  }

  const formatInboxReason = (item: (typeof forMeItems)[number]): string => {
    if (item.reason === undefined) {
      return "-";
    }
    return item.reason.level !== undefined ? `${item.reason.type} [${item.reason.level}]` : item.reason.type;
  };
  const formatInboxNext = (item: (typeof forMeItems)[number]): string => {
    if (item.next_command !== null) {
      return item.next_command;
    }
    if (item.blocked_until !== undefined) {
      return `wait until ${formatTimestamp(item.blocked_until)}`;
    }
    return "-";
  };

  const communityHeader = multiCommunity ? ["COMMUNITY"] : [];
  const forMeHeaders = compact
    ? ["KEY", ...communityHeader, "WAITING", "REASON", "BY", "PRIORITY", "TITLE"]
    : ["KEY", ...communityHeader, "WAITING", "REASON", "BY", "PRIORITY", "TITLE", "NEXT"];
  const waitingHeaders = compact
    ? ["KEY", ...communityHeader, "WAITING", "REASON", "WAITING ON", "BY", "PRIORITY", "TITLE"]
    : ["KEY", ...communityHeader, "WAITING", "REASON", "WAITING ON", "BY", "PRIORITY", "TITLE", "NEXT"];

  const toForMeRows = (items: typeof forMeItems) =>
    items.map((item) => [
      item.key,
      ...(multiCommunity ? [item.community] : []),
      formatRelativeAge(item.waiting_since),
      formatInboxReason(item),
      item.by_name ?? "-",
      item.priority,
      truncate(oneLine(item.title), 50),
      ...(compact ? [] : [formatInboxNext(item)]),
    ]);

  const toWaitingRows = (items: typeof waitingItems) =>
    items.map((item) => [
      item.key,
      ...(multiCommunity ? [item.community] : []),
      formatRelativeAge(item.waiting_since),
      formatInboxReason(item),
      item.waiting_on.length > 0 ? item.waiting_on.join(", ") : "-",
      item.by_name ?? "-",
      item.priority,
      truncate(oneLine(item.title), 50),
      ...(compact ? [] : [formatInboxNext(item)]),
    ]);

  out(`For you (${forMeItems.length})`);
  if (forMeItems.length > 0) {
    out(formatTable(forMeHeaders, toForMeRows(forMeItems)));
  } else {
    out("  (none)");
  }

  if (!forMeOnly) {
    out("");
    out(`Waiting on others (${waitingItems.length})`);
    if (waitingItems.length > 0) {
      out(formatTable(waitingHeaders, toWaitingRows(waitingItems)));
    } else {
      out("  (none)");
    }
  }

  if (truncated) {
    out("");
    out(`Showing ${returned} of ${total} inbox tasks.`);
  }

  return EXIT_OK;
}
