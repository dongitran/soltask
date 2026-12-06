import type { CommandContext } from "../../context.js";
import { PRIORITIES, REASONS } from "../../domain.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../../errors.js";
import { displayText, emitJson, errOut, formatTable, out } from "../../output.js";
import type {
  AgentsResponse,
  CommunityView,
  Priority,
  ReasonType,
  RiskLevel,
  TaskListResponse,
  TaskSummary,
} from "../../types.js";
import { formatRelativeAge, nonEmptyString, oneLine, parsePositiveInt, splitCsvList, truncate } from "../../util.js";
import { PROGRAM } from "../../version.js";
import { fetchCommunities, type CommunitySyncSummary } from "../resolve-task.js";
import {
  compareNaturalKey,
  parseColumnFilter,
  parseRiskFilter,
  parseTemplateFilter,
  parseValidatedList,
  priorityRank,
  warnUnhealthyCommunities,
} from "./filters.js";

const HEX64 = /^[0-9a-f]{64}$/i;
type SortField = "last" | "since" | "priority" | "key";

/** `list [options]` */
export async function cmdList(ctx: CommandContext): Promise<number> {
  const { cols, serverCol } = parseColumnFilter(ctx.optList("col"));
  const templateSet = parseTemplateFilter(ctx.optList("template"));
  const reasonSet = parseValidatedList<ReasonType>(
    "reason",
    ctx.optList("reason"),
    new Set(Object.keys(REASONS)),
    Object.keys(REASONS).join(", "),
  );
  const prioritySet = parseValidatedList<Priority>(
    "priority",
    ctx.optList("priority"),
    new Set(PRIORITIES),
    PRIORITIES.join(", "),
  );
  const riskSet = parseRiskFilter(ctx.optList("risk"));
  const rawLabels = [...ctx.optList("label"), ...ctx.optList("labels")];
  const labels = splitCsvList(rawLabels).map((label) => label.toLowerCase());
  if (rawLabels.length > 0 && (labels.length === 0 || rawLabels.some((item) => item.trim() === ""))) {
    throw new CliError("--label / --labels cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const rawChannel = ctx.opt("channel");
  if (rawChannel?.trim() === "") {
    throw new CliError("--channel cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const channelNeedle = rawChannel?.trim();
  const rawRequester = ctx.opt("requester");
  let requesterMode: "me" | "pubkey" | null = null;
  let requesterPubkey: string | undefined;
  if (rawRequester !== undefined) {
    const trimmed = rawRequester.trim();
    if (trimmed === "") {
      throw new CliError("--requester cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    if (trimmed.toLowerCase() === "me") {
      requesterMode = "me";
    } else if (HEX64.test(trimmed)) {
      requesterMode = "pubkey";
      requesterPubkey = trimmed.toLowerCase();
    } else {
      throw new CliError("--requester must be 'me' or a 64-character hex pubkey.", { exitCode: EXIT_VALIDATION });
    }
  }
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : undefined;
  const sortField = (ctx.opt("sort") ?? "last") as SortField;
  const rawQ = ctx.opt("q");
  const qText = rawQ?.trim() ?? "";
  const mine = ctx.flag("mine");
  const forMeOnly = ctx.flag("for-me");
  const compact = ctx.flag("compact");

  const client = ctx.client();
  const configured = ctx.community();
  const baseQuery: Record<string, string> = {};
  if (serverCol !== undefined) {
    baseQuery["col"] = serverCol;
  }
  if (mine) {
    baseQuery["mine"] = "1";
  }

  const needsMePubkey = (): boolean => {
    if (requesterMode !== "me") {
      return false;
    }
    const cfgPubkey = client.session?.source === "config" ? nonEmptyString(ctx.config()["pubkey"]) : undefined;
    if (cfgPubkey !== undefined && HEX64.test(cfgPubkey)) {
      requesterPubkey = cfgPubkey.toLowerCase();
      return false;
    }
    return true;
  };
  const shouldFetchMe = needsMePubkey();

  const fetchAgentLookup = async (id: string): Promise<[string, Map<string, readonly string[]>]> => {
    try {
      const res = await client.request<AgentsResponse>("GET", "/api/agents", { query: { community: id } });
      const lookup = new Map<string, readonly string[]>();
      for (const agent of res.body.agents) {
        const terms = [agent.id.toLowerCase(), agent.name.toLowerCase()];
        lookup.set(agent.id.toLowerCase(), terms);
        if (agent.pubkey !== null) {
          lookup.set(agent.pubkey.toLowerCase(), terms);
        }
      }
      return [id, lookup];
    } catch {
      return [id, new Map()];
    }
  };

  let communitiesList: CommunityView[];
  let targetIds: string[];
  let responses: Array<{ id: string; body: TaskListResponse }>;
  let agentMaps: Map<string, Map<string, readonly string[]>>;

  if (configured !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization when target community is known
    targetIds = [configured];
    const [fetchedCommunities, taskRes, agentEntry, meRes] = await Promise.all([
      channelNeedle !== undefined || qText !== "" ? client.communities() : Promise.resolve([]),
      client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: configured, ...baseQuery } }),
      qText !== "" ? fetchAgentLookup(configured) : Promise.resolve(null),
      shouldFetchMe ? client.me() : Promise.resolve(null),
    ]);
    communitiesList = fetchedCommunities;
    responses = [{ id: configured, body: taskRes.body }];
    agentMaps = agentEntry !== null ? new Map([agentEntry]) : new Map<string, Map<string, readonly string[]>>();
    if (meRes !== null) {
      requesterPubkey = meRes.pubkey.toLowerCase();
    }
  } else {
    if (configured !== undefined) {
      communitiesList = await fetchCommunities(ctx, [configured]);
      targetIds = [configured];
    } else {
      communitiesList = await fetchCommunities(ctx);
      targetIds = communitiesList.map((c) => c.id);
    }

    const [taskResponses, agentEntries, meRes] = await Promise.all([
      Promise.all(
        targetIds.map(async (id) => {
          const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
            query: { community: id, ...baseQuery },
          });
          return { id, body: res.body };
        }),
      ),
      qText !== "" ? Promise.all(targetIds.map(fetchAgentLookup)) : Promise.resolve([]),
      shouldFetchMe ? client.me() : Promise.resolve(null),
    ]);
    responses = taskResponses;
    agentMaps = new Map(agentEntries);
    if (meRes !== null) {
      requesterPubkey = meRes.pubkey.toLowerCase();
    }
  }

  const syncSummaries: CommunitySyncSummary[] = responses.map(({ id, body }) => ({
    id,
    status: body.status.state,
    lagSeconds: body.status.lagSeconds,
  }));
  warnUnhealthyCommunities(ctx, syncSummaries);
  if (cols !== null && cols.has("backlog") && !ctx.global.json) {
    errOut(`Note: Backlog items are stored as drafts; run '${PROGRAM} draft list' to view them.`);
  }

  const communityMap = new Map(communitiesList.map((c) => [c.id, c]));
  const channelIdLower = channelNeedle?.toLowerCase();
  const channelSlugLower = channelNeedle?.replace(/^#/, "").toLowerCase();
  const qLower = qText.toLowerCase();

  const filtered = responses
    .flatMap((entry) => entry.body.tasks)
    .filter((task) => {
      if (cols !== null && !cols.has(task.col)) {
        return false;
      }
      const comm = communityMap.get(task.community);
      const ch = comm?.channels.find((item) => item.id === task.channel);
      if (channelNeedle !== undefined) {
        const idMatch = task.channel.toLowerCase() === channelIdLower;
        const slugMatch = ch !== undefined && ch.slug.toLowerCase() === channelSlugLower;
        if (!idMatch && !slugMatch) {
          return false;
        }
      }
      if (templateSet !== null && !templateSet.has(task.template.toLowerCase())) {
        return false;
      }
      if (reasonSet !== null && (task.reason === undefined || !reasonSet.has(task.reason.type))) {
        return false;
      }
      if (prioritySet !== null && !prioritySet.has(task.priority)) {
        return false;
      }
      if (riskSet !== null && (task.reason?.level === undefined || !riskSet.has(task.reason.level.toUpperCase() as RiskLevel))) {
        return false;
      }
      if (requesterPubkey !== undefined && task.requester?.toLowerCase() !== requesterPubkey) {
        return false;
      }
      if (labels.length > 0) {
        const taskLabels = new Set(task.labels.map((item) => item.toLowerCase()));
        if (!labels.every((want) => taskLabels.has(want))) {
          return false;
        }
      }
      if (qLower !== "") {
        const agentLookup = agentMaps.get(task.community);
        const channelHit =
          ch !== undefined && (ch.slug.toLowerCase().includes(qLower) || `#${ch.slug.toLowerCase()}`.includes(qLower));
        const searchableActors =
          task.participants !== undefined && task.participants.length > 0
            ? [...new Set([...task.participants, ...task.active])]
            : task.active;
        const activeHit = searchableActors.some((actor) => {
          const lower = actor.toLowerCase();
          if (lower.includes(qLower)) {
            return true;
          }
          const terms = agentLookup?.get(lower);
          return terms?.some((term) => term.includes(qLower)) ?? false;
        });
        const hit =
          task.title.toLowerCase().includes(qLower) ||
          task.key.toLowerCase().includes(qLower) ||
          task.labels.some((item) => item.toLowerCase().includes(qLower)) ||
          (task.stageLabel?.toLowerCase().includes(qLower) ?? false) ||
          channelHit ||
          activeHit;
        if (!hit) {
          return false;
        }
      }
      if (forMeOnly && !task.forMe) {
        return false;
      }
      return true;
    });

  filtered.sort((a, b) => {
    switch (sortField) {
      case "last":
        return b.last - a.last || compareNaturalKey(a.key, b.key);
      case "since":
        return b.since - a.since || compareNaturalKey(a.key, b.key);
      case "priority":
        return priorityRank(b.priority) - priorityRank(a.priority) || b.last - a.last || compareNaturalKey(a.key, b.key);
      case "key":
        return compareNaturalKey(a.key, b.key);
    }
  });

  const total = filtered.length;
  const tasks = limit !== undefined ? filtered.slice(0, limit) : filtered;
  const returned = tasks.length;
  const truncated = returned < total;

  if (ctx.global.json) {
    const jsonTasks = compact
      ? tasks.map((task) => ({
          key: task.key,
          community: task.community,
          col: task.col,
          stage: task.stage,
          reason: task.reason ?? null,
          forMe: task.forMe,
          priority: task.priority,
          title: task.title,
          last: task.last,
        }))
      : tasks;
    emitJson({ tasks: jsonTasks, communities: syncSummaries, total, returned, truncated });
    return EXIT_OK;
  }

  if (tasks.length === 0) {
    out("No tasks match.");
    return EXIT_OK;
  }

  const multi = targetIds.length > 1;
  const formatReason = (task: TaskSummary): string => {
    if (task.reason === undefined) {
      return "-";
    }
    const level = task.reason.level !== undefined ? ` [${displayText(task.reason.level)}]` : "";
    return task.forMe ? `${task.reason.type}${level} (you)` : `${task.reason.type}${level}`;
  };

  if (compact) {
    const headers = multi ? ["KEY", "COMMUNITY", "COL", "REASON", "TITLE"] : ["KEY", "COL", "REASON", "TITLE"];
    out(
      formatTable(
        headers,
        tasks.map((task) => [
          task.key,
          ...(multi ? [task.community] : []),
          task.col,
          formatReason(task),
          truncate(oneLine(task.title), 60),
        ]),
      ),
    );
    if (truncated) {
      out(`Showing ${returned} of ${total} tasks.`);
    }
    return EXIT_OK;
  }

  const headers = multi
    ? ["KEY", "COMMUNITY", "COL", "STAGE", "REASON", "PRIORITY", "TITLE", "UPDATED"]
    : ["KEY", "COL", "STAGE", "REASON", "PRIORITY", "TITLE", "UPDATED"];
  out(
    formatTable(
      headers,
      tasks.map((task) => [
        task.key,
        ...(multi ? [task.community] : []),
        task.col,
        task.stageLabel ?? task.stage ?? "-",
        formatReason(task),
        task.priority,
        truncate(oneLine(task.title), 60),
        formatRelativeAge(task.last),
      ]),
    ),
  );
  if (truncated) {
    out(`Showing ${returned} of ${total} tasks.`);
  }
  return EXIT_OK;
}
