import { resolve } from "node:path";
import type { ApiClient } from "../client.js";
import type { CommandContext, CommandSpec, InputStream, OptionSpec } from "../context.js";
import {
  HACKATHON_DRAFTER_HINT,
  PRIORITIES,
  TASK_KINDS,
  generateDraftId,
  hackathonDrafters,
  preflightNewTask,
  splitDraftBody,
} from "../domain.js";
import { CliError, EXIT_CONFLICT, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { readUtf8File } from "../fsutil.js";
import { displayText, emitJson, errOut, formatTable, formatTimestamp, out } from "../output.js";
import type {
  AgentsResponse,
  Draft,
  DraftsResponse,
  Priority,
  TaskKindId,
  TaskListResponse,
} from "../types.js";
import { nonEmptyString, splitCsvList, stripControls, type JsonObject } from "../util.js";
import { PROGRAM } from "../version.js";
import {
  applyCreatedTaskMeta,
  assertEventContentBytes,
  assertSingleLineTitle,
  parseCreatedTaskResponse,
  type CreatedTaskResponse,
} from "./create-helpers.js";
import { fetchCommunities, waitForLiveCommunities } from "./resolve-task.js";

export const MAX_DRAFT_BYTES = 65_536;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 60_000;
export const DRAFT_ID_RE = /^[\w-]{16}$/;
export const MAX_LABELS = 10;
export const MAX_LABEL_LEN = 40;

const OFFLINE_BLOCKER_SUFFIX = " is down. Send it once the agent is back.";

interface BodyInput {
  provided: boolean;
  text: string;
}

interface CreatedDraftResponse {
  id: string;
}

function titleCaseId(id: string): string {
  return id.replaceAll("-", " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

async function readStdinText(stream: InputStream, maxBytes: number = MAX_DRAFT_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CliError(`Stdin input exceeds the ${maxBytes}-byte limit.`, { exitCode: EXIT_VALIDATION });
    }
    chunks.push(buf);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r\n?/g, "\n");
  } catch {
    throw new CliError("Stdin input is not valid UTF-8.", { exitCode: EXIT_VALIDATION });
  }
}

async function readBodyInput(ctx: CommandContext): Promise<BodyInput> {
  const rawBody = ctx.opt("body");
  const bodyFile = ctx.opt("body-file");
  const bodyStdin = ctx.flag("body-stdin");
  const count = (rawBody !== undefined ? 1 : 0) + (bodyFile !== undefined ? 1 : 0) + (bodyStdin ? 1 : 0);
  if (count > 1) {
    throw new CliError("Pass only one of --body, --body-file, or --body-stdin.", { exitCode: EXIT_VALIDATION });
  }
  if (rawBody !== undefined) {
    return { provided: true, text: rawBody.replace(/\r\n?/g, "\n") };
  }
  if (bodyFile !== undefined) {
    const trimmedPath = bodyFile.trim();
    if (trimmedPath === "") {
      throw new CliError("--body-file requires a file path.", { exitCode: EXIT_VALIDATION });
    }
    return { provided: true, text: readUtf8File(resolve(ctx.io.cwd, trimmedPath), MAX_DRAFT_BYTES) };
  }
  if (bodyStdin) {
    return { provided: true, text: await readStdinText(ctx.io.stdin, MAX_DRAFT_BYTES) };
  }
  return { provided: false, text: "" };
}

async function fetchDrafts(client: ApiClient): Promise<Draft[]> {
  const res = await client.request<DraftsResponse>("GET", "/api/drafts");
  if (!Array.isArray(res.body.drafts)) {
    throw new CliError('Unexpected /api/drafts response: "drafts" is missing.', { exitCode: EXIT_RUNTIME });
  }
  return res.body.drafts;
}

