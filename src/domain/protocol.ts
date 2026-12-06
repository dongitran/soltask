import type { AgentView, NostrEvent, RiskLevel, TaskSummary } from "../types.js";
import { shellQuoteArg } from "../util.js";
import { PROGRAM } from "../version.js";

export type CardKind = "brainstorm-card" | "canon-card" | "merge-review" | "requirement-card" | "design-card";

export const CARD_TAGS: readonly CardKind[] = [
  "brainstorm-card",
  "canon-card",
  "merge-review",
  "requirement-card",
  "design-card",
];

const CARD_TAG_SET: ReadonlySet<string> = new Set(CARD_TAGS);
const CARD_LEVELS: ReadonlySet<string> = new Set(["STANDARD", "HIGH", "MEDIUM"]);
const HEX64_LOWER = /^[0-9a-f]{64}$/;

/** First-line protocol forms pinned by agent prompts and machine code, most specific first. */
export const FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^🧭 FRAME/u, "frame"],
  [/^📋 ROUND 2/u, "r2"],
  [/^📋 ROUND 3/u, "r3"],
  [/^🛑 STOP/u, "stop"],
  [/^💡 BRIEF/u, "brief"],
  [/^🔐 BRIEF CHECK/u, "briefcheck"],
  [/^🖼️ /u, "diagram"],
  [/^💭 IDEAS|^🔎 RESEARCH/u, "r1"],
  [/^📝 Saving/u, "saving"],
  [/^📁 Saved/u, "saved"],
  [/^↩️/u, "revise"],
  [/^⛔ Brief v\d+ is not offered/u, "refused"],
  [/^⚠️ I couldn.t process/u, "acp-failed"],
  [/^📤 Publish request/u, "publish-request"],
  [/^✅ Counted/u, "counted"],
  [/^✅ Merged|^🔀 Merged/u, "merged"],
  [/^▶️/u, "applying"],
  [/^🚀 Deployed/u, "deployed"],
  [/^⛔ Cannot publish/u, "cannot-publish"],
  [/^🔁 MR/u, "rework"],
  [/^❌ (?!Not reproduced)/u, "failed"],
  [/^🗑️/u, "closed"],
  [/^✅ PASS/u, "review-pass"],
  [/^⛔ CI BLOCKED/u, "ci-blocked"],
  [/^⛔ BLOCKED/u, "review-blocked"],
  [/^MR !\d+ ready/u, "mr"],
  [/^@Infra Reviewer Please review/u, "review-asked"],
  [/^🧩 /u, "describe"],
  [/^✅ Reproduced/u, "reproduced"],
  [/^❌ Not reproduced/u, "not-reproduced"],
  [/^🔁 Same bug/u, "duplicate"],
  [/^❓ Need info/u, "ask"],
  [/^📑 CANON BRIEF/u, "canon-brief"],
  [/^📣 Published/u, "published"],
  [/^🔭 CYCLE/u, "cycle"],
  [/^🌐 SCAN|^🔬 AUDIT/u, "scan"],
  [/^📋 SHORTLIST/u, "shortlist"],
  [/^🗳️|^📋 DEBATE/u, "stake"],
  [/^📝 DRAFT/u, "draft"],
  [/^📌 PROPOSAL/u, "proposal"],
  [/^⏹ NO PROPOSAL/u, "no-proposal"],
  [/^🗺️ .*· todo/u, "plan-todo"],
  [/^🗺️ .*· now/u, "plan-now"],
  [/^🗺️ .*· blocked/u, "plan-blocked"],
  [/^🗺️ .*· done/u, "plan-done"],
  [/^📐 DESIGN/u, "design"],
  [/^✅ QA PASS/u, "qa-pass"],
  [/^🟢 Verified/u, "verified"],
  [/^📨 Handed/u, "handed"],
  [/^🚨\s*(?:ESCALAT|WATCHDOG)|^⚠️\s*(?:WATCHDOG|STALL)/iu, "wd-escalate"],
  [/^(📊|⚔️|❓ ASK|💬|🥊|🛡️|🔍|🔀 PROPOSAL|🔐|🧪|✅ DONE)/u, "debate"],
];

/** Event signals considered operational failures (matching task-board Activity `FAILURES` + live extensions). */
export const ACTIVITY_FAILURES: ReadonlySet<string> = new Set([
  "acp-failed",
  "failed",
  "refused",
  "cannot-publish",
  "plan-blocked",
  "ci-blocked",
  "wd-escalate",
  "review-blocked",
  "card-rejected",
]);

