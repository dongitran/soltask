import type { ApiClient, WaitLiveResult } from "../client.js";
import type { CommandContext } from "../context.js";
import { resolveTaskRef } from "../domain.js";
import { CliError, EXIT_VALIDATION } from "../errors.js";
import { displayText, errOut } from "../output.js";
import type { CommunityView, LinkState, TaskDetailResponse, TaskListResponse, TaskSummary } from "../types.js";
import type { JsonObject } from "../util.js";
import { HEX64 } from "./shared/constants.js";

function normalizeSingleTaskNotFound(err: unknown): never {
  if (err instanceof CliError && err.payload["status"] === 404) {
    const rawError = typeof err.payload["error"] === "string" ? err.payload["error"] : undefined;
    const existingServerError = typeof err.payload["server_error"] === "string" ? err.payload["server_error"] : undefined;
    const payload: JsonObject = {
      ...err.payload,
      ok: false,
      error: "not_found",
      status: 404,
      ...(existingServerError !== undefined
        ? { server_error: existingServerError }
        : rawError !== undefined && rawError !== "not_found"
          ? { server_error: rawError }
          : {}),
    };
    throw new CliError(err.message, {
      exitCode: err.exitCode,
      payload,
      retryable: err.retryable,
      retryAfter: err.retryAfter,
    });
  }
  throw err;
}

export interface CommunitySyncSummary {
  id: string;
  status: LinkState;
  lagSeconds: number;
}

export interface ScopedTaskRef {
  community: string | undefined;
  ref: string;
}

export interface ResolveTaskOptions {
  signal?: AbortSignal;
  /** Ensure the community list is fetched even on single-community paths (e.g. for channel slug lookup). */
  includeCommunities?: boolean;
  /** Optional override for `waitUntilLive` timeout (milliseconds). */
  waitLiveTimeoutMs?: number;
}

export interface ResolvedTaskTarget {
  task: TaskSummary;
  /** Present when resolution already fetched `/api/tasks/:community/:root` directly. */
  detail?: TaskDetailResponse;
  communities?: CommunityView[];
  syncStatus?: CommunitySyncSummary;
}

/**
 * Parses an optional `<community>:<ref>` prefix (e.g. `team:TM-1` or `team:<64-hex-root>`).
 * Plain keys and hex IDs without `:` are returned unchanged with `community: undefined`.
 */
