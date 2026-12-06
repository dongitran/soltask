import type { CommandContext, CommandSpec } from "../context.js";
import {
  OPEN_COLUMNS,
  PRIORITIES,
  PUBLIC_TEMPLATES,
  REASONS,
  TASK_KINDS,
  TEMPLATES,
  agentStatus,
  canStart,
  createNameResolver,
  resolveTaskRef,
  type AgentStatusKind,
  type NameResolver,
} from "../domain.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, errOut, formatTable, formatTimestamp, out } from "../output.js";
import type {
  ActivityItem,
  ActivityResponse,
  AgentsResponse,
  ColumnId,
  CommunityView,
  DraftsResponse,
  LinkState,
  PeopleResponse,
  Priority,
  ReasonType,
  TaskDetailResponse,
  TaskListResponse,
  TaskSummary,
  TemplateId,
  TemplateInfo,
} from "../types.js";
import {
  formatRelativeAge,
  oneLine,
  parsePositiveInt,
  splitCsvList,
  stripControls,
  truncate,
} from "../util.js";
import { PROGRAM } from "../version.js";

const ALL_COLUMNS: readonly ColumnId[] = ["backlog", "queued", "working", "needs", "shipping", "done", "canceled"];
const COLUMN_SET: ReadonlySet<string> = new Set(ALL_COLUMNS);
const PRIORITY_RANK: Readonly<Record<Priority, number>> = { low: 0, normal: 1, high: 2, urgent: 3 };
const AGENT_STATUS_KINDS: readonly AgentStatusKind[] = ["down", "working", "idle", "away", "key"];
const AGENT_STATUS_SET: ReadonlySet<string> = new Set(AGENT_STATUS_KINDS);
const MAX_ACTIVITY_LIMIT = 200;
const DEFAULT_ACTIVITY_LIMIT = 30;
const EVENT_BODY_PREVIEW_MAX = 500;

export interface CommunitySyncSummary {
  id: string;
  status: LinkState;
  lagSeconds: number;
}

export interface ParsedColumnFilter {
  cols: ReadonlySet<ColumnId> | null;
  serverCol: ColumnId | undefined;
}

