import { describe, expect, it, vi } from "vitest";
import {
  COLUMNS,
  HACKATHON_DRAFTER_HINT,
  MAX_EVENT_CONTENT_BYTES,
  OPEN_COLUMNS,
  PRIORITIES,
  REASONS,
  TASK_KINDS,
  TEMPLATES,
  agentStatus,
  canStart,
  composeActionPost,
  createNameResolver,
  generateDraftId,
  hackathonDrafters,
  preflightNewTask,
  resolveAgent,
  resolveTaskRef,
  splitDraftBody,
  templateOf,
  utf8ByteLength,
} from "../src/domain.js";
import {
  ACTIVITY_DECISIONS,
  ACTIVITY_FAILURES,
  classifyActivityEvent,
  classifyEvent,
  stripMention,
  threadRoot,
} from "../src/domain/protocol.js";
import { EXIT_RUNTIME, EXIT_VALIDATION, type CliError } from "../src/errors.js";
import type { AgentView, ChannelView, NostrEvent, TaskReason, TaskSummary } from "../src/types.js";

const PUB_USER = "a".repeat(64);
const PUB_BRAINSTORM = "b".repeat(64);
const PUB_HACKATHON = "c".repeat(64);
const PUB_BA = "d".repeat(64);
const PUB_TECH = "e".repeat(64);
const PUB_AGENT = "f".repeat(64);
const PUB_BLOCKED = "1".repeat(64);

const channels: ChannelView[] = [
  {
    id: "ch-brainstorm",
    slug: "brainstorm",
    visibility: "open",
    people: {
      "brainstorm-lead": "Start a brainstorm session",
      "helper-bot": "Only answers in the thread",
    },
  },
  {
    id: "ch-hackathons",
    slug: "hackathons",
    visibility: "open",
    people: {
      "hackathon-lead": "Start a hackathon run",
      "ba-agent": "Drafts in the thread",
      "tech-agent": "Drafts in the thread",
    },
  },
  {
    id: "ch-general",
    slug: "general",
    visibility: "open",
    people: {
      "agent-lead": "Request an agent",
      "ops-helper": "Ask an operational question",
    },
  },
];

const agents: AgentView[] = [
  {
    id: "brainstorm-lead",
    name: "Brainstorm Lead",
    kind: "acp",
    home: "brainstorm",
    channels: ["brainstorm"],
    description: "Leads brainstorms",
    pubkey: PUB_BRAINSTORM,
    presence: "online",
    tasks: [],
    checked: null,
  },
  {
    id: "hackathon-lead",
    name: "Hackathon Lead",
    kind: "acp",
    home: "hackathons",
    channels: ["hackathons"],
    description: "Leads hackathons",
    pubkey: PUB_HACKATHON,
    presence: "online",
    tasks: [],
    checked: null,
  },
  {
    id: "ba-agent",
    name: "BA Agent",
    kind: "acp",
    home: "hackathons",
    channels: ["hackathons"],
    description: "BA drafter",
    pubkey: PUB_BA,
    presence: "online",
    tasks: [],
    checked: null,
  },
  {
    id: "tech-agent",
    name: "Tech Agent",
    kind: "acp",
    home: "hackathons",
    channels: ["hackathons"],
    description: "Tech drafter",
    pubkey: PUB_TECH,
    presence: "unknown",
    tasks: [],
    checked: null,
  },
  {
    id: "agent-lead",
    name: "Agent Lead",
    kind: "acp",
    home: "general",
    channels: ["general"],
    description: "Agent lead",
    pubkey: PUB_AGENT,
    presence: "offline",
    tasks: [],
    checked: null,
  },
  {
    id: "ops-helper",
    name: "Ops Helper",
    kind: "acp",
    home: "general",
    channels: ["general"],
    description: "Helper with no profile yet",
    pubkey: null,
    presence: "unknown",
    tasks: [],
    checked: null,
  },
];