export function parseScopedTaskRef(rawRef: string): ScopedTaskRef {
  const trimmed = rawRef.trim();
  if (trimmed === "") {
    throw new CliError("Task reference cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) {
    return { community: undefined, ref: trimmed };
  }
  const community = trimmed.slice(0, colon).trim();
  const ref = trimmed.slice(colon + 1).trim();
  if (community === "" || ref === "") {
    throw new CliError(`Invalid scoped task reference '${trimmed}'. Expected <community>:<ref>.`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  return { community, ref };
}

/** Waits for communities to become live and emits a stderr warning in non-JSON mode if the wait times out. */
export async function waitForLiveCommunities(
  ctx: CommandContext,
  targetIds?: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<WaitLiveResult> {
  const waited = await ctx.client().waitUntilLive(targetIds, options.timeoutMs, options.signal);
  if (waited.timedOut && !ctx.global.json) {
    const pending = Object.entries(waited.statuses)
      .filter(([, state]) => state === "connecting" || state === "closed")
      .map(([id, state]) => `${displayText(id)}=${displayText(state)}`)
      .join(", ");
    errOut(
      `Warning: timed out waiting for communities to become live${pending !== "" ? ` (${pending})` : ""}; continuing with current state.`,
    );
  }
  return waited;
}

/** Fetches communities from `/api/communities`, waiting for cold communities when `--wait-live` is set. */
export async function fetchCommunities(
  ctx: CommandContext,
  targetIds?: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CommunityView[]> {
  if (ctx.global.waitLive) {
    const waited = await waitForLiveCommunities(ctx, targetIds, options);
    return waited.communities;
  }
  return ctx.client().communities(options.signal);
}

function syncSummaryFromCommunities(
  communityId: string,
  communities: readonly CommunityView[] | undefined,
): CommunitySyncSummary | undefined {
  const found = communities?.find((item) => item.id === communityId);
  return found === undefined ? undefined : { id: found.id, status: found.status, lagSeconds: found.lagSeconds };
}

/**
 * Resolves a task reference (`TM-1`, `team:TM-1`, `<64-hex>`, `team:<64-hex>`, or unique hex prefix).
 *
 * - When community is known and `<ref>` is a 64-hex root, fetches `GET /api/tasks/:community/:root` directly
 *   (0 `/api/tasks` list scans; reaches archived `done`/`canceled` tasks excluded from list scans).
 * - When community is unknown and `<ref>` is a 64-hex root, searches `/api/tasks` across communities first and
 *   falls back to probing `GET /api/tasks/:community/:root` (allowing 404) so archived tasks stay reachable.
 */
export async function resolveTaskTarget(
  ctx: CommandContext,
  rawRef: string,
  options: ResolveTaskOptions = {},
): Promise<ResolvedTaskTarget> {
  const { community: scopedCommunity, ref } = parseScopedTaskRef(rawRef);
  const knownCommunity = scopedCommunity ?? ctx.community();
  const client = ctx.client();
  const { signal, includeCommunities = false, waitLiveTimeoutMs } = options;
  const waitOpts = {
    ...(signal === undefined ? {} : { signal }),
    ...(waitLiveTimeoutMs === undefined ? {} : { timeoutMs: waitLiveTimeoutMs }),
  };
  const reqSignalOpt = signal === undefined ? {} : { signal };
  const isHex64 = HEX64.test(ref);

  if (knownCommunity !== undefined) {
    let communities: CommunityView[] | undefined;
    if (ctx.global.waitLive) {
      communities = (await waitForLiveCommunities(ctx, [knownCommunity], waitOpts)).communities;
    }

    if (isHex64) {
      const rootLower = ref.toLowerCase();
      const [detailRes, fetchedCommunities] = await Promise.all([
        client
          .request<TaskDetailResponse>(
            "GET",
            `/api/tasks/${encodeURIComponent(knownCommunity)}/${encodeURIComponent(rootLower)}`,
            reqSignalOpt,
          )
          .catch(normalizeSingleTaskNotFound),
        communities === undefined && includeCommunities ? client.communities(signal) : Promise.resolve(communities),
      ]);
      const finalCommunities = communities ?? fetchedCommunities;
      const syncStatus = syncSummaryFromCommunities(knownCommunity, finalCommunities);
      return {
        task: detailRes.body.task,
        detail: detailRes.body,
        ...(finalCommunities === undefined ? {} : { communities: finalCommunities }),
        ...(syncStatus === undefined ? {} : { syncStatus }),
      };
    }

    const [listRes, fetchedCommunities] = await Promise.all([
      client.request<TaskListResponse>("GET", "/api/tasks", {
        query: { community: knownCommunity },
        ...reqSignalOpt,
      }),
      communities === undefined && includeCommunities ? client.communities(signal) : Promise.resolve(communities),
    ]);
    const task = resolveTaskRef(ref, listRes.body.tasks);
    const finalCommunities = communities ?? fetchedCommunities;
    const syncStatus: CommunitySyncSummary = {
      id: task.community,
      status: listRes.body.status.state,
      lagSeconds: listRes.body.status.lagSeconds,
    };
    return {
      task,
      ...(finalCommunities === undefined ? {} : { communities: finalCommunities }),
      syncStatus,
    };
  }

  const communities = await fetchCommunities(ctx, undefined, waitOpts);
  const targetIds = communities.map((community) => community.id);
  const responses = await Promise.all(
    targetIds.map(async (id) => {
      const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
        query: { community: id },
        ...reqSignalOpt,
      });
      return { id, body: res.body };
    }),
  );

  const allTasks = responses.flatMap((entry) => entry.body.tasks);
  try {
    const task = resolveTaskRef(ref, allTasks);
    const matchedResponse = responses.find((entry) => entry.id === task.community);
    const syncStatus: CommunitySyncSummary | undefined =
      matchedResponse !== undefined
        ? {
            id: task.community,
            status: matchedResponse.body.status.state,
            lagSeconds: matchedResponse.body.status.lagSeconds,
          }
        : syncSummaryFromCommunities(task.community, communities);
    return {
      task,
      communities,
      ...(syncStatus === undefined ? {} : { syncStatus }),
    };
  } catch (err) {
    if (!(err instanceof CliError) || !isHex64 || err.payload["error"] !== "not_found" || targetIds.length === 0) {
      throw err;
    }
    const rootLower = ref.toLowerCase();
    const probes = await Promise.all(
      targetIds.map(async (id) => {
        const res = await client.request<TaskDetailResponse>(
          "GET",
          `/api/tasks/${encodeURIComponent(id)}/${encodeURIComponent(rootLower)}`,
          { allowStatuses: [404], ...reqSignalOpt },
        );
        return { id, res };
      }),
    );
    const hits = probes.filter(({ res }) => res.status >= 200 && res.status < 300);
    if (hits.length === 1) {
      const only = hits[0];
      if (only !== undefined) {
        const syncStatus = syncSummaryFromCommunities(only.id, communities);
        return {
          task: only.res.body.task,
          detail: only.res.body,
          communities,
          ...(syncStatus === undefined ? {} : { syncStatus }),
        };
      }
    }
    if (hits.length > 1) {
      const candidates = hits.map(({ id, res }) => `${id}:${res.body.task.key}`).join(", ");
      throw new CliError(`Ambiguous task root '${ref}'; matches: ${candidates}. Specify --community or <community>:<root>.`, {
        exitCode: EXIT_VALIDATION,
        payload: { ok: false, error: "ambiguous_task_ref", message: `Ambiguous task root '${ref}'.` },
      });
    }
    throw err;
  }
}

/** Resolves a task reference and returns its full detail response without issuing duplicate detail GETs. */
export async function resolveTaskDetail(
  ctx: CommandContext,
  rawRef: string,
  options: ResolveTaskOptions = {},
): Promise<{
  client: ApiClient;
  detail: TaskDetailResponse;
  communities: CommunityView[] | undefined;
  syncStatus: CommunitySyncSummary | undefined;
}> {
  const client = ctx.client();
  const resolved = await resolveTaskTarget(ctx, rawRef, options);
  if (resolved.detail !== undefined) {
    return {
      client,
      detail: resolved.detail,
      communities: resolved.communities,
      syncStatus: resolved.syncStatus,
    };
  }
  const detailRes = await client
    .request<TaskDetailResponse>(
      "GET",
      `/api/tasks/${encodeURIComponent(resolved.task.community)}/${encodeURIComponent(resolved.task.root)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    )
    .catch(normalizeSingleTaskNotFound);
  return {
    client,
    detail: detailRes.body,
    communities: resolved.communities,
    syncStatus: resolved.syncStatus,
  };
}
