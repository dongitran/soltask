import type { ApiClient } from "../client.js";
import type { CommandContext, CommandSpec, OptionSpec } from "../context.js";
import {
  PRIORITIES,
  TEMPLATES,
  composeActionPost,
  createNameResolver,
  resolveAgent,
  splitDraftBody,
  type NameResolver,
} from "../domain.js";
import { CliError, EXIT_CONFLICT, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, errOut, out } from "../output.js";
import type {
  AgentView,
  AgentsResponse,
  CommunityView,
  PeopleResponse,
  PersonView,
  Priority,
  ReasonType,
  TaskDetailResponse,
  TaskListResponse,
  TaskReason,
  TemplateId,
  TemplateInfo,
} from "../types.js";
import { isObject, nonEmptyString, splitCsvList, stripControls, type JsonObject } from "../util.js";
import { PROGRAM } from "../version.js";
import {
  applyCreatedTaskMeta,
  assertEventContentBytes,
  assertSingleLineTitle,
  parseCreatedTaskResponse,
  type CreatedTaskResponse,
} from "./create-helpers.js";
import { fetchCommunities, resolveTaskDetail, resolveTaskTarget } from "./resolve-task.js";
import {
  CLI_TASK_KIND_CHOICES,
  DRAFT_ID_RE,
  HEX64,
  MAX_BODY_CHARS,
  MAX_DECIDE_REASON_CHARS,
  MAX_MENTIONS,
  MAX_MESSAGE_CHARS,
  MAX_SHORT_REASON_CHARS,
  validateLabels,
  validateTaskTextLimits,
  type CliTaskKind,
} from "./shared/constants.js";
import {
  readOptionalText,
  readRawTextSource,
  readRequiredText,
  requireTaskRef,
  validateHex64,
} from "./shared/inputs.js";
import { runTaskPreflight } from "./shared/preflight-runner.js";

const DECISION_CHOICES = ["accepted", "rejected", "done"] as const;
type DecisionKind = (typeof DECISION_CHOICES)[number];

interface EventIdResponse {
  id: string;
}

interface Directory {
  agents: AgentView[];
  people: PersonView[];
  names: NameResolver;
}

function formatUtcTime(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toUTCString().slice(5, 22)} UTC`;
}

function syntheticReason(type: ReasonType, by: string): TaskReason {
  return {
    type,
    label: type,
    at: Math.floor(Date.now() / 1000),
    by,
    forWho: [],
  };
}

async function resolveCreateCommunity(ctx: CommandContext): Promise<CommunityView> {
  const requested = ctx.community();
  const communities = await fetchCommunities(ctx, requested === undefined ? undefined : [requested]);
  return selectCommunityView(communities, requested);
}

function selectCommunityView(communities: readonly CommunityView[], requested: string | undefined): CommunityView {
  if (requested !== undefined) {
    const match = communities.find((c) => c.id === requested);
    if (match === undefined) {
      throw new CliError(`Community not found: ${requested}`, {
        exitCode: EXIT_RUNTIME,
        payload: { ok: false, error: "not_found", status: 404, message: `Community not found: ${requested}` },
      });
    }
    return match;
  }
  if (communities.length === 1) {
    const only = communities[0];
    if (only !== undefined) {
      return only;
    }
  }
  if (communities.length === 0) {
    throw new CliError("No communities are configured on this server.", { exitCode: EXIT_VALIDATION });
  }
  const ids = communities.map((c) => c.id).join(", ");
  throw new CliError(`Multiple communities available (${ids}); specify --community.`, { exitCode: EXIT_VALIDATION });
}

async function loadTaskDetail(ctx: CommandContext, ref: string): Promise<{ client: ApiClient; detail: TaskDetailResponse }> {
  const { client, detail } = await resolveTaskDetail(ctx, ref);
  return { client, detail };
}

async function loadAgents(client: ApiClient, community: string): Promise<AgentView[]> {
  const res = await client.request<AgentsResponse>("GET", "/api/agents", { query: { community } });
  return res.body.agents;
}

async function loadDirectory(client: ApiClient, community: string): Promise<Directory> {
  const [agentsRes, peopleRes] = await Promise.all([
    client.request<AgentsResponse>("GET", "/api/agents", { query: { community } }),
    client.request<PeopleResponse>("GET", "/api/people", { query: { community } }),
  ]);
  const agents = agentsRes.body.agents;
  const people = peopleRes.body.people;
  return {
    agents,
    people,
    names: createNameResolver(agents, people, community),
  };
}

function taskEndpoint(community: string, root: string, action: string): string {
  return `/api/tasks/${encodeURIComponent(community)}/${encodeURIComponent(root)}/${action}`;
}

function checkComposedMessage(text: string, unavailable: string | undefined): void {
  if (unavailable !== undefined) {
    throw new CliError(unavailable, { exitCode: EXIT_CONFLICT });
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new CliError(`Message must be at most ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  assertEventContentBytes(text);
}

function resolveMentions(selectors: readonly string[], agents: readonly AgentView[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const selector of selectors) {
    let pubkey: string;
    if (HEX64.test(selector)) {
      pubkey = selector.toLowerCase();
    } else {
      const agent = resolveAgent(selector, agents);
      if (agent.pubkey === null) {
        throw new CliError(`${agent.name} has no profile on the relay yet.`, { exitCode: EXIT_VALIDATION });
      }
      pubkey = agent.pubkey.toLowerCase();
    }
    if (!seen.has(pubkey)) {
      seen.add(pubkey);
      result.push(pubkey);
    }
  }
  if (result.length > MAX_MENTIONS) {
    throw new CliError(`At most ${MAX_MENTIONS} mentions are allowed (got ${result.length}).`, { exitCode: EXIT_VALIDATION });
  }
  return result;
}

