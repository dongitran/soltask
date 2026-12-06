import type { ApiClient } from "../client.js";
import type { CommandContext } from "../context.js";
import { MAX_EVENT_CONTENT_BYTES, utf8ByteLength } from "../domain.js";
import { CliError, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, errOut } from "../output.js";
import type { Priority } from "../types.js";
import { errorMessage, nonEmptyString, shellQuoteArg, type JsonObject } from "../util.js";
import { PROGRAM } from "../version.js";

export interface CreatedTaskResponse {
  root: string;
  key: string | null;
}

/** Rejects explicit `--title` values containing embedded line breaks (CR/LF/VT/FF/NEL/LS/PS). */
export function assertSingleLineTitle(rawTitle: string | undefined): void {
  // eslint-disable-next-line no-control-regex -- rejecting line-break control characters in titles is intentional
  if (rawTitle !== undefined && /[\r\n\u000b\u000c\u0085\u2028\u2029]/.test(rawTitle)) {
    throw new CliError("--title must be a single line.", { exitCode: EXIT_VALIDATION });
  }
}

/** Validates UTF-8 byte length against the 65,536-byte relay event content policy limit. */
export function assertEventContentBytes(content: string, label = "Message"): void {
  const bytes = utf8ByteLength(content);
  if (bytes > MAX_EVENT_CONTENT_BYTES) {
    throw new CliError(
      `${label} exceeds the ${MAX_EVENT_CONTENT_BYTES.toLocaleString("en-US")}-byte UTF-8 limit (got ${bytes.toLocaleString("en-US")} bytes).`,
      { exitCode: EXIT_VALIDATION },
    );
  }
}

/** Parses `POST /api/tasks` response, requiring non-empty `root` and accepting `key: null`. */
export function parseCreatedTaskResponse(body: CreatedTaskResponse): { root: string; key: string | null } {
  const root = nonEmptyString(body.root);
  if (root === undefined) {
    throw new CliError('Unexpected POST /api/tasks response: "root" is missing.', { exitCode: EXIT_RUNTIME });
  }
  const key = nonEmptyString(body.key) ?? null;
  return { root, key };
}

export interface ApplyCreatedMetaOptions {
  community: string;
  root: string;
  key: string | null;
  shouldSetMeta: boolean;
  priority: Priority;
  labels: readonly string[];
  actionLabel: string;
  draftId?: string;
}

/**
 * Applies optional `PUT /api/tasks/:community/:root/meta` after task creation.
 * - When `key === null`: warns on stderr in non-JSON mode and skips `PUT /meta` (`metaApplied: false`).
 * - When `PUT /meta` fails: throws a non-retryable structured `meta_update_failed` partial error preserving `key` & `root`.
 */
export async function applyCreatedTaskMeta(
  client: ApiClient,
  ctx: CommandContext,
  opts: ApplyCreatedMetaOptions,
): Promise<{ metaApplied?: boolean }> {
  const { community, root, key, shouldSetMeta, priority, labels, actionLabel, draftId } = opts;

  if (key === null) {
    if (!ctx.global.json) {
      errOut(
        `Warning: server created task ${displayText(root)} without assigning a key yet; reference it as ${displayText(community)}:${displayText(root)}.`,
      );
      if (shouldSetMeta) {
        errOut(
          `Warning: skipped applying priority/labels because no task key was assigned yet; run '${PROGRAM} meta ${displayText(community)}:${displayText(root)} ...' once indexed.`,
        );
      }
    }
    return shouldSetMeta ? { metaApplied: false } : {};
  }

  if (!shouldSetMeta) {
    return {};
  }

  try {
    await client.request<{ priority: Priority; labels: string[] }>(
      "PUT",
      `/api/tasks/${encodeURIComponent(community)}/${encodeURIComponent(root)}/meta`,
      { jsonBody: { priority, labels } },
    );
    return { metaApplied: true };
  } catch (err) {
    const metaErr = errorMessage(err);
    const metaCmdParts = [`${PROGRAM} meta ${shellQuoteArg(key)}`];
    if (priority !== "normal") {
      metaCmdParts.push(`--priority ${shellQuoteArg(priority)}`);
    }
    if (labels.length > 0) {
      metaCmdParts.push(`--labels ${shellQuoteArg(labels.join(","))}`);
    }
    const message =
      `Task ${key} (${root}) was created, but applying priority/labels failed (${metaErr}). ` +
      `Do NOT re-run '${actionLabel}'; run '${metaCmdParts.join(" ")}' instead.`;
    const payload: JsonObject = {
      ok: false,
      error: "meta_update_failed",
      partial: true,
      created: true,
      key,
      root,
      community,
      ...(draftId === undefined ? {} : { draft_id: draftId }),
      meta_error: metaErr,
    };
    throw new CliError(message, {
      exitCode: err instanceof CliError ? err.exitCode : EXIT_RUNTIME,
      retryable: false,
      payload,
    });
  }
}