const tasks: TaskSummary[] = [
  {
    key: "TM-1",
    community: "team",
    root: "1234abcd".repeat(8),
    channel: "ch-brainstorm",
    template: "brainstorm",
    title: "First task",
    requester: PUB_USER,
    col: "needs",
    stage: "card",
    stageLabel: "Save card",
    forMe: true,
    since: 100,
    last: 200,
    agentMsgs: 2,
    ticks: [],
    active: [],
    links: {},
    priority: "normal",
    labels: [],
    version: 1,
  },
  {
    key: "TM-2",
    community: "team",
    root: "1234abef".repeat(8),
    channel: "ch-general",
    template: "agent",
    title: "Second task",
    requester: PUB_USER,
    col: "shipping",
    stage: "apply",
    stageLabel: "Apply",
    forMe: false,
    since: 100,
    last: 200,
    agentMsgs: 2,
    ticks: [],
    active: [],
    links: {},
    priority: "high",
    labels: [],
    version: 1,
  },
];

describe("domain constants and pure helpers", () => {
  it("exposes all 12 templates, 6 columns, 6 task kinds, 7 reasons, and 4 priorities", () => {
    expect(Object.keys(TEMPLATES)).toHaveLength(12);
    expect(TEMPLATES.remediation).toMatchObject({ id: "remediation", channel: "monitoring", entry: null });
    expect(TEMPLATES.incident).toMatchObject({ id: "incident", channel: "monitoring", entry: null });
    expect("stall" in TEMPLATES.remediation).toBe(false);
    expect("stall" in TEMPLATES.incident).toBe(false);
    expect(COLUMNS).toHaveLength(6);
    expect(OPEN_COLUMNS).toEqual(["queued", "working", "needs", "shipping"]);
    expect(Object.keys(TASK_KINDS)).toEqual(["brainstorm", "canon", "hackathons", "implementation", "bug", "ask"]);
    expect(Object.keys(REASONS)).toHaveLength(7);
    expect(PRIORITIES).toEqual(["low", "normal", "high", "urgent"]);
    expect(MAX_EVENT_CONTENT_BYTES).toBe(65_536);
    expect(utf8ByteLength("hi\u{1f680}")).toBe(6);
  });

  it("evaluates canStart, templateOf, and hackathonDrafters accurately", () => {
    expect(canStart("Start a brainstorm session")).toBe(true);
    expect(canStart("Only replies in the thread")).toBe(false);
    expect(canStart("Responds to the thread")).toBe(false);
    expect(canStart("Provide an answer to a question")).toBe(false);

    expect(templateOf("brainstorm-lead", "brainstorm")).toBe("brainstorm");
    expect(templateOf("canon-lead", "canon")).toBe("canon");
    expect(templateOf("ba-agent", "canon")).toBe("canon");
    expect(templateOf("hackathon-lead", "hackathons")).toBe("hackathons");
    expect(templateOf("unknown-agent", "general")).toBe("ask");
    expect(templateOf("constructor", "general")).toBe("ask");
    expect(templateOf("toString", "general")).toBe("ask");

    expect(hackathonDrafters("Please draft with @BA Agent.")).toEqual(["ba-agent"]);
    expect(hackathonDrafters("Ask @Tech Agent and @BA Agent")).toEqual(["tech-agent", "ba-agent"]);
    expect(hackathonDrafters("No drafter here or email@BA Agent")).toEqual([]);
  });

  it("computes agentStatus, splitDraftBody, and 16-char base64url draft IDs", () => {
    expect(agentStatus({ presence: "offline", tasks: ["TM-1"], kind: "acp" })).toEqual({ kind: "down", label: "Down" });
    expect(agentStatus({ presence: "online", tasks: ["TM-1"], kind: "acp" })).toEqual({ kind: "working", label: "Working" });
    expect(agentStatus({ presence: "online", tasks: [], kind: "acp" })).toEqual({ kind: "idle", label: "Idle" });
    expect(agentStatus({ presence: "away", tasks: [], kind: "acp" })).toEqual({ kind: "away", label: "Away" });
    expect(agentStatus({ presence: "offline", tasks: [], kind: "machine" })).toEqual({ kind: "key", label: "Machine" });
    expect(agentStatus({ presence: "offline", tasks: [], kind: "ci" })).toEqual({ kind: "key", label: "Key" });
    expect(agentStatus({ presence: "offline", tasks: [], kind: "steward" })).toEqual({ kind: "key", label: "Key" });
    expect(agentStatus({ presence: "unknown", tasks: [], kind: "machine" })).toEqual({ kind: "key", label: "Machine" });
    expect(agentStatus({ presence: "unknown", tasks: [], kind: "acp" })).toEqual({ kind: "key", label: "Key" });

    expect(splitDraftBody("Title line\r\n\r\nBody paragraph  \n")).toEqual({ title: "Title line", body: "Body paragraph" });
    expect(splitDraftBody("")).toEqual({ title: "", body: "" });

    for (let i = 0; i < 2000; i += 1) {
      const id = generateDraftId();
      expect(id).toMatch(/^[\w-]{16}$/);
      expect(id.startsWith("-")).toBe(false);
    }
  });
});

