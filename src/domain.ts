import { randomBytes } from "node:crypto";
import { CliError, EXIT_RUNTIME, EXIT_VALIDATION } from "./errors.js";
import type {
  AgentView,
  ChannelView,
  ColumnId,
  ColumnInfo,
  DraftDelivery,
  NostrEvent,
  PersonView,
  Priority,
  ReasonInfo,
  ReasonType,
  TaskKindId,
  TaskKindInfo,
  TaskReason,
  TaskSummary,
  TemplateId,
  TemplateInfo,
} from "./types.js";

export const COLUMNS: readonly ColumnInfo[] = [
  { id: "backlog", name: "Backlog", icon: "i-archive", hint: "Drafts nobody has sent to an agent yet." },
  { id: "queued", name: "Queued", icon: "i-clock", hint: "Sent to the agent; its first answer has not come." },
  { id: "working", name: "Agents working", icon: "i-bot", hint: "Agents are taking turns in the thread." },
  { id: "needs", name: "Needs you", icon: "i-hand", hint: "A card, a question, or a decision is waiting on a person." },
  { id: "shipping", name: "Shipping", icon: "i-merge", hint: "Approved: a machine merges, plans, and applies." },
  { id: "done", name: "Done", icon: "i-ok", hint: "Saved, deployed, answered, or decided." },
];

export const OPEN_COLUMNS: readonly ColumnId[] = ["queued", "working", "needs", "shipping"];

export const PRIORITIES: readonly Priority[] = ["low", "normal", "high", "urgent"];

/** Maximum UTF-8 byte length accepted for a Nostr event body. */
export const MAX_EVENT_CONTENT_BYTES = 65_536;

/** UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const CARD_TAG_RE = /-card$|^merge-review$/;

/** Returns unique card-related tag names (`*-card` or `merge-review`) carried by a Nostr event. */
export function cardTagsOf(ev: Pick<NostrEvent, "tags">): string[] {
  const tags: string[] = [];
  for (const tag of ev.tags) {
    const name = tag[0];
    if (typeof name === "string" && CARD_TAG_RE.test(name) && !tags.includes(name)) {
      tags.push(name);
    }
  }
  return tags;
}