/** Parses repeatable/CSV `--col` values (supporting `open` alias) with strict validation. */
export function parseColumnFilter(rawItems: readonly string[]): ParsedColumnFilter {
  const tokens = splitCsvList(rawItems).map((item) => item.toLowerCase());
  if (tokens.length === 0) {
    return { cols: null, serverCol: undefined };
  }
  const cols = new Set<ColumnId>();
  let usedAlias = false;
  for (const token of tokens) {
    if (token === "open") {
      usedAlias = true;
      for (const col of OPEN_COLUMNS) {
        cols.add(col);
      }
      continue;
    }
    if (!COLUMN_SET.has(token)) {
      throw new CliError(
        `Invalid column '${token}'. Valid columns: ${[...ALL_COLUMNS, "open"].join(", ")}.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
    cols.add(token as ColumnId);
  }
  const only = cols.size === 1 && !usedAlias ? [...cols][0] : undefined;
  return { cols, serverCol: only };
}

/** Fetches community views from `/api/communities`, waiting for cold communities when `--wait-live` is set. */
export async function fetchCommunities(ctx: CommandContext, targetIds?: readonly string[]): Promise<CommunityView[]> {
  const client = ctx.client();
  if (ctx.global.waitLive) {
    const waited = await client.waitUntilLive(targetIds);
    return waited.communities;
  }
  return client.communities();
}

/** Emits a stderr warning in text mode for any community whose sync status is not `live`. */
export function warnUnhealthyCommunities(ctx: CommandContext, statuses: readonly CommunitySyncSummary[]): void {
  if (ctx.global.json) {
    return;
  }
  for (const item of statuses) {
    if (item.status !== "live") {
      errOut(
        `Warning: community ${displayText(item.id)} is ${item.status} (lag ${item.lagSeconds}s); pass --wait-live to wait.`,
      );
    }
  }
}

/** Resolves a task reference across `--community` or all configured communities. */
export async function resolveTaskAcrossCommunities(
  ctx: CommandContext,
  ref: string,
): Promise<{
  task: TaskSummary;
  communities: CommunityView[];
  syncStatus: CommunitySyncSummary | undefined;
}> {
  const configured = ctx.community();
  const communities = await fetchCommunities(ctx, configured !== undefined ? [configured] : undefined);
  const targetIds = configured !== undefined ? [configured] : communities.map((c) => c.id);
  const client = ctx.client();

  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: id } });
      return { id, body: res.body };
    }),
  );

  const allTasks = responses.flatMap((entry) => entry.body.tasks);
  const task = resolveTaskRef(ref, allTasks);
  const matchedResponse = responses.find((entry) => entry.id === task.community);
  const syncStatus: CommunitySyncSummary | undefined =
    matchedResponse !== undefined
      ? {
          id: task.community,
          status: matchedResponse.body.status.state,
          lagSeconds: matchedResponse.body.status.lagSeconds,
        }
      : undefined;

  return { task, communities, syncStatus };
}

function splitTrailingDigits(value: string): { prefix: string; num: number } | null {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code < 48 || code > 57) {
      break;
    }
    end -= 1;
  }
  if (end === value.length) {
    return null;
  }
  return { prefix: value.slice(0, end).toLowerCase(), num: Number(value.slice(end)) };
}

function compareNaturalKey(a: string, b: string): number {
  const partsA = splitTrailingDigits(a);
  const partsB = splitTrailingDigits(b);
  if (partsA !== null && partsB !== null) {
    if (partsA.prefix !== partsB.prefix) {
      return partsA.prefix.localeCompare(partsB.prefix);
    }
    if (partsA.num !== partsB.num) {
      return partsA.num - partsB.num;
    }
  }
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

function parseValidatedList<T extends string>(
  flag: string,
  rawItems: readonly string[],
  validSet: ReadonlySet<string>,
  validLabel: string,
): ReadonlySet<T> | null {
  const tokens = splitCsvList(rawItems).map((item) => item.toLowerCase());
  if (tokens.length === 0) {
    return null;
  }
  const result = new Set<T>();
  for (const token of tokens) {
    if (!validSet.has(token)) {
      throw new CliError(`Invalid --${flag} value '${token}'. Valid values: ${validLabel}.`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    result.add(token as T);
  }
  return result;
}

function syncSummariesFor(
  targetIds: readonly string[],
  communities: readonly CommunityView[],
): CommunitySyncSummary[] {
  const byId = new Map(communities.map((c) => [c.id, c]));
  const summaries: CommunitySyncSummary[] = [];
  for (const id of targetIds) {
    const found = byId.get(id);
    if (found !== undefined) {
      summaries.push({ id: found.id, status: found.status, lagSeconds: found.lagSeconds });
    }
  }
  return summaries;
}

function isTemplateAvailable(template: TemplateInfo, communities: readonly CommunityView[]): boolean {
  if (template.channel === null) {
    return communities.some((community) =>
      community.channels.some((channel) => Object.values(channel.people).some((rule) => canStart(rule))),
    );
  }
  return communities.some((community) => community.channels.some((channel) => channel.slug === template.channel));
}

function nextCommandForTask(task: TaskSummary): string | null {
  const type = task.reason?.type;
  switch (type) {
    case "approve":
      return `${PROGRAM} approve ${task.key}`;
    case "answer":
      return `${PROGRAM} answer ${task.key} --text "<reply>"`;
    case "publish":
      return `${PROGRAM} publish ${task.key}`;
    case "decide":
      return `${PROGRAM} decide ${task.key} <accepted|rejected|done> --reason "<reason>"`;
    case "nudge":
      return `${PROGRAM} nudge ${task.key}`;
    case "retry":
      return `${PROGRAM} retry ${task.key}`;
    case "unblock":
      return `${PROGRAM} unblock ${task.key} --text "<what you did>"`;
    case undefined:
      return null;
  }
}

async function fetchResolvers(
  ctx: CommandContext,
  communityIds: readonly string[],
): Promise<Map<string, NameResolver>> {
  const client = ctx.client();
  const entries = await Promise.all(
    communityIds.map(async (id): Promise<[string, NameResolver]> => {
      const [agentsRes, peopleRes] = await Promise.all([
        client.request<AgentsResponse>("GET", "/api/agents", { query: { community: id } }),
        client.request<PeopleResponse>("GET", "/api/people", { query: { community: id } }),
      ]);
      return [id, createNameResolver(agentsRes.body.agents, peopleRes.body.people, id)];
    }),
  );
  return new Map(entries);
}

/** `communities [--channels]` */
async function cmdCommunities(ctx: CommandContext): Promise<number> {
  const communities = await fetchCommunities(ctx);
  const summaries: CommunitySyncSummary[] = communities.map((c) => ({
    id: c.id,
    status: c.status,
    lagSeconds: c.lagSeconds,
  }));
  warnUnhealthyCommunities(ctx, summaries);

  if (ctx.global.json) {
    emitJson({ communities });
    return EXIT_OK;
  }

  if (communities.length === 0) {
    out("No communities configured.");
    return EXIT_OK;
  }

  out(
    formatTable(
      ["COMMUNITY", "STATUS", "LAG", "CHANNELS", "RELAY"],
      communities.map((c) => [c.id, c.status, `${c.lagSeconds}s`, c.channels.length, c.relay]),
    ),
  );

  if (ctx.flag("channels")) {
    for (const community of communities) {
      out("");
      out(`Channels in ${displayText(community.id)}:`);
      if (community.channels.length === 0) {
        out("  (none)");
      } else {
        out(
          formatTable(
            ["CHANNEL", "ID", "VISIBILITY", "ENTRY AGENTS"],
            community.channels.map((channel) => {
              const entries = Object.entries(channel.people)
                .filter(([, rule]) => canStart(rule))
                .map(([agentId]) => agentId);
              return [`#${channel.slug}`, channel.id, channel.visibility, entries.length > 0 ? entries.join(", ") : "-"];
            }),
          ),
        );
      }
    }
  }

  return EXIT_OK;
}

interface OverviewCounts {
  backlog: number;
  queued: number;
  working: number;
  needs: number;
  shipping: number;
  done: number;
  canceled: number;
  for_me: number;
  total: number;
}

interface OverviewCommunityRow extends OverviewCounts {
  id: string;
  status: LinkState;
  lagSeconds: number;
}