describe("resolvers (task, channel, agent)", () => {
  it("resolves task by key (case-insensitive), full root, and unique hex prefix, rejecting ambiguous/missing", () => {
    expect(resolveTaskRef("tm-1", tasks).key).toBe("TM-1");
    expect(resolveTaskRef(tasks[1]!.root.toUpperCase(), tasks).key).toBe("TM-2");
    expect(resolveTaskRef("1234abcd", tasks).key).toBe("TM-1");

    // Prefix matching both tasks -> validation error (ambiguous)
    const ambigTasks: TaskSummary[] = [
      { ...tasks[0]!, root: `deadbeef11${"0".repeat(54)}` },
      { ...tasks[1]!, root: `deadbeef22${"0".repeat(54)}` },
    ];
    try {
      resolveTaskRef("deadbeef", ambigTasks);
      expect.unreachable("should fail ambiguous");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    }

    // Duplicate keys across communities -> validation error
    const dupKeys = [tasks[0]!, { ...tasks[0]!, community: "ops" }];
    expect(() => resolveTaskRef("TM-1", dupKeys)).toThrow(/Ambiguous/);
    expect(() => resolveTaskRef("", tasks)).toThrow(/cannot be empty/);

    try {
      resolveTaskRef("TM-999", tasks);
      expect.unreachable("should fail not found");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
    }
  });

  it("resolves agents by ID, display name (with optional @), or 64-hex pubkey", () => {
    expect(resolveAgent("brainstorm-lead", agents).name).toBe("Brainstorm Lead");
    expect(resolveAgent("@BA Agent", agents).id).toBe("ba-agent");
    expect(resolveAgent(PUB_TECH, agents).id).toBe("tech-agent");
    expect(() => resolveAgent("", agents)).toThrow(/cannot be empty/);
    expect(() => resolveAgent("nobody", agents)).toThrow(/Agent not found/);
  });
});