export const TEMPLATES = {
  brainstorm: {
    id: "brainstorm",
    name: "Brainstorm",
    icon: "i-bulb",
    channel: "brainstorm",
    entry: "brainstorm-lead",
    budget: 120,
    blurb: "Brainstorm Lead's team frames the idea, debates it, and writes a brief. You decide whether to keep it.",
    approver: "You, the requester: the thread's first author is the only person Machine Agent counts.",
    outcome: "Machine Agent saves the session in docs/brainstorms/ through a merge request it opens and merges. Nothing deploys.",
    stages: [
      ["sent", "Sent", "queued"],
      ["frame", "Frame", "working"],
      ["r1", "Round 1", "working"],
      ["r2", "Debate", "working"],
      ["r3", "Challenge", "working"],
      ["brief", "Brief", "working"],
      ["card", "Save card", "needs"],
      ["saving", "Saving", "shipping"],
      ["saved", "Saved", "done"],
    ],
    on: {
      frame: "frame",
      r1: "r1",
      r2: "r2",
      r3: "r3",
      stop: "brief",
      brief: "brief",
      card: "card",
      saving: "saving",
      saved: "saved",
      reject: "brief",
      revise: "brief",
    },
    stall: { stages: ["frame", "r1", "r2", "r3"], minutes: 20, nudge: "brainstorm-lead", nudgeName: "Brainstorm Lead" },
  },
  agent: {
    id: "agent",
    name: "Request an agent",
    icon: "i-rocket",
    channel: "general",
    entry: "agent-lead",
    blurb: "Agent Lead has it built and reviewed, you say publish, an owner or admin approves Infra Gate's card, and it deploys.",
    approver: "An owner or admin of the channel approves Infra Gate's card; HIGH risk means read the diff first.",
    outcome: "Infra Gate merges the approved commit, waits for plan, and applies infrastructure changes.",
    stages: [
      ["sent", "Sent", "queued"],
      ["scope", "Scope", "working"],
      ["build", "Build", "working"],
      ["review", "Review", "working"],
      ["describe", "Your go", "working"],
      ["publish", "Publish", "working"],
      ["card", "Approval card", "needs"],
      ["merge", "Merge + plan", "shipping"],
      ["apply", "Apply", "shipping"],
      ["deployed", "Deployed", "done"],
    ],
    on: {
      ask: "scope",
      person: null,
      mr: "build",
      "review-asked": "review",
      "review-pass": "review",
      "review-blocked": "build",
      describe: "describe",
      publish: "publish",
      "publish-request": "publish",
      card: "card",
      counted: "merge",
      merged: "merge",
      applying: "apply",
      deployed: "deployed",
      rework: "build",
      "card-rejected": "build",
    },
  },
  bug: {
    id: "bug",
    name: "Report a bug",
    icon: "i-bug",
    channel: "bug-hunt",
    entry: "repro-agent",
    blurb: "Repro Agent reproduces it in a browser; Hackathon Agent drafts one bug-fix run; people approve the run.",
    approver: "The people on the run's approval card (owners and admins of the channel).",
    outcome: "The fix team builds it in #bug-fix and reports back once verified live.",
    stages: [
      ["sent", "Sent", "queued"],
      ["repro", "Reproduce", "working"],
      ["draft", "Draft the run", "working"],
      ["card", "Run card", "needs"],
      ["fix", "Fix in #bug-fix", "working"],
      ["verified", "Verified live", "done"],
    ],
    on: { reproduced: "draft", mr: "draft", card: "card", merged: "fix", verified: "verified", "not-reproduced": "repro" },
  },
  canon: {
    id: "canon",
    name: "Canon rule",
    icon: "i-scroll",
    channel: "canon",
    entry: "canon-lead",
    blurb: "Canon Lead researches it, BA or Tech Agent drafts it, reviewers check every head, and people ratify it.",
    approver: "The proposer approves; a HIGH change needs a second person.",
    outcome: "Machine Agent merges the ratified head; its publisher lane publishes the document.",
    stages: [
      ["sent", "Sent", "queued"],
      ["frame", "Frame", "working"],
      ["rounds", "Rounds", "working"],
      ["draft", "Draft MR", "working"],
      ["reviews", "Reviews", "working"],
      ["card", "Ratify card", "needs"],
      ["merge", "Merge", "shipping"],
      ["published", "Published", "done"],
    ],
    on: {
      frame: "frame",
      r1: "rounds",
      r2: "rounds",
      "canon-brief": "rounds",
      mr: "draft",
      draft: "draft",
      "review-pass": "reviews",
      "review-blocked": "draft",
      card: "card",
      merged: "merge",
      published: "published",
    },
  },
  hackathons: {
    id: "hackathons",
    name: "Hackathons",
    icon: "i-rocket",
    channel: "hackathons",
    entry: "hackathon-lead",
    blurb: "Hackathon Lead researches the run and hands the preview to the BA or Tech Agent named in the request.",
    approver: "The people on the run's approval card.",
    outcome: "Machine Agent hands an approved run to #implementation.",
    stages: [
      ["sent", "Sent", "queued"],
      ["research", "Research", "working"],
      ["draft", "Draft and review", "working"],
      ["card", "Run card", "needs"],
      ["merge", "Freeze and merge", "shipping"],
      ["handoff", "Handed off", "done"],
    ],
    on: {
      frame: "research",
      r1: "research",
      r2: "research",
      draft: "draft",
      mr: "draft",
      card: "card",
      merged: "merge",
      handed: "handoff",
      "card-rejected": "draft",
    },
  },
  plan: {
    id: "plan",
    name: "Rollout plan",
    icon: "i-map",
    channel: "plan",
    entry: "plan-agent",
    blurb: "Plan Agent drafts steps from the repository and maintains #plan's roadmap canvas. People act on the steps.",
    approver: "Nobody approves a plan; a blocked step needs the person it names.",
    outcome: "The plan's bar turns green on the canvas and stays for 7 days.",
    stages: [
      ["sent", "Sent", "queued"],
      ["drafted", "Drafted", "working"],
      ["now", "In progress", "working"],
      ["done", "Done", "done"],
    ],
    on: { "plan-todo": "drafted", "plan-now": "now", "plan-blocked": "now", "plan-done": "done" },
  },
  discovery: {
    id: "discovery",
    name: "Discovery cycle",
    icon: "i-compass",
    channel: "discovery",
    entry: "discovery-lead",
    budget: 48,
    blurb: "Every four hours Discovery Lead opens a cycle that ends in one sourced proposal for a person to decide on.",
    approver: "Any person in the channel: reply accepted, rejected, or done with a reason.",
    outcome: "The decision becomes the proposal's status; Discovery Critic holds rejected ideas to new evidence.",
    stages: [
      ["cycle", "Cycle", "working"],
      ["scan", "Scan + audit", "working"],
      ["shortlist", "Shortlist", "working"],
      ["debate", "Debate", "working"],
      ["draft", "Draft", "working"],
      ["proposal", "Proposal", "needs"],
      ["decided", "Decided", "done"],
    ],
    on: { cycle: "cycle", scan: "scan", shortlist: "shortlist", stake: "debate", draft: "draft", proposal: "proposal", decide: "decided" },
  },
  ask: {
    id: "ask",
    name: "Ask an agent",
    icon: "i-msg",
    channel: null,
    entry: null,
    blurb: "A direct question to one agent: Monitor Agent about an incident, Infra Operator about a pipeline, or Canon Agent about rules.",
    approver: "Nobody: the answer is the result.",
    outcome: "Done when the agent has answered and stays quiet for 15 minutes, or when you mark it answered.",
    stages: [
      ["sent", "Sent", "queued"],
      ["answering", "Answering", "working"],
      ["answered", "Answered", "done"],
    ],
    on: { agent: "answering", ask: "answering", resolved: "answered" },
    quiet: { from: "answering", to: "answered", hours: 0.25 },
  },
  requirement: {
    id: "requirement",
    name: "Requirement",
    icon: "i-file",
    channel: "requirements",
    entry: "requirement-lead",
    blurb: "Requirement Lead and its critics shape a feature request; the requester approves the gate card before handoff.",
    approver: "The requester.",
    outcome: "An approved requirement is handed to #canon.",
    stages: [
      ["sent", "Sent", "queued"],
      ["shape", "Shape", "working"],
      ["card", "Requirement card", "needs"],
      ["handoff", "Hand-off", "shipping"],
      ["canon", "In #canon", "done"],
    ],
    on: { agent: "shape", card: "card", handed: "canon" },
  },
  fixrun: {
    id: "fixrun",
    name: "Fix run",
    icon: "i-merge",
    channel: "bug-fix",
    entry: "lead-agent",
    blurb: "Lead Agent coordinates Architect, Coder, and QA Agents on one bug-fix run; merges require level-based approvals.",
    approver: "MEDIUM needs one owner or admin; HIGH needs two different people.",
    outcome: "The fix lane merges, reports back, and the reporter hears the result.",
    stages: [
      ["sent", "Started", "working"],
      ["design", "Design", "working"],
      ["code", "Code", "working"],
      ["qa", "QA", "working"],
      ["card", "Merge review", "needs"],
      ["merge", "Merge", "shipping"],
      ["done", "Done", "done"],
    ],
    on: { agent: null, design: "design", mr: "code", "qa-pass": "qa", card: "card", merged: "merge", verified: "done" },
  },
  remediation: {
    id: "remediation",
    name: "Remediation",
    icon: "i-wrench",
    channel: "monitoring",
    entry: null,
    blurb: "Automated alert remediation: agents diagnose failing checks, open merge requests, and verify fixes before closing.",
    approver: "Channel owners and admins approve gate cards or resolve the thread root to close partial remediations.",
    outcome: "Tracked remediation items are merged, applied, and verified, or resolved on the thread root.",
    stages: [
      ["sent", "Opened", "queued"],
      ["triage", "Triage", "working"],
      ["fix", "Fixing", "working"],
      ["review", "Review", "working"],
      ["card", "Approval card", "needs"],
      ["apply", "Applying", "shipping"],
      ["done", "Resolved", "done"],
    ],
    on: { mr: "fix", "review-pass": "review", card: "card", merged: "apply", resolved: "done" },
  },
  incident: {
    id: "incident",
    name: "Incident",
    icon: "i-alert",
    channel: "monitoring",
    entry: null,
    blurb: "Automated incident triage: monitor agents gather diagnostics and escalate high-severity alerts to channel owners and admins.",
    approver: "Channel owners and admins acknowledge or close the incident by resolving the thread root.",
    outcome: "Incident is acknowledged, mitigated, and resolved on the thread root.",
    stages: [
      ["sent", "Alerted", "queued"],
      ["triage", "Triage", "working"],
      ["ack", "Needs acknowledgement", "needs"],
      ["mitigating", "Mitigating", "working"],
      ["done", "Resolved", "done"],
    ],
    on: { agent: "triage", resolved: "done" },
  },
} as const satisfies Record<TemplateId, TemplateInfo>;