function resolveDraftId(ref: string, drafts: readonly Draft[]): Draft {
  const trimmed = ref.trim();
  if (trimmed === "") {
    throw new CliError("Draft ID cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const exact = drafts.find((draft) => draft.id === trimmed);
  if (exact !== undefined) {
    return exact;
  }
  if (trimmed.length >= 6) {
    const matches = drafts.filter((draft) => draft.id.startsWith(trimmed));
    if (matches.length === 1) {
      const only = matches[0];
      if (only !== undefined) {
        return only;
      }
    }
    if (matches.length > 1) {
      const ids = matches.map((draft) => draft.id).join(", ");
      throw new CliError(`Ambiguous draft ID prefix '${trimmed}'; matches: ${ids}.`, {
        exitCode: EXIT_VALIDATION,
        payload: { ok: false, error: "ambiguous_draft_id", message: `Ambiguous draft ID prefix '${trimmed}'.` },
      });
    }
  }
  throw new CliError(`Draft not found: ${trimmed}`, {
    exitCode: EXIT_RUNTIME,
    payload: { ok: false, error: "not_found", status: 404, message: `Draft not found: ${trimmed}` },
  });
}

async function resolveTargetCommunity(ctx: CommandContext): Promise<string> {
  const configured = ctx.community();
  if (configured !== undefined) {
    if (ctx.global.waitLive) {
      await waitForLiveCommunities(ctx, [configured]);
    }
    return configured;
  }
  const communities = await fetchCommunities(ctx);
  if (communities.length === 1) {
    const only = communities[0];
    if (only !== undefined) {
      return only.id;
    }
  }
  if (communities.length === 0) {
    throw new CliError("No communities are configured on the server. Specify --community ID.", {
      exitCode: EXIT_VALIDATION,
    });
  }
  const available = communities.map((community) => community.id).join(", ");
  throw new CliError(`Multiple communities available (${available}). Specify --community ID or set SOLTASK_COMMUNITY.`, {
    exitCode: EXIT_VALIDATION,
  });
}

function validateDraftSize(text: string): void {
  if (text === "") {
    throw new CliError("Draft content cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  if (Buffer.byteLength(text, "utf8") > MAX_DRAFT_BYTES) {
    throw new CliError(`Draft content exceeds the ${MAX_DRAFT_BYTES}-byte limit.`, { exitCode: EXIT_VALIDATION });
  }
}

function validateLabels(labels: readonly string[]): void {
  if (labels.length > MAX_LABELS) {
    throw new CliError(`At most ${MAX_LABELS} labels are allowed (got ${labels.length}).`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_LABEL_LEN) {
      throw new CliError(`Each label must be 1..${MAX_LABEL_LEN} characters (got '${label}').`, {
        exitCode: EXIT_VALIDATION,
      });
    }
  }
}

function validateTaskTextLimits(title: string, body: string): void {
  if (title.length > MAX_TITLE_CHARS) {
    throw new CliError(`Draft title exceeds the ${MAX_TITLE_CHARS}-character limit (got ${title.length}).`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  if (body.length > MAX_BODY_CHARS) {
    throw new CliError(`Draft body exceeds the ${MAX_BODY_CHARS}-character limit (got ${body.length}).`, {
      exitCode: EXIT_VALIDATION,
    });
  }
}

function isOfflineBlocker(blocker: string): boolean {
  return blocker.endsWith(OFFLINE_BLOCKER_SUFFIX);
}

/** `draft list`: lists backlog drafts with optional community and text filters. */
export async function cmdDraftList(ctx: CommandContext): Promise<number> {
  const drafts = await fetchDrafts(ctx.client());
  const showAll = ctx.flag("all");
  const targetCommunity = showAll ? undefined : ctx.community();
  const query = nonEmptyString(ctx.opt("q"))?.toLowerCase();

  const filtered = drafts.filter((draft) => {
    if (targetCommunity !== undefined && draft.community !== targetCommunity) {
      return false;
    }
    if (query !== undefined) {
      const haystacks = [draft.id, draft.community, draft.body];
      if (!haystacks.some((value) => value.toLowerCase().includes(query))) {
        return false;
      }
    }
    return true;
  });

  const enriched = filtered.map((draft) => {
    const { title } = splitDraftBody(draft.body);
    return { ...draft, title };
  });

  if (ctx.global.json) {
    emitJson({ drafts: enriched, total: enriched.length });
    return EXIT_OK;
  }

  if (enriched.length === 0) {
    out("No drafts found.");
    return EXIT_OK;
  }

  out(
    formatTable(
      ["ID", "COMMUNITY", "STATUS", "TITLE", "UPDATED"],
      enriched.map((draft) => [
        draft.id,
        draft.community,
        draft.delivery !== undefined ? "pending delivery" : "draft",
        draft.title,
        formatTimestamp(draft.updatedAt),
      ]),
    ),
  );
  return EXIT_OK;
}

/** `draft show <DRAFT_ID>`: displays metadata and sanitized body for a single draft. */
export async function cmdDraftShow(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const drafts = await fetchDrafts(ctx.client());
  const draft = resolveDraftId(ref, drafts);
  const { title, body } = splitDraftBody(draft.body);

  if (ctx.global.json) {
    emitJson({ draft, title, body });
    return EXIT_OK;
  }

  out(`ID: ${displayText(draft.id)}`);
  out(`Community: ${displayText(draft.community)}`);
  out(`Status: ${draft.delivery !== undefined ? "pending delivery" : "draft"}`);
  if (draft.delivery !== undefined) {
    out(`Delivery: channel=${displayText(draft.delivery.channel)}, entry=${displayText(draft.delivery.entry)}`);
  }
  out(`Created: ${formatTimestamp(draft.createdAt)}`);
  out(`Updated: ${formatTimestamp(draft.updatedAt)}`);
  out(`Title: ${displayText(title)}`);
  if (body !== "") {
    out("");
    out(stripControls(body));
  }
  return EXIT_OK;
}

/** `draft create`: creates a new backlog draft in the target community. */
export async function cmdDraftCreate(ctx: CommandContext): Promise<number> {
  const rawTitle = ctx.opt("title");
  assertSingleLineTitle(rawTitle);
  const explicitId = ctx.opt("id");
  if (explicitId !== undefined && !DRAFT_ID_RE.test(explicitId)) {
    throw new CliError("--id must be a 16-character base64url draft ID.", { exitCode: EXIT_VALIDATION });
  }

  const bodyInput = await readBodyInput(ctx);
  const cleanTitle = rawTitle?.trim() ?? "";
  if (rawTitle !== undefined && cleanTitle === "") {
    throw new CliError("--title cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const cleanBody = bodyInput.provided ? bodyInput.text.trim() : "";

  let draftBody: string;
  if (cleanTitle !== "" && cleanBody !== "") {
    draftBody = `${cleanTitle}\n\n${cleanBody}`;
  } else if (cleanTitle !== "") {
    draftBody = cleanTitle;
  } else {
    draftBody = cleanBody;
  }
  validateDraftSize(draftBody);

  const { title, body } = splitDraftBody(draftBody);
  const community = await resolveTargetCommunity(ctx);

  if (ctx.global.dryRun) {
    const previewId = explicitId ?? generateDraftId();
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "draft.create",
      community,
      id: previewId,
      title,
      body,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would create draft ${displayText(previewId)} in ${displayText(community)}: ${displayText(title)}`);
    }
    return EXIT_OK;
  }

  const payload: JsonObject = {
    community,
    body: draftBody,
    ...(explicitId === undefined ? {} : { id: explicitId }),
  };
  const res = await ctx.client().request<CreatedDraftResponse>("POST", "/api/drafts", { jsonBody: payload });
  const createdId = nonEmptyString(res.body.id) ?? explicitId;
  if (createdId === undefined) {
    throw new CliError('Unexpected POST /api/drafts response: "id" is missing.', { exitCode: EXIT_RUNTIME });
  }

  if (ctx.global.json) {
    emitJson({ ok: true, id: createdId, community, title });
  } else {
    out(`Created draft ${displayText(createdId)} in ${displayText(community)}: ${displayText(title)}`);
  }
  return EXIT_OK;
}

/** `draft update <DRAFT_ID>`: updates an existing backlog draft's title and/or body. */
export async function cmdDraftUpdate(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const rawTitle = ctx.opt("title");
  assertSingleLineTitle(rawTitle);
  const replace = ctx.flag("replace");
  const bodyInput = await readBodyInput(ctx);

  if (rawTitle === undefined && !bodyInput.provided) {
    throw new CliError("Provide at least one of --title, --body, --body-file, or --body-stdin.", {
      exitCode: EXIT_VALIDATION,
    });
  }
  if (replace && rawTitle !== undefined) {
    throw new CliError("Cannot combine --replace with --title.", { exitCode: EXIT_VALIDATION });
  }
  if (replace && !bodyInput.provided) {
    throw new CliError("--replace requires one of --body, --body-file, or --body-stdin.", {
      exitCode: EXIT_VALIDATION,
    });
  }
  if (rawTitle?.trim() === "") {
    throw new CliError("--title cannot be empty.", { exitCode: EXIT_VALIDATION });
  }

  const client = ctx.client();
  const drafts = await fetchDrafts(client);
  const existing = resolveDraftId(ref, drafts);

  if (existing.delivery !== undefined) {
    const message = `Draft '${existing.id}' is waiting for delivery confirmation and cannot be edited. Use '${PROGRAM} draft retry ${existing.id}'.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "draft_pending_delivery", message },
    });
  }

  let updatedBody: string;
  if (replace) {
    updatedBody = bodyInput.text.trim();
  } else {
    const parts = splitDraftBody(existing.body);
    const nextTitle = rawTitle !== undefined ? rawTitle.trim() : parts.title.trim();
    const nextBody = bodyInput.provided ? bodyInput.text.trim() : parts.body;
    if (nextTitle === "") {
      throw new CliError("Draft title cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    updatedBody = nextBody !== "" ? `${nextTitle}\n\n${nextBody}` : nextTitle;
  }
  validateDraftSize(updatedBody);

  const { title: newTitle, body: newBody } = splitDraftBody(updatedBody);

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "draft.update",
      id: existing.id,
      community: existing.community,
      title: newTitle,
      body: newBody,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would update draft ${displayText(existing.id)} in ${displayText(existing.community)}: ${displayText(newTitle)}`);
    }
    return EXIT_OK;
  }

  await client.request<undefined>("PUT", `/api/drafts/${encodeURIComponent(existing.id)}`, {
    jsonBody: { body: updatedBody },
  });

  if (ctx.global.json) {
    emitJson({ ok: true, id: existing.id, community: existing.community, title: newTitle });
  } else {
    out(`Updated draft ${displayText(existing.id)}: ${displayText(newTitle)}`);
  }
  return EXIT_OK;
}

/** `draft delete <DRAFT_ID>`: deletes a backlog draft directly without prompting. */
export async function cmdDraftDelete(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const client = ctx.client();
  const drafts = await fetchDrafts(client);
  const existing = resolveDraftId(ref, drafts);

  if (existing.delivery !== undefined) {
    const message = `Draft '${existing.id}' is waiting for delivery confirmation and cannot be deleted. Use '${PROGRAM} draft retry ${existing.id}'.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "draft_pending_delivery", message },
    });
  }

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "draft.delete",
      id: existing.id,
      community: existing.community,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would delete draft ${displayText(existing.id)} in ${displayText(existing.community)}.`);
    }
    return EXIT_OK;
  }

  await client.request<undefined>("DELETE", `/api/drafts/${encodeURIComponent(existing.id)}`);

  if (ctx.global.json) {
    emitJson({ ok: true, deleted: true, id: existing.id, community: existing.community });
  } else {
    out(`Deleted draft ${displayText(existing.id)}.`);
  }
  return EXIT_OK;
}

/** `draft send <DRAFT_ID>`: preflights and sends a draft as a new task, applying optional priority and labels. */
export async function cmdDraftSend(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const kind = ctx.opt("kind") as TaskKindId | undefined;
  const channelSelector = ctx.opt("channel");
  const entrySelector = ctx.opt("entry");
  const priority = ctx.opt("priority") as Priority | undefined;
  const labels = splitCsvList([...ctx.optList("labels"), ...ctx.optList("label")]);
  const force = ctx.flag("force");

  validateLabels(labels);

  const client = ctx.client();
  const drafts = await fetchDrafts(client);
  const draft = resolveDraftId(ref, drafts);
  if (
    draft.delivery !== undefined &&
    (kind !== undefined || channelSelector !== undefined || entrySelector !== undefined)
  ) {
    const message = `Draft '${draft.id}' is waiting for delivery confirmation and cannot override --kind, --channel, or --entry. Use '${PROGRAM} draft retry ${draft.id}' instead.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "draft_pending_delivery", message },
    });
  }
  const { title, body } = splitDraftBody(draft.body);
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  validateTaskTextLimits(cleanTitle, cleanBody);

  const communities = await fetchCommunities(ctx, [draft.community]);
  const communityView = communities.find((community) => community.id === draft.community);
  const channels = communityView?.channels ?? [];

  const [agentsRes, tasksRes] = await Promise.all([
    client.request<AgentsResponse>("GET", "/api/agents", { query: { community: draft.community } }),
    client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: draft.community } }),
  ]);

  const preflight = preflightNewTask({
    community: draft.community,
    title: cleanTitle,
    body: cleanBody,
    ...(kind === undefined ? {} : { kind }),
    ...(channelSelector === undefined ? {} : { channel: channelSelector }),
    ...(entrySelector === undefined ? {} : { entry: entrySelector }),
    channels,
    agents: agentsRes.body.agents,
    tasks: tasksRes.body.tasks,
    ...(draft.delivery === undefined ? {} : { delivery: draft.delivery }),
  });

  const warnings = [...preflight.warnings];
  let effectiveBlockers: string[];
  if (force) {
    let bypassedOffline = false;
    effectiveBlockers = [];
    for (const blocker of preflight.blockers) {
      if (isOfflineBlocker(blocker)) {
        bypassedOffline = true;
        warnings.push(`${blocker} (bypassed with --force)`);
      } else {
        effectiveBlockers.push(blocker);
      }
    }
    // Preflight skips the hackathon drafter check when the entry agent is offline; re-run that structural check under --force.
    if (
      bypassedOffline &&
      draft.delivery === undefined &&
      kind !== "implementation" &&
      preflight.template?.id === "hackathons" &&
      preflight.channel !== null
    ) {
      const message = cleanBody !== "" ? `${cleanTitle}\n\n${cleanBody}` : cleanTitle;
      const [drafter, second] = hackathonDrafters(message);
      if (drafter === undefined || second !== undefined) {
        effectiveBlockers.push(HACKATHON_DRAFTER_HINT);
      } else {
        const drafterAgent = agentsRes.body.agents.find((agent) => agent.id === drafter && agent.pubkey !== null);
        if (!Object.hasOwn(preflight.channel.people, drafter) || drafterAgent === undefined) {
          effectiveBlockers.push("The named drafter is unavailable in #hackathons.");
        }
      }
    }
  } else {
    effectiveBlockers = [...preflight.blockers];
  }

  if (preflight.entry !== null) {
    assertEventContentBytes(preflight.previewText, "Composed task message");
  }

  if (!ctx.global.json) {
    for (const warning of warnings) {
      errOut(`Warning: ${displayText(warning)}`);
    }
  }

  const effectivePriority: Priority = priority ?? "normal";
  const shouldSetMeta = effectivePriority !== "normal" || labels.length > 0;
  const taskPayload: JsonObject = {
    community: draft.community,
    channel: preflight.channel?.id ?? null,
    entry: preflight.entry?.id ?? null,
    title: cleanTitle,
    body: cleanBody,
    draftId: draft.id,
    ...(kind !== undefined && draft.delivery === undefined ? { kind } : {}),
  };
  const metaPayload: JsonObject | null = shouldSetMeta
    ? { priority: effectivePriority, labels }
    : null;

  if (ctx.global.dryRun) {
    const dryDoc: JsonObject = {
      ok: effectiveBlockers.length === 0,
      dry_run: true,
      draft_id: draft.id,
      community: draft.community,
      channel: preflight.channel === null ? null : { id: preflight.channel.id, slug: preflight.channel.slug },
      entry: preflight.entry === null ? null : { id: preflight.entry.id, name: preflight.entry.name },
      template: preflight.template?.id ?? null,
      preview_text: preflight.previewText,
      blockers: effectiveBlockers,
      warnings,
      payload: taskPayload,
      meta: metaPayload,
    };
    if (ctx.global.json) {
      emitJson(dryDoc);
    } else {
      out(`Dry run: draft ${displayText(draft.id)} in ${displayText(draft.community)}`);
      if (preflight.channel !== null) {
        out(`Channel: #${displayText(preflight.channel.slug)} (${displayText(preflight.channel.id)})`);
      }
      if (preflight.entry !== null) {
        out(`Entry: @${displayText(preflight.entry.name)} (${displayText(preflight.entry.id)})`);
      }
      if (preflight.template !== null) {
        out(`Template: ${displayText(preflight.template.id)}`);
      }
      out(`Preview: ${stripControls(preflight.previewText)}`);
      if (metaPayload !== null) {
        const labelText = labels.length > 0 ? labels.map(displayText).join(", ") : "(none)";
        out(`Meta: priority=${displayText(effectivePriority)}, labels=${labelText}`);
      }
      if (effectiveBlockers.length > 0) {
        out("Blockers:");
        for (const blocker of effectiveBlockers) {
          out(`  - ${displayText(blocker)}`);
        }
      }
    }
    return effectiveBlockers.length === 0 ? EXIT_OK : EXIT_VALIDATION;
  }

  if (effectiveBlockers.length > 0 || preflight.channel === null || preflight.entry === null) {
    const reasons = effectiveBlockers.length > 0 ? effectiveBlockers : ["Unable to resolve channel or entry agent."];
    const message = `Cannot send draft '${draft.id}': ${reasons.join(" ")}`;
    throw new CliError(message, {
      exitCode: EXIT_VALIDATION,
      payload: {
        ok: false,
        error: "preflight_blocked",
        message,
        blockers: reasons,
        warnings,
      },
    });
  }

  const createdRes = await client.request<CreatedTaskResponse>("POST", "/api/tasks", {
    jsonBody: taskPayload,
    idempotent: true,
  });
  const { root, key } = parseCreatedTaskResponse(createdRes.body);
  const { metaApplied } = await applyCreatedTaskMeta(client, ctx, {
    community: draft.community,
    root,
    key,
    shouldSetMeta,
    priority: effectivePriority,
    labels,
    actionLabel: `${PROGRAM} draft send ${draft.id}`,
    draftId: draft.id,
  });

  if (ctx.global.json) {
    emitJson({
      ok: true,
      draft_id: draft.id,
      key,
      root,
      community: draft.community,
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
      `Sent draft ${displayText(draft.id)} as ${displayText(key)} (${displayText(root)}) ` +
        `in ${displayText(draft.community)} #${displayText(preflight.channel.slug)} -> @${displayText(preflight.entry.name)}`,
    );
  } else {
    out(
      `Sent draft ${displayText(draft.id)} (${displayText(root)}) ` +
        `in ${displayText(draft.community)} #${displayText(preflight.channel.slug)} -> @${displayText(preflight.entry.name)}`,
    );
  }
  return EXIT_OK;
}

