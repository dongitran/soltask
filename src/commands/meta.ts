import type { CommandContext, CommandSpec, OptionSpec } from "../context.js";
import { PRIORITIES, resolveTaskRef } from "../domain.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, out } from "../output.js";
import type { Priority, TaskDetailResponse, TaskListResponse, TaskSummary } from "../types.js";
import { splitCsvList, type JsonObject } from "../util.js";

const MAX_LABELS = 10;
const MAX_LABEL_LEN = 40;

interface MetaUpdateResponse {
  priority: Priority;
  labels: string[];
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

function formatLabelsText(labels: readonly string[]): string {
  return labels.length > 0 ? labels.map(displayText).join(", ") : "(none)";
}

/** `meta <TASK_REF>`: reads or updates a task's priority and labels. */
export async function cmdMeta(ctx: CommandContext): Promise<number> {
  const ref = (ctx.positionals[0] ?? "").trim();
  if (ref === "") {
    throw new CliError("Task reference cannot be empty.", { exitCode: EXIT_VALIDATION });
  }

  const optPriority = ctx.opt("priority") as Priority | undefined;
  const rawLabels = ctx.optList("labels");
  const hasLabels = rawLabels.length > 0;
  const clearLabels = ctx.flag("clear-labels");
  const rawAddLabels = ctx.optList("add-label");
  const hasAddLabels = rawAddLabels.length > 0;
  const rawRemoveLabels = ctx.optList("remove-label");
  const hasRemoveLabels = rawRemoveLabels.length > 0;

  if (hasLabels && clearLabels) {
    throw new CliError("Cannot combine --labels with --clear-labels.", { exitCode: EXIT_VALIDATION });
  }
  if ((hasLabels || clearLabels) && (hasAddLabels || hasRemoveLabels)) {
    throw new CliError("Cannot combine --labels or --clear-labels with --add-label or --remove-label.", {
      exitCode: EXIT_VALIDATION,
    });
  }

  const toAdd = splitCsvList(rawAddLabels);
  const toRemoveList = splitCsvList(rawRemoveLabels);
  if (hasAddLabels && toAdd.length === 0) {
    throw new CliError("--add-label requires at least one non-empty label.", { exitCode: EXIT_VALIDATION });
  }
  if (hasRemoveLabels && toRemoveList.length === 0) {
    throw new CliError("--remove-label requires at least one non-empty label.", { exitCode: EXIT_VALIDATION });
  }

  const client = ctx.client();
  const targetCommunity = ctx.community();
  let allTasks: TaskSummary[];

  if (targetCommunity !== undefined) {
    if (ctx.global.waitLive) {
      await client.waitUntilLive([targetCommunity]);
    }
    const listRes = await client.request<TaskListResponse>("GET", "/api/tasks", {
      query: { community: targetCommunity },
    });
    allTasks = listRes.body.tasks;
  } else {
    const communities = ctx.global.waitLive ? (await client.waitUntilLive()).communities : await client.communities();
    const lists = await Promise.all(
      communities.map((community) =>
        client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: community.id } }),
      ),
    );
    allTasks = lists.flatMap((res) => res.body.tasks);
  }

  const matched = resolveTaskRef(ref, allTasks);
  const detailRes = await client.request<TaskDetailResponse>(
    "GET",
    `/api/tasks/${encodeURIComponent(matched.community)}/${encodeURIComponent(matched.root)}`,
  );
  const task = detailRes.body.task;

  const isUpdate = optPriority !== undefined || hasLabels || clearLabels || hasAddLabels || hasRemoveLabels;
  if (!isUpdate) {
    if (ctx.global.json) {
      emitJson({
        key: task.key,
        root: task.root,
        community: task.community,
        priority: task.priority,
        labels: task.labels,
      });
    } else {
      out(`Task: ${displayText(task.key)} (${displayText(task.community)})`);
      out(`Priority: ${displayText(task.priority)}`);
      out(`Labels: ${formatLabelsText(task.labels)}`);
    }
    return EXIT_OK;
  }

  const nextPriority: Priority = optPriority ?? task.priority;
  let nextLabels: string[];
  if (clearLabels) {
    nextLabels = [];
  } else if (hasLabels) {
    nextLabels = splitCsvList(rawLabels);
  } else if (hasAddLabels || hasRemoveLabels) {
    const toRemove = new Set(toRemoveList);
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const label of task.labels) {
      if (!toRemove.has(label) && !seen.has(label)) {
        seen.add(label);
        merged.push(label);
      }
    }
    for (const label of toAdd) {
      if (!seen.has(label)) {
        seen.add(label);
        merged.push(label);
      }
    }
    nextLabels = merged;
  } else {
    nextLabels = [...task.labels];
  }

  validateLabels(nextLabels);

  const previous = { priority: task.priority, labels: task.labels };
  const next = { priority: nextPriority, labels: nextLabels };

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "meta.update",
      key: task.key,
      root: task.root,
      community: task.community,
      previous,
      next,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would update ${displayText(task.key)} metadata:`);
      out(`  previous: priority=${displayText(previous.priority)}, labels=${formatLabelsText(previous.labels)}`);
      out(`  next:     priority=${displayText(next.priority)}, labels=${formatLabelsText(next.labels)}`);
    }
    return EXIT_OK;
  }

  const putRes = await client.request<MetaUpdateResponse>(
    "PUT",
    `/api/tasks/${encodeURIComponent(task.community)}/${encodeURIComponent(task.root)}/meta`,
    { jsonBody: { priority: nextPriority, labels: nextLabels } },
  );
  const updatedPriority = putRes.body.priority;
  const updatedLabels = putRes.body.labels;

  if (ctx.global.json) {
    emitJson({
      ok: true,
      key: task.key,
      root: task.root,
      community: task.community,
      priority: updatedPriority,
      labels: updatedLabels,
      previous,
    });
  } else {
    out(`Updated ${displayText(task.key)} metadata: priority=${displayText(updatedPriority)}, labels=${formatLabelsText(updatedLabels)}`);
  }
  return EXIT_OK;
}

const META_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  priority: { type: "string", placeholder: "LEVEL", choices: PRIORITIES, description: "Set task priority" },
  labels: {
    type: "string",
    placeholder: "CSV",
    multiple: true,
    description: "Replace all labels with a comma-separated list (repeatable)",
  },
  "clear-labels": { type: "boolean", description: "Replace all labels with an empty list" },
  "add-label": {
    type: "string",
    placeholder: "LABEL",
    multiple: true,
    description: "Add labels to the existing list (repeatable or comma-separated)",
  },
  "remove-label": {
    type: "string",
    placeholder: "LABEL",
    multiple: true,
    description: "Remove matching labels from the existing list (repeatable or comma-separated)",
  },
};

export const metaCommands: readonly CommandSpec[] = [
  {
    name: "meta",
    summary: "Read or update task priority and labels",
    usage: "meta <TASK_REF> [--priority P] [--labels L | --clear-labels | --add-label L | --remove-label L]",
    options: META_OPTIONS,
    positionals: { min: 1, max: 1 },
    handler: cmdMeta,
  },
];