function mergeMentions(base: readonly string[], extra: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...base, ...extra]) {
    const normalized = raw.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  if (result.length > MAX_MENTIONS) {
    throw new CliError(`At most ${MAX_MENTIONS} mentions are allowed (got ${result.length}).`, { exitCode: EXIT_VALIDATION });
  }
  return result;
}

function findAgentByActor(actor: string, agents: readonly AgentView[]): AgentView | undefined {
  const lower = actor.toLowerCase();
  return agents.find((agent) => agent.id.toLowerCase() === lower || agent.pubkey?.toLowerCase() === lower);
}

function resolveTargetReason(
  task: TaskDetailResponse["task"],
  expected: ReasonType,
  toOpt: string | undefined,
  agents: readonly AgentView[],
  missingMessage: string,
): TaskReason {
  if (toOpt !== undefined) {
    const agent = resolveAgent(toOpt, agents);
    return syntheticReason(expected, agent.id);
  }
  if (task.state.reason?.type === expected) {
    return task.state.reason;
  }
  const actualReason = task.state.reason?.type;
  throw new CliError(missingMessage, {
    exitCode: EXIT_CONFLICT,
    payload: {
      ok: false,
      error: "wrong_task_reason",
      message: missingMessage,
      expected_reason: expected,
      ...(actualReason === undefined ? {} : { actual_reason: actualReason }),
    },
  });
}

function resolveCardId(ctx: CommandContext, task: TaskDetailResponse["task"], force: boolean): string {
  const openCard = task.state.reason?.type === "approve" ? task.state.reason.cardId : undefined;
  const openCardLower = openCard !== undefined && openCard !== "" ? openCard.toLowerCase() : undefined;
  const cardOpt = ctx.opt("card");
  if (cardOpt !== undefined) {
    const explicitId = validateHex64("card", cardOpt);
    if (!force && (openCardLower === undefined || explicitId !== openCardLower)) {
      const detail =
        openCardLower === undefined
          ? `Card ${explicitId} is not an open approval card on ${task.key} (no open approval card).`
          : `Card ${explicitId} does not match the open approval card (${openCardLower}) on ${task.key}.`;
      const message = `${detail} Pass --force to override.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: {
          ok: false,
          error: "card_not_open",
          message,
          card: explicitId,
          ...(openCardLower === undefined ? {} : { open_card: openCardLower }),
        },
      });
    }
    return explicitId;
  }
  if (openCard !== undefined && openCard !== "") {
    return openCard;
  }
  const message = `Task ${task.key} has no open approval card.`;
  throw new CliError(message, {
    exitCode: EXIT_CONFLICT,
    payload: { ok: false, error: "no_open_card", message, key: task.key },
  });
}

async function resolveMyPubkey(ctx: CommandContext, client: ApiClient): Promise<string> {
  const cfgPubkey = client.session?.source === "config" ? nonEmptyString(ctx.config()["pubkey"]) : undefined;
  return cfgPubkey !== undefined && HEX64.test(cfgPubkey) ? cfgPubkey.toLowerCase() : (await client.me()).pubkey.toLowerCase();
}

async function checkApprovalEligibility(
  ctx: CommandContext,
  client: ApiClient,
  task: TaskDetailResponse["task"],
  explicitCard: string | undefined,
  force: boolean,
  mode: "approve" | "reject",
): Promise<{ alreadyApproved: boolean }> {
  const hasApprovals = task.state.approvals.length > 0;
  const computeAlreadyApproved = async (): Promise<boolean> => {
    if (!hasApprovals) {
      return false;
    }
    const myPubkey = await resolveMyPubkey(ctx, client);
    return task.state.approvals.some((pk) => pk.toLowerCase() === myPubkey);
  };

  if (explicitCard !== undefined || force) {
    return { alreadyApproved: await computeAlreadyApproved() };
  }
  const approveReason = task.state.reason?.type === "approve" ? task.state.reason : undefined;
  if (approveReason === undefined || task.forMe) {
    return { alreadyApproved: await computeAlreadyApproved() };
  }
  const alreadyApproved = await computeAlreadyApproved();
  if (alreadyApproved && mode === "reject") {
    return { alreadyApproved: true };
  }
  const { names } = await loadDirectory(client, task.community);
  const waitingOn = approveReason.forWho.map((actor) => names.name(actor));
  const waitingClause = waitingOn.length > 0 ? ` Waiting on: ${waitingOn.join(", ")}.` : "";
  if (alreadyApproved) {
    const message = `You have already approved task ${task.key}.${waitingClause} Pass --force to override.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "already_approved", message, waiting_on: waitingOn },
    });
  }
  const message = `You are not an eligible approver for task ${task.key}.${waitingClause} Pass --force to override.`;
  throw new CliError(message, {
    exitCode: EXIT_CONFLICT,
    payload: { ok: false, error: "not_for_me", message, waiting_on: waitingOn },
  });
}