/** `draft retry <DRAFT_ID>`: retries sending a draft that is waiting for delivery confirmation. */
export async function cmdDraftRetry(ctx: CommandContext): Promise<number> {
  const ref = ctx.positionals[0] ?? "";
  const priority = ctx.opt("priority") as Priority | undefined;
  const labels = splitCsvList([...ctx.optList("labels"), ...ctx.optList("label")]);
  validateLabels(labels);

  const client = ctx.client();
  const drafts = await fetchDrafts(client);
  const draft = resolveDraftId(ref, drafts);

  if (draft.delivery === undefined) {
    const message = `Draft '${draft.id}' is not waiting for delivery confirmation. Use '${PROGRAM} draft send ${draft.id}' instead.`;
    throw new CliError(message, {
      exitCode: EXIT_CONFLICT,
      payload: { ok: false, error: "not_pending_delivery", message },
    });
  }

  const { title, body } = splitDraftBody(draft.body);
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  if (cleanTitle === "") {
    throw new CliError("Draft title cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  validateTaskTextLimits(cleanTitle, cleanBody);

  let entryName = titleCaseId(draft.delivery.entry);
  try {
    const agentsRes = await client.request<AgentsResponse>("GET", "/api/agents", { query: { community: draft.community } });
    if (Array.isArray(agentsRes.body.agents)) {
      const matchedEntry = agentsRes.body.agents.find((agent) => agent.id === draft.delivery?.entry);
      if (matchedEntry !== undefined) {
        entryName = matchedEntry.name;
      }
    }
  } catch {
    // Fall back to title-cased entry ID when /api/agents cannot be read.
  }
  const messageText = cleanBody !== "" ? `${cleanTitle}\n\n${cleanBody}` : cleanTitle;
  assertEventContentBytes(`@${entryName} ${messageText}`, "Composed task message");

  const effectivePriority: Priority = priority ?? "normal";
  const shouldSetMeta = effectivePriority !== "normal" || labels.length > 0;
  const metaPayload: JsonObject | null = shouldSetMeta ? { priority: effectivePriority, labels } : null;

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "draft.retry",
      draft_id: draft.id,
      community: draft.community,
      delivery: draft.delivery,
      title: cleanTitle,
      body: cleanBody,
      meta: metaPayload,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(
        `Dry run: would retry draft ${displayText(draft.id)} in ${displayText(draft.community)} ` +
          `(channel=${displayText(draft.delivery.channel)}, entry=${displayText(draft.delivery.entry)}): ${displayText(cleanTitle)}`,
      );
      if (metaPayload !== null) {
        const labelText = labels.length > 0 ? labels.map(displayText).join(", ") : "(none)";
        out(`Meta: priority=${displayText(effectivePriority)}, labels=${labelText}`);
      }
    }
    return EXIT_OK;
  }

  const createdRes = await client.request<CreatedTaskResponse>("POST", "/api/tasks", {
    jsonBody: {
      community: draft.community,
      channel: draft.delivery.channel,
      entry: draft.delivery.entry,
      title: cleanTitle,
      body: cleanBody,
      draftId: draft.id,
    },
    idempotent: true,
  });
  const { root, key } = parseCreatedTaskResponse(createdRes.body);
  const { metaApplied } = await applyCreatedTaskMeta(client, ctx, {
    community: draft.community,
    root,
    key,
    shouldSetMeta,
    priority: effectivePriority,
    labels,
    actionLabel: `${PROGRAM} draft retry ${draft.id}`,
    draftId: draft.id,
  });

  if (ctx.global.json) {
    emitJson({
      ok: true,
      draft_id: draft.id,
      key,
      root,
      community: draft.community,
      delivery: draft.delivery,
      priority: effectivePriority,
      labels,
      ...(metaApplied === false ? { meta_applied: false } : {}),
    });
  } else if (key !== null) {
    out(`Retried draft ${displayText(draft.id)} -> ${displayText(key)} (${displayText(root)}) in ${displayText(draft.community)}`);
  } else {
    out(`Retried draft ${displayText(draft.id)} -> (${displayText(root)}) in ${displayText(draft.community)}`);
  }
  return EXIT_OK;
}