/** `overview` */
async function cmdOverview(ctx: CommandContext): Promise<number> {
  const client = ctx.client();
  const configured = ctx.community();
  let targetIds: string[];

  if (configured !== undefined) {
    if (ctx.global.waitLive) {
      await client.waitUntilLive([configured]);
    }
    targetIds = [configured];
  } else {
    const communities = await fetchCommunities(ctx);
    targetIds = communities.map((c) => c.id);
  }

  const [taskResponses, draftsRes] = await Promise.all([
    Promise.all(
      targetIds.map(async (id) => {
        const res = await client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: id } });
        return { id, body: res.body };
      }),
    ),
    client.request<DraftsResponse>("GET", "/api/drafts"),
  ]);

  const draftCounts = new Map<string, number>();
  for (const draft of draftsRes.body.drafts) {
    draftCounts.set(draft.community, (draftCounts.get(draft.community) ?? 0) + 1);
  }

  const totals: OverviewCounts = {
    backlog: 0,
    queued: 0,
    working: 0,
    needs: 0,
    shipping: 0,
    done: 0,
    canceled: 0,
    for_me: 0,
    total: 0,
  };

  const rows: OverviewCommunityRow[] = taskResponses.map(({ id, body }) => {
    const counts: OverviewCounts = {
      backlog: draftCounts.get(id) ?? 0,
      queued: 0,
      working: 0,
      needs: 0,
      shipping: 0,
      done: 0,
      canceled: 0,
      for_me: 0,
      total: 0,
    };
    for (const task of body.tasks) {
      counts[task.col] += 1;
      if (task.forMe) {
        counts.for_me += 1;
      }
    }
    counts.total =
      counts.backlog +
      counts.queued +
      counts.working +
      counts.needs +
      counts.shipping +
      counts.done +
      counts.canceled;

    totals.backlog += counts.backlog;
    totals.queued += counts.queued;
    totals.working += counts.working;
    totals.needs += counts.needs;
    totals.shipping += counts.shipping;
    totals.done += counts.done;
    totals.canceled += counts.canceled;
    totals.for_me += counts.for_me;
    totals.total += counts.total;

    return {
      id,
      status: body.status.state,
      lagSeconds: body.status.lagSeconds,
      ...counts,
    };
  });

  warnUnhealthyCommunities(ctx, rows);

  if (ctx.global.json) {
    emitJson({ communities: rows, totals });
    return EXIT_OK;
  }

  if (rows.length === 0) {
    out("No communities configured.");
    return EXIT_OK;
  }

  const tableRows: Array<readonly unknown[]> = rows.map((row) => [
    row.id,
    row.status,
    row.backlog,
    row.queued,
    row.working,
    row.needs,
    row.for_me,
    row.shipping,
    row.done,
    row.total,
  ]);
  if (rows.length > 1) {
    tableRows.push([
      "TOTAL",
      "-",
      totals.backlog,
      totals.queued,
      totals.working,
      totals.needs,
      totals.for_me,
      totals.shipping,
      totals.done,
      totals.total,
    ]);
  }

  out(
    formatTable(
      ["COMMUNITY", "STATUS", "BACKLOG", "QUEUED", "WORKING", "NEEDS", "FOR ME", "SHIPPING", "DONE", "TOTAL"],
      tableRows,
    ),
  );
  return EXIT_OK;
}