/** `create`: preflights and creates a task, optionally applying priority/labels metadata and deleting a promoted draft. */
export async function cmdCreate(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const titleOpt = ctx.opt("title");
  assertSingleLineTitle(titleOpt);
  const maxReadBytes = (titleOpt === undefined ? MAX_MESSAGE_CHARS : MAX_BODY_CHARS) * 4;
  const bodySource = await readRawTextSource(ctx, "body", maxReadBytes);

  let title: string;
  let body: string;
  if (titleOpt === undefined && (bodySource.source === "file" || bodySource.source === "stdin") && bodySource.raw !== undefined) {
    const split = splitDraftBody(bodySource.raw);
    title = split.title.trim();
    body = split.body;
  } else {
    title = (titleOpt ?? "").trim();
    body = (bodySource.raw ?? "").trim();
  }

  validateTaskTextLimits(title, body);

  const draftId = ctx.opt("draft-id");
  if (draftId !== undefined && !DRAFT_ID_RE.test(draftId)) {
    throw new CliError("--draft-id must be a 16-character draft ID.", { exitCode: EXIT_VALIDATION });
  }

  const labels = splitCsvList([...ctx.optList("labels"), ...ctx.optList("label")]);
  validateLabels(labels);

  const rawKind = ctx.opt("kind") as CliTaskKind | undefined;
  const channelOpt = ctx.opt("channel");
  const entryOpt = ctx.opt("entry");
  const priorityOpt = ctx.opt("priority") as Priority | undefined;
  const effectivePriority: Priority = priorityOpt ?? "normal";
  const needsMeta = (priorityOpt !== undefined && priorityOpt !== "normal") || labels.length > 0;
  const force = ctx.flag("force");

  const client = ctx.client();
  const configuredCommunity = ctx.community();
  let communityView: CommunityView;
  let agents: AgentView[];
  let tasksRes: { body: TaskListResponse };

  if (configuredCommunity !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization: communities + agents + tasks all in parallel when community is known;
    // settle first so an unknown -c reports "Community not found: <id>" before agents/tasks 404s.
    const [communitiesSettled, agentsSettled, tasksSettled] = await Promise.allSettled([
      client.communities(),
      loadAgents(client, configuredCommunity),
      client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: configuredCommunity } }),
    ]);
    if (communitiesSettled.status === "rejected") {
      throw communitiesSettled.reason;
    }
    communityView = selectCommunityView(communitiesSettled.value, configuredCommunity);
    if (agentsSettled.status === "rejected") {
      throw agentsSettled.reason;
    }
    if (tasksSettled.status === "rejected") {
      throw tasksSettled.reason;
    }
    agents = agentsSettled.value;
    tasksRes = tasksSettled.value;
  } else {
    communityView = await resolveCreateCommunity(ctx);
    [agents, tasksRes] = await Promise.all([
      loadAgents(client, communityView.id),
      client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: communityView.id } }),
    ]);
  }

  const { preflight, wireKind, blockers, warnings, ready } = runTaskPreflight({
    community: communityView.id,
    title,
    body,
    ...(rawKind === undefined ? {} : { rawKind }),
    ...(channelOpt === undefined ? {} : { channel: channelOpt }),
    ...(entryOpt === undefined ? {} : { entry: entryOpt }),
    channels: communityView.channels,
    agents,
    tasks: tasksRes.body.tasks,
    force,
  });

  const payload: JsonObject | null =
    preflight.channel !== null && preflight.entry !== null
      ? {
          community: communityView.id,
          channel: preflight.channel.id,
          entry: preflight.entry.id,
          title,
          body,
          ...(wireKind === undefined ? {} : { kind: wireKind }),
          ...(draftId === undefined ? {} : { draftId }),
        }
      : null;
  const meta: JsonObject | null = needsMeta ? { priority: effectivePriority, labels } : null;

  if (!g.json) {
    for (const warning of warnings) {
      errOut(`Warning: ${displayText(warning)}`);
    }
  }

  if (g.dryRun) {
    const dryDoc: JsonObject = {
      ok: ready,
      dry_run: true,
      action: "create",
      community: communityView.id,
      channel: preflight.channel?.slug ?? null,
      entry: preflight.entry?.id ?? null,
      template: preflight.template?.id ?? null,
      preview_text: preflight.previewText,
      blockers,
      warnings,
      payload,
      meta,
    };
    if (g.json) {
      emitJson(dryDoc);
    } else {
      const targetChannel = preflight.channel === null ? "" : ` #${displayText(preflight.channel.slug)}`;
      const targetEntry = preflight.entry === null ? "" : ` -> @${displayText(preflight.entry.name)}`;
      out(`Dry run: create task in ${displayText(communityView.id)}${targetChannel}${targetEntry}`);
      out(`Preview: ${stripControls(preflight.previewText)}`);
      if (meta !== null) {
        out(
          `Meta: priority=${displayText(effectivePriority)}, labels=${labels.length > 0 ? labels.map(displayText).join(", ") : "(none)"}`,
        );
      }
      for (const blocker of blockers) {
        errOut(`Blocker: ${displayText(blocker)}`);
      }
    }
    return ready ? EXIT_OK : EXIT_VALIDATION;
  }

  if (!ready || preflight.channel === null || preflight.entry === null || payload === null) {
    const message = blockers.length > 0 ? blockers.join(" ") : "Task preflight failed.";
    throw new CliError(message, {
      exitCode: EXIT_VALIDATION,
      payload: { ok: false, error: "preflight_failed", message, blockers, warnings },
    });
  }

  const createdRes = await client.request<CreatedTaskResponse>("POST", "/api/tasks", {
    jsonBody: payload,
    ...(draftId === undefined ? {} : { idempotent: true }),
  });
  const { root, key } = parseCreatedTaskResponse(createdRes.body);
  const { metaApplied } = await applyCreatedTaskMeta(client, ctx, {
    community: communityView.id,
    root,
    key,
    shouldSetMeta: needsMeta,
    priority: effectivePriority,
    labels,
    actionLabel: `${PROGRAM} create`,
    ...(draftId === undefined ? {} : { draftId }),
  });

  if (g.json) {
    emitJson({
      ok: true,
      key,
      root,
      community: communityView.id,
      channel: preflight.channel.slug,
      entry: preflight.entry.id,
      template: preflight.template?.id ?? null,
      priority: effectivePriority,
      labels,
      warnings,
      ...(metaApplied === false ? { meta_applied: false } : {}),
    });
  } else if (key !== null) {
    out(
      `Created ${displayText(key)} (${displayText(root)}) in ${displayText(communityView.id)} ` +
        `#${displayText(preflight.channel.slug)} -> @${displayText(preflight.entry.name)}`,
    );
  } else {
    out(
      `Created task (${displayText(root)}) in ${displayText(communityView.id)} ` +
        `#${displayText(preflight.channel.slug)} -> @${displayText(preflight.entry.name)}`,
    );
  }
  return EXIT_OK;
}

