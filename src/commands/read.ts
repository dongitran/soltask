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
  cardTagsOf,
  createNameResolver,
  type AgentStatusKind,
  type NameResolver,
} from "../domain.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, errOut, formatTable, formatTimestamp, out } from "../output.js";
import type {
  ActivityItem,
  ActivityResponse,
  AgentView,
  AgentsResponse,
  ColumnId,
  CommunityView,
  DraftsResponse,
  LinkState,
  NostrEvent,
  PeopleResponse,
  Priority,
  ReasonType,
  RiskLevel,
  TaskItemView,
  TaskListResponse,
  TaskLiveness,
  TaskSummary,
  TemplateId,
  TemplateInfo,
} from "../types.js";
import {
  formatRelativeAge,
  nonEmptyString,
  oneLine,
  parsePositiveInt,
  shellQuoteArg,
  splitCsvList,
  stripControls,
  truncate,
} from "../util.js";
import { PROGRAM } from "../version.js";
import {
  fetchCommunities,
  resolveTaskDetail,
  waitForLiveCommunities,
  type CommunitySyncSummary,
} from "./resolve-task.js";

const ALL_COLUMNS: readonly ColumnId[] = ["backlog", "queued", "working", "needs", "shipping", "done", "canceled"];
const COLUMN_SET: ReadonlySet<string> = new Set(ALL_COLUMNS);
const PRIORITY_RANK: Readonly<Record<Priority, number>> = { low: 0, normal: 1, high: 2, urgent: 3 };
const RISK_LEVELS: readonly RiskLevel[] = ["LOW", "MEDIUM", "HIGH"];
const RISK_LEVEL_SET: ReadonlySet<string> = new Set(RISK_LEVELS);
const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;
const CUSTOM_TEMPLATE_SLUG_RE = /^[a-z][a-z0-9_-]{0,48}$/;
const MONITOR_COMMENT_RE = /\n?[ \t]*<!--\s*monitor\b[^>]*-->/g;
const SETTLED_ITEM_STATUS_RE = /^(?:done|merged|applied|resolved|settled|closed)$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
const ACTIVITY_TYPES = ["all", "cards", "people", "failures"] as const;
type ActivityTypeFilter = (typeof ACTIVITY_TYPES)[number];
const FAILURE_TAG_RE = /^(?:error|failed|failure|blocked|rejected|canceled|cancelled|review-blocked|card-rejected|plan-blocked)$/i;
const FAILURE_CONTENT_RE = /(?:^reject:\s*|^rejected:\s*|🗑️\s*canceled|\b(?:error|failed|failure|blocked|rejected|canceled|cancelled)\b)/i;
const AGENT_STATUS_KINDS: readonly AgentStatusKind[] = ["down", "working", "idle", "away", "key"];
const AGENT_STATUS_SET: ReadonlySet<string> = new Set(AGENT_STATUS_KINDS);
const MAX_ACTIVITY_LIMIT = 200;
const DEFAULT_ACTIVITY_LIMIT = 30;
const EVENT_BODY_PREVIEW_MAX = 500;

