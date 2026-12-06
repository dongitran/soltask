import type { CommandSpec } from "../context.js";
import { REASONS } from "../domain.js";
import { ACTIVITY_TYPES, cmdActivity } from "./read/activity.js";
import { cmdAgents } from "./read/agents.js";
import { cmdCommunities } from "./read/communities.js";
import { cmdInbox } from "./read/inbox.js";
import { cmdList } from "./read/list.js";
import { cmdOverview } from "./read/overview.js";
import { cmdShow } from "./read/show.js";
import { cmdTemplates } from "./read/templates.js";

export { parseColumnFilter, warnUnhealthyCommunities, type ParsedColumnFilter } from "./read/filters.js";

const REASON_LIST_DESC = Object.keys(REASONS).join(", ");

export const readCommands: readonly CommandSpec[] = [
  {
    name: "communities",
    summary: "List configured communities, sync health, and optional channel details",
    usage: "communities [--channels]",
    options: {
      channels: { type: "boolean", description: "Include per-channel visibility and startable entry agents" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdCommunities,
  },
  {
    name: "overview",
    summary: "Show task and draft counts per community",
    usage: "overview",
    positionals: { min: 0, max: 0 },
    handler: cmdOverview,
  },
  {
    name: "templates",
    summary: "List workflow templates and task kinds (offline by default)",
    usage: "templates [TEMPLATE_ID] [--all] [--check]",
    options: {
      all: { type: "boolean", description: "Include internal templates and detailed blurb/outcome lines" },
      check: { type: "boolean", description: "Check template availability against the server's channels" },
    },
    positionals: { min: 0, max: 1 },
    handler: cmdTemplates,
  },
  {
    name: "list",
    summary: "List and filter tasks across one or all communities",
    usage: "list [options]",
    options: {
      col: {
        type: "string",
        multiple: true,
        placeholder: "COLS",
        description: "Filter by column (backlog, queued, working, needs, shipping, done, canceled, open)",
      },
      channel: { type: "string", placeholder: "SELECTOR", description: "Filter by channel ID or #slug" },
      template: { type: "string", multiple: true, placeholder: "ID", description: "Filter by template slug" },
      reason: {
        type: "string",
        multiple: true,
        placeholder: "TYPE",
        description: `Filter by open reason type (${REASON_LIST_DESC})`,
      },
      priority: {
        type: "string",
        multiple: true,
        placeholder: "LEVEL",
        description: "Filter by priority (low, normal, high, urgent)",
      },
      risk: {
        type: "string",
        multiple: true,
        placeholder: "LEVEL",
        description: "Filter by approval risk level (LOW, MEDIUM, HIGH)",
      },
      requester: {
        type: "string",
        placeholder: "ME|PUBKEY",
        description: "Filter by requester ('me' or 64-hex pubkey)",
      },
      label: {
        type: "string",
        multiple: true,
        placeholder: "LABEL",
        description: "Filter by label (case-insensitive; tasks must carry all specified labels)",
      },
      labels: {
        type: "string",
        multiple: true,
        placeholder: "CSV",
        description: "Alias for --label (comma-separated or repeatable)",
      },
      q: {
        type: "string",
        placeholder: "TEXT",
        description: "Search title, key, labels, stage label, channel #slug, and participating/active agents",
      },
      mine: { type: "boolean", description: "Only show tasks requested by or waiting on you" },
      "for-me": { type: "boolean", description: "Only show tasks currently waiting on you" },
      compact: { type: "boolean", description: "Show compact columns or compact JSON fields" },
      limit: { type: "string", placeholder: "N", description: "Cap the number of tasks returned after sorting" },
      sort: {
        type: "string",
        placeholder: "FIELD",
        choices: ["last", "since", "priority", "key"],
        default: "last",
        description: "Sort order",
      },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdList,
  },
  {
    name: "inbox",
    summary: "Show tasks needing attention, grouped by waiting on you vs others",
    usage: "inbox [--for-me] [--compact] [--limit N]",
    options: {
      "for-me": { type: "boolean", description: "Only show tasks currently waiting on you" },
      compact: { type: "boolean", description: "Omit the next-command hint column in text output" },
      limit: { type: "string", placeholder: "N", description: "Cap the number of inbox items returned" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdInbox,
  },
  {
    name: "show",
    summary: "Display full task metadata and chronological thread timeline",
    usage: "show <TASK_REF> [--tail N] [--full] [--raw]",
    options: {
      tail: { type: "string", placeholder: "N", description: "Show only the last N thread events" },
      full: { type: "boolean", description: "Do not truncate long event bodies in text output" },
      raw: { type: "boolean", description: "Include raw Nostr event fields (id, kind, tags, sig)" },
    },
    positionals: { min: 1, max: 1 },
    handler: cmdShow,
  },
  {
    name: "agents",
    summary: "List agents and their live operational status",
    usage: "agents [--status S] [--channel C] [--kind K] [--q TEXT]",
    options: {
      status: {
        type: "string",
        multiple: true,
        placeholder: "STATUS",
        description: "Filter by status (down, working, idle, away, key)",
      },
      channel: { type: "string", placeholder: "SLUG", description: "Filter by channel slug" },
      kind: { type: "string", placeholder: "KIND", description: "Filter by agent kind" },
      q: { type: "string", placeholder: "TEXT", description: "Search id, name, description, home, or channels" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdAgents,
  },
  {
    name: "activity",
    summary: "Show recent thread activity across one or all communities",
    usage: "activity [--limit N] [--type TYPE] [--task REF]",
    options: {
      limit: { type: "string", placeholder: "N", default: "30", description: "Maximum activity items to return (1-200)" },
      type: {
        type: "string",
        placeholder: "TYPE",
        choices: ACTIVITY_TYPES,
        default: "all",
        description: "Filter activity by event category",
      },
      task: {
        type: "string",
        placeholder: "REF",
        description: "Filter activity by task key, <community>:<key>, or root prefix",
      },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdActivity,
  },
];
