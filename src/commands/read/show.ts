import type { CommandContext } from "../../context.js";
import { cardTagsOf, nextCommandForTask } from "../../domain.js";
import { EXIT_OK } from "../../errors.js";
import { displayText, emitJson, formatTimestamp, out } from "../../output.js";
import type { NostrEvent, TaskItemView, TaskLiveness, TaskSummary } from "../../types.js";
import { nonEmptyString, oneLine, parsePositiveInt, stripControls, truncate } from "../../util.js";
import { parseScopedTaskRef, resolveTaskDetail } from "../resolve-task.js";
import { fetchDirectories, warnUnhealthyCommunities, type CommunityDirectory } from "./filters.js";

const MONITOR_COMMENT_RE = /\n?[ \t]*<!--\s*monitor\b[^>]*-->/g;
const SETTLED_ITEM_STATUS_RE = /^(?:done|merged|applied|resolved|settled|closed)$/i;
const EVENT_BODY_PREVIEW_MAX = 500;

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

function reactionTargetEventId(ev: Pick<NostrEvent, "tags">): string | undefined {
  for (let i = ev.tags.length - 1; i >= 0; i -= 1) {
    const tag = ev.tags[i];
    if (tag?.[0] === "e" && typeof tag[1] === "string" && tag[1].trim() !== "") {
      return tag[1].trim();
    }
  }
  return undefined;
}

/** `show <TASK_REF> [--tail N] [--full] [--raw]` */
export async function cmdShow(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const rawTail = ctx.opt("tail");
  const tail = rawTail !== undefined ? parsePositiveInt("tail", rawTail) : undefined;
  const full = ctx.flag("full");
  const rawMode = ctx.flag("raw");

  const { community: scopedCommunity } = parseScopedTaskRef(ref);
  const knownCommunity = scopedCommunity ?? ctx.community();

  let resolved: Awaited<ReturnType<typeof resolveTaskDetail>>;
  let prefetchedDir: CommunityDirectory | undefined;

  if (knownCommunity !== undefined && !ctx.global.waitLive) {
    // Wave 1 parallelization: fetch task detail (+ communities) concurrently with agents + people directory
    const [detailResult, dirs] = await Promise.all([
      resolveTaskDetail(ctx, ref, { includeCommunities: true }),
      fetchDirectories(ctx, [knownCommunity]).catch(() => new Map<string, CommunityDirectory>()),
    ]);
    resolved = detailResult;
    prefetchedDir = dirs.get(resolved.detail.task.community);
  } else {
    resolved = await resolveTaskDetail(ctx, ref, { includeCommunities: true });
  }

  const { detail, communities, syncStatus } = resolved;
  if (syncStatus !== undefined) {
    warnUnhealthyCommunities(ctx, [syncStatus]);
  }

  const { task, events } = detail;
  const directory = prefetchedDir ?? (await fetchDirectories(ctx, [task.community])).get(task.community);
  if (directory === undefined) {
    throw new Error(`Directory unavailable for community ${task.community}`);
  }

  const communityView = communities?.find((c) => c.id === task.community);
  const channel = communityView?.channels.find((ch) => ch.id === task.channel) ?? null;
  const { resolver, agentPubkeys, personPubkeys, agents } = directory;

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

  const sortedEvents = [...events].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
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
  const nextCommand = nextCommandForTask(taskWithOpenReason, nowSeconds, multiCommunity, agents);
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
      total_events: totalEvents,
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
      const reactionGlyph = ev.content.trim() === "" ? "+" : displayText(ev.content);
      const targetId = reactionTargetEventId(ev);
      const targetSuffix = targetId !== undefined ? ` (on ${displayText(targetId.slice(0, 8))})` : "";
      out(`[${formatTimestamp(ev.created_at)}] ${author} (${role}): reacted ${reactionGlyph}${targetSuffix}`);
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