/** `templates [TEMPLATE_ID] [--all] [--check]` */
async function cmdTemplates(ctx: CommandContext): Promise<number> {
  const singleArg = ctx.positionals[0];
  let singleTemplate: TemplateInfo | undefined;
  if (singleArg !== undefined) {
    const key = singleArg.trim().toLowerCase();
    if (!Object.hasOwn(TEMPLATES, key)) {
      throw new CliError(
        `Unknown template '${singleArg}'. Valid templates: ${Object.keys(TEMPLATES).join(", ")}.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
    singleTemplate = TEMPLATES[key as TemplateId];
  }

  const explicitCommunity = ctx.global.community;
  const shouldCheck = ctx.flag("check") || explicitCommunity !== undefined;
  let checkedCommunities: CommunityView[] | undefined;

  if (shouldCheck) {
    const allCommunities = await fetchCommunities(
      ctx,
      explicitCommunity !== undefined ? [explicitCommunity] : undefined,
    );
    if (explicitCommunity !== undefined) {
      const matched = allCommunities.filter((c) => c.id === explicitCommunity);
      if (matched.length === 0) {
        throw new CliError(`Community not found: ${explicitCommunity}`, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "not_found", status: 404, message: `Community not found: ${explicitCommunity}` },
        });
      }
      checkedCommunities = matched;
    } else {
      checkedCommunities = allCommunities;
    }
    warnUnhealthyCommunities(
      ctx,
      checkedCommunities.map((c) => ({ id: c.id, status: c.status, lagSeconds: c.lagSeconds })),
    );
  }

  const syncPayload =
    checkedCommunities !== undefined
      ? {
          communities: checkedCommunities.map((c) => ({
            id: c.id,
            status: c.status,
            lagSeconds: c.lagSeconds,
          })),
        }
      : {};

  if (singleTemplate !== undefined) {
    const available =
      checkedCommunities !== undefined ? isTemplateAvailable(singleTemplate, checkedCommunities) : undefined;
    const item = available === undefined ? { ...singleTemplate } : { ...singleTemplate, available };

    if (ctx.global.json) {
      emitJson({ template: item, ...syncPayload });
      return EXIT_OK;
    }

    out(`Template: ${displayText(singleTemplate.name)} (${singleTemplate.id})`);
    out(`Channel: ${singleTemplate.channel === null ? "(any)" : `#${singleTemplate.channel}`}`);
    out(`Entry: ${singleTemplate.entry ?? "(any startable agent)"}`);
    if (singleTemplate.budget !== undefined) {
      out(`Budget: ${singleTemplate.budget} messages`);
    }
    if (available !== undefined) {
      out(`Available: ${available ? "yes" : "no"}`);
    }
    out(`Blurb: ${displayText(singleTemplate.blurb)}`);
    out(`Approver: ${displayText(singleTemplate.approver)}`);
    out(`Outcome: ${displayText(singleTemplate.outcome)}`);
    if (singleTemplate.stall !== undefined) {
      out(
        `Stall: after ${singleTemplate.stall.minutes}m in ${singleTemplate.stall.stages.join(", ")}, ` +
          `nudge ${singleTemplate.stall.nudgeName} (${singleTemplate.stall.nudge})`,
      );
    }
    if (singleTemplate.quiet !== undefined) {
      out(
        `Quiet: transitions ${singleTemplate.quiet.from} -> ${singleTemplate.quiet.to} after ${singleTemplate.quiet.hours}h`,
      );
    }
    out("");
    out("Stages:");
    out(
      formatTable(
        ["STAGE", "LABEL", "COLUMN"],
        singleTemplate.stages.map(([stageId, label, col]) => [stageId, label, col]),
      ),
    );
    return EXIT_OK;
  }

  const showAll = ctx.flag("all");
  const ids: readonly TemplateId[] = showAll ? (Object.keys(TEMPLATES) as TemplateId[]) : PUBLIC_TEMPLATES;
  const items = ids.map((id) => {
    const tpl = TEMPLATES[id];
    const available = checkedCommunities !== undefined ? isTemplateAvailable(tpl, checkedCommunities) : undefined;
    return available === undefined ? { ...tpl } : { ...tpl, available };
  });

  if (ctx.global.json) {
    emitJson({ templates: items, task_kinds: TASK_KINDS, ...syncPayload });
    return EXIT_OK;
  }

  const headers =
    checkedCommunities !== undefined
      ? ["TEMPLATE", "NAME", "CHANNEL", "ENTRY", "APPROVER", "AVAILABLE"]
      : ["TEMPLATE", "NAME", "CHANNEL", "ENTRY", "APPROVER"];

  out(
    formatTable(
      headers,
      items.map((item) => [
        item.id,
        item.name,
        item.channel === null ? "(any)" : `#${item.channel}`,
        item.entry ?? "(any)",
        item.approver,
        ...("available" in item ? [item.available ? "yes" : "no"] : []),
      ]),
    ),
  );

  if (showAll) {
    out("");
    for (const item of items) {
      out(`${item.id}: ${displayText(item.blurb)}`);
      out(`  Outcome: ${displayText(item.outcome)}`);
    }
  }

  return EXIT_OK;
}

type SortField = "last" | "since" | "priority" | "key";

/** `list [options]` */
async function cmdList(ctx: CommandContext): Promise<number> {
  const { cols, serverCol } = parseColumnFilter(ctx.optList("col"));
  const templateSet = parseValidatedList<TemplateId>(
    "template",
    ctx.optList("template"),
    new Set(Object.keys(TEMPLATES)),
    Object.keys(TEMPLATES).join(", "),
  );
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
  const labels = splitCsvList(ctx.optList("label")).map((label) => label.toLowerCase());
  const rawChannel = ctx.opt("channel");
  if (rawChannel?.trim() === "") {
    throw new CliError("--channel cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const channelNeedle = rawChannel?.trim();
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
  let communitiesList: CommunityView[] = [];
  let targetIds: string[];

  if (configured !== undefined) {
    if (ctx.global.waitLive || channelNeedle !== undefined) {
      communitiesList = await fetchCommunities(ctx, [configured]);
    }
    targetIds = [configured];
  } else {
    communitiesList = await fetchCommunities(ctx);
    targetIds = communitiesList.map((c) => c.id);
  }

  const baseQuery: Record<string, string> = {};
  if (serverCol !== undefined) {
    baseQuery["col"] = serverCol;
  }
  if (qText !== "") {
    baseQuery["q"] = qText;
  }
  if (mine) {
    baseQuery["mine"] = "1";
  }

  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
        query: { community: id, ...baseQuery },
      });
      return { id, body: res.body };
    }),
  );

  const syncSummaries: CommunitySyncSummary[] = responses.map(({ id, body }) => ({
    id,
    status: body.status.state,
    lagSeconds: body.status.lagSeconds,
  }));
  warnUnhealthyCommunities(ctx, syncSummaries);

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
      if (channelNeedle !== undefined) {
        const comm = communityMap.get(task.community);
        const ch = comm?.channels.find((item) => item.id === task.channel);
        const idMatch = task.channel.toLowerCase() === channelIdLower;
        const slugMatch = ch !== undefined && ch.slug.toLowerCase() === channelSlugLower;
        if (!idMatch && !slugMatch) {
          return false;
        }
      }
      if (templateSet !== null && !templateSet.has(task.template)) {
        return false;
      }
      if (reasonSet !== null && (task.reason === undefined || !reasonSet.has(task.reason.type))) {
        return false;
      }
      if (prioritySet !== null && !prioritySet.has(task.priority)) {
        return false;
      }
      if (labels.length > 0) {
        const taskLabels = new Set(task.labels.map((item) => item.toLowerCase()));
        if (!labels.every((want) => taskLabels.has(want))) {
          return false;
        }
      }
      if (qLower !== "") {
        const hit =
          task.title.toLowerCase().includes(qLower) ||
          task.key.toLowerCase().includes(qLower) ||
          task.labels.some((item) => item.toLowerCase().includes(qLower)) ||
          (task.stageLabel?.toLowerCase().includes(qLower) ?? false);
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
        return PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || b.last - a.last || compareNaturalKey(a.key, b.key);
      case "key":
        return compareNaturalKey(a.key, b.key);
    }
  });

  const total = filtered.length;
  const tasks = limit !== undefined ? filtered.slice(0, limit) : filtered;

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
    emitJson({ tasks: jsonTasks, communities: syncSummaries, total });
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
    return task.forMe ? `${task.reason.type} (you)` : task.reason.type;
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
  return EXIT_OK;
}