const DRAFT_LIST_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  q: { type: "string", placeholder: "TEXT", description: "Filter by substring in draft ID, community, or body" },
  all: { type: "boolean", description: "List drafts across all communities even when a default community is configured" },
};

const DRAFT_CREATE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  title: { type: "string", placeholder: "TEXT", description: "Draft title (first line)" },
  body: { type: "string", placeholder: "TEXT", description: "Draft body text (or full markdown when --title is omitted)" },
  "body-file": { type: "string", placeholder: "PATH", description: "Read draft body text from a UTF-8 file" },
  "body-stdin": { type: "boolean", description: "Read draft body text from stdin" },
  id: { type: "string", placeholder: "ID", description: "Explicit 16-character base64url draft ID" },
};

const DRAFT_UPDATE_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  title: { type: "string", placeholder: "TEXT", description: "Update draft title (first line)" },
  body: { type: "string", placeholder: "TEXT", description: "Update draft body text (or full markdown with --replace)" },
  "body-file": { type: "string", placeholder: "PATH", description: "Read replacement text from a UTF-8 file" },
  "body-stdin": { type: "boolean", description: "Read replacement text from stdin" },
  replace: { type: "boolean", description: "Replace the entire draft markdown verbatim from the body source" },
};

const DRAFT_SEND_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  kind: { type: "string", placeholder: "KIND", choices: Object.keys(TASK_KINDS), description: "Task workflow kind" },
  channel: { type: "string", placeholder: "SELECTOR", description: "Target channel slug or ID" },
  entry: { type: "string", placeholder: "AGENT", description: "Entry agent ID or display name" },
  priority: { type: "string", placeholder: "LEVEL", choices: PRIORITIES, description: "Initial task priority" },
  labels: { type: "string", placeholder: "CSV", multiple: true, description: "Comma-separated labels to apply after creation" },
  label: { type: "string", placeholder: "LABEL", multiple: true, description: "Label to apply after creation (repeatable)" },
  force: { type: "boolean", description: "Bypass soft preflight blockers such as an offline entry agent" },
};

