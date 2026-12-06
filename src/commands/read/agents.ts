import type { CommandContext } from "../../context.js";
import { agentStatus, type AgentStatusKind } from "../../domain.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../../errors.js";
import { emitJson, formatTable, out } from "../../output.js";
import type { AgentView, AgentsResponse, CommunityView } from "../../types.js";
import { formatRelativeAge } from "../../util.js";
import { fetchCommunities } from "../resolve-task.js";
import { parseValidatedList, syncSummariesFor, warnUnhealthyCommunities } from "./filters.js";

const AGENT_STATUS_KINDS: readonly AgentStatusKind[] = ["down", "working", "idle", "away", "key"];
const AGENT_STATUS_SET: ReadonlySet<string> = new Set(AGENT_STATUS_KINDS);

/** `agents [--status S] [--channel C] [--kind K] [--q TEXT]` */
export async function cmdAgents(ctx: CommandContext): Promise<number> {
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
  const rawKind = ctx.opt("kind");
  if (rawKind?.trim() === "") {
    throw new CliError("--kind cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const kindFilter = rawKind?.trim().toLowerCase();
  const qLower = ctx.opt("q")?.trim().toLowerCase() ?? "";

  const client = ctx.client();
  const configured = ctx.community();
  let allCommunities: CommunityView[];
  let targetIds: string[];
  let responses: Array<{ id: string; agents: AgentView[] }>;

  if (configured !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization: fetch communities + agents concurrently
    targetIds = [configured];
    const [fetchedCommunities, agentsRes] = await Promise.all([
      client.communities(),
      client.request<AgentsResponse>("GET", "/api/agents", { query: { community: configured } }),
    ]);
    allCommunities = fetchedCommunities;
    responses = [{ id: configured, agents: agentsRes.body.agents }];
  } else {
    allCommunities = await fetchCommunities(ctx, configured !== undefined ? [configured] : undefined);
    targetIds = configured !== undefined ? [configured] : allCommunities.map((c) => c.id);
    responses = await Promise.all(
      targetIds.map(async (id) => {
        const res = await client.request<AgentsResponse>("GET", "/api/agents", { query: { community: id } });
        return { id, agents: res.body.agents };
      }),
    );
  }

  const syncSummaries = syncSummariesFor(targetIds, allCommunities);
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
      if (kindFilter !== undefined && agent.kind.toLowerCase() !== kindFilter) {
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
        agent.checked !== null
          ? `${formatRelativeAge(agent.checked.at)} (${agent.checked.revision.slice(0, 7)})`
          : agent.kind === "acp"
            ? "never"
            : "-",
      ]),
    ),
  );
  return EXIT_OK;
}