/** `inbox [--for-me] [--compact] [--limit N]` */
async function cmdInbox(ctx: CommandContext): Promise<number> {
  const forMeOnly = ctx.flag("for-me");
  const compact = ctx.flag("compact");
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : undefined;

  const client = ctx.client();
  const configured = ctx.community();
  let targetIds: string[];

  if (configured !== undefined) {
    if (ctx.global.waitLive) {
      await client.waitUntilLive([configured]);
    }
    targetIds = [configured];
  } else {
    const communities = await fetchCommunities(ctx);
    targetIds = communities.map((c) => c.id);
  }

  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
        query: { community: id, col: "needs" },
      });
      return { id, body: res.body };
    }),
  );

  const syncSummaries: CommunitySyncSummary[] = responses.map(({ id, body }) => ({
    id,
    status: body.status.state,
    lagSeconds: body.status.lagSeconds,
  }));
  warnUnhealthyCommunities(ctx, syncSummaries);

  const needsTasks = responses
    .flatMap((entry) => entry.body.tasks)
    .filter((task) => task.col === "needs" && (!forMeOnly || task.forMe));

  const communitiesWithItems = [...new Set(needsTasks.map((task) => task.community))];
  const resolvers = await fetchResolvers(ctx, communitiesWithItems);

  const waitingAt = (task: TaskSummary): number => task.reason?.at ?? task.since;
  const sortOldestFirst = (a: TaskSummary, b: TaskSummary): number =>
    waitingAt(a) - waitingAt(b) || compareNaturalKey(a.key, b.key);

  const forMeAll = needsTasks.filter((task) => task.forMe).sort(sortOldestFirst);
  const waitingAll = forMeOnly ? [] : needsTasks.filter((task) => !task.forMe).sort(sortOldestFirst);

  const forMeSlice = limit !== undefined ? forMeAll.slice(0, limit) : forMeAll;
  const remaining = limit !== undefined ? Math.max(0, limit - forMeSlice.length) : undefined;
  const waitingSlice = remaining !== undefined ? waitingAll.slice(0, remaining) : waitingAll;

  const enrich = (task: TaskSummary) => {
    const resolver = resolvers.get(task.community);
    const byName = task.reason !== undefined ? (resolver?.name(task.reason.by) ?? task.reason.by) : null;
    return {
      ...task,
      by_name: byName,
      waiting_since: waitingAt(task),
      next_command: nextCommandForTask(task),
    };
  };

  const forMeItems = forMeSlice.map(enrich);
  const waitingItems = waitingSlice.map(enrich);
  const total = forMeItems.length + waitingItems.length;

  if (ctx.global.json) {
    emitJson({
      for_me: forMeItems,
      waiting_on_others: waitingItems,
      total,
      communities: syncSummaries,
    });
    return EXIT_OK;
  }

  if (total === 0) {
    out("Inbox is clear.");
    return EXIT_OK;
  }

  const headers = compact
    ? ["KEY", "COMMUNITY", "WAITING", "REASON", "BY", "PRIORITY", "TITLE"]
    : ["KEY", "COMMUNITY", "WAITING", "REASON", "BY", "PRIORITY", "TITLE", "NEXT"];

  const toRows = (items: typeof forMeItems) =>
    items.map((item) => [
      item.key,
      item.community,
      formatRelativeAge(item.waiting_since),
      item.reason?.type ?? "-",
      item.by_name ?? "-",
      item.priority,
      truncate(oneLine(item.title), 50),
      ...(compact ? [] : [item.next_command ?? "-"]),
    ]);

  out(`For you (${forMeItems.length})`);
  if (forMeItems.length > 0) {
    out(formatTable(headers, toRows(forMeItems)));
  } else {
    out("  (none)");
  }

  if (!forMeOnly) {
    out("");
    out(`Waiting on others (${waitingItems.length})`);
    if (waitingItems.length > 0) {
      out(formatTable(headers, toRows(waitingItems)));
    } else {
      out("  (none)");
    }
  }

  return EXIT_OK;
}