describe("composeActionPost", () => {
  const names = createNameResolver(agents, [{ pubkey: PUB_BLOCKED, name: "Slow Agent", picture: null }], "team");
  const baseTask = { community: "team", root: tasks[0]!.root };

  it("composes publish, nudge (with and without quota reset), retry, unblocked, approve/reject, and decide", () => {
    const cardReason: TaskReason = {
      type: "approve",
      label: "Approve",
      at: 100,
      by: "brainstorm-lead",
      forWho: [PUB_USER],
      cardId: "card-123",
    };
    expect(composeActionPost("approve", baseTask, cardReason, names)).toEqual({
      kind: "approve",
      endpoint: "approve",
      text: "approve",
      to: "Brainstorm Lead's card",
      needsText: false,
      mentions: [],
      cardId: "card-123",
    });
    expect(composeActionPost("reject", baseTask, cardReason, names, "Fix typo")).toMatchObject({
      endpoint: "reject",
      text: "reject: Fix typo",
      cardId: "card-123",
    });

    expect(composeActionPost("publish", baseTask, cardReason, names)).toMatchObject({
      endpoint: "messages",
      text: "@Brainstorm Lead publish",
      mentions: [PUB_BRAINSTORM],
      needsText: false,
    });

    expect(composeActionPost("retry", baseTask, cardReason, names)).toMatchObject({
      text: "@Brainstorm Lead please retry your last turn.",
      mentions: [PUB_BRAINSTORM],
    });

    expect(composeActionPost("unblocked", baseTask, cardReason, names, "Added token")).toMatchObject({
      text: "@Brainstorm Lead Added token",
      mentions: [PUB_BRAINSTORM],
      needsText: true,
    });

    // Nudge without quota reset
    expect(composeActionPost("nudge", baseTask, cardReason, names).text).toBe(
      "@Brainstorm Lead the round has gone quiet: please go on.",
    );

    // Nudge with quota reset UTC wording
    const quotaReason: TaskReason = {
      type: "nudge",
      label: "Nudge Brainstorm Lead",
      at: 100,
      by: "brainstorm-lead",
      forWho: [PUB_USER],
      blocked: PUB_BLOCKED,
      until: Date.UTC(2026, 5, 10, 14, 30, 0) / 1000,
    };
    expect(composeActionPost("nudge", baseTask, quotaReason, names).text).toBe(
      "@Brainstorm Lead Slow Agent cannot answer before 10 Jun 2026 14:30 UTC (its quota is used up): please go on without it.",
    );

    // Proposal decisions (accepted/rejected/done) carry no mentions
    expect(composeActionPost("accepted", baseTask, cardReason, names, "Looks solid")).toMatchObject({
      text: "accepted: Looks solid",
      to: "the proposal",
      mentions: [],
    });
    expect(composeActionPost("rejected", baseTask, cardReason, names, "Out of scope").text).toBe("rejected: Out of scope");
    expect(composeActionPost("done", baseTask, cardReason, names, "Already shipped").text).toBe("done: Already shipped");
    expect(composeActionPost("reply", baseTask, cardReason, names, "").text).toBe("@Brainstorm Lead <your answer>");
    expect(composeActionPost("change", baseTask, cardReason, names, "Rename flag").text).toBe("@Brainstorm Lead Rename flag");
    expect(composeActionPost("reject", baseTask, cardReason, names, "").text).toBe("reject: <what must change>");
    expect(composeActionPost("accepted", baseTask, cardReason, names, "").text).toBe("accepted: <a reason>");

    // NameResolver fallbacks: unknown 64-hex, unknown dashed id, wrong community
    expect(names.name("deadbeef".repeat(8))).toBe("deadbeef");
    expect(names.name("custom-agent")).toBe("Custom Agent");
    expect(names.pubkeyOf("other-community", "brainstorm-lead")).toBeUndefined();
    expect(names.pubkeyOf("team", "deadbeef".repeat(8))).toBe("deadbeef".repeat(8));

    // Missing relay pubkey marks unavailable on mention-requiring actions
    const missingReason: TaskReason = { type: "retry", label: "Retry", at: 100, by: "ops-helper", forWho: [PUB_USER] };
    expect(composeActionPost("retry", baseTask, missingReason, names).unavailable).toBe("Ops Helper has no profile on the relay yet.");
  });
});