const DRAFT_RETRY_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  priority: { type: "string", placeholder: "LEVEL", choices: PRIORITIES, description: "Initial task priority" },
  labels: { type: "string", placeholder: "CSV", multiple: true, description: "Comma-separated labels to apply after creation" },
  label: { type: "string", placeholder: "LABEL", multiple: true, description: "Label to apply after creation (repeatable)" },
};

const draftSubcommands: readonly CommandSpec[] = [
  {
    name: "list",
    summary: "List backlog drafts",
    usage: "draft list [--q TEXT] [--all]",
    options: DRAFT_LIST_OPTIONS,
    positionals: { min: 0, max: 0 },
    handler: cmdDraftList,
  },
  {
    name: "show",
    summary: "Show one backlog draft",
    usage: "draft show <DRAFT_ID>",
    positionals: { min: 1, max: 1 },
    handler: cmdDraftShow,
  },
  {
    name: "create",
    summary: "Create a new backlog draft",
    usage: "draft create [--title TEXT] [--body TEXT | --body-file PATH | --body-stdin] [--id ID]",
    options: DRAFT_CREATE_OPTIONS,
    positionals: { min: 0, max: 0 },
    handler: cmdDraftCreate,
  },
  {
    name: "update",
    summary: "Update an existing backlog draft",
    usage: "draft update <DRAFT_ID> [--title TEXT] [--body TEXT | --body-file PATH | --body-stdin] [--replace]",
    options: DRAFT_UPDATE_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdDraftUpdate,
  },
  {
    name: "delete",
    summary: "Delete a backlog draft",
    usage: "draft delete <DRAFT_ID>",
    positionals: { min: 1, max: 1 },
    handler: cmdDraftDelete,
  },
  {
    name: "send",
    summary: "Preflight and send a backlog draft as a new task",
    usage: "draft send <DRAFT_ID> [--kind K] [--channel C] [--entry A] [--priority P] [--labels L] [--label L] [--force]",
    options: DRAFT_SEND_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdDraftSend,
  },
  {
    name: "retry",
    summary: "Retry sending a draft that is waiting for delivery confirmation",
    usage: "draft retry <DRAFT_ID> [--priority P] [--labels L] [--label L]",
    options: DRAFT_RETRY_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdDraftRetry,
  },
];

export const draftCommands: readonly CommandSpec[] = [
  {
    name: "draft",
    summary: "Manage backlog drafts (list, show, create, update, delete, send, retry)",
    usage: "draft <list|show|create|update|delete|send|retry>",
    subcommands: draftSubcommands,
  },
];