/** `show <TASK_REF> [--tail N] [--full] [--raw]` */
async function cmdShow(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const rawTail = ctx.opt("tail");
  const tail = rawTail !== undefined ? parsePositiveInt("tail", rawTail) : undefined;
  const full = ctx.flag("full");
  const rawMode = ctx.flag("raw");

  const { task: matched, communities, syncStatus } = await resolveTaskAcrossCommunities(ctx, ref);
  if (syncStatus !== undefined) {
    warnUnhealthyCommunities(ctx, [syncStatus]);
  }

  const client = ctx.client();
  const [detailRes, agentsRes, peopleRes] = await Promise.all([
    client.request<TaskDetailResponse>(
      "GET",
      `/api/tasks/${encodeURIComponent(matched.community)}/${encodeURIComponent(matched.root)}`,
    ),
    client.request<AgentsResponse>("GET", "/api/agents", { query: { community: matched.community } }),
    client.request<PeopleResponse>("GET", "/api/people", { query: { community: matched.community } }),
  ]);

  const { task, events } = detailRes.body;
  const communityView = communities.find((c) => c.id === task.community);
  const channel = communityView?.channels.find((ch) => ch.id === task.channel) ?? null;
  const resolver = createNameResolver(agentsRes.body.agents, peopleRes.body.people, task.community);

  const agentPubkeys = new Set(
    agentsRes.body.agents
      .map((agent) => agent.pubkey)
      .filter((pubkey): pubkey is string => pubkey !== null)
      .map((pubkey) => pubkey.toLowerCase()),
  );
  const personPubkeys = new Set(peopleRes.body.people.map((person) => person.pubkey.toLowerCase()));
  const roleOf = (pubkey: string): "agent" | "person" | "unknown" => {
    const lower = pubkey.toLowerCase();
    if (agentPubkeys.has(lower)) {
      return "agent";
    }
    if (personPubkeys.has(lower)) {
      return "person";
    }
    return "unknown";
  };

  const sortedEvents = [...events].sort((a, b) => a.created_at - b.created_at);
  const totalEvents = sortedEvents.length;
  const displayedEvents = tail !== undefined ? sortedEvents.slice(-tail) : sortedEvents;

  const resolvedNames: Record<string, string> = {};
  const recordName = (idOrPubkey: string | null | undefined): void => {
    if (idOrPubkey !== null && idOrPubkey !== undefined && idOrPubkey !== "") {
      resolvedNames[idOrPubkey] = resolver.name(idOrPubkey);
    }
  };
  recordName(task.requester);
  for (const activeActor of task.active) {
    recordName(activeActor);
  }
  const openReason = task.reason ?? task.state.reason ?? undefined;
  if (openReason !== undefined) {
    recordName(openReason.by);
    recordName(openReason.blocked);
    for (const target of openReason.forWho) {
      recordName(target);
    }
  }
  for (const ev of sortedEvents) {
    recordName(ev.pubkey);
  }

  if (ctx.global.json) {
    const jsonEvents = rawMode
      ? displayedEvents.map((ev) => ({
          ...ev,
          author: resolver.name(ev.pubkey),
          role: roleOf(ev.pubkey),
        }))
      : displayedEvents.map((ev) => ({
          id: ev.id,
          pubkey: ev.pubkey,
          author: resolver.name(ev.pubkey),
          role: roleOf(ev.pubkey),
          created_at: ev.created_at,
          content: ev.content,
        }));
    emitJson({
      task,
      channel,
      events: jsonEvents,
      ...(tail !== undefined ? { total_events: totalEvents } : {}),
      resolved_names: resolvedNames,
      ...(syncStatus !== undefined ? { sync_status: syncStatus } : {}),
    });
    return EXIT_OK;
  }

  out(`Key: ${displayText(task.key)}`);
  out(`Title: ${displayText(task.title)}`);
  out(`Community: ${displayText(task.community)}`);
  out(
    `Channel: ${channel !== null ? `#${displayText(channel.slug)} (${displayText(channel.id)})` : displayText(task.channel)}`,
  );
  out(`Template: ${displayText(task.template)}`);
  const stageText =
    task.stage !== null
      ? ` / Stage: ${displayText(task.stageLabel ?? task.stage)} (${displayText(task.stage)})`
      : "";
  out(`Column: ${displayText(task.col)}${stageText}`);
  out(`Priority: ${displayText(task.priority)}`);
  out(`Labels: ${task.labels.length > 0 ? task.labels.map((label) => displayText(label)).join(", ") : "-"}`);
  out(`Requester: ${task.requester !== null ? displayText(resolver.name(task.requester)) : "-"}`);

  const linkParts: string[] = [];
  if (task.links.mr !== undefined) {
    linkParts.push(`mr=${displayText(task.links.mr)}`);
  }
  if (task.links.pipeline !== undefined) {
    linkParts.push(`pipeline=${displayText(task.links.pipeline)}`);
  }
  if (task.links.path !== undefined) {
    linkParts.push(`path=${displayText(task.links.path)}`);
  }
  if (linkParts.length > 0) {
    out(`Links: ${linkParts.join(", ")}`);
  }

  out(
    `Active: ${task.active.length > 0 ? task.active.map((actor) => displayText(resolver.name(actor))).join(", ") : "-"}`,
  );

  if (openReason !== undefined) {
    const details: string[] = [`by ${displayText(resolver.name(openReason.by))}`];
    if (openReason.cardId !== undefined) {
      details.push(`cardId=${displayText(openReason.cardId)}`);
    }
    if (openReason.level !== undefined) {
      details.push(`level=${openReason.level}`);
    }
    if (openReason.need !== undefined) {
      details.push(`need=${openReason.need}`);
    }
    if (openReason.blocked !== undefined) {
      details.push(`blocked=${displayText(resolver.name(openReason.blocked))}`);
    }
    if (openReason.until !== undefined) {
      details.push(`until=${formatTimestamp(openReason.until)}`);
    }
    out(`Reason: ${openReason.type} - ${displayText(openReason.label)} (${details.join(", ")})`);
  }

  out("");
  const countNote =
    tail !== undefined && totalEvents > displayedEvents.length
      ? `${displayedEvents.length} of ${totalEvents}`
      : String(displayedEvents.length);
  out(`Thread (${countNote} events):`);
  if (displayedEvents.length === 0) {
    out("  (no events)");
    return EXIT_OK;
  }

  for (const ev of displayedEvents) {
    const author = displayText(resolver.name(ev.pubkey));
    const role = roleOf(ev.pubkey);
    const sanitized = stripControls(ev.content);
    const body = full ? sanitized : truncate(sanitized, EVENT_BODY_PREVIEW_MAX);
    out(`[${formatTimestamp(ev.created_at)}] ${author} (${role}): ${body}`);
    if (rawMode) {
      out(`  id=${ev.id} kind=${ev.kind} tags=${JSON.stringify(ev.tags)}`);
    }
  }
  return EXIT_OK;
}