/** Event signals shown under `--type cards` ("Cards and decisions" in task-board Activity). */
export const ACTIVITY_DECISIONS: ReadonlySet<string> = new Set(["card", "approve", "reject", "decide"]);

export interface ProtocolContext {
  isPerson: (pubkey: string) => boolean;
  isMachine: (pubkey: string) => boolean;
  agentNames: readonly string[];
}

export interface EventSignal {
  sig: string;
  card?: CardKind;
  level?: RiskLevel | "STANDARD";
  word?: "accepted" | "rejected" | "done";
}

const mentionPatterns = new WeakMap<readonly string[], RegExp | null>();

/** Strips leading `@Agent Name` mentions from a person's reply (longest name first). */
export function stripMention(text: string, names: readonly string[]): string {
  let re = mentionPatterns.get(names);
  if (re === undefined) {
    const alternatives = [...new Set(names)]
      .filter((name) => name !== "")
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    re = alternatives.length > 0 ? new RegExp(`^(?:@(?:${alternatives.join("|")})[\\s,:]*)+`, "u") : null;
    mentionPatterns.set(names, re);
  }
  return (re === null ? text : text.replace(re, "")).trim();
}

/** Thread root ID of an event (`root`-marked `e` tag, else `reply`-marked `e` tag, else the event itself). */
export function threadRoot(ev: Pick<NostrEvent, "id" | "tags">): string {
  const refs = ev.tags.filter((tag) => tag[0] === "e" && typeof tag[1] === "string" && HEX64_LOWER.test(tag[1]));
  const root = refs.find((tag) => tag[3] === "root");
  if (root?.[1] !== undefined) {
    return root[1];
  }
  const reply = refs.find((tag) => tag[3] === "reply");
  if (reply?.[1] !== undefined) {
    return reply[1];
  }
  return ev.id;
}

/** Card tag names present on a Nostr event. */
export function protocolCardTagsOf(ev: Pick<NostrEvent, "tags">): string[] {
  return ev.tags
    .map((tag) => tag[0])
    .filter((name): name is string => typeof name === "string" && CARD_TAG_SET.has(name));
}

/**
 * Classifies one thread event using the exact pinned first-line rules from task-board's model (`forms.ts`)
 * plus live failure forms (`ci-blocked`, `wd-escalate`, `review-blocked`, `canon-reject`).
 */
export function classifyEvent(ev: Pick<NostrEvent, "id" | "pubkey" | "kind" | "tags" | "content">, ctx: ProtocolContext): EventSignal {
  const card = ev.tags.find((tag) => typeof tag[0] === "string" && CARD_TAG_SET.has(tag[0]));
  if (card !== undefined) {
    const kind = card[0] as CardKind;
    const level = kind === "canon-card" ? card[5] : kind === "merge-review" ? card[4] : undefined;
    if (level !== undefined && CARD_LEVELS.has(level)) {
      return { sig: "card", card: kind, level: level as RiskLevel | "STANDARD" };
    }
    return { sig: "card", card: kind };
  }
  if (ev.tags.some((tag) => tag[0] === "canon-reject")) {
    return { sig: "card-rejected" };
  }
  if (ev.tags.some((tag) => tag[0] === "canon-void")) {
    return { sig: "closed" };
  }
  if (ev.tags.some((tag) => tag[0] === "wd-escalate")) {
    return { sig: "wd-escalate" };
  }
  if (ev.tags.some((tag) => tag[0] === "ci-blocked")) {
    return { sig: "ci-blocked" };
  }
  const person = ctx.isPerson(ev.pubkey);
  if (ev.kind === 9 && ctx.isMachine(ev.pubkey) && ev.tags.some((tag) => tag[0] === "impl-sent")) {
    return { sig: "handed" };
  }
  if (ev.kind === 7) {
    return { sig: person && ev.content === "✅" ? "resolved" : "reaction" };
  }
  const text = ev.content.trim();
  if (person) {
    const words = stripMention(text, ctx.agentNames);
    const isRoot = threadRoot(ev) === ev.id;
    if (/^\/?approve$/i.test(words)) {
      return { sig: "approve" };
    }
    if (/^reject\b/i.test(words)) {
      return { sig: "reject" };
    }
    if (/^publish$/i.test(words)) {
      return { sig: "publish" };
    }
    const decided = /^(accepted|rejected|done)\b/i.exec(words);
    if (decided?.[1] !== undefined && !isRoot) {
      return { sig: "decide", word: decided[1].toLowerCase() as "accepted" | "rejected" | "done" };
    }
    if (/^resolved\b/i.test(words)) {
      return { sig: "resolved" };
    }
    if (!isRoot && words.startsWith("🗑️")) {
      return { sig: "closed" };
    }
    return { sig: isRoot ? "root" : "person" };
  }
  for (const [pattern, sig] of FORMS) {
    if (pattern.test(text)) {
      return { sig };
    }
  }
  if (ev.tags.some((tag) => tag[0] === "p" && typeof tag[1] === "string" && ctx.isPerson(tag[1]))) {
    return { sig: "ask" };
  }
  return { sig: "agent" };
}