export const PUBLIC_TEMPLATES: readonly TemplateId[] = ["brainstorm", "agent", "bug", "plan", "canon", "hackathons", "ask"];

export const TASK_KINDS: Readonly<Record<TaskKindId, TaskKindInfo>> = {
  brainstorm: { id: "brainstorm", name: "Brainstorm", icon: "i-bulb", channel: "brainstorm", entry: "brainstorm-lead" },
  canon: { id: "canon", name: "Canon", icon: "i-scroll", channel: "canon", entry: "canon-lead" },
  hackathons: { id: "hackathons", name: "Hackathons", icon: "i-rocket", channel: "hackathons", entry: "hackathon-lead" },
  implementation: { id: "implementation", name: "Implementation", icon: "i-merge", channel: "implementation", entry: "lead-agent" },
  bug: { id: "bug", name: "Bug Hunt", icon: "i-bug", channel: "bug-hunt", entry: "repro-agent" },
  ask: { id: "ask", name: "Ask an agent", icon: "i-msg", channel: null, entry: null },
};

export const REASONS: Readonly<Record<ReasonType, ReasonInfo>> = {
  approve: { label: "Approve", icon: "i-check", verb: "Review" },
  answer: { label: "Answer", icon: "i-reply", verb: "Answer" },
  publish: { label: "Say publish", icon: "i-rocket", verb: "Review" },
  decide: { label: "Decide", icon: "i-compass", verb: "Decide" },
  nudge: { label: "Nudge", icon: "i-hand", verb: "Nudge" },
  retry: { label: "Retry", icon: "i-refresh", verb: "Retry" },
  unblock: { label: "Unblock", icon: "i-alert", verb: "Open" },
};