/** `agents [--status S] [--channel C] [--kind K] [--q TEXT]` */
async function cmdAgents(ctx: CommandContext): Promise<number> {
  const statusSet = parseValidatedList<AgentStatusKind>(
    "status",
    ctx.optList("status"),
    AGENT_STATUS_SET,
    AGENT_STATUS_KINDS.join(", "),
  );
  const rawChannel = ctx.opt("channel");
  if (rawChannel?.trim() === "") {
    throw new CliError("--channel cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const channelSlug = rawChannel?.trim().replace(/^#/, "").toLowerCase();
  const kindFilter = ctx.opt("kind")?.trim().toLowerCase();
  const qLower = ctx.opt("q")?.trim().toLowerCase() ?? "";

  const configured = ctx.community();
  const allCommunities = await fetchCommunities(ctx, configured !== undefined ? [configured] : undefined);
  const targetIds = configured !== undefined ? [configured] : allCommunities.map((c) => c.id);
  const syncSummaries = syncSummariesFor(targetIds, allCommunities);

  const client = ctx.client();
  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<AgentsResponse>("GET", "/api/agents", { query: { community: id } });
      return { id, agents: res.body.agents };
    }),
  );

  warnUnhealthyCommunities(ctx, syncSummaries);

  const enriched = responses
    .flatMap(({ id, agents }) =>
      agents.map((agent) => {
        const computed = agentStatus(agent);
        return {
          ...agent,
          community: id,
          status: computed.kind,
          status_label: computed.label,
        };
      }),
    )
    .filter((agent) => {
      if (statusSet !== null && !statusSet.has(agent.status)) {
        return false;
      }
      if (channelSlug !== undefined && !agent.channels.some((ch) => ch.toLowerCase() === channelSlug)) {
        return false;
      }
      if (kindFilter !== undefined && kindFilter !== "" && agent.kind.toLowerCase() !== kindFilter) {
        return false;
      }
      if (qLower !== "") {
        const hit =
          agent.id.toLowerCase().includes(qLower) ||
          agent.name.toLowerCase().includes(qLower) ||
          agent.description.toLowerCase().includes(qLower) ||
          agent.home.toLowerCase().includes(qLower) ||
          agent.channels.some((ch) => ch.toLowerCase().includes(qLower));
        if (!hit) {
          return false;
        }
      }
      return true;
    });

  if (ctx.global.json) {
    emitJson({ agents: enriched, communities: syncSummaries });
    return EXIT_OK;
  }

  if (enriched.length === 0) {
    out("No agents match.");
    return EXIT_OK;
  }

  const multi = targetIds.length > 1;
  const headers = multi
    ? ["COMMUNITY", "ID", "NAME", "STATUS", "KIND", "HOME", "TASKS", "CHECKED"]
    : ["ID", "NAME", "STATUS", "KIND", "HOME", "TASKS", "CHECKED"];

  out(
    formatTable(
      headers,
      enriched.map((agent) => [
        ...(multi ? [agent.community] : []),
        agent.id,
        agent.name,
        agent.status,
        agent.kind,
        agent.home,
        agent.tasks.length > 0 ? agent.tasks.join(", ") : "-",
        agent.checked !== null ? `${formatRelativeAge(agent.checked.at)} (${agent.checked.revision.slice(0, 7)})` : "-",
      ]),
    ),
  );
  return EXIT_OK;
}

/** `activity [--limit N]` */
async function cmdActivity(ctx: CommandContext): Promise<number> {
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : DEFAULT_ACTIVITY_LIMIT;
  if (limit > MAX_ACTIVITY_LIMIT) {
    throw new CliError(`--limit must be at most ${MAX_ACTIVITY_LIMIT}.`, { exitCode: EXIT_VALIDATION });
  }

  const configured = ctx.community();
  const allCommunities = await fetchCommunities(ctx, configured !== undefined ? [configured] : undefined);
  const targetIds = configured !== undefined ? [configured] : allCommunities.map((c) => c.id);
  const syncSummaries = syncSummariesFor(targetIds, allCommunities);

  const client = ctx.client();
  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<ActivityResponse>("GET", "/api/activity", {
        query: { community: id, limit },
      });
      return { id, items: res.body.items };
    }),
  );

  warnUnhealthyCommunities(ctx, syncSummaries);

  const merged: Array<{ community: string; item: ActivityItem }> = responses
    .flatMap(({ id, items }) => items.map((item) => ({ community: id, item })))
    .sort((a, b) => b.item.event.created_at - a.item.event.created_at)
    .slice(0, limit);

  const communitiesWithActivity = [...new Set(merged.map((entry) => entry.community))];
  const resolvers = await fetchResolvers(ctx, communitiesWithActivity);

  const enriched = merged.map(({ community, item }) => {
    const resolver = resolvers.get(community);
    return {
      ...item,
      community,
      author_name: resolver?.name(item.event.pubkey) ?? item.event.pubkey,
    };
  });

  if (ctx.global.json) {
    emitJson({ items: enriched, communities: syncSummaries });
    return EXIT_OK;
  }

  if (enriched.length === 0) {
    out("No recent activity.");
    return EXIT_OK;
  }

  const multi = targetIds.length > 1;
  const headers = multi
    ? ["TIME", "COMMUNITY", "TASK", "AUTHOR", "KIND", "SUMMARY"]
    : ["TIME", "TASK", "AUTHOR", "KIND", "SUMMARY"];

  out(
    formatTable(
      headers,
      enriched.map((entry) => [
        formatTimestamp(entry.event.created_at),
        ...(multi ? [entry.community] : []),
        entry.task.key,
        entry.author_name,
        entry.event.kind,
        truncate(oneLine(entry.event.content), 80),
      ]),
    ),
  );
  return EXIT_OK;
}