export interface ActivityClassification {
  signal: string;
  isCard: boolean;
  isFailure: boolean;
  isPerson: boolean;
  cardTags: string[];
}

/** Classifies an activity feed item identically to task-board's Activity view (`Activity.tsx` / `ActivityRow.tsx`). */
export function classifyActivityEvent(
  ev: Pick<NostrEvent, "id" | "pubkey" | "kind" | "tags" | "content">,
  ctx: ProtocolContext,
): ActivityClassification {
  const signal = ev.kind === 7 ? "reaction" : classifyEvent(ev, ctx).sig;
  return {
    signal,
    isCard: ACTIVITY_DECISIONS.has(signal),
    isFailure: ACTIVITY_FAILURES.has(signal),
    isPerson: ctx.isPerson(ev.pubkey),
    cardTags: protocolCardTagsOf(ev),
  };
}

export type AgentStatusKind = "down" | "working" | "idle" | "away" | "key";

export interface AgentStatus {
  kind: AgentStatusKind;
  label: string;
}

/**
 * Summarizes an agent's live operational state from kind, presence, and active tasks.
 * Checks `kind !== "acp"` first so machine/ci/steward keys always report `"key"` even when `presence === "offline"`.
 */
export function agentStatus(agent: Pick<AgentView, "presence" | "tasks" | "kind">): AgentStatus {
  if (agent.kind !== "acp") {
    return { kind: "key", label: agent.kind === "machine" ? "Machine" : "Key" };
  }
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
  return { kind: "key", label: "Key" };
}

function findAgentByActor(actor: string, agents: readonly AgentView[]): AgentView | undefined {
  const lower = actor.toLowerCase();
  return agents.find((agent) => agent.id.toLowerCase() === lower || agent.pubkey?.toLowerCase() === lower);
}

/** Computes the suggested next CLI command for a task with an open reason, or null when not actionable now. */
export function nextCommandForTask(
  task: TaskSummary,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  multiCommunity = false,
  agents: readonly AgentView[] = [],
): string | null {
  const reason = task.reason;
  if (reason === undefined) {
    return null;
  }
  const type = reason.type;
  const canAct =
    task.forMe ||
    type === "nudge" ||
    type === "retry" ||
    (type === "decide" && reason.forWho.includes("*"));
  if (!canAct) {
    return null;
  }
  if (type === "retry" && reason.until !== undefined && reason.until > nowSeconds) {
    return null;
  }
  const prefix = multiCommunity ? `${PROGRAM} -c ${shellQuoteArg(task.community)}` : PROGRAM;
  const keyArg = shellQuoteArg(task.key);
  switch (type) {
    case "approve":
      return `${prefix} approve ${keyArg}`;
    case "answer":
      return `${prefix} answer ${keyArg} --text "<reply>"`;
    case "publish":
      return `${prefix} publish ${keyArg}`;
    case "decide":
      if (task.template === "discovery" || reason.forWho.includes("*")) {
        return `${prefix} decide ${keyArg} <accepted|rejected|done> --reason "<reason>"`;
      }
      return `${prefix} resolve ${keyArg}`;
    case "nudge":
      return `${prefix} nudge ${keyArg}`;
    case "retry":
      return `${prefix} retry ${keyArg}`;
    case "unblock": {
      const byAgent = findAgentByActor(reason.by, agents);
      if (byAgent?.kind.toLowerCase() === "machine") {
        return task.template === "remediation" || task.template === "incident"
          ? `${prefix} resolve ${keyArg}`
          : `${prefix} reply ${keyArg} --text "<note>"`;
      }
      return `${prefix} unblock ${keyArg} --text "<what you did>"`;
    }
  }
}