const IN_THREAD_ONLY = /\bin the thread\b|\bto the thread\b|\ban answer to a question\b/i;

/** True when a channel's `people:` rule allows a person to open a new task thread with that agent. */
export function canStart(rule: string): boolean {
  return !IN_THREAD_ONLY.test(rule);
}

const BY_ENTRY: Readonly<Record<string, TemplateId>> = {
  "brainstorm-lead": "brainstorm",
  "agent-lead": "agent",
  "plan-agent": "plan",
  "repro-agent": "bug",
};

const CANON_ENTRIES: ReadonlySet<string> = new Set(["canon-lead", "ba-agent", "tech-agent"]);

/** Infers the workflow template for an entry agent in a channel slug. */
export function templateOf(entry: string, slug: string): TemplateId {
  if (slug === "canon" && CANON_ENTRIES.has(entry)) {
    return "canon";
  }
  if (slug === "hackathons" && entry === "hackathon-lead") {
    return "hackathons";
  }
  return Object.hasOwn(BY_ENTRY, entry) ? (BY_ENTRY[entry] ?? "ask") : "ask";
}

export const HACKATHON_DRAFTER_HINT = "Mention one drafter in your message, @BA Agent or @Tech Agent.";

/** Named drafter IDs mentioned in a hackathon request (`@BA Agent` -> `ba-agent`, `@Tech Agent` -> `tech-agent`). */
export function hackathonDrafters(message: string): string[] {
  const matches = message.matchAll(/(?<![\p{L}\p{N}_@])@(BA|Tech) Agent(?![\p{L}\p{N}_-])/gu);
  return [...new Set(Array.from(matches, (match) => (match[1] === "BA" ? "ba-agent" : "tech-agent")))];
}

export type AgentStatusKind = "down" | "working" | "idle" | "away" | "key";

export interface AgentStatus {
  kind: AgentStatusKind;
  label: string;
}

/** Summarizes an agent's live operational state from presence, active tasks, and agent kind. */
export function agentStatus(agent: Pick<AgentView, "presence" | "tasks" | "kind">): AgentStatus {
  if (agent.presence === "offline") {
    return { kind: "down", label: "Down" };
  }
  if (agent.tasks.length > 0) {
    return { kind: "working", label: "Working" };
  }
  if (agent.presence === "online") {
    return { kind: "idle", label: "Idle" };
  }
  if (agent.presence === "away") {
    return { kind: "away", label: "Away" };
  }
  return { kind: "key", label: agent.kind === "machine" ? "Machine" : "Key" };
}

/** Splits stored draft markdown into first-line title and trimmed body. */
export function splitDraftBody(text = ""): { title: string; body: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const [title = "", ...rest] = normalized.split("\n");
  return { title, body: rest.join("\n").trim() };
}

/** Generates a 16-character base64url draft ID matching `/^[\w-]{16}$/` that never starts with `-`. */
export function generateDraftId(): string {
  for (;;) {
    const id = randomBytes(12).toString("base64url");
    if (!id.startsWith("-")) {
      return id;
    }
  }
}

const HEX64 = /^[0-9a-f]{64}$/i;
const HEX_PREFIX = /^[0-9a-f]{8,63}$/i;

/**
 * Resolves a task reference (`INF-8`, full 64-hex `root`, or unique >=8-char hex prefix) against a task list.
 */