describe("preflightNewTask", () => {
  it("passes valid brainstorm, hackathon, auto-selected ask, and delivery retry requests", () => {
    const okBrainstorm = preflightNewTask({
      community: "team",
      title: "Cache design",
      body: "Compare LRU vs LFU.",
      kind: "brainstorm",
      channels,
      agents,
    });
    expect(okBrainstorm.ok).toBe(true);
    expect(okBrainstorm.blockers).toEqual([]);
    expect(okBrainstorm.previewText).toBe("@Brainstorm Lead Cache design\n\nCompare LRU vs LFU.");
    expect(okBrainstorm.template?.id).toBe("brainstorm");

    // Auto-select single eligible entry in #brainstorm + delivery retry
    const autoAsk = preflightNewTask({ community: "team", title: "Quick question", kind: "ask", channel: "#brainstorm", channels, agents });
    expect(autoAsk.ok).toBe(true);
    expect(autoAsk.entry?.id).toBe("brainstorm-lead");

    const retryDelivery = preflightNewTask({
      community: "team",
      title: "Retry draft",
      channels,
      agents,
      delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
    });
    expect(retryDelivery.ok).toBe(true);

    const missingDelivery = preflightNewTask({
      community: "team",
      title: "Retry missing",
      channels,
      agents,
      delivery: { channel: "ch-gone", entry: "brainstorm-lead" },
    });
    expect(missingDelivery.ok).toBe(false);

    // Unknown presence warning on Tech Agent + multi-entry channel without entry specified + missing kind/channel
    const unknownPresence = preflightNewTask({
      community: "team",
      title: "Check tech",
      kind: "ask",
      channel: "ch-hackathons",
      entry: "@Tech Agent",
      channels: [{ id: "ch-hackathons", slug: "hackathons", visibility: "open", people: { "tech-agent": "Ask tech" } }],
      agents,
    });
    expect(unknownPresence.ok).toBe(true);
    expect(unknownPresence.warnings[0]).toContain("no recent presence");

    const noChannel = preflightNewTask({ community: "team", title: "No target", channels, agents });
    expect(noChannel.blockers).toContain("Choose a task kind or channel.");

    const multiEntry = preflightNewTask({ community: "team", title: "Pick one", kind: "ask", channel: "general", channels, agents });
    expect(multiEntry.blockers).toContain("Choose an entry agent for #general.");

    const unconfiguredAgent = preflightNewTask({
      community: "team",
      title: "Wrong agent",
      kind: "ask",
      channel: "brainstorm",
      entry: "agent-lead",
      channels,
      agents,
    });
    expect(unconfiguredAgent.blockers.some((b) => b.includes("not configured"))).toBe(true);

    const unavailDrafter = preflightNewTask({
      community: "team",
      title: "Hack with unavail",
      body: "@BA Agent",
      kind: "hackathons",
      channels,
      agents: agents.map((a) => (a.id === "ba-agent" ? { ...a, pubkey: null } : a)),
    });
    expect(unavailDrafter.blockers).toContain("The named drafter is unavailable in #hackathons.");

    const okHack = preflightNewTask({
      community: "team",
      title: "Add export feature",
      body: "Please coordinate with @BA Agent.",
      kind: "hackathons",
      channels,
      agents,
    });
    expect(okHack.ok).toBe(true);
    expect(okHack.additionalMentions).toEqual([PUB_BA]);
  });

  it("reports blockers for missing title, implementation kind, offline agent, missing drafter, and non-startable agent", () => {
    const missingDrafter = preflightNewTask({
      community: "team",
      title: "Run without drafter",
      kind: "hackathons",
      channels,
      agents,
    });
    expect(missingDrafter.ok).toBe(false);
    expect(missingDrafter.blockers).toContain(HACKATHON_DRAFTER_HINT);

    const impl = preflightNewTask({
      community: "team",
      title: "Direct implementation",
      kind: "implementation",
      channels,
      agents,
    });
    expect(impl.ok).toBe(false);
    expect(impl.previewText).toBe("Waiting for an approved hackathon");

    const offline = preflightNewTask({
      community: "team",
      title: "Build bot",
      kind: "ask",
      channel: "#general",
      entry: "agent-lead",
      channels,
      agents,
      tasks,
    });
    expect(offline.ok).toBe(false);
    expect(offline.blockers).toContain("Agent Lead is down. Send it once the agent is back.");
    expect(offline.warnings.some((w) => w.includes("TM-2"))).toBe(true);

    const inThreadOnly = preflightNewTask({
      community: "team",
      title: "Ping helper",
      kind: "ask",
      channel: "brainstorm",
      entry: "helper-bot",
      channels,
      agents,
    });
    expect(inThreadOnly.ok).toBe(false);
    expect(inThreadOnly.blockers[0]).toContain("takes replies in an existing thread");

    const noProfile = preflightNewTask({
      community: "team",
      title: "",
      kind: "ask",
      channel: "general",
      entry: "ops-helper",
      channels,
      agents,
    });
    expect(noProfile.ok).toBe(false);
    expect(noProfile.blockers).toContain("Title is required.");
    expect(noProfile.blockers).toContain("Ops Helper has no profile on the relay yet.");
  });

  it("guards Object.prototype collisions and blocks mismatched channel/entry overrides on fixed-destination kinds", () => {
    // Object.prototype keys in kind or delivery.entry never collide with Object.prototype
    const protoKind = preflightNewTask({
      community: "team",
      title: "Proto kind",
      kind: "constructor" as any,
      channels,
      agents,
    });
    expect(protoKind.ok).toBe(false);
    expect(protoKind.blockers).toContain("Choose a task kind or channel.");

    const protoDelivery = preflightNewTask({
      community: "team",
      title: "Proto delivery",
      delivery: { channel: "ch-brainstorm", entry: "toString" },
      channels,
      agents,
    });
    expect(protoDelivery.ok).toBe(false);
    expect(protoDelivery.entry).toBeNull();
    expect(protoDelivery.blockers.some((b) => b.includes("not configured"))).toBe(true);

    // Matching explicit channel/entry (by slug/ID and ID/name) on fixed-destination kind stays valid
    const matchingFixed = preflightNewTask({
      community: "team",
      title: "Matching explicit",
      kind: "brainstorm",
      channel: "ch-brainstorm",
      entry: "@Brainstorm Lead",
      channels,
      agents,
    });
    expect(matchingFixed.ok).toBe(true);
    expect(matchingFixed.blockers).toEqual([]);

    const matchingBySlugAndId = preflightNewTask({
      community: "team",
      title: "Matching slug and id",
      kind: "brainstorm",
      channel: "#brainstorm",
      entry: "brainstorm-lead",
      channels,
      agents,
    });
    expect(matchingBySlugAndId.ok).toBe(true);

    // Mismatched channel on fixed-destination kind adds blocker
    const badChannel = preflightNewTask({
      community: "team",
      title: "Wrong channel",
      kind: "brainstorm",
      channel: "#general",
      channels,
      agents,
    });
    expect(badChannel.ok).toBe(false);
    expect(badChannel.blockers).toContain("Brainstorm uses its assigned lead in #brainstorm.");

    // Mismatched entry on fixed-destination kind adds blocker
    const badEntry = preflightNewTask({
      community: "team",
      title: "Wrong entry",
      kind: "brainstorm",
      entry: "agent-lead",
      channels,
      agents,
    });
    expect(badEntry.ok).toBe(false);
    expect(badEntry.blockers).toContain("Brainstorm uses its assigned lead in #brainstorm.");

    // Mismatched both channel and entry adds the blocker once
    const badBoth = preflightNewTask({
      community: "team",
      title: "Wrong both",
      kind: "brainstorm",
      channel: "ch-general",
      entry: "@Agent Lead",
      channels,
      agents,
    });
    expect(badBoth.ok).toBe(false);
    expect(badBoth.blockers.filter((b) => b === "Brainstorm uses its assigned lead in #brainstorm.")).toHaveLength(1);
  });
});

