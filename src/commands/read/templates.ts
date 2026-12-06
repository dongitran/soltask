import type { CommandContext } from "../../context.js";
import { PUBLIC_TEMPLATES, TASK_KINDS, TEMPLATES, canStart } from "../../domain.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../../errors.js";
import { displayText, emitJson, formatTable, out } from "../../output.js";
import type { CommunityView, TaskListResponse, TemplateId, TemplateInfo } from "../../types.js";
import { fetchCommunities } from "../resolve-task.js";
import { CUSTOM_TEMPLATE_SLUG_RE, warnUnhealthyCommunities } from "./filters.js";

function isTemplateAvailable(template: TemplateInfo, communities: readonly CommunityView[]): boolean {
  if (template.channel === null) {
    return communities.some((community) =>
      community.channels.some((channel) => Object.values(channel.people).some((rule) => canStart(rule))),
    );
  }
  return communities.some((community) => community.channels.some((channel) => channel.slug === template.channel));
}

/** `templates [TEMPLATE_ID] [--all] [--check]` */
export async function cmdTemplates(ctx: CommandContext): Promise<number> {
  const singleArg = ctx.positionals[0];
  let singleTemplate: TemplateInfo | undefined;
  let customTemplateKey: string | undefined;
  if (singleArg !== undefined) {
    const key = singleArg.trim().toLowerCase();
    if (Object.hasOwn(TEMPLATES, key)) {
      singleTemplate = TEMPLATES[key as TemplateId];
    } else if (CUSTOM_TEMPLATE_SLUG_RE.test(key)) {
      customTemplateKey = key;
    } else {
      throw new CliError(
        `Invalid template '${singleArg}'. Expected a built-in template (${Object.keys(TEMPLATES).join(", ")}) or a lowercase template slug.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
  }

  const explicitCommunity = ctx.global.community;
  const shouldCheck = ctx.flag("check") || explicitCommunity !== undefined;
  let checkedCommunities: CommunityView[] | undefined;

  if (shouldCheck) {
    const scopedCommunity = ctx.community();
    const allCommunities = await fetchCommunities(
      ctx,
      scopedCommunity !== undefined ? [scopedCommunity] : undefined,
    );
    if (scopedCommunity !== undefined) {
      const matched = allCommunities.filter((c) => c.id === scopedCommunity);
      if (matched.length === 0) {
        throw new CliError(`Community not found: ${scopedCommunity}`, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "not_found", status: 404, message: `Community not found: ${scopedCommunity}` },
        });
      }
      checkedCommunities = matched;
    } else {
      checkedCommunities = allCommunities;
    }
    warnUnhealthyCommunities(
      ctx,
      checkedCommunities.map((c) => ({ id: c.id, status: c.status, lagSeconds: c.lagSeconds })),
    );
  }

  const syncPayload =
    checkedCommunities !== undefined
      ? {
          communities: checkedCommunities.map((c) => ({
            id: c.id,
            status: c.status,
            lagSeconds: c.lagSeconds,
          })),
        }
      : {};

  if (customTemplateKey !== undefined) {
    if (checkedCommunities !== undefined) {
      const client = ctx.client();
      const channelSlugById = new Map<string, string>();
      for (const community of checkedCommunities) {
        for (const ch of community.channels) {
          channelSlugById.set(ch.id, ch.slug);
        }
      }
      const taskLists = await Promise.all(
        checkedCommunities.map(async (community) => {
          try {
            const res = await client.request<TaskListResponse>("GET", "/api/tasks", {
              query: { community: community.id },
            });
            return res.body.tasks;
          } catch {
            return [];
          }
        }),
      );
      const matchingTasks = taskLists
        .flat()
        .filter((task) => task.template.toLowerCase() === customTemplateKey);
      const observedChannels = [
        ...new Set(matchingTasks.map((task) => channelSlugById.get(task.channel) ?? task.channel)),
      ];
      const observedStages = [
        ...new Set(matchingTasks.map((task) => task.stageLabel ?? task.stage).filter((s): s is string => s !== null)),
      ];
      const item = {
        id: customTemplateKey,
        known: false,
        source: "server" as const,
        available: matchingTasks.length > 0,
        task_count: matchingTasks.length,
        channels: observedChannels,
        stages: observedStages,
      };
      if (ctx.global.json) {
        emitJson({ template: item, ...syncPayload });
        return EXIT_OK;
      }
      out(`Template: ${displayText(customTemplateKey)} (server-defined; not in built-in catalog)`);
      out(`Observed tasks: ${matchingTasks.length}`);
      if (observedChannels.length > 0) {
        out(`Channels: ${observedChannels.map((ch) => `#${displayText(ch)}`).join(", ")}`);
      }
      if (observedStages.length > 0) {
        out(`Observed stages: ${observedStages.map(displayText).join(", ")}`);
      }
      return EXIT_OK;
    }

    const note = "Not in the built-in template catalog; pass --check to inspect live server tasks using this template.";
    if (ctx.global.json) {
      emitJson({ template: { id: customTemplateKey, known: false, source: "unknown", note } });
      return EXIT_OK;
    }
    out(`Template: ${displayText(customTemplateKey)} (not in built-in catalog)`);
    out(`Note: ${note}`);
    return EXIT_OK;
  }

  if (singleTemplate !== undefined) {
    const available =
      checkedCommunities !== undefined ? isTemplateAvailable(singleTemplate, checkedCommunities) : undefined;
    const item = available === undefined ? { ...singleTemplate } : { ...singleTemplate, available };

    if (ctx.global.json) {
      emitJson({ template: item, ...syncPayload });
      return EXIT_OK;
    }

    out(`Template: ${displayText(singleTemplate.name)} (${singleTemplate.id})`);
    out(`Channel: ${singleTemplate.channel === null ? "(any)" : `#${singleTemplate.channel}`}`);
    out(`Entry: ${singleTemplate.entry ?? "(any startable agent)"}`);
    if (singleTemplate.budget !== undefined) {
      out(`Budget: ${singleTemplate.budget} messages`);
    }
    if (available !== undefined) {
      out(`Available: ${available ? "yes" : "no"}`);
    }
    out(`Blurb: ${displayText(singleTemplate.blurb)}`);
    out(`Approver: ${displayText(singleTemplate.approver)}`);
    out(`Outcome: ${displayText(singleTemplate.outcome)}`);
    if (singleTemplate.stall !== undefined) {
      out(
        `Stall: after ${singleTemplate.stall.minutes}m in ${singleTemplate.stall.stages.join(", ")}, ` +
          `nudge ${singleTemplate.stall.nudgeName} (${singleTemplate.stall.nudge})`,
      );
    }
    if (singleTemplate.quiet !== undefined) {
      out(
        `Quiet: transitions ${singleTemplate.quiet.from} -> ${singleTemplate.quiet.to} after ${singleTemplate.quiet.hours}h`,
      );
    }
    out("");
    out("Stages:");
    out(
      formatTable(
        ["STAGE", "LABEL", "COLUMN"],
        singleTemplate.stages.map(([stageId, label, col]) => [stageId, label, col]),
      ),
    );
    return EXIT_OK;
  }

  const showAll = ctx.flag("all");
  const ids: readonly TemplateId[] = showAll ? (Object.keys(TEMPLATES) as TemplateId[]) : PUBLIC_TEMPLATES;
  const items = ids.map((id) => {
    const tpl = TEMPLATES[id];
    const available = checkedCommunities !== undefined ? isTemplateAvailable(tpl, checkedCommunities) : undefined;
    return available === undefined ? { ...tpl } : { ...tpl, available };
  });

  if (ctx.global.json) {
    emitJson({ templates: items, task_kinds: TASK_KINDS, ...syncPayload });
    return EXIT_OK;
  }

  const headers =
    checkedCommunities !== undefined
      ? ["TEMPLATE", "NAME", "CHANNEL", "ENTRY", "APPROVER", "AVAILABLE"]
      : ["TEMPLATE", "NAME", "CHANNEL", "ENTRY", "APPROVER"];

  out(
    formatTable(
      headers,
      items.map((item) => [
        item.id,
        item.name,
        item.channel === null ? "(any)" : `#${item.channel}`,
        item.entry ?? "(any)",
        item.approver,
        ...("available" in item ? [item.available ? "yes" : "no"] : []),
      ]),
    ),
  );

  if (showAll) {
    out("");
    for (const item of items) {
      out(`${item.id}: ${displayText(item.blurb)}`);
      out(`  Outcome: ${displayText(item.outcome)}`);
    }
  }

  return EXIT_OK;
}
