import type { CommandContext } from "../../context.js";
import { classifyActivityEvent } from "../../domain.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../../errors.js";
import { emitJson, formatTable, formatTimestamp, out } from "../../output.js";
import type { ActivityItem, ActivityResponse, CommunityView } from "../../types.js";
import { oneLine, parsePositiveInt, truncate } from "../../util.js";
import { fetchCommunities, parseScopedTaskRef } from "../resolve-task.js";
import { fetchDirectories, syncSummariesFor, warnUnhealthyCommunities, type CommunityDirectory } from "./filters.js";

export const ACTIVITY_TYPES = ["all", "cards", "people", "failures"] as const;
type ActivityTypeFilter = (typeof ACTIVITY_TYPES)[number];
const MAX_ACTIVITY_LIMIT = 200;
const DEFAULT_ACTIVITY_LIMIT = 30;

/** `activity [--limit N] [--type TYPE] [--task REF]` */
export async function cmdActivity(ctx: CommandContext): Promise<number> {
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : DEFAULT_ACTIVITY_LIMIT;
  if (limit > MAX_ACTIVITY_LIMIT) {
    throw new CliError(`--limit must be at most ${MAX_ACTIVITY_LIMIT}.`, { exitCode: EXIT_VALIDATION });
  }
  const typeFilter = (ctx.opt("type") ?? "all") as ActivityTypeFilter;
  const rawTaskFilter = ctx.opt("task");
  let scopedTaskCommunity: string | undefined;
  let taskFilterLower: string | undefined;
  if (rawTaskFilter !== undefined) {
    if (rawTaskFilter.trim() === "") {
      throw new CliError("--task cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    const parsed = parseScopedTaskRef(rawTaskFilter);
    scopedTaskCommunity = parsed.community;
    taskFilterLower = parsed.ref.toLowerCase();
  }

  const client = ctx.client();
  const configured = ctx.community();
  const effectiveCommunity = scopedTaskCommunity ?? configured;
  const fetchLimit =
    typeFilter !== "all" || taskFilterLower !== undefined ? MAX_ACTIVITY_LIMIT : Math.min(limit + 1, MAX_ACTIVITY_LIMIT);

  let allCommunities: CommunityView[];
  let targetIds: string[];
  let responses: Array<{ id: string; items: ActivityItem[] }>;
  let directories: Map<string, CommunityDirectory>;

  if (effectiveCommunity !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization: communities + activity + agents + people all concurrent
    targetIds = [effectiveCommunity];
    const [fetchedCommunities, actRes, dirs] = await Promise.all([
      client.communities(),
      client.request<ActivityResponse>("GET", "/api/activity", {
        query: { community: effectiveCommunity, limit: fetchLimit },
      }),
      fetchDirectories(ctx, [effectiveCommunity]),
    ]);
    allCommunities = fetchedCommunities;
    responses = [{ id: effectiveCommunity, items: actRes.body.items }];
    directories = dirs;
  } else {
    allCommunities = await fetchCommunities(ctx, effectiveCommunity !== undefined ? [effectiveCommunity] : undefined);
    targetIds = effectiveCommunity !== undefined ? [effectiveCommunity] : allCommunities.map((c) => c.id);
    const [actResponses, dirs] = await Promise.all([
      Promise.all(
        targetIds.map(async (id) => {
          const res = await client.request<ActivityResponse>("GET", "/api/activity", {
            query: { community: id, limit: fetchLimit },
          });
          return { id, items: res.body.items };
        }),
      ),
      fetchDirectories(ctx, targetIds),
    ]);
    responses = actResponses;
    directories = dirs;
  }

  const syncSummaries = syncSummariesFor(targetIds, allCommunities);
  const serverCapped = responses.some(({ items }) => items.length >= MAX_ACTIVITY_LIMIT);

  warnUnhealthyCommunities(ctx, syncSummaries);

  const mergedAll: Array<{ community: string; item: ActivityItem }> = responses
    .flatMap(({ id, items }) => items.map((item) => ({ community: id, item })))
    .sort((a, b) => b.item.event.created_at - a.item.event.created_at || a.item.event.id.localeCompare(b.item.event.id));

  const fallbackProtocolCtx = {
    isPerson: () => true,
    isMachine: () => false,
    agentNames: [] as readonly string[],
  };

  const matchedAll = mergedAll
    .map(({ community, item }) => {
      const dir = directories.get(community);
      const classified = classifyActivityEvent(item.event, dir?.protocolContext ?? fallbackProtocolCtx);
      return {
        ...item,
        community,
        author_name: dir?.resolver.name(item.event.pubkey) ?? item.event.pubkey,
        signal: classified.signal,
        is_reaction: item.event.kind === 7,
        card_tags: classified.cardTags,
        _classified: classified,
      };
    })
    .filter((entry) => {
      if (scopedTaskCommunity !== undefined && entry.community !== scopedTaskCommunity) {
        return false;
      }
      if (taskFilterLower !== undefined) {
        const keyMatch = entry.task.key.toLowerCase() === taskFilterLower;
        const rootMatch = entry.task.root.toLowerCase().startsWith(taskFilterLower);
        if (!keyMatch && !rootMatch) {
          return false;
        }
      }
      switch (typeFilter) {
        case "all":
          return true;
        case "cards":
          return entry._classified.isCard;
        case "people":
          return entry._classified.isPerson;
        case "failures":
          return entry._classified.isFailure;
      }
    });

  const truncated = matchedAll.length > limit || serverCapped;
  const enriched = matchedAll.slice(0, limit).map(({ _classified: _ignored, ...rest }) => rest);

  if (ctx.global.json) {
    emitJson({ items: enriched, communities: syncSummaries, returned: enriched.length, truncated });
    return EXIT_OK;
  }

  if (enriched.length === 0) {
    out("No recent activity.");
    return EXIT_OK;
  }

  const multi = targetIds.length > 1;
  const headers = multi
    ? ["TIME", "COMMUNITY", "TASK", "AUTHOR", "TYPE", "SUMMARY"]
    : ["TIME", "TASK", "AUTHOR", "TYPE", "SUMMARY"];

  out(
    formatTable(
      headers,
      enriched.map((entry) => [
        formatTimestamp(entry.event.created_at),
        ...(multi ? [entry.community] : []),
        entry.task.key,
        entry.author_name,
        entry.signal,
        truncate(oneLine(entry.event.content), 80),
      ]),
    ),
  );
  if (truncated) {
    out(`Showing ${enriched.length} activity ${enriched.length === 1 ? "item" : "items"} (more available).`);
  }
  return EXIT_OK;
}