describe("protocol event classifier (src/domain/protocol.ts)", () => {
  const AGENT = "a".repeat(64);
  const PERSON = "b".repeat(64);
  const MACHINE = "c".repeat(64);
  const protoCtx = {
    isPerson: (pk: string) => pk.toLowerCase() !== AGENT && pk.toLowerCase() !== MACHINE,
    isMachine: (pk: string) => pk.toLowerCase() === MACHINE,
    agentNames: ["Agent Lead", "Brainstorm Lead", "Infra Reviewer", "Machine Agent"],
  };
  let seq = 0;
  const mkEvent = (pubkey: string, content: string, tags: string[][] = [], kind = 9): NostrEvent => ({
    id: (++seq).toString(16).padStart(64, "0"),
    pubkey,
    created_at: 100 + seq,
    kind,
    tags: [["h", "chan"], ...tags],
    content,
    sig: "",
  });
  const replyTag = ["e", "e".repeat(64), "", "reply"];

  it("matches exact first-line pinned forms and live failure/decision sets without false positives", () => {
    expect(stripMention("@Agent Lead, @Machine Agent: publish", protoCtx.agentNames)).toBe("publish");
    expect(threadRoot(mkEvent(PERSON, "reply", [replyTag]))).toBe("e".repeat(64));

    for (const [text, expectedSig] of [
      ["⚠️ I couldn’t process the last request after 3 tries", "acp-failed"],
      ["❌ plan failed — job 456", "failed"],
      ["⛔ Brief v2 is not offered: the save lane is closed", "refused"],
      ["⛔ Cannot publish — MR !7 has conflicts", "cannot-publish"],
      ["🗺️ Weekly digest · blocked", "plan-blocked"],
      ["⛔ CI BLOCKED — lint failed on MR !99", "ci-blocked"],
      ["⛔ BLOCKED (Infra Reviewer) — MR !7 @ abc1234", "review-blocked"],
    ] as const) {
      const ev = mkEvent(AGENT, text);
      expect(classifyEvent(ev, protoCtx).sig).toBe(expectedSig);
      expect(ACTIVITY_FAILURES.has(expectedSig)).toBe(true);
      expect(classifyActivityEvent(ev, protoCtx).isFailure).toBe(true);
    }

    expect(classifyActivityEvent(mkEvent(MACHINE, "Rejected", [["canon-reject", "1"]]), protoCtx)).toMatchObject({
      signal: "card-rejected",
      isFailure: true,
    });
    expect(classifyActivityEvent(mkEvent(MACHINE, "Watchdog escalation", [["wd-escalate", "1"]]), protoCtx)).toMatchObject({
      signal: "wd-escalate",
      isFailure: true,
    });

    // Non-failure forms & normal prose MUST NOT false-positive as failures
    expect(classifyActivityEvent(mkEvent(AGENT, "❌ Not reproduced — works fine"), protoCtx)).toMatchObject({
      signal: "not-reproduced",
      isFailure: false,
    });
    expect(
      classifyActivityEvent(mkEvent(AGENT, "@User Both blockers resolved and previous failed job passed"), protoCtx),
    ).toMatchObject({
      signal: "agent",
      isFailure: false,
    });
    expect(classifyActivityEvent(mkEvent(PERSON, "🗑️ Canceled — completed verification", [replyTag]), protoCtx)).toMatchObject({
      signal: "closed",
      isFailure: false,
      isPerson: true,
    });

    // Decisions (card, approve, reject, decide) -> in ACTIVITY_DECISIONS (--type cards)
    for (const [ev, expectedSig] of [
      [mkEvent(MACHINE, "Card", [["canon-card", "1", "p", "7", "f".repeat(40), "HIGH"]]), "card"],
      [mkEvent(PERSON, "@Agent Lead approve", [replyTag]), "approve"],
      [mkEvent(PERSON, "reject: missing tests", [replyTag]), "reject"],
      [mkEvent(PERSON, "Accepted: looks good", [replyTag]), "decide"],
    ] as const) {
      const res = classifyActivityEvent(ev, protoCtx);
      expect(res.signal).toBe(expectedSig);
      expect(ACTIVITY_DECISIONS.has(expectedSig)).toBe(true);
      expect(res.isCard).toBe(true);
      expect(res.isFailure).toBe(false);
    }

    expect(classifyActivityEvent(mkEvent(PERSON, "✅", [replyTag], 7), protoCtx)).toMatchObject({
      signal: "reaction",
      isFailure: false,
      isPerson: true,
    });
  });

  it("strips leading mentions and skips regex replacement when agent name lists are empty or blank", () => {
    const emptyNames: readonly string[] = [];
    const blankNames: readonly string[] = [""];
    const botNames: readonly string[] = ["Bot"];

    const replaceSpy = vi.spyOn(String.prototype, "replace");
    let replaceCalls: number;
    let emptyFirst: string;
    let emptyCached: string;
    let blankFirst: string;
    let blankCached: string;
    try {
      emptyFirst = stripMention("  hello  ", emptyNames);
      emptyCached = stripMention("@Bot hi", emptyNames);
      blankFirst = stripMention("  @Bot hi  ", blankNames);
      blankCached = stripMention("@Bot hi", blankNames);
      replaceCalls = replaceSpy.mock.calls.length;
    } finally {
      replaceSpy.mockRestore();
    }

    expect(replaceCalls).toBe(0);
    expect(emptyFirst).toBe("hello");
    expect(emptyCached).toBe("@Bot hi");
    expect(blankFirst).toBe("@Bot hi");
    expect(blankCached).toBe("@Bot hi");
    expect(stripMention("@Bot: hi", botNames)).toBe("hi");
    expect(stripMention("@Bot, hi", botNames)).toBe("hi");
    expect(stripMention("@Bot (v2): hi", ["Bot", "Bot (v2)"])).toBe("hi");
  });
});