/** `reply`: posts a message to a task thread with optional mentions, parent event, or `--answer` formatting. */
export async function cmdReply(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const text = await readRequiredText(ctx, "text", MAX_MESSAGE_CHARS);
  const parentOpt = ctx.opt("parent");
  const parent = parentOpt === undefined ? undefined : validateHex64("parent", parentOpt);
  const mentionSelectors = splitCsvList(ctx.optList("mention"));
  const asAnswer = ctx.flag("answer");
  const force = ctx.flag("force");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  if (parent !== undefined && !detail.events.some((ev) => ev.id.toLowerCase() === parent)) {
    throw new CliError(`Parent event ${parent} does not belong to task ${task.key}.`, { exitCode: EXIT_VALIDATION });
  }

  let finalText = text;
  let mentions: string[] = [];

  if (asAnswer) {
    const reason = task.state.reason;
    if (reason === null) {
      const message = `Task ${task.key} has no open reason to answer.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: { ok: false, error: "wrong_task_reason", message, expected_reason: "answer" },
      });
    }
    if (reason.type !== "answer" && !force) {
      const message = `Task ${task.key} is waiting on '${reason.type}', not 'answer'. Pass --force to override.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: {
          ok: false,
          error: "wrong_task_reason",
          message,
          expected_reason: "answer",
          actual_reason: reason.type,
        },
      });
    }
    const { agents, names } = await loadDirectory(client, task.community);
    const composed = composeActionPost("reply", task, reason, names, text);
    checkComposedMessage(composed.text, composed.unavailable);
    finalText = composed.text;
    const explicitMentions = mentionSelectors.length > 0 ? resolveMentions(mentionSelectors, agents) : [];
    mentions = mergeMentions(composed.mentions, explicitMentions);
  } else {
    assertEventContentBytes(finalText);
    if (mentionSelectors.length > 0) {
      const needsAgents = mentionSelectors.some((item) => !HEX64.test(item));
      const agents = needsAgents ? await loadAgents(client, task.community) : [];
      mentions = resolveMentions(mentionSelectors, agents);
    }
  }

  const payload: JsonObject = {
    text: finalText,
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(parent === undefined ? {} : { parent }),
  };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "reply", key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would post reply to ${displayText(task.key)} (${displayText(task.community)}).`);
      out(`Text: ${stripControls(finalText)}`);
      if (mentions.length > 0) {
        out(`Mentions: ${mentions.map(displayText).join(", ")}`);
      }
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      text: finalText,
      mentions,
    });
  } else {
    out(`Posted reply to ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `answer`: answers a task waiting on a person's answer (or an explicit `--to` agent). */
export async function cmdAnswer(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const text = await readRequiredText(ctx, "text", MAX_MESSAGE_CHARS);
  const toOpt = ctx.opt("to");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const { agents, names } = await loadDirectory(client, task.community);
  const targetReason = resolveTargetReason(
    task,
    "answer",
    toOpt,
    agents,
    `Task ${task.key} is not waiting for an answer; pass --to <AGENT> to override.`,
  );

  const composed = composeActionPost("reply", task, targetReason, names, text);
  checkComposedMessage(composed.text, composed.unavailable);
  const agentName = names.name(targetReason.by);
  const payload = { text: composed.text, mentions: composed.mentions };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "answer", key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would answer ${displayText(task.key)} -> @${displayText(agentName)}.`);
      out(`Text: ${stripControls(composed.text)}`);
      if (composed.mentions.length > 0) {
        out(`Mentions: ${composed.mentions.map(displayText).join(", ")}`);
      }
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      text: composed.text,
      mentions: composed.mentions,
    });
  } else {
    out(`Answered ${displayText(task.key)} -> @${displayText(agentName)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `approve`: approves an open approval card immediately without interactive confirmation. */
export async function cmdApprove(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const cardOpt = ctx.opt("card");
  if (cardOpt !== undefined) {
    validateHex64("card", cardOpt);
  }
  const force = ctx.flag("force");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const cardId = resolveCardId(ctx, task, force);
  const { alreadyApproved } = await checkApprovalEligibility(ctx, client, task, cardOpt, force, "approve");
  const approveReason = task.state.reason?.type === "approve" ? task.state.reason : undefined;
  const approvalsCount = task.state.approvals.length;
  const payload = { card: cardId };

  if (g.dryRun) {
    if (g.json) {
      emitJson({
        ok: true,
        dry_run: true,
        action: "approve",
        key: task.key,
        root: task.root,
        community: task.community,
        card: cardId,
        ...(approveReason?.level === undefined ? {} : { level: approveReason.level }),
        ...(approveReason?.need === undefined ? {} : { need: approveReason.need }),
        approvals_count: approvalsCount,
        payload,
      });
    } else {
      const details = [
        `card ${displayText(cardId)}`,
        ...(approveReason?.level === undefined ? [] : [`risk=${displayText(approveReason.level)}`]),
        ...(approveReason?.need === undefined
          ? [`approvals=${approvalsCount}`]
          : [`approvals=${approvalsCount}/${displayText(approveReason.need)}`]),
      ];
      out(`Dry run: would approve ${displayText(task.key)} (${details.join(", ")}).`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "approve"), {
    jsonBody: payload,
  });
  const afterCount = task.forMe && !alreadyApproved ? approvalsCount + 1 : approvalsCount;

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      card: cardId,
      ...(approveReason?.level === undefined ? {} : { level: approveReason.level }),
      ...(approveReason?.need === undefined ? {} : { need: approveReason.need }),
      approvals_before: approvalsCount,
      approvals_count: afterCount,
    });
  } else {
    const details = [
      `card ${displayText(cardId)}`,
      ...(approveReason?.level === undefined ? [] : [`risk=${displayText(approveReason.level)}`]),
      ...(approveReason?.need === undefined
        ? [`approvals=${afterCount}`]
        : [`approvals=${afterCount}/${displayText(approveReason.need)}`]),
      `event ${displayText(res.body.id)}`,
    ];
    out(`Approved ${displayText(task.key)} (${details.join(", ")})`);
  }
  return EXIT_OK;
}

