import type { CommandContext } from "../../context.js";
import { canStart } from "../../domain.js";
import { EXIT_OK } from "../../errors.js";
import { displayText, emitJson, formatTable, formatTimestamp, out } from "../../output.js";
import { nonEmptyString } from "../../util.js";
import { fetchCommunities, type CommunitySyncSummary } from "../resolve-task.js";
import { warnUnhealthyCommunities } from "./filters.js";

/** `communities [--channels]` */
export async function cmdCommunities(ctx: CommandContext): Promise<number> {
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