function priorityRank(priority: string): number {
  return Object.hasOwn(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority as Priority] : -1;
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

/** Emits a stderr warning in text mode for any community whose sync status is not `live`. */
export function warnUnhealthyCommunities(ctx: CommandContext, statuses: readonly CommunitySyncSummary[]): void {
  if (ctx.global.json) {
    return;
  }
  for (const item of statuses) {
    if (item.status !== "live") {
      errOut(
        `Warning: community ${displayText(item.id)} is ${displayText(item.status)} (lag ${displayText(item.lagSeconds)}s); pass --wait-live to wait.`,
      );
    }
  }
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

function findAgentByActor(actor: string, agents: readonly AgentView[]): AgentView | undefined {
  const lower = actor.toLowerCase();
  return agents.find((agent) => agent.id.toLowerCase() === lower || agent.pubkey?.toLowerCase() === lower);
}

function nextCommandForTask(
  task: TaskSummary,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  multiCommunity = false,
  agents: readonly AgentView[] = [],
): string | null {
  const reason = task.reason;
  if (reason === undefined) {
    return null;
  }
  const type = reason.type;
  const canAct =
    task.forMe ||
    type === "nudge" ||
    type === "retry" ||
    (type === "decide" && reason.forWho.includes("*"));
  if (!canAct) {
    return null;
  }
  if (type === "retry" && reason.until !== undefined && reason.until > nowSeconds) {
    return null;
  }
  const prefix = multiCommunity ? `${PROGRAM} -c ${shellQuoteArg(task.community)}` : PROGRAM;
  const keyArg = shellQuoteArg(task.key);
  switch (type) {
    case "approve":
      return `${prefix} approve ${keyArg}`;
    case "answer":
      return `${prefix} answer ${keyArg} --text "<reply>"`;
    case "publish":
      return `${prefix} publish ${keyArg}`;
    case "decide":
      if (task.template === "discovery" || reason.forWho.includes("*")) {
        return `${prefix} decide ${keyArg} <accepted|rejected|done> --reason "<reason>"`;
      }
      return `${prefix} resolve ${keyArg}`;
    case "nudge":
      return `${prefix} nudge ${keyArg}`;
    case "retry":
      return `${prefix} retry ${keyArg}`;
    case "unblock": {
      const byAgent = findAgentByActor(reason.by, agents);
      if (byAgent?.kind.toLowerCase() === "machine") {
        return task.template === "remediation" || task.template === "incident"
          ? `${prefix} resolve ${keyArg}`
          : `${prefix} reply ${keyArg} --text "<note>"`;
      }
      return `${prefix} unblock ${keyArg} --text "<what you did>"`;
    }
  }
}

interface CommunityDirectory {
  agents: AgentView[];
  resolver: NameResolver;
  agentPubkeys: ReadonlySet<string>;
}

async function fetchDirectories(
  ctx: CommandContext,
  communityIds: readonly string[],
): Promise<Map<string, CommunityDirectory>> {
  const client = ctx.client();
  const entries = await Promise.all(
    communityIds.map(async (id): Promise<[string, CommunityDirectory]> => {
      const [agentsRes, peopleRes] = await Promise.all([
        client.request<AgentsResponse>("GET", "/api/agents", { query: { community: id } }),
        client.request<PeopleResponse>("GET", "/api/people", { query: { community: id } }),
      ]);
      const agents = agentsRes.body.agents;
      const agentPubkeys = new Set(
        agents
          .map((agent) => agent.pubkey)
          .filter((pubkey): pubkey is string => pubkey !== null)
          .map((pubkey) => pubkey.toLowerCase()),
      );
      return [
        id,
        {
          agents,
          resolver: createNameResolver(agents, peopleRes.body.people, id),
          agentPubkeys,
        },
      ];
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

  const hasReconciled = communities.some((c) => c.lastReconcileAt !== undefined && c.lastReconcileAt !== null);
  const commHeaders = hasReconciled
    ? ["COMMUNITY", "STATUS", "LAG", "RECONCILED", "CHANNELS", "RELAY"]
    : ["COMMUNITY", "STATUS", "LAG", "CHANNELS", "RELAY"];
  out(
    formatTable(
      commHeaders,
      communities.map((c) => [
        c.id,
        c.status,
        `${c.lagSeconds}s`,
        ...(hasReconciled
          ? [
              c.lastReconcileAt === undefined || c.lastReconcileAt === null
                ? "-"
                : typeof c.lastReconcileAt === "number"
                  ? formatTimestamp(c.lastReconcileAt)
                  : displayText(c.lastReconcileAt),
            ]
          : []),
        c.channels.length,
        c.relay,
      ]),
    ),
  );

  if (ctx.flag("channels")) {
    for (const community of communities) {
      out("");
      out(`Channels in ${displayText(community.id)}:`);
      if (community.channels.length === 0) {
        out("  (none)");
      } else {
        const hasMyRole = community.channels.some((channel) => nonEmptyString(channel.myRole) !== undefined);
        const channelHeaders = hasMyRole
          ? ["CHANNEL", "ID", "VISIBILITY", "MY ROLE", "ENTRY AGENTS"]
          : ["CHANNEL", "ID", "VISIBILITY", "ENTRY AGENTS"];
        out(
          formatTable(
            channelHeaders,
            community.channels.map((channel) => {
              const entries = Object.entries(channel.people)
                .filter(([, rule]) => canStart(rule))
                .map(([agentId]) => agentId);
              return [
                `#${channel.slug}`,
                channel.id,
                channel.visibility,
                ...(hasMyRole ? [nonEmptyString(channel.myRole) ?? "-"] : []),
                entries.length > 0 ? entries.join(", ") : "-",
              ];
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
  open: number;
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
      await waitForLiveCommunities(ctx, [configured]);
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
    open: 0,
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
      open: 0,
      done: 0,
      canceled: 0,
      for_me: 0,
      total: 0,
    };
    for (const task of body.tasks) {
      if (COLUMN_SET.has(task.col)) {
        counts[task.col] += 1;
      }
      if (task.forMe) {
        counts.for_me += 1;
      }
    }
    counts.open = counts.queued + counts.working + counts.needs + counts.shipping;
    counts.total = counts.backlog + counts.open + counts.done + counts.canceled;

    totals.backlog += counts.backlog;
    totals.queued += counts.queued;
    totals.working += counts.working;
    totals.needs += counts.needs;
    totals.shipping += counts.shipping;
    totals.open += counts.open;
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
    row.canceled,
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
      totals.canceled,
      totals.total,
    ]);
  }

  out(
    formatTable(
      ["COMMUNITY", "STATUS", "BACKLOG", "QUEUED", "WORKING", "NEEDS", "FOR ME", "SHIPPING", "DONE", "CANCELED", "TOTAL"],
      tableRows,
    ),
  );
  return EXIT_OK;
}

/** `templates [TEMPLATE_ID] [--all] [--check]` */
async function cmdTemplates(ctx: CommandContext): Promise<number> {
  const singleArg = ctx.positionals[0];
  let singleTemplate: TemplateInfo | undefined;
  let customTemplateKey: string | undefined;
  if (singleArg !== undefined) {
    const key = singleArg.trim().toLowerCase();
    if (Object.hasOwn(TEMPLATES, key)) {
      singleTemplate = TEMPLATES[key as TemplateId];
    } else if (CUSTOM_TEMPLATE_SLUG_RE.test(key)) {
      customTemplateKey = key;
    } else {
      throw new CliError(
        `Invalid template '${singleArg}'. Expected a built-in template (${Object.keys(TEMPLATES).join(", ")}) or a lowercase template slug.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
  }

  const explicitCommunity = ctx.global.community;
  const shouldCheck = ctx.flag("check") || explicitCommunity !== undefined;
  let checkedCommunities: CommunityView[] | undefined;

  if (shouldCheck) {
    const scopedCommunity = ctx.community();
    const allCommunities = await fetchCommunities(
      ctx,
      scopedCommunity !== undefined ? [scopedCommunity] : undefined,
    );
    if (scopedCommunity !== undefined) {
      const matched = allCommunities.filter((c) => c.id === scopedCommunity);
      if (matched.length === 0) {
        throw new CliError(`Community not found: ${scopedCommunity}`, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "not_found", status: 404, message: `Community not found: ${scopedCommunity}` },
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

  if (customTemplateKey !== undefined) {
    if (checkedCommunities !== undefined) {
      const client = ctx.client();
      const channelSlugById = new Map<string, string>();
      for (const community of checkedCommunities) {
        for (const ch of community.channels) {
          channelSlugById.set(ch.id, ch.slug);
        }
      }
      const taskLists = await Promise.all(
        checkedCommunities.map(async (community) => {
          try {
            const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
              query: { community: community.id },
            });
            return res.body.tasks;
          } catch {
            return [];
          }
        }),
      );
      const matchingTasks = taskLists
        .flat()
        .filter((task) => task.template.toLowerCase() === customTemplateKey);
      const observedChannels = [
        ...new Set(matchingTasks.map((task) => channelSlugById.get(task.channel) ?? task.channel)),
      ];
      const observedStages = [
        ...new Set(matchingTasks.map((task) => task.stageLabel ?? task.stage).filter((s): s is string => s !== null)),
      ];
      const item = {
        id: customTemplateKey,
        known: false,
        source: "server" as const,
        available: matchingTasks.length > 0,
        task_count: matchingTasks.length,
        channels: observedChannels,
        stages: observedStages,
      };
      if (ctx.global.json) {
        emitJson({ template: item, ...syncPayload });
        return EXIT_OK;
      }
      out(`Template: ${displayText(customTemplateKey)} (server-defined; not in built-in catalog)`);
      out(`Observed tasks: ${matchingTasks.length}`);
      if (observedChannels.length > 0) {
        out(`Channels: ${observedChannels.map((ch) => `#${displayText(ch)}`).join(", ")}`);
      }
      if (observedStages.length > 0) {
        out(`Observed stages: ${observedStages.map(displayText).join(", ")}`);
      }
      return EXIT_OK;
    }

    const note = "Not in the built-in template catalog; pass --check to inspect live server tasks using this template.";
    if (ctx.global.json) {
      emitJson({ template: { id: customTemplateKey, known: false, source: "unknown", note } });
      return EXIT_OK;
    }
    out(`Template: ${displayText(customTemplateKey)} (not in built-in catalog)`);
    out(`Note: ${note}`);
    return EXIT_OK;
  }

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

function parseTemplateFilter(rawItems: readonly string[]): ReadonlySet<string> | null {
  if (rawItems.length === 0) {
    return null;
  }
  const tokens = splitCsvList(rawItems);
  if (tokens.length === 0) {
    throw new CliError("--template requires at least one valid template slug.", { exitCode: EXIT_VALIDATION });
  }
  const result = new Set<string>();
  for (const token of tokens) {
    if (!TEMPLATE_SLUG_RE.test(token)) {
      throw new CliError(`Invalid --template value '${token}'. Expected a lowercase template slug (letters, digits, hyphens).`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    result.add(token.toLowerCase());
  }
  return result;
}

function parseRiskFilter(rawItems: readonly string[]): ReadonlySet<RiskLevel> | null {
  if (rawItems.length === 0) {
    return null;
  }
  const tokens = splitCsvList(rawItems).map((item) => item.toUpperCase());
  if (tokens.length === 0) {
    throw new CliError(`--risk must be one of: ${RISK_LEVELS.join(", ")}.`, { exitCode: EXIT_VALIDATION });
  }
  const result = new Set<RiskLevel>();
  for (const token of tokens) {
    if (!RISK_LEVEL_SET.has(token)) {
      throw new CliError(`Invalid --risk value '${token}'. Valid values: ${RISK_LEVELS.join(", ")}.`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    result.add(token as RiskLevel);
  }
  return result;
}

type SortField = "last" | "since" | "priority" | "key";

/** `list [options]` */
async function cmdList(ctx: CommandContext): Promise<number> {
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
  const labels = splitCsvList([...ctx.optList("label"), ...ctx.optList("labels")]).map((label) => label.toLowerCase());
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
  let communitiesList: CommunityView[] = [];
  let targetIds: string[];

  if (configured !== undefined) {
    if (ctx.global.waitLive || channelNeedle !== undefined || qText !== "") {
      communitiesList = await fetchCommunities(ctx, [configured]);
    }
    targetIds = [configured];
  } else {
    communitiesList = await fetchCommunities(ctx);
    targetIds = communitiesList.map((c) => c.id);
  }

  if (requesterMode === "me") {
    const cfgPubkey = client.session?.source === "config" ? nonEmptyString(ctx.config()["pubkey"]) : undefined;
    if (cfgPubkey !== undefined && HEX64.test(cfgPubkey)) {
      requesterPubkey = cfgPubkey.toLowerCase();
    } else {
      const me = await client.me();
      requesterPubkey = me.pubkey.toLowerCase();
    }
  }

  const baseQuery: Record<string, string> = {};
  if (serverCol !== undefined) {
    baseQuery["col"] = serverCol;
  }
  if (mine) {
    baseQuery["mine"] = "1";
  }

  const [responses, agentMaps] = await Promise.all([
    Promise.all(
      targetIds.map(async (id) => {
        const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
          query: { community: id, ...baseQuery },
        });
        return { id, body: res.body };
      }),
    ),
    qText !== ""
      ? Promise.all(
          targetIds.map(async (id): Promise<[string, Map<string, readonly string[]>]> => {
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
          }),
        ).then((entries) => new Map(entries))
      : Promise.resolve(new Map<string, Map<string, readonly string[]>>()),
  ]);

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
      await waitForLiveCommunities(ctx, [configured]);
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
  const directories = await fetchDirectories(ctx, communitiesWithItems);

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

  const forMeHeaders = compact
    ? ["KEY", "COMMUNITY", "WAITING", "REASON", "BY", "PRIORITY", "TITLE"]
    : ["KEY", "COMMUNITY", "WAITING", "REASON", "BY", "PRIORITY", "TITLE", "NEXT"];
  const waitingHeaders = compact
    ? ["KEY", "COMMUNITY", "WAITING", "REASON", "WAITING ON", "BY", "PRIORITY", "TITLE"]
    : ["KEY", "COMMUNITY", "WAITING", "REASON", "WAITING ON", "BY", "PRIORITY", "TITLE", "NEXT"];

  const toForMeRows = (items: typeof forMeItems) =>
    items.map((item) => [
      item.key,
      item.community,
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
      item.community,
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

function isTaskItemSettled(item: TaskItemView): boolean {
  if (typeof item.settled === "boolean") {
    return item.settled;
  }
  return typeof item.status === "string" && SETTLED_ITEM_STATUS_RE.test(item.status.trim());
}

function formatLiveness(liveness: Exclude<TaskLiveness, null | undefined>): string {
  if (typeof liveness === "string") {
    return displayText(liveness);
  }
  const parts = Object.entries(liveness)
    .filter(([, val]) => val !== null && val !== undefined)
    .map(([k, val]) => `${displayText(k)}=${displayText(val)}`);
  return parts.length > 0 ? parts.join(", ") : displayText(liveness);
}

/** `show <TASK_REF> [--tail N] [--full] [--raw]` */
async function cmdShow(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const rawTail = ctx.opt("tail");
  const tail = rawTail !== undefined ? parsePositiveInt("tail", rawTail) : undefined;
  const full = ctx.flag("full");
  const rawMode = ctx.flag("raw");

  const { client, detail, communities, syncStatus } = await resolveTaskDetail(ctx, ref, { includeCommunities: true });
  if (syncStatus !== undefined) {
    warnUnhealthyCommunities(ctx, [syncStatus]);
  }

  const { task, events } = detail;
  const [agentsRes, peopleRes] = await Promise.all([
    client.request<AgentsResponse>("GET", "/api/agents", { query: { community: task.community } }),
    client.request<PeopleResponse>("GET", "/api/people", { query: { community: task.community } }),
  ]);

  const communityView = communities?.find((c) => c.id === task.community);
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

  const resolvedNames: Record<string, string> = Object.create(null) as Record<string, string>;
  const recordName = (idOrPubkey: string | null | undefined): void => {
    if (idOrPubkey !== null && idOrPubkey !== undefined && idOrPubkey !== "") {
      resolvedNames[idOrPubkey] = resolver.name(idOrPubkey);
    }
  };
  recordName(task.requester);
  for (const activeActor of task.active) {
    recordName(activeActor);
  }
  const participants = task.participants ?? task.state.participants;
  if (participants !== undefined) {
    for (const participant of participants) {
      recordName(participant);
    }
  }
  for (const approver of task.state.approvals) {
    recordName(approver);
  }
  recordName(task.typing?.by);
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

  const nowSeconds = Math.floor(Date.now() / 1000);
  const multiCommunity = ctx.community() === undefined && (communities?.length ?? 0) > 1;
  const taskWithOpenReason: TaskSummary = openReason === undefined ? task : { ...task, reason: openReason };
  const nextCommand = nextCommandForTask(taskWithOpenReason, nowSeconds, multiCommunity, agentsRes.body.agents);
  const waitingOn = openReason !== undefined ? openReason.forWho.map((actor) => resolver.name(actor)) : [];
  const approvalsResolved = task.state.approvals.map((actor) => resolver.name(actor));

  if (ctx.global.json) {
    const jsonEvents = rawMode
      ? displayedEvents.map((ev) => ({
          ...ev,
          author: resolver.name(ev.pubkey),
          role: roleOf(ev.pubkey),
          is_reaction: ev.kind === 7,
          card_tags: cardTagsOf(ev),
        }))
      : displayedEvents.map((ev) => ({
          id: ev.id,
          pubkey: ev.pubkey,
          author: resolver.name(ev.pubkey),
          role: roleOf(ev.pubkey),
          kind: ev.kind,
          is_reaction: ev.kind === 7,
          card_tags: cardTagsOf(ev),
          created_at: ev.created_at,
          content: ev.content,
        }));
    emitJson({
      task,
      channel,
      events: jsonEvents,
      ...(tail !== undefined ? { total_events: totalEvents } : {}),
      resolved_names: resolvedNames,
      for_me: task.forMe,
      waiting_on: waitingOn,
      approvals_resolved: approvalsResolved,
      next_command: nextCommand,
      ...(syncStatus !== undefined ? { sync_status: syncStatus } : {}),
    });
    return EXIT_OK;
  }

  out(`Key: ${displayText(task.key)}`);
  out(`Root: ${displayText(task.root)}`);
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
  if (task.requester !== null) {
    out(`Requester: ${displayText(resolver.name(task.requester))}`);
  } else if (sortedEvents[0] !== undefined) {
    out(`Opened by: ${displayText(resolver.name(sortedEvents[0].pubkey))}`);
  } else {
    out("Requester: -");
  }
  const budget = task.budget ?? task.state.budget;
  if (budget !== undefined) {
    out(`Budget: ${displayText(task.agentMsgs)}/${displayText(budget)}`);
  }

  const pluralMrs = task.links.mrs !== undefined && task.links.mrs.length > 0;
  const pluralPipelines = task.links.pipelines !== undefined && task.links.pipelines.length > 0;
  const mrs = pluralMrs
    ? [...new Set([...(task.links.mrs ?? []), ...(task.links.mr !== undefined ? [task.links.mr] : [])])]
    : [];
  const pipelines = pluralPipelines
    ? [...new Set([...(task.links.pipelines ?? []), ...(task.links.pipeline !== undefined ? [task.links.pipeline] : [])])]
    : [];
  if (mrs.length > 0) {
    out(`MRs: ${mrs.map(displayText).join(", ")}`);
  }
  if (pipelines.length > 0) {
    out(`Pipelines: ${pipelines.map(displayText).join(", ")}`);
  }

  const linkParts: string[] = [];
  if (!pluralMrs && task.links.mr !== undefined) {
    linkParts.push(`mr=${displayText(task.links.mr)}`);
  }
  if (!pluralPipelines && task.links.pipeline !== undefined) {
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
  if (participants !== undefined && participants.length > 0) {
    out(`Participants: ${participants.map((actor) => displayText(resolver.name(actor))).join(", ")}`);
  }

  const liveness = task.liveness ?? task.state.liveness;
  if (liveness !== undefined && liveness !== null) {
    out(`Liveness: ${formatLiveness(liveness)}`);
  }

  if (openReason?.need !== undefined) {
    const namesPart = approvalsResolved.length > 0 ? ` (${approvalsResolved.map(displayText).join(", ")})` : "";
    out(`Approvals: ${task.state.approvals.length}/${displayText(openReason.need)}${namesPart}`);
  } else if (approvalsResolved.length > 0) {
    out(`Approvals: ${approvalsResolved.length} (${approvalsResolved.map(displayText).join(", ")})`);
  }
  if (waitingOn.length > 0) {
    out(`Waiting on: ${waitingOn.map(displayText).join(", ")}`);
  }
  if (task.typing !== undefined && task.typing.until >= nowSeconds) {
    out(`Typing: ${displayText(resolver.name(task.typing.by))}`);
  }

  if (openReason !== undefined) {
    const details: string[] = [`by ${displayText(resolver.name(openReason.by))}`];
    if (openReason.cardId !== undefined) {
      details.push(`cardId=${displayText(openReason.cardId)}`);
    }
    if (openReason.eventId !== undefined) {
      details.push(`eventId=${displayText(openReason.eventId)}`);
    }
    if (openReason.level !== undefined) {
      details.push(`level=${displayText(openReason.level)}`);
    }
    if (openReason.need !== undefined) {
      details.push(`need=${displayText(openReason.need)}`);
    }
    if (openReason.blocked !== undefined) {
      details.push(`blocked=${displayText(resolver.name(openReason.blocked))}`);
    }
    if (openReason.until !== undefined) {
      details.push(`until=${formatTimestamp(openReason.until)}`);
    }
    out(`Reason: ${displayText(openReason.type)} - ${displayText(openReason.label)} (${details.join(", ")})`);
  }
  if (nextCommand !== null) {
    out(`Next: ${displayText(nextCommand)}`);
  }

  const items = task.items ?? task.state.items;
  if (items !== undefined && items.length > 0) {
    const settledCount = items.filter(isTaskItemSettled).length;
    out("");
    out(`Items (${settledCount}/${items.length} settled):`);
    for (const item of items) {
      const label = nonEmptyString(item.label) ?? nonEmptyString(item.title) ?? nonEmptyString(item.id) ?? "(item)";
      const status = nonEmptyString(item.status);
      const detailText = nonEmptyString(item.detail);
      const urlText = nonEmptyString(item.url);
      const statusPrefix = status !== undefined ? `[${displayText(status)}] ` : "";
      const detailSuffix = detailText !== undefined ? ` — ${displayText(detailText)}` : "";
      const urlSuffix = urlText !== undefined ? ` (${displayText(urlText)})` : "";
      out(`  - ${statusPrefix}${displayText(label)}${detailSuffix}${urlSuffix}`);
    }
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
    if (ev.kind === 7) {
      out(`[${formatTimestamp(ev.created_at)}] ${author} (${role}): reacted ${displayText(ev.content)}`);
    } else {
      const content = rawMode ? ev.content : ev.content.replace(MONITOR_COMMENT_RE, "");
      const sanitized = stripControls(content);
      const body = full ? sanitized : truncate(sanitized, EVENT_BODY_PREVIEW_MAX);
      const cardPrefix = cardTagsOf(ev).length > 0 ? "[CARD] " : "";
      out(`[${formatTimestamp(ev.created_at)}] ${author} (${role}): ${cardPrefix}${body}`);
    }
    if (rawMode) {
      out(`  id=${displayText(ev.id)} kind=${displayText(ev.kind)} tags=${oneLine(JSON.stringify(ev.tags))}`);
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

function isFailureEvent(ev: Pick<NostrEvent, "content" | "tags">): boolean {
  if (FAILURE_CONTENT_RE.test(ev.content)) {
    return true;
  }
  return ev.tags.some((tag) => tag.some((part) => FAILURE_TAG_RE.test(part)));
}

function classifyActivityEvent(
  ev: NostrEvent,
  agentPubkeys: ReadonlySet<string>,
): { signal: "card" | "failure" | "reaction" | "person" | "agent"; isCard: boolean; isFailure: boolean; isPerson: boolean; cardTags: string[] } {
  const cardTags = cardTagsOf(ev);
  const isCard = cardTags.length > 0;
  const isFailure = isFailureEvent(ev);
  const isReaction = ev.kind === 7;
  const isPerson = !agentPubkeys.has(ev.pubkey.toLowerCase());
  const signal = isCard ? "card" : isFailure ? "failure" : isReaction ? "reaction" : isPerson ? "person" : "agent";
  return { signal, isCard, isFailure, isPerson, cardTags };
}

/** `activity [--limit N] [--type TYPE] [--task REF]` */
async function cmdActivity(ctx: CommandContext): Promise<number> {
  const rawLimit = ctx.opt("limit");
  const limit = rawLimit !== undefined ? parsePositiveInt("limit", rawLimit) : DEFAULT_ACTIVITY_LIMIT;
  if (limit > MAX_ACTIVITY_LIMIT) {
    throw new CliError(`--limit must be at most ${MAX_ACTIVITY_LIMIT}.`, { exitCode: EXIT_VALIDATION });
  }
  const typeFilter = (ctx.opt("type") ?? "all") as ActivityTypeFilter;
  const rawTaskFilter = ctx.opt("task");
  if (rawTaskFilter?.trim() === "") {
    throw new CliError("--task cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const taskFilterLower = rawTaskFilter?.trim().toLowerCase();

  const configured = ctx.community();
  const allCommunities = await fetchCommunities(ctx, configured !== undefined ? [configured] : undefined);
  const targetIds = configured !== undefined ? [configured] : allCommunities.map((c) => c.id);
  const syncSummaries = syncSummariesFor(targetIds, allCommunities);

  const client = ctx.client();
  const fetchLimit =
    typeFilter !== "all" || taskFilterLower !== undefined ? MAX_ACTIVITY_LIMIT : Math.min(limit + 1, MAX_ACTIVITY_LIMIT);
  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<ActivityResponse>("GET", "/api/activity", {
        query: { community: id, limit: fetchLimit },
      });
      return { id, items: res.body.items };
    }),
  );
  const serverCapped = responses.some(({ items }) => items.length >= MAX_ACTIVITY_LIMIT);

  warnUnhealthyCommunities(ctx, syncSummaries);

  const mergedAll: Array<{ community: string; item: ActivityItem }> = responses
    .flatMap(({ id, items }) => items.map((item) => ({ community: id, item })))
    .sort((a, b) => b.item.event.created_at - a.item.event.created_at || a.item.event.id.localeCompare(b.item.event.id));

  const communitiesWithActivity = [...new Set(mergedAll.map((entry) => entry.community))];
  const directories = await fetchDirectories(ctx, communitiesWithActivity);

  const matchedAll = mergedAll
    .map(({ community, item }) => {
      const dir = directories.get(community);
      const classified = classifyActivityEvent(item.event, dir?.agentPubkeys ?? new Set());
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
      template: { type: "string", multiple: true, placeholder: "ID", description: "Filter by template slug" },
      reason: { type: "string", multiple: true, placeholder: "TYPE", description: "Filter by open reason type" },
      priority: {
        type: "string",
        multiple: true,
        placeholder: "LEVEL",
        description: "Filter by priority (low, normal, high, urgent)",
      },
      risk: {
        type: "string",
        multiple: true,
        placeholder: "LEVEL",
        description: "Filter by approval risk level (LOW, MEDIUM, HIGH)",
      },
      requester: {
        type: "string",
        placeholder: "ME|PUBKEY",
        description: "Filter by requester ('me' or 64-hex pubkey)",
      },
      label: {
        type: "string",
        multiple: true,
        placeholder: "LABEL",
        description: "Filter by label (case-insensitive; tasks must carry all specified labels)",
      },
      labels: {
        type: "string",
        multiple: true,
        placeholder: "CSV",
        description: "Alias for --label (comma-separated or repeatable)",
      },
      q: {
        type: "string",
        placeholder: "TEXT",
        description: "Search title, key, labels, stage label, channel #slug, and participating/active agents",
      },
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
    usage: "activity [--limit N] [--type TYPE] [--task REF]",
    options: {
      limit: { type: "string", placeholder: "N", default: "30", description: "Maximum activity items to return (1-200)" },
      type: {
        type: "string",
        placeholder: "TYPE",
        choices: ACTIVITY_TYPES,
        default: "all",
        description: "Filter activity by event category",
      },
      task: {
        type: "string",
        placeholder: "REF",
        description: "Filter activity by task key or root prefix",
      },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdActivity,
  },
];
