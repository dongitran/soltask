import type { CommandContext } from "../../context.js";
import { EXIT_OK } from "../../errors.js";
import { emitJson, formatTable, out } from "../../output.js";
import type { DraftsResponse, LinkState, TaskListResponse } from "../../types.js";
import { fetchCommunities, waitForLiveCommunities } from "../resolve-task.js";
import { COLUMN_SET, warnUnhealthyCommunities } from "./filters.js";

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
export async function cmdOverview(ctx: CommandContext): Promise<number> {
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
