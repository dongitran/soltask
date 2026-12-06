import type { CommandContext } from "../../context.js";
import { OPEN_COLUMNS, createNameResolver, type NameResolver, type ProtocolContext } from "../../domain.js";
import { CliError, EXIT_VALIDATION } from "../../errors.js";
import { displayText, errOut } from "../../output.js";
import type {
  AgentView,
  AgentsResponse,
  ColumnId,
  CommunityView,
  PeopleResponse,
  PersonView,
  Priority,
  RiskLevel,
} from "../../types.js";
import { splitCsvList } from "../../util.js";
import type { CommunitySyncSummary } from "../resolve-task.js";

export const ALL_COLUMNS: readonly ColumnId[] = ["backlog", "queued", "working", "needs", "shipping", "done", "canceled"];
export const COLUMN_SET: ReadonlySet<string> = new Set(ALL_COLUMNS);
export const PRIORITY_RANK: Readonly<Record<Priority, number>> = { low: 0, normal: 1, high: 2, urgent: 3 };
export const RISK_LEVELS: readonly RiskLevel[] = ["LOW", "MEDIUM", "HIGH"];
export const RISK_LEVEL_SET: ReadonlySet<string> = new Set(RISK_LEVELS);
export const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;
export const CUSTOM_TEMPLATE_SLUG_RE = /^[a-z][a-z0-9_-]{0,48}$/;

export function priorityRank(priority: string): number {
  return Object.hasOwn(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority as Priority] : -1;
}

export interface ParsedColumnFilter {
  cols: ReadonlySet<ColumnId> | null;
  serverCol: ColumnId | undefined;
}

/** Parses repeatable/CSV `--col` values (supporting `open` alias) with strict validation, rejecting empty values. */
export function parseColumnFilter(rawItems: readonly string[]): ParsedColumnFilter {
  if (rawItems.length === 0) {
    return { cols: null, serverCol: undefined };
  }
  const tokens = splitCsvList(rawItems).map((item) => item.toLowerCase());
  if (tokens.length === 0 || rawItems.some((item) => item.trim() === "")) {
    throw new CliError(`--col cannot be empty. Valid columns: ${[...ALL_COLUMNS, "open"].join(", ")}.`, {
      exitCode: EXIT_VALIDATION,
    });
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

/** Parses repeatable/CSV validated option lists, rejecting explicit empty strings. */
export function parseValidatedList<T extends string>(
  flag: string,
  rawItems: readonly string[],
  validSet: ReadonlySet<string>,
  validLabel: string,
): ReadonlySet<T> | null {
  if (rawItems.length === 0) {
    return null;
  }
  const tokens = splitCsvList(rawItems).map((item) => item.toLowerCase());
  if (tokens.length === 0 || rawItems.some((item) => item.trim() === "")) {
    throw new CliError(`--${flag} cannot be empty. Valid values: ${validLabel}.`, {
      exitCode: EXIT_VALIDATION,
    });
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

export function parseTemplateFilter(rawItems: readonly string[]): ReadonlySet<string> | null {
  if (rawItems.length === 0) {
    return null;
  }
  const tokens = splitCsvList(rawItems);
  if (tokens.length === 0 || rawItems.some((item) => item.trim() === "")) {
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

export function parseRiskFilter(rawItems: readonly string[]): ReadonlySet<RiskLevel> | null {
  if (rawItems.length === 0) {
    return null;
  }
  const tokens = splitCsvList(rawItems).map((item) => item.toUpperCase());
  if (tokens.length === 0 || rawItems.some((item) => item.trim() === "")) {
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

export function compareNaturalKey(a: string, b: string): number {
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

export function syncSummariesFor(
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

export interface CommunityDirectory {
  agents: AgentView[];
  people: PersonView[];
  resolver: NameResolver;
  agentPubkeys: ReadonlySet<string>;
  personPubkeys: ReadonlySet<string>;
  protocolContext: ProtocolContext;
}

export function buildCommunityDirectory(
  communityId: string,
  agents: AgentView[],
  people: PersonView[],
): CommunityDirectory {
  const agentPubkeys = new Set<string>();
  const machinePubkeys = new Set<string>();
  for (const agent of agents) {
    if (agent.pubkey !== null) {
      const lower = agent.pubkey.toLowerCase();
      agentPubkeys.add(lower);
      if (agent.kind.toLowerCase() === "machine") {
        machinePubkeys.add(lower);
      }
    }
  }
  const personPubkeys = new Set(people.map((person) => person.pubkey.toLowerCase()));
  const agentNames = agents.map((agent) => agent.name);
  const protocolContext: ProtocolContext = {
    isPerson: (pubkey: string) => !agentPubkeys.has(pubkey.toLowerCase()),
    isMachine: (pubkey: string) => machinePubkeys.has(pubkey.toLowerCase()),
    agentNames,
  };
  return {
    agents,
    people,
    resolver: createNameResolver(agents, people, communityId),
    agentPubkeys,
    personPubkeys,
    protocolContext,
  };
}

export async function fetchDirectories(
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
      return [id, buildCommunityDirectory(id, agentsRes.body.agents, peopleRes.body.people)];
    }),
  );
  return new Map(entries);
}