export const readCommands: readonly CommandSpec[] = [
  {
    name: "communities",
    summary: "List configured communities, sync health, and optional channel details",
    usage: "communities [--channels]",
    options: {
      channels: { type: "boolean", description: "Include per-channel visibility and startable entry agents" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdCommunities,
  },
  {
    name: "overview",
    summary: "Show task and draft counts per community",
    usage: "overview",
    positionals: { min: 0, max: 0 },
    handler: cmdOverview,
  },
  {
    name: "templates",
    summary: "List workflow templates and task kinds (offline by default)",
    usage: "templates [TEMPLATE_ID] [--all] [--check]",
    options: {
      all: { type: "boolean", description: "Include internal templates and detailed blurb/outcome lines" },
      check: { type: "boolean", description: "Check template availability against the server's channels" },
    },
    positionals: { min: 0, max: 1 },
    handler: cmdTemplates,
  },
  {
    name: "list",
    summary: "List and filter tasks across one or all communities",
    usage: "list [options]",
    options: {
      col: {
        type: "string",
        multiple: true,
        placeholder: "COLS",
        description: "Filter by column (backlog, queued, working, needs, shipping, done, canceled, open)",
      },
      channel: { type: "string", placeholder: "SELECTOR", description: "Filter by channel ID or #slug" },
      template: { type: "string", multiple: true, placeholder: "ID", description: "Filter by template ID" },
      reason: { type: "string", multiple: true, placeholder: "TYPE", description: "Filter by open reason type" },
      priority: {
        type: "string",
        multiple: true,
        placeholder: "LEVEL",
        description: "Filter by priority (low, normal, high, urgent)",
      },
      label: {
        type: "string",
        multiple: true,
        placeholder: "LABEL",
        description: "Filter by label (case-insensitive; tasks must carry all specified labels)",
      },
      q: { type: "string", placeholder: "TEXT", description: "Search title, key, labels, and stage label" },
      mine: { type: "boolean", description: "Only show tasks requested by or waiting on you" },
      "for-me": { type: "boolean", description: "Only show tasks currently waiting on you" },
      compact: { type: "boolean", description: "Show compact columns or compact JSON fields" },
      limit: { type: "string", placeholder: "N", description: "Cap the number of tasks returned after sorting" },
      sort: {
        type: "string",
        placeholder: "FIELD",
        choices: ["last", "since", "priority", "key"],
        default: "last",
        description: "Sort order",
      },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdList,
  },
  {
    name: "inbox",
    summary: "Show tasks needing attention, grouped by waiting on you vs others",
    usage: "inbox [--for-me] [--compact] [--limit N]",
    options: {
      "for-me": { type: "boolean", description: "Only show tasks currently waiting on you" },
      compact: { type: "boolean", description: "Omit the next-command hint column in text output" },
      limit: { type: "string", placeholder: "N", description: "Cap the number of inbox items returned" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdInbox,
  },
  {
    name: "show",
    summary: "Display full task metadata and chronological thread timeline",
    usage: "show <TASK_REF> [--tail N] [--full] [--raw]",
    options: {
      tail: { type: "string", placeholder: "N", description: "Show only the last N thread events" },
      full: { type: "boolean", description: "Do not truncate long event bodies in text output" },
      raw: { type: "boolean", description: "Include raw Nostr event fields (id, kind, tags, sig)" },
    },
    positionals: { min: 1, max: 1 },
    handler: cmdShow,
  },
  {
    name: "agents",
    summary: "List agents and their live operational status",
    usage: "agents [--status S] [--channel C] [--kind K] [--q TEXT]",
    options: {
      status: {
        type: "string",
        multiple: true,
        placeholder: "STATUS",
        description: "Filter by status (down, working, idle, away, key)",
      },
      channel: { type: "string", placeholder: "SLUG", description: "Filter by channel slug" },
      kind: { type: "string", placeholder: "KIND", description: "Filter by agent kind" },
      q: { type: "string", placeholder: "TEXT", description: "Search id, name, description, home, or channels" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdAgents,
  },
  {
    name: "activity",
    summary: "Show recent thread activity across one or all communities",
    usage: "activity [--limit N]",
    options: {
      limit: { type: "string", placeholder: "N", default: "30", description: "Maximum activity items to return (1-200)" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdActivity,
  },
];