/** `reject`: rejects an open approval card with a required reason immediately without interactive confirmation. */
export async function cmdReject(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const cardOpt = ctx.opt("card");
  if (cardOpt !== undefined) {
    validateHex64("card", cardOpt);
  }
  const force = ctx.flag("force");
  const reason = await readRequiredText(ctx, "reason", MAX_SHORT_REASON_CHARS);

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const cardId = resolveCardId(ctx, task, force);
  await checkApprovalEligibility(ctx, client, task, cardOpt, force, "reject");
  const payload = { card: cardId, reason };

  if (g.dryRun) {
    if (g.json) {
      emitJson({
        ok: true,
        dry_run: true,
        action: "reject",
        key: task.key,
        root: task.root,
        community: task.community,
        card: cardId,
        reason,
        payload,
      });
    } else {
      out(`Dry run: would reject ${displayText(task.key)} (card ${displayText(cardId)}): ${displayText(reason)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "reject"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({ ok: true, id: res.body.id, key: task.key, root: task.root, community: task.community, card: cardId, reason });
  } else {
    out(`Rejected ${displayText(task.key)} (card ${displayText(cardId)}, event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `publish`: tells the agent to publish (or requests a change with `--change`) at the publish stage. */
export async function cmdPublish(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const changeText = await readOptionalText(ctx, "change", MAX_MESSAGE_CHARS, { allowEmpty: false });
  const toOpt = ctx.opt("to");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const { agents, names } = await loadDirectory(client, task.community);
  const targetReason = resolveTargetReason(
    task,
    "publish",
    toOpt,
    agents,
    `Task ${task.key} is not waiting on publish; pass --to <AGENT> to override.`,
  );

  const action = changeText === undefined ? "publish" : "change";
  const composed =
    changeText === undefined
      ? composeActionPost("publish", task, targetReason, names)
      : composeActionPost("change", task, targetReason, names, changeText);
  checkComposedMessage(composed.text, composed.unavailable);
  const payload = { text: composed.text, mentions: composed.mentions };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action, key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would send ${action} to ${displayText(task.key)}: ${displayText(composed.text)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      action,
      text: composed.text,
      mentions: composed.mentions,
    });
  } else if (action === "change") {
    out(`Requested change on ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  } else {
    out(`Sent publish to ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `decide`: records a proposal decision (`accepted`, `rejected`, or `done`) with a required reason. */
export async function cmdDecide(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const rawDecision = (ctx.positionals[1] ?? "").trim();
  if (!(DECISION_CHOICES as readonly string[]).includes(rawDecision)) {
    throw new CliError(`Decision must be one of: ${DECISION_CHOICES.join(", ")} (got '${rawDecision}').`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const decision = rawDecision as DecisionKind;
  const reason = await readRequiredText(ctx, "reason", MAX_DECIDE_REASON_CHARS);
  const force = ctx.flag("force");

  const client = ctx.client();
  const { task } = await resolveTaskTarget(ctx, ref);
  if ((task.col === "done" || task.col === "canceled") && !force) {
    const message = `Task ${task.key} is already ${task.col}. Pass --force to override.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "task_already_closed", message, key: task.key, col: task.col },
    });
  }
  const emptyNames = createNameResolver([], [], task.community);
  const targetReason = task.reason ?? syntheticReason("decide", "person");
  const composed = composeActionPost(decision, task, targetReason, emptyNames, reason);
  checkComposedMessage(composed.text, composed.unavailable);
  const payload = { text: composed.text, mentions: [] as string[] };

  if (g.dryRun) {
    if (g.json) {
      emitJson({
        ok: true,
        dry_run: true,
        action: "decide",
        key: task.key,
        root: task.root,
        community: task.community,
        decision,
        reason,
        payload,
      });
    } else {
      out(`Dry run: would record decision '${decision}' on ${displayText(task.key)}: ${displayText(composed.text)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      decision,
      reason,
      text: composed.text,
    });
  } else {
    out(`Recorded decision '${decision}' on ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `nudge`: nudges a stalled task, preserving quota-bypass wording when an open nudge reason carries `blocked`/`until`. */
export async function cmdNudge(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const toOpt = ctx.opt("to");
  const force = ctx.flag("force");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  if ((task.col === "done" || task.col === "canceled") && !(force && toOpt !== undefined)) {
    const message = `Task ${task.key} is already ${task.col}. Pass --to <AGENT> --force to override.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "task_already_closed", message, key: task.key, col: task.col },
    });
  }
  const { agents, names } = await loadDirectory(client, task.community);

  let targetReason: TaskReason;
  if (task.state.reason?.type === "nudge") {
    targetReason = task.state.reason;
  } else if (toOpt !== undefined) {
    const agent = resolveAgent(toOpt, agents);
    targetReason = syntheticReason("nudge", agent.id);
  } else if (force) {
    const templateInfo: TemplateInfo | undefined = Object.hasOwn(TEMPLATES, task.template)
      ? TEMPLATES[task.template as TemplateId]
      : undefined;
    const stallNudge = templateInfo?.stall?.nudge;
    if (stallNudge === undefined) {
      const message = `Task ${task.key} has no open nudge reason and template '${task.template}' has no stall nudge agent; pass --to <AGENT>.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: { ok: false, error: "wrong_task_reason", message, expected_reason: "nudge" },
      });
    }
    targetReason = syntheticReason("nudge", stallNudge);
  } else {
    const message = `Task ${task.key} has no open nudge reason; pass --to <AGENT> or --force.`;
    const actualReason = task.state.reason?.type;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: {
        ok: false,
        error: "wrong_task_reason",
        message,
        expected_reason: "nudge",
        ...(actualReason === undefined ? {} : { actual_reason: actualReason }),
      },
    });
  }

  const composed = composeActionPost("nudge", task, targetReason, names);
  checkComposedMessage(composed.text, composed.unavailable);
  const payload = { text: composed.text, mentions: composed.mentions };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "nudge", key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would nudge ${displayText(task.key)}: ${displayText(composed.text)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      text: composed.text,
      mentions: composed.mentions,
    });
  } else {
    out(`Nudged ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `retry`: asks an agent to retry its last turn, guarding against active quota lock windows unless `--force` is passed. */
export async function cmdRetry(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const toOpt = ctx.opt("to");
  const force = ctx.flag("force");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const { agents, names } = await loadDirectory(client, task.community);

  const openReason = task.state.reason;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (openReason?.type === "retry" && openReason.until !== undefined && openReason.until > nowSeconds && !force) {
    const waitSeconds = Math.max(1, openReason.until - nowSeconds);
    const message = `Task ${task.key} is quota-locked until ${formatUtcTime(openReason.until)}. Pass --force to override.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      retryAfter: waitSeconds,
      payload: {
        ok: false,
        error: "quota_locked",
        message,
        key: task.key,
        until: openReason.until,
        retry_after: waitSeconds,
      },
    });
  }

  const targetReason = resolveTargetReason(
    task,
    "retry",
    toOpt,
    agents,
    `Task ${task.key} has no open retry reason; pass --to <AGENT>.`,
  );

  const composed = composeActionPost("retry", task, targetReason, names);
  checkComposedMessage(composed.text, composed.unavailable);
  const payload = { text: composed.text, mentions: composed.mentions };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "retry", key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would request retry on ${displayText(task.key)}: ${displayText(composed.text)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      text: composed.text,
      mentions: composed.mentions,
    });
  } else {
    out(`Requested retry on ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `unblock`: posts an unblock update mentioning the blocked agent. */
export async function cmdUnblock(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const text = await readRequiredText(ctx, "text", MAX_MESSAGE_CHARS);
  const toOpt = ctx.opt("to");

  const { client, detail } = await loadTaskDetail(ctx, ref);
  const task = detail.task;
  const { agents, names } = await loadDirectory(client, task.community);
  const targetReason = resolveTargetReason(
    task,
    "unblock",
    toOpt,
    agents,
    `Task ${task.key} has no open unblock reason; pass --to <AGENT>.`,
  );

  if (toOpt === undefined) {
    const targetAgent = findAgentByActor(targetReason.by, agents);
    if (targetAgent?.kind.toLowerCase() === "machine") {
      const isMonitoring = task.template === "remediation" || task.template === "incident";
      const guidance = isMonitoring
        ? `Use '${PROGRAM} resolve ${task.key}', '${PROGRAM} reply ${task.key} --text "<note>"', or pass --to <LLM_AGENT>.`
        : `Use '${PROGRAM} reply ${task.key} --text "<note>"' or pass --to <LLM_AGENT>.`;
      const message = `${targetAgent.name} is a machine agent and cannot be @mentioned. ${guidance}`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: {
          ok: false,
          error: "machine_not_mentionable",
          message,
          agent: targetAgent.id,
          key: task.key,
        },
      });
    }
  }

  const composed = composeActionPost("unblocked", task, targetReason, names, text);
  checkComposedMessage(composed.text, composed.unavailable);
  const payload = { text: composed.text, mentions: composed.mentions };

  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "unblock", key: task.key, root: task.root, community: task.community, payload });
    } else {
      out(`Dry run: would post unblock update on ${displayText(task.key)}: ${displayText(composed.text)}`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "messages"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      text: composed.text,
      mentions: composed.mentions,
    });
  } else {
    out(`Posted unblock update on ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

/** `resolve`: marks a task thread root (or explicit `--event`) as resolved with a `✅` reaction. */
export async function cmdResolve(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const eventOpt = ctx.opt("event");
  const explicitEvent = eventOpt === undefined ? undefined : validateHex64("event", eventOpt);
  const force = ctx.flag("force");

  let client: ApiClient;
  let task: { key: string; root: string; community: string; col: string };
  let eventId: string;

  if (explicitEvent !== undefined) {
    const loaded = await loadTaskDetail(ctx, ref);
    client = loaded.client;
    task = loaded.detail.task;
    if ((task.col === "done" || task.col === "canceled") && !force) {
      const message = `Task ${task.key} is already ${task.col}. Pass --force to override.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: { ok: false, error: "task_already_closed", message, key: task.key, col: task.col },
      });
    }
    const matched = loaded.detail.events.find((ev) => ev.id.toLowerCase() === explicitEvent);
    if (matched === undefined) {
      throw new CliError(`Event ${explicitEvent} does not belong to task ${task.key}.`, { exitCode: EXIT_VALIDATION });
    }
    if (matched.kind !== 9) {
      throw new CliError(`Event ${explicitEvent} is not a message event (kind ${matched.kind}).`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    eventId = matched.id;
  } else {
    client = ctx.client();
    const resolved = await resolveTaskTarget(ctx, ref);
    task = resolved.task;
    if ((task.col === "done" || task.col === "canceled") && !force) {
      const message = `Task ${task.key} is already ${task.col}. Pass --force to override.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: { ok: false, error: "task_already_closed", message, key: task.key, col: task.col },
      });
    }
    if (task.root.trim() === "") {
      const message = `Task ${task.key} has no root event to resolve.`;
      throw new CliError(message, {
        exitCode: EXIT_CONFLICT,
        payload: { ok: false, error: "no_resolve_target", message, key: task.key },
      });
    }
    eventId = task.root;
  }

  const payload = { event: eventId };

  if (g.dryRun) {
    if (g.json) {
      emitJson({
        ok: true,
        dry_run: true,
        action: "resolve",
        key: task.key,
        root: task.root,
        community: task.community,
        event: eventId,
        payload,
      });
    } else {
      out(`Dry run: would resolve ${displayText(task.key)} (event ${displayText(eventId)}).`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "resolve"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({ ok: true, id: res.body.id, key: task.key, root: task.root, community: task.community, event: eventId });
  } else {
    out(`Resolved ${displayText(task.key)} (event ${displayText(eventId)}, reaction ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

function cancelAuthorizationWarnings(
  ctx: CommandContext,
  client: ApiClient,
  task: { community: string; channel: string; requester: string | null; template: string },
  communities: readonly CommunityView[] | undefined,
): string[] {
  if (client.session?.source !== "config") {
    return [];
  }
  const cfg = ctx.config();
  const viewerPubkey = nonEmptyString(cfg["pubkey"])?.toLowerCase();
  const rawCommunities = cfg["communities"];
  let savedRole: string | undefined;
  if (Array.isArray(rawCommunities)) {
    for (const item of rawCommunities) {
      if (isObject(item) && nonEmptyString(item["id"]) === task.community) {
        savedRole = nonEmptyString(item["role"])?.toLowerCase();
        break;
      }
    }
  }
  const channel = communities
    ?.find((c) => c.id === task.community)
    ?.channels.find((ch) => ch.id === task.channel);
  const channelRole = nonEmptyString(channel?.myRole)?.toLowerCase();

  if (savedRole === undefined && channelRole === undefined) {
    return [];
  }
  const isOwner = savedRole === "owner";
  const isRequester =
    viewerPubkey !== undefined && task.requester !== null && task.requester.toLowerCase() === viewerPubkey;
  const isMonitoringAdmin =
    (task.template === "remediation" || task.template === "incident") &&
    (channelRole === "admin" || channelRole === "owner");

  if (isOwner || isRequester || isMonitoringAdmin) {
    return [];
  }
  return [
    "You are not the task requester or a community owner; the server may reject this cancellation.",
  ];
}

/** `cancel`: cancels an open task immediately without interactive confirmation. */
export async function cmdCancel(ctx: CommandContext): Promise<number> {
  const { global: g } = ctx;
  const ref = requireTaskRef(ctx);
  const reason = await readOptionalText(ctx, "reason", MAX_SHORT_REASON_CHARS);

  const client = ctx.client();
  const resolved = await resolveTaskTarget(ctx, ref, { includeCommunities: g.dryRun });
  const task = resolved.task;
  if (task.col === "done" || task.col === "canceled") {
    const message = `Task ${task.key} is already ${task.col}.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "task_already_closed", message, key: task.key, col: task.col },
    });
  }

  const payload: JsonObject = reason === undefined ? {} : { reason };

  if (g.dryRun) {
    const warnings = cancelAuthorizationWarnings(ctx, client, task, resolved.communities);
    if (g.json) {
      emitJson({
        ok: true,
        dry_run: true,
        action: "cancel",
        key: task.key,
        root: task.root,
        community: task.community,
        ...(reason === undefined ? {} : { reason }),
        payload,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    } else {
      for (const warning of warnings) {
        errOut(`Warning: ${displayText(warning)}`);
      }
      out(`Dry run: would cancel ${displayText(task.key)}${reason === undefined ? "" : ` (${displayText(reason)})`}.`);
    }
    return EXIT_OK;
  }

  const res = await client.request<EventIdResponse>("POST", taskEndpoint(task.community, task.root, "cancel"), {
    jsonBody: payload,
  });

  if (g.json) {
    emitJson({
      ok: true,
      id: res.body.id,
      key: task.key,
      root: task.root,
      community: task.community,
      ...(reason === undefined ? {} : { reason }),
    });
  } else {
    out(`Canceled ${displayText(task.key)} (event ${displayText(res.body.id)})`);
  }
  return EXIT_OK;
}

const TEXT_SOURCE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  text: { type: "string", placeholder: "TEXT", description: "Message text (at most 65,536 characters)" },
  "text-file": { type: "string", placeholder: "PATH", description: "Read message text from a UTF-8 file" },
  "text-stdin": { type: "boolean", description: "Read message text from stdin" },
};

const SHORT_REASON_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  reason: { type: "string", placeholder: "TEXT", description: "Reason text (at most 2,000 characters)" },
  "reason-file": { type: "string", placeholder: "PATH", description: "Read reason text from a UTF-8 file" },
  "reason-stdin": { type: "boolean", description: "Read reason text from stdin" },
};

const DECIDE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  reason: { type: "string", placeholder: "TEXT", description: "Decision reason (at most 65,000 characters)" },
  "reason-file": { type: "string", placeholder: "PATH", description: "Read decision reason from a UTF-8 file" },
  "reason-stdin": { type: "boolean", description: "Read decision reason from stdin" },
  force: { type: "boolean", description: "Allow recording a decision on a task that is already done or canceled" },
};

const CREATE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  title: { type: "string", placeholder: "TEXT", description: "Task title (at most 200 characters)" },
  body: { type: "string", placeholder: "TEXT", description: "Task detail body (at most 60,000 characters)" },
  "body-file": {
    type: "string",
    placeholder: "PATH",
    description: "Read task body (or title + body when --title is omitted) from a UTF-8 file",
  },
  "body-stdin": {
    type: "boolean",
    description: "Read task body (or title + body when --title is omitted) from stdin",
  },
  kind: { type: "string", placeholder: "K", choices: CLI_TASK_KIND_CHOICES, description: "Task workflow kind" },
  channel: { type: "string", placeholder: "C", description: "Target channel slug or ID" },
  entry: { type: "string", placeholder: "A", description: "Entry agent ID or display name" },
  priority: { type: "string", placeholder: "P", choices: PRIORITIES, description: "Initial task priority" },
  labels: { type: "string", placeholder: "L", multiple: true, description: "Comma-separated labels (at most 10 total)" },
  label: { type: "string", placeholder: "L", multiple: true, description: "Single label (repeatable)" },
  "draft-id": { type: "string", placeholder: "ID", description: "Existing 16-character draft ID to promote and delete" },
  force: { type: "boolean", description: "Bypass soft blockers such as an offline entry agent" },
};

const REPLY_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  ...TEXT_SOURCE_OPTIONS,
  mention: {
    type: "string",
    placeholder: "AGENT",
    multiple: true,
    description: "Agent selector or 64-hex pubkey to mention (repeatable or CSV, max 50)",
  },
  parent: { type: "string", placeholder: "EVENT_ID", description: "Optional 64-hex parent event ID" },
  answer: { type: "boolean", description: "Format as an @Agent answer using the task's open answer reason" },
  force: { type: "boolean", description: "Allow --answer when the task's open reason is not 'answer'" },
};

const ANSWER_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  ...TEXT_SOURCE_OPTIONS,
  to: { type: "string", placeholder: "AGENT", description: "Target agent selector when no open answer reason exists" },
};

const APPROVE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  card: { type: "string", placeholder: "EVENT_ID", description: "Explicit 64-hex approval card event ID" },
  force: { type: "boolean", description: "Bypass local approver eligibility guard" },
};

const REJECT_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  ...SHORT_REASON_OPTIONS,
  card: { type: "string", placeholder: "EVENT_ID", description: "Explicit 64-hex approval card event ID" },
  force: { type: "boolean", description: "Bypass local approver eligibility guard" },
};

const PUBLISH_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  change: { type: "string", placeholder: "TEXT", description: "Request a change instead of publishing" },
  "change-file": { type: "string", placeholder: "PATH", description: "Read change request text from a UTF-8 file" },
  "change-stdin": { type: "boolean", description: "Read change request text from stdin" },
  to: { type: "string", placeholder: "AGENT", description: "Target agent selector when no open publish reason exists" },
};

const NUDGE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  to: { type: "string", placeholder: "AGENT", description: "Target agent selector to nudge" },
  force: { type: "boolean", description: "Fall back to the template's stall nudge agent" },
};

const RETRY_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  to: { type: "string", placeholder: "AGENT", description: "Target agent selector to ask for a retry" },
  force: { type: "boolean", description: "Override an active quota lock window" },
};

const UNBLOCK_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  ...TEXT_SOURCE_OPTIONS,
  to: { type: "string", placeholder: "AGENT", description: "Target agent selector when no open unblock reason exists" },
};

const RESOLVE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  event: { type: "string", placeholder: "EVENT_ID", description: "Explicit 64-hex message event ID to resolve (default: thread root)" },
  force: { type: "boolean", description: "Allow resolving a task that is already done or canceled" },
};

export const actionCommands: readonly CommandSpec[] = [
  {
    name: "create",
    summary: "Preflight and create a new task with optional priority, labels, and draft promotion",
    usage:
      "create [--title TEXT] [--body TEXT | --body-file PATH | --body-stdin] [--kind K] [--channel C] [--entry A] [--priority P] [--labels L] [--label L] [--draft-id ID] [--force]",
    options: CREATE_OPTIONS,
    positionals: { min: 0, max: 0 },
    handler: cmdCreate,
  },
  {
    name: "reply",
    summary: "Post a message to a task thread",
    usage: "reply <TASK_REF> (--text TEXT | --text-file PATH | --text-stdin) [--mention AGENT]... [--parent EVENT_ID] [--answer] [--force]",
    options: REPLY_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdReply,
  },
  {
    name: "answer",
    summary: "Answer an agent question on a task",
    usage: "answer <TASK_REF> (--text TEXT | --text-file PATH | --text-stdin) [--to AGENT]",
    options: ANSWER_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdAnswer,
  },
  {
    name: "approve",
    summary: "Approve an open task approval card",
    usage: "approve <TASK_REF> [--card EVENT_ID] [--force]",
    options: APPROVE_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdApprove,
  },
  {
    name: "reject",
    summary: "Reject an open task approval card with a reason",
    usage: "reject <TASK_REF> (--reason TEXT | --reason-file PATH | --reason-stdin) [--card EVENT_ID] [--force]",
    options: REJECT_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdReject,
  },
  {
    name: "publish",
    summary: "Send publish or request a change at the publish stage",
    usage: "publish <TASK_REF> [--change TEXT | --change-file PATH | --change-stdin] [--to AGENT]",
    options: PUBLISH_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdPublish,
  },
  {
    name: "decide",
    summary: "Record an accepted, rejected, or done proposal decision",
    usage: "decide <TASK_REF> <accepted|rejected|done> (--reason TEXT | --reason-file PATH | --reason-stdin) [--force]",
    options: DECIDE_OPTIONS,
    positionals: { min: 2, max: 2 },
    handler: cmdDecide,
  },
  {
    name: "nudge",
    summary: "Nudge a stalled task thread to continue",
    usage: "nudge <TASK_REF> [--to AGENT] [--force]",
    options: NUDGE_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdNudge,
  },
  {
    name: "retry",
    summary: "Ask an agent to retry its last turn",
    usage: "retry <TASK_REF> [--to AGENT] [--force]",
    options: RETRY_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdRetry,
  },
  {
    name: "unblock",
    summary: "Post an unblock update to a blocked task",
    usage: "unblock <TASK_REF> (--text TEXT | --text-file PATH | --text-stdin) [--to AGENT]",
    options: UNBLOCK_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdUnblock,
  },
  {
    name: "resolve",
    summary: "Mark a task or answer event as resolved",
    usage: "resolve <TASK_REF> [--event EVENT_ID] [--force]",
    options: RESOLVE_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdResolve,
  },
  {
    name: "cancel",
    summary: "Cancel an open task with an optional reason",
    usage: "cancel <TASK_REF> [--reason TEXT | --reason-file PATH | --reason-stdin]",
    options: SHORT_REASON_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdCancel,
  },
];