export function resolveTaskRef(ref: string, tasks: readonly TaskSummary[]): TaskSummary {
  const trimmed = ref.trim();
  if (trimmed === "") {
    throw new CliError("Task reference cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const lower = trimmed.toLowerCase();

  const byKey = tasks.filter((task) => task.key.toLowerCase() === lower);
  if (byKey.length === 1) {
    const match = byKey[0];
    if (match !== undefined) {
      return match;
    }
  }
  if (byKey.length > 1) {
    const candidates = byKey.map((task) => `${task.community}:${task.key} (${task.root.slice(0, 8)})`).join(", ");
    throw new CliError(`Ambiguous task reference '${trimmed}'; matches: ${candidates}. Specify --community or a full root ID.`, {
      exitCode: EXIT_VALIDATION,
      payload: { ok: false, error: "ambiguous_task_ref", message: `Ambiguous task reference '${trimmed}'.` },
    });
  }

  if (HEX64.test(trimmed)) {
    const byRoot = tasks.filter((task) => task.root.toLowerCase() === lower);
    if (byRoot.length === 1) {
      const match = byRoot[0];
      if (match !== undefined) {
        return match;
      }
    }
    if (byRoot.length > 1) {
      const candidates = byRoot.map((task) => `${task.community}:${task.key}`).join(", ");
      throw new CliError(`Ambiguous task root '${trimmed}'; matches: ${candidates}. Specify --community.`, {
        exitCode: EXIT_VALIDATION,
        payload: { ok: false, error: "ambiguous_task_ref", message: `Ambiguous task root '${trimmed}'.` },
      });
    }
  } else if (HEX_PREFIX.test(trimmed)) {
    const byPrefix = tasks.filter((task) => task.root.toLowerCase().startsWith(lower));
    if (byPrefix.length === 1) {
      const match = byPrefix[0];
      if (match !== undefined) {
        return match;
      }
    }
    if (byPrefix.length > 1) {
      const candidates = byPrefix.map((task) => `${task.key} (${task.root.slice(0, 12)})`).join(", ");
      throw new CliError(`Ambiguous task prefix '${trimmed}'; matches: ${candidates}. Provide more hex characters.`, {
        exitCode: EXIT_VALIDATION,
        payload: { ok: false, error: "ambiguous_task_ref", message: `Ambiguous task prefix '${trimmed}'.` },
      });
    }
  }

  throw new CliError(`Task not found: ${trimmed}`, {
    exitCode: EXIT_RUNTIME,
    payload: { ok: false, error: "not_found", status: 404, message: `Task not found: ${trimmed}` },
  });
}

/** Resolves a channel by UUID or slug (with or without leading `#`). */
export function resolveChannel(selector: string, channels: readonly ChannelView[]): ChannelView {
  const trimmed = selector.trim();
  if (trimmed === "") {
    throw new CliError("Channel selector cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const byId = channels.find((channel) => channel.id === trimmed);
  if (byId !== undefined) {
    return byId;
  }
  const slug = trimmed.replace(/^#/, "").toLowerCase();
  const bySlug = channels.filter((channel) => channel.slug.toLowerCase() === slug);
  if (bySlug.length === 1) {
    const match = bySlug[0];
    if (match !== undefined) {
      return match;
    }
  }
  if (bySlug.length > 1) {
    const ids = bySlug.map((channel) => channel.id).join(", ");
    throw new CliError(`Ambiguous channel '#${slug}'; pass channel ID (${ids}).`, {
      exitCode: EXIT_VALIDATION,
      payload: { ok: false, error: "ambiguous_channel", message: `Ambiguous channel '#${slug}'.` },
    });
  }
  throw new CliError(`Channel not found: ${trimmed}`, {
    exitCode: EXIT_RUNTIME,
    payload: { ok: false, error: "not_found", status: 404, message: `Channel not found: ${trimmed}` },
  });
}

/** Resolves an agent by ID, display name (case-insensitive, optional leading `@`), or 64-hex pubkey. */
export function resolveAgent(selector: string, agents: readonly AgentView[]): AgentView {
  const trimmed = selector.trim();
  if (trimmed === "") {
    throw new CliError("Agent selector cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const lower = trimmed.toLowerCase();
  const withoutAt = lower.replace(/^@/, "");

  const byId = agents.filter((agent) => agent.id.toLowerCase() === withoutAt);
  if (byId.length === 1) {
    const match = byId[0];
    if (match !== undefined) {
      return match;
    }
  }
  if (byId.length > 1) {
    throw new CliError(`Ambiguous agent ID '${trimmed}'.`, { exitCode: EXIT_VALIDATION });
  }

  const byName = agents.filter((agent) => agent.name.toLowerCase() === withoutAt);
  if (byName.length === 1) {
    const match = byName[0];
    if (match !== undefined) {
      return match;
    }
  }
  if (byName.length > 1) {
    const ids = byName.map((agent) => agent.id).join(", ");
    throw new CliError(`Ambiguous agent name '${trimmed}'; matches: ${ids}.`, { exitCode: EXIT_VALIDATION });
  }

  if (HEX64.test(trimmed)) {
    const byPubkey = agents.filter((agent) => agent.pubkey?.toLowerCase() === lower);
    if (byPubkey.length === 1) {
      const match = byPubkey[0];
      if (match !== undefined) {
        return match;
      }
    }
    if (byPubkey.length > 1) {
      throw new CliError(`Ambiguous agent pubkey '${trimmed}'.`, { exitCode: EXIT_VALIDATION });
    }
  }

  throw new CliError(`Agent not found: ${trimmed}`, {
    exitCode: EXIT_RUNTIME,
    payload: { ok: false, error: "not_found", status: 404, message: `Agent not found: ${trimmed}` },
  });
}

export type ActionPostKind =
  | "approve"
  | "reject"
  | "reply"
  | "publish"
  | "change"
  | "accepted"
  | "rejected"
  | "done"
  | "nudge"
  | "retry"
  | "unblocked";

export interface NameResolver {
  name(idOrPubkey: string): string;
  pubkeyOf(community: string, idOrPubkey: string): string | undefined;
}

/** Builds a `NameResolver` from a community's agents and people lists. */
export function createNameResolver(
  agents: readonly AgentView[],
  people: readonly PersonView[] = [],
  community?: string,
): NameResolver {
  const byKey = new Map<string, string>();
  const pubkeyById = new Map<string, string>();
  for (const person of people) {
    byKey.set(person.pubkey.toLowerCase(), person.name);
  }
  for (const agent of agents) {
    byKey.set(agent.id.toLowerCase(), agent.name);
    if (agent.pubkey !== null) {
      byKey.set(agent.pubkey.toLowerCase(), agent.name);
      pubkeyById.set(agent.id.toLowerCase(), agent.pubkey);
      pubkeyById.set(agent.pubkey.toLowerCase(), agent.pubkey);
    }
  }
  return {
    name(idOrPubkey: string): string {
      const found = byKey.get(idOrPubkey.toLowerCase());
      if (found !== undefined) {
        return found;
      }
      if (HEX64.test(idOrPubkey)) {
        return idOrPubkey.slice(0, 8);
      }
      return idOrPubkey
        .replaceAll("-", " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
    },
    pubkeyOf(targetCommunity: string, idOrPubkey: string): string | undefined {
      if (community !== undefined && targetCommunity !== community) {
        return undefined;
      }
      const found = pubkeyById.get(idOrPubkey.toLowerCase());
      if (found !== undefined) {
        return found;
      }
      return HEX64.test(idOrPubkey) ? idOrPubkey.toLowerCase() : undefined;
    },
  };
}

export interface ComposedActionPost {
  kind: ActionPostKind;
  endpoint: "approve" | "reject" | "messages";
  text: string;
  to: string;
  needsText: boolean;
  mentions: string[];
  cardId?: string;
  unavailable?: string;
}

const NO_MENTION_ACTIONS: ReadonlySet<ActionPostKind> = new Set(["approve", "reject", "accepted", "rejected", "done"]);

/**
 * Composes the exact message or gate payload for a task action, mirroring the board UI's confirmation composer.
 */
export function composeActionPost(
  kind: ActionPostKind,
  task: Pick<TaskSummary, "community" | "root">,
  reason: TaskReason,
  names: NameResolver,
  text = "",
): ComposedActionPost {
  const agent = names.name(reason.by);
  const card = `${agent}'s card`;
  const typed = text.trim();
  const recipientPubkey = names.pubkeyOf(task.community, reason.by);
  const mentions = recipientPubkey === undefined ? [] : [recipientPubkey];
  const unavailable =
    !NO_MENTION_ACTIONS.has(kind) && recipientPubkey === undefined ? `${agent} has no profile on the relay yet.` : undefined;

  let composed: ComposedActionPost;
  switch (kind) {
    case "approve":
      composed = {
        kind,
        endpoint: "approve",
        text: "approve",
        to: card,
        needsText: false,
        mentions: [],
        cardId: reason.cardId ?? "",
      };
      break;
    case "reject":
      composed = {
        kind,
        endpoint: "reject",
        text: `reject: ${typed === "" ? "<what must change>" : typed}`,
        to: card,
        needsText: true,
        mentions: [],
        cardId: reason.cardId ?? "",
      };
      break;
    case "reply":
    case "change":
    case "unblocked": {
      const placeholder = kind === "reply" ? "<your answer>" : kind === "change" ? "<the change>" : "<what you did>";
      composed = {
        kind,
        endpoint: "messages",
        text: `@${agent} ${typed === "" ? placeholder : typed}`,
        to: "the thread",
        needsText: true,
        mentions,
      };
      break;
    }
    case "publish":
      composed = {
        kind,
        endpoint: "messages",
        text: `@${agent} publish`,
        to: "the thread",
        needsText: false,
        mentions,
      };
      break;
    case "nudge": {
      const blockedName = reason.blocked !== undefined && reason.until !== undefined ? names.name(reason.blocked) : null;
      const bodyText =
        blockedName !== null && reason.until !== undefined
          ? `@${agent} ${blockedName} cannot answer before ${new Date(reason.until * 1000).toUTCString().slice(5, 22)} UTC (its quota is used up): please go on without it.`
          : `@${agent} the round has gone quiet: please go on.`;
      composed = {
        kind,
        endpoint: "messages",
        text: bodyText,
        to: "the thread",
        needsText: false,
        mentions,
      };
      break;
    }
    case "retry":
      composed = {
        kind,
        endpoint: "messages",
        text: `@${agent} please retry your last turn.`,
        to: "the thread",
        needsText: false,
        mentions,
      };
      break;
    case "accepted":
    case "rejected":
    case "done":
      composed = {
        kind,
        endpoint: "messages",
        text: `${kind}: ${typed === "" ? "<a reason>" : typed}`,
        to: "the proposal",
        needsText: true,
        mentions: [],
      };
      break;
  }

  return unavailable === undefined ? composed : { ...composed, unavailable };
}

export interface PreflightNewTaskInput {
  community: string;
  title: string;
  body?: string;
  kind?: TaskKindId;
  channel?: string;
  entry?: string;
  channels: readonly ChannelView[];
  agents: readonly AgentView[];
  tasks?: readonly TaskSummary[];
  delivery?: DraftDelivery;
}

export interface PreflightEntry {
  id: string;
  name: string;
  rule: string;
  pubkey: string | null;
}

export interface PreflightNewTaskResult {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  previewText: string;
  channel: ChannelView | null;
  entry: PreflightEntry | null;
  template: TemplateInfo | null;
  additionalMentions: string[];
}

function titleCaseId(id: string): string {
  return id.replaceAll("-", " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Validates and previews a new task submission before sending, mirroring the board composer's preflight rules.
 */
export function preflightNewTask(input: PreflightNewTaskInput): PreflightNewTaskResult {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const additionalMentions: string[] = [];

  const cleanTitle = input.title.trim();
  const cleanBody = (input.body ?? "").trim();
  if (cleanTitle === "") {
    blockers.push("Title is required.");
  }

  const delivery = input.delivery;
  const workflow = input.kind !== undefined && Object.hasOwn(TASK_KINDS, input.kind) ? TASK_KINDS[input.kind] : undefined;

  let resolvedChannel: ChannelView | null = null;
  if (delivery !== undefined) {
    resolvedChannel = input.channels.find((ch) => ch.id === delivery.channel) ?? null;
    if (resolvedChannel === null) {
      blockers.push(`Original delivery channel '${delivery.channel}' is unavailable in ${input.community}.`);
    }
  } else if (workflow !== undefined && workflow.channel !== null) {
    resolvedChannel = input.channels.find((ch) => ch.slug === workflow.channel) ?? null;
    if (resolvedChannel === null) {
      blockers.push(`Channel #${workflow.channel} is unavailable in ${input.community}.`);
    }
  } else if (input.channel !== undefined && input.channel.trim() !== "") {
    const trimmed = input.channel.trim();
    const slug = trimmed.replace(/^#/, "").toLowerCase();
    resolvedChannel = input.channels.find((ch) => ch.id === trimmed || ch.slug.toLowerCase() === slug) ?? null;
    if (resolvedChannel === null) {
      blockers.push(`Channel '${trimmed}' is unavailable in ${input.community}.`);
    }
  } else {
    blockers.push("Choose a task kind or channel.");
  }

  const fixedChannel = workflow?.channel ?? null;
  const fixedEntry = workflow?.entry ?? null;
  if (delivery === undefined && workflow !== undefined && fixedChannel !== null && fixedEntry !== null) {
    let fixedMismatch = false;
    if (input.channel !== undefined && input.channel.trim() !== "") {
      const rawCh = input.channel.trim();
      const chSlug = rawCh.replace(/^#/, "").toLowerCase();
      const channelMatches =
        chSlug === fixedChannel.toLowerCase() || (resolvedChannel !== null && rawCh === resolvedChannel.id);
      if (!channelMatches) {
        fixedMismatch = true;
      }
    }
    if (input.entry !== undefined && input.entry.trim() !== "") {
      const wanted = input.entry.trim().replace(/^@/, "").toLowerCase();
      const workflowAgent = input.agents.find((a) => a.id.toLowerCase() === fixedEntry.toLowerCase());
      const entryMatches =
        wanted === fixedEntry.toLowerCase() ||
        wanted === (workflowAgent?.name ?? titleCaseId(fixedEntry)).toLowerCase();
      if (!entryMatches) {
        fixedMismatch = true;
      }
    }
    if (fixedMismatch) {
      blockers.push(`${workflow.name} uses its assigned lead in #${fixedChannel}.`);
    }
  }

  let entryId: string | undefined;
  let entryRule: string | undefined;
  if (resolvedChannel !== null) {
    const peopleEntries = Object.entries(resolvedChannel.people);
    const eligible = peopleEntries.filter(([, rule]) => canStart(rule));

    if (delivery !== undefined) {
      entryId = delivery.entry;
      entryRule = Object.hasOwn(resolvedChannel.people, entryId) ? resolvedChannel.people[entryId] : undefined;
    } else if (workflow !== undefined && workflow.entry !== null) {
      entryId = workflow.entry;
      entryRule = Object.hasOwn(resolvedChannel.people, entryId) ? resolvedChannel.people[entryId] : undefined;
    } else if (input.entry !== undefined && input.entry.trim() !== "") {
      const wanted = input.entry.trim().replace(/^@/, "").toLowerCase();
      const matchedAgent = input.agents.find((a) => a.id.toLowerCase() === wanted || a.name.toLowerCase() === wanted);
      const targetId = matchedAgent?.id ?? wanted;
      const found = peopleEntries.find(([id]) => id.toLowerCase() === targetId.toLowerCase());
      entryId = found?.[0] ?? targetId;
      entryRule = found?.[1];
    } else if (eligible.length === 1) {
      const only = eligible[0];
      entryId = only?.[0];
      entryRule = only?.[1];
    } else {
      blockers.push(`Choose an entry agent for #${resolvedChannel.slug}.`);
    }
  }

  const matchedAgent = entryId === undefined ? undefined : input.agents.find((a) => a.id === entryId);
  const entryName = matchedAgent?.name ?? (entryId === undefined ? undefined : titleCaseId(entryId));
  const resolvedEntry: PreflightEntry | null =
    entryId !== undefined && entryName !== undefined && entryRule !== undefined
      ? { id: entryId, name: entryName, rule: entryRule, pubkey: matchedAgent?.pubkey ?? null }
      : null;

  const isImplementation = input.kind === "implementation" && delivery === undefined;
  if (isImplementation) {
    blockers.push("Implementation tasks are started by handoff from an approved hackathon run.");
  }

  const template: TemplateInfo | null =
    resolvedChannel !== null && resolvedEntry !== null ? TEMPLATES[templateOf(resolvedEntry.id, resolvedChannel.slug)] : null;

  const message = `${cleanTitle === "" ? "<the title>" : cleanTitle}${cleanBody !== "" ? `\n\n${cleanBody}` : ""}`;
  const previewText = isImplementation
    ? "Waiting for an approved hackathon"
    : `@${entryName ?? "..."} ${message}`;

  if (resolvedChannel !== null && entryId !== undefined && entryRule === undefined) {
    blockers.push(`${entryName ?? entryId} is not configured in #${resolvedChannel.slug}.`);
  }

  if (resolvedChannel !== null && resolvedEntry !== null) {
    if (!canStart(resolvedEntry.rule)) {
      blockers.push(`${resolvedEntry.name} takes replies in an existing thread.`);
    } else if (delivery === undefined && !isImplementation) {
      if (matchedAgent?.pubkey === null || matchedAgent?.pubkey === undefined) {
        blockers.push(`${resolvedEntry.name} has no profile on the relay yet.`);
      } else if (matchedAgent.presence === "offline") {
        blockers.push(`${matchedAgent.name} is down. Send it once the agent is back.`);
      } else if (template?.id === "hackathons") {
        const [drafter, second] = hackathonDrafters(message);
        if (drafter === undefined || second !== undefined) {
          blockers.push(HACKATHON_DRAFTER_HINT);
        } else {
          const drafterAgent = input.agents.find((a) => a.id === drafter && a.pubkey !== null);
          if (!Object.hasOwn(resolvedChannel.people, drafter) || drafterAgent?.pubkey === undefined || drafterAgent.pubkey === null) {
            blockers.push("The named drafter is unavailable in #hackathons.");
          } else {
            additionalMentions.push(drafterAgent.pubkey);
          }
        }
      }

      const applying = (input.tasks ?? []).find((task) => task.stage === "apply" && task.col === "shipping");
      if (applying !== undefined) {
        warnings.push(`An apply of ${input.community} is running (${applying.key}). The agent may miss this mention.`);
      } else if (matchedAgent?.presence === "unknown") {
        warnings.push(`${matchedAgent.name} has no recent presence. Check the relay if you need a live response.`);
      }
    }
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    previewText,
    channel: resolvedChannel,
    entry: resolvedEntry,
    template,
    additionalMentions,
  };
}
