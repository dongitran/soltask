import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import type { NostrEvent, TaskReason } from "../src/types.js";
import {
  TEST_AGENT_BA_PUBKEY,
  TEST_AGENT_BRAINSTORM_PUBKEY,
  TEST_AGENT_HACKATHON_PUBKEY,
  TEST_AGENT_LEAD_PUBKEY,
  TEST_AGENT_TECH_PUBKEY,
  TEST_MACHINE_PUBKEY,
  TEST_OTHER_PUBKEY,
  TEST_PUBKEY,
  startFakeServer,
  type FakeServer,
} from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

const ROOT_1 = "11".repeat(32);
const CARD_1 = "22".repeat(32);
const ROOT_2 = "33".repeat(32);

describe("task creation and workflow action commands", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    fake = await startFakeServer();
    sandbox = new Sandbox();
    await signIn(fake, sandbox);
    fake.requests.length = 0;
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  function setTaskReason(community: string, root: string, reason: TaskReason | null): void {
    const stored = fake.state.tasks.get(`${community}:${root}`);
    if (stored === undefined) {
      throw new Error(`Missing test task ${community}:${root}`);
    }
    stored.state.reason = reason;
    if (reason === null) {
      delete stored.summary.reason;
    } else {
      stored.summary.reason = reason;
    }
  }

  describe("command registration and help", () => {
    const allActions = [
      "create",
      "reply",
      "answer",
      "approve",
      "reject",
      "publish",
      "decide",
      "nudge",
      "retry",
      "unblock",
      "resolve",
      "cancel",
    ];

    it("registers all 12 action commands with help and without interactive --yes gates", async () => {
      const rootHelp = await run(["--help"], sandbox);
      expect(rootHelp.code).toBe(EXIT_OK);
      for (const name of allActions) {
        expect(rootHelp.stdout).toContain(name);
        const cmdHelp = await run([name, "--help"], sandbox);
        expect(cmdHelp.code).toBe(EXIT_OK);
        expect(cmdHelp.stdout).toContain(`Usage: soltask [global options] ${name}`);
        expect(cmdHelp.stdout).not.toContain("--yes");
      }
    });
  });

  describe("create", () => {
    it("creates a task with kind, title, body, priority, labels, and draft promotion", async () => {
      const textRes = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "brainstorm",
          "--title",
          "Cache invalidation plan",
          "--body",
          "Compare TTL and event-driven invalidation.",
          "--priority",
          "high",
          "--labels",
          "backend,cache",
          "--label",
          "rfc",
          "--label",
          "backend",
          "--draft-id",
          "draft_0000000001",
        ],
        sandbox,
      );
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toMatch(/^Created TM-3 \([0-9a-f]{64}\) in team #brainstorm -> @Brainstorm Lead\n$/);
      expect(fake.state.drafts.has("draft_0000000001")).toBe(false);

      const postReq = fake.lastRequest("POST", "/api/tasks");
      expect(postReq?.body).toEqual({
        community: "team",
        channel: "ch-brainstorm",
        entry: "brainstorm-lead",
        title: "Cache invalidation plan",
        body: "Compare TTL and event-driven invalidation.",
        kind: "brainstorm",
        draftId: "draft_0000000001",
      });

      const createdRoot = [...fake.state.tasks.values()].find((t) => t.summary.key === "TM-3")?.summary.root;
      expect(createdRoot).toBeDefined();
      const metaReq = fake.lastRequest("PUT", `/api/tasks/team/${createdRoot}/meta`);
      expect(metaReq?.body).toEqual({ priority: "high", labels: ["backend", "cache", "rfc"] });
    });

    it("outputs JSON and skips PUT /meta when priority is default/normal and no labels are given", async () => {
      const jsonRes = await run(
        [
          "create",
          "--community",
          "team",
          "--channel",
          "#brainstorm",
          "--title",
          "Lightweight idea",
          "--priority",
          "normal",
          "--json",
        ],
        sandbox,
      );
      expect(jsonRes.code).toBe(EXIT_OK);
      const doc = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
      expect(doc).toMatchObject({
        ok: true,
        key: "TM-3",
        community: "team",
        channel: "brainstorm",
        entry: "brainstorm-lead",
        template: "brainstorm",
        priority: "normal",
        labels: [],
        warnings: [],
      });
      expect(typeof doc["root"]).toBe("string");
      expect(fake.requests.some((r) => r.method === "PUT" && r.path.endsWith("/meta"))).toBe(false);
    });

    it("splits first line as title when --title is omitted with --body-file or --body-stdin", async () => {
      const draftPath = join(sandbox.dir, "proposal.md");
      writeFileSync(draftPath, "File-backed title\n\nParagraph one.\nParagraph two.\n");

      const fromFile = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--body-file", "proposal.md", "--json"],
        sandbox,
      );
      expect(fromFile.code).toBe(EXIT_OK);
      const fileReq = fake.lastRequest("POST", "/api/tasks");
      expect(fileReq?.body).toMatchObject({
        title: "File-backed title",
        body: "Paragraph one.\nParagraph two.",
      });

      const fromStdin = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--body-stdin", "--json"],
        sandbox,
        { stdin: "Stdin title\r\n\r\nStdin details\n" },
      );
      expect(fromStdin.code).toBe(EXIT_OK);
      const stdinReq = fake.lastRequest("POST", "/api/tasks");
      expect(stdinReq?.body).toMatchObject({
        title: "Stdin title",
        body: "Stdin details",
      });

      // When --title IS provided alongside --body-file, keep the entire file as body without splitting
      const explicitTitle = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Explicit", "--body-file", draftPath, "--json"],
        sandbox,
      );
      expect(explicitTitle.code).toBe(EXIT_OK);
      expect(fake.lastRequest("POST", "/api/tasks")?.body).toMatchObject({
        title: "Explicit",
        body: "File-backed title\n\nParagraph one.\nParagraph two.",
      });
    });

    it("auto-selects community when exactly one exists, and rejects ambiguous/empty/unknown community", async () => {
      const multi = await run(["create", "--kind", "brainstorm", "--title", "Ambiguous community"], sandbox);
      expect(multi.code).toBe(EXIT_VALIDATION);
      expect(multi.stderr).toContain("--community");

      const missing = await run(["create", "--community", "ghost", "--kind", "brainstorm", "--title", "Unknown"], sandbox);
      expect(missing.code).toBe(EXIT_RUNTIME);
      expect(missing.stderr).toContain("ghost");

      fake.state.communities = [fake.state.communities[0]!];
      const single = await run(["create", "--kind", "brainstorm", "--title", "Auto selected", "--json"], sandbox);
      expect(single.code).toBe(EXIT_OK);
      expect(JSON.parse(single.stdout)).toMatchObject({ ok: true, community: "team" });

      fake.state.communities = [];
      const none = await run(["create", "--kind", "brainstorm", "--title", "No communities"], sandbox);
      expect(none.code).toBe(EXIT_VALIDATION);
    });

    it("handles --dry-run (ready and blocked), preflight warnings, --wait-live, and hackathon drafters", async () => {
      // Simulate cold community becoming live + active apply warning
      fake.state.communityStatusQueue = [{ team: "connecting" }, { team: "live" }];
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2.summary.col = "shipping";
      tm2.summary.stage = "apply";

      const dryOk = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "hackathons",
          "--title",
          "Export reports",
          "--body",
          "Draft with @BA Agent please.",
          "--labels",
          "export",
          "--wait-live",
          "--dry-run",
          "--json",
        ],
        sandbox,
        { sleepFn: async () => undefined },
      );
      expect(dryOk.code).toBe(EXIT_OK);
      const dryDoc = JSON.parse(dryOk.stdout) as Record<string, unknown>;
      expect(dryDoc).toMatchObject({
        ok: true,
        dry_run: true,
        action: "create",
        community: "team",
        channel: "hackathons",
        entry: "hackathon-lead",
        template: "hackathons",
        blockers: [],
        meta: { priority: "normal", labels: ["export"] },
      });
      expect(Array.isArray(dryDoc["warnings"]) && (dryDoc["warnings"] as string[]).length).toBe(1);
      expect(fake.requests.some((r) => r.method === "POST" && r.path === "/api/tasks")).toBe(false);

      // Dry-run text mode prints warnings to stderr and exits 0 when ready
      const dryText = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "brainstorm",
          "--title",
          "Dry text check",
          "--priority",
          "urgent",
          "--dry-run",
        ],
        sandbox,
      );
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");
      expect(dryText.stdout).toContain("Meta:");
      expect(dryText.stderr).toContain("Warning:");

      // Missing hackathon drafter -> dry-run exits EXIT_VALIDATION with blockers
      const dryBlocked = await run(
        ["create", "--community", "team", "--kind", "hackathons", "--title", "Missing drafter", "--dry-run", "--json"],
        sandbox,
      );
      expect(dryBlocked.code).toBe(EXIT_VALIDATION);
      const blockedDoc = JSON.parse(dryBlocked.stdout) as { ok: boolean; blockers: string[] };
      expect(blockedDoc.ok).toBe(false);
      expect(blockedDoc.blockers.some((b) => b.includes("@BA Agent"))).toBe(true);

      // Text mode dry-run when blocked prints Blocker to stderr
      const dryBlockedText = await run(
        ["create", "--community", "team", "--kind", "hackathons", "--title", "Missing drafter", "--dry-run"],
        sandbox,
      );
      expect(dryBlockedText.code).toBe(EXIT_VALIDATION);
      expect(dryBlockedText.stderr).toContain("Blocker:");
    });

    it("enforces --force rules: bypasses offline agent only, never structural blockers", async () => {
      // agent-lead in #general is offline in fake-server defaults
      const blockedOffline = await run(
        ["create", "--community", "team", "--channel", "general", "--entry", "agent-lead", "--title", "Offline check"],
        sandbox,
      );
      expect(blockedOffline.code).toBe(EXIT_VALIDATION);
      expect(blockedOffline.stderr).toContain("is down");

      const forcedOffline = await run(
        [
          "create",
          "--community",
          "team",
          "--channel",
          "general",
          "--entry",
          "agent-lead",
          "--title",
          "Forced offline task",
          "--force",
        ],
        sandbox,
      );
      expect(forcedOffline.code).toBe(EXIT_OK);
      expect(forcedOffline.stderr).toContain("Warning:");
      expect(forcedOffline.stdout).toContain("Created TM-3");

      // Structural blocker: implementation kind cannot be bypassed with --force
      const forcedImpl = await run(
        ["create", "--community", "team", "--kind", "implementation", "--title", "Direct impl", "--force"],
        sandbox,
      );
      expect(forcedImpl.code).toBe(EXIT_VALIDATION);
      expect(forcedImpl.stderr).toContain("Implementation tasks");

      // Structural blocker: canStart violation (machine-agent in #brainstorm) cannot be bypassed
      const forcedCanStart = await run(
        ["create", "--community", "team", "--kind", "ask", "--channel", "brainstorm", "--entry", "machine-agent", "--title", "Bad entry", "--force"],
        sandbox,
      );
      expect(forcedCanStart.code).toBe(EXIT_VALIDATION);
      expect(forcedCanStart.stderr).toContain("existing thread");

      // Structural blocker: missing relay pubkey cannot be bypassed
      const agentLead = fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!;
      agentLead.pubkey = null;
      const forcedNoPubkey = await run(
        ["create", "--community", "team", "--channel", "general", "--entry", "agent-lead", "--title", "No key", "--force"],
        sandbox,
      );
      expect(forcedNoPubkey.code).toBe(EXIT_VALIDATION);
      expect(forcedNoPubkey.stderr).toContain("no profile on the relay");

      // Structural blocker: missing hackathon drafter cannot be bypassed even when hackathon-lead is offline
      const hackLead = fake.state.agents["team"]!.find((a) => a.id === "hackathon-lead")!;
      hackLead.presence = "offline";
      const forcedOfflineHackMissingDrafter = await run(
        ["create", "--community", "team", "--kind", "hackathons", "--title", "No drafter while offline", "--force"],
        sandbox,
      );
      expect(forcedOfflineHackMissingDrafter.code).toBe(EXIT_VALIDATION);
      expect(forcedOfflineHackMissingDrafter.stderr).toContain("@BA Agent");

      // Structural blocker: drafter unavailable when hackathon-lead is offline
      const baAgent = fake.state.agents["team"]!.find((a) => a.id === "ba-agent")!;
      baAgent.pubkey = null;
      const forcedOfflineHackUnavailDrafter = await run(
        ["create", "--community", "team", "--kind", "hackathons", "--title", "Unavail drafter @BA Agent", "--force"],
        sandbox,
      );
      expect(forcedOfflineHackUnavailDrafter.code).toBe(EXIT_VALIDATION);
      expect(forcedOfflineHackUnavailDrafter.stderr).toContain("unavailable in #hackathons");

      // Valid drafter (@Tech Agent) while hackathon-lead is offline -> succeeds with --force
      const forcedOfflineHackOk = await run(
        ["create", "--community", "team", "--kind", "hackathons", "--title", "Valid @Tech Agent run", "--force", "--json"],
        sandbox,
      );
      expect(forcedOfflineHackOk.code).toBe(EXIT_OK);
      expect(JSON.parse(forcedOfflineHackOk.stdout)).toMatchObject({ ok: true, channel: "hackathons", entry: "hackathon-lead" });

      // Ambiguous hackathon drafters (@BA Agent and @Tech Agent) cannot be bypassed with --force
      const ambiguousHack = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "hackathons",
          "--title",
          "Both @BA Agent and @Tech Agent",
          "--force",
        ],
        sandbox,
      );
      expect(ambiguousHack.code).toBe(EXIT_VALIDATION);
      expect(ambiguousHack.stderr).toContain("@BA Agent");
    });

    it("validates mutually exclusive body sources, lengths, labels, and draft-id", async () => {
      const multiBody = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "T", "--body", "A", "--body-stdin"],
        sandbox,
      );
      expect(multiBody.code).toBe(EXIT_VALIDATION);
      expect(multiBody.stderr).toContain("Pass only one of --body");

      const emptyFilePath = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "T", "--body-file", "   "],
        sandbox,
      );
      expect(emptyFilePath.code).toBe(EXIT_VALIDATION);
      expect(emptyFilePath.stderr).toContain("--body-file requires a file path");

      const longTitle = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "x".repeat(201)],
        sandbox,
      );
      expect(longTitle.code).toBe(EXIT_VALIDATION);
      expect(longTitle.stderr).toContain("at most 200");

      const longBody = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Valid", "--body", "x".repeat(60_001)],
        sandbox,
      );
      expect(longBody.code).toBe(EXIT_VALIDATION);
      expect(longBody.stderr).toContain("at most 60,000");

      const tooManyLabels = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "brainstorm",
          "--title",
          "Labels",
          "--labels",
          "l1,l2,l3,l4,l5,l6,l7,l8,l9,l10,l11",
        ],
        sandbox,
      );
      expect(tooManyLabels.code).toBe(EXIT_VALIDATION);
      expect(tooManyLabels.stderr).toContain("At most 10 labels");

      const longLabel = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Labels", "--label", "a".repeat(41)],
        sandbox,
      );
      expect(longLabel.code).toBe(EXIT_VALIDATION);
      expect(longLabel.stderr).toContain("at most 40");

      const badDraft = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Bad draft", "--draft-id", "short"],
        sandbox,
      );
      expect(badDraft.code).toBe(EXIT_VALIDATION);
      expect(badDraft.stderr).toContain("16-character draft ID");

      const badKind = await run(
        ["create", "--community", "team", "--kind", "bogus", "--title", "Bad kind"],
        sandbox,
      );
      expect(badKind.code).toBe(EXIT_VALIDATION);
      expect(badKind.stderr).toContain("--kind must be one of");

      const badPriority = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Bad prio", "--priority", "critical"],
        sandbox,
      );
      expect(badPriority.code).toBe(EXIT_VALIDATION);
      expect(badPriority.stderr).toContain("--priority must be one of");
    });
  });

  describe("reply", () => {
    it("posts replies via --text, --text-file, --text-stdin with mentions, parent, and dry-run", async () => {
      const parentId = "44".repeat(32);
      const res = await run(
        [
          "reply",
          "tm-1",
          "--text",
          "Here is my update.",
          "--mention",
          "brainstorm-lead,@BA Agent",
          "--mention",
          TEST_OTHER_PUBKEY.toUpperCase(),
          "--mention",
          "brainstorm-lead",
          "--parent",
          parentId.toUpperCase(),
        ],
        sandbox,
      );
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(/^Posted reply to TM-1 \(event [0-9a-f]{64}\)\n$/);

      const req = fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`);
      expect(req?.body).toEqual({
        text: "Here is my update.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY, TEST_AGENT_BA_PUBKEY, TEST_OTHER_PUBKEY],
        parent: parentId,
      });

      // --text-file + --json without mentions omits mentions from request payload
      const msgFile = join(sandbox.dir, "msg.txt");
      writeFileSync(msgFile, "Reply from file.\n");
      const fileRes = await run(["reply", ROOT_1.slice(0, 12), "--text-file", msgFile, "--json"], sandbox);
      expect(fileRes.code).toBe(EXIT_OK);
      expect(JSON.parse(fileRes.stdout)).toMatchObject({
        ok: true,
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        text: "Reply from file.",
        mentions: [],
      });
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({ text: "Reply from file." });

      // --text-stdin + --wait-live + explicit --community (and also --community without --wait-live + raw hex mention)
      fake.state.communityStatusQueue = [{ team: "connecting" }, { team: "live" }];
      const stdinRes = await run(["reply", "TM-2", "--community", "team", "--wait-live", "--text-stdin"], sandbox, {
        stdin: "Stdin message\n",
        sleepFn: async () => undefined,
      });
      expect(stdinRes.code).toBe(EXIT_OK);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_2}/messages`)?.body).toEqual({ text: "Stdin message" });

      const directHexMention = await run(
        ["reply", "TM-2", "--community", "team", "--text", "Direct hex", "--mention", TEST_OTHER_PUBKEY, "--json"],
        sandbox,
      );
      expect(directHexMention.code).toBe(EXIT_OK);
      expect(JSON.parse(directHexMention.stdout)).toMatchObject({ mentions: [TEST_OTHER_PUBKEY] });

      // --dry-run JSON and text
      const before = fake.requests.length;
      const dryJson = await run(["reply", "TM-1", "--text", "Dry reply", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "reply",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        payload: { text: "Dry reply" },
      });
      const dryText = await run(["reply", "TM-1", "--text", "Dry reply", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");
      expect(fake.requests.slice(before).some((r) => r.method === "POST")).toBe(false);
    });

    it("supports --answer with open reason and fails with EXIT_CONFLICT when no open reason or unavailable", async () => {
      setTaskReason("team", ROOT_1, {
        type: "answer",
        label: "Answer question",
        at: Math.floor(Date.now() / 1000) - 30,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      });

      const res = await run(
        ["reply", "TM-1", "--answer", "--text", "Use Redis TTL.", "--mention", "ba-agent", "--json"],
        sandbox,
      );
      expect(res.code).toBe(EXIT_OK);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: true,
        key: "TM-1",
        text: "@Brainstorm Lead Use Redis TTL.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY, TEST_AGENT_BA_PUBKEY],
      });

      // TM-2 has reason: null
      const noReason = await run(["reply", "TM-2", "--answer", "--text", "Oops"], sandbox);
      expect(noReason.code).toBe(EXIT_CONFLICT);

      // Agent without relay pubkey -> unavailable -> EXIT_CONFLICT
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = null;
      const unavail = await run(["reply", "TM-1", "--answer", "--text", "No pubkey"], sandbox);
      expect(unavail.code).toBe(EXIT_CONFLICT);
      expect(unavail.stderr).toContain("no profile on the relay");
    });

    it("validates reply inputs, mention limits, null pubkeys, and parent format", async () => {
      const noText = await run(["reply", "TM-1"], sandbox);
      expect(noText.code).toBe(EXIT_VALIDATION);
      expect(noText.stderr).toContain("--text");

      const emptyText = await run(["reply", "TM-1", "--text", "   "], sandbox);
      expect(emptyText.code).toBe(EXIT_VALIDATION);
      expect(emptyText.stderr).toContain("cannot be empty");

      const multiText = await run(["reply", "TM-1", "--text", "a", "--text-stdin"], sandbox);
      expect(multiText.code).toBe(EXIT_VALIDATION);
      expect(multiText.stderr).toContain("Pass only one");

      const tooLong = await run(["reply", "TM-1", "--text", "a".repeat(65_537)], sandbox);
      expect(tooLong.code).toBe(EXIT_VALIDATION);
      expect(tooLong.stderr).toContain("65,536");

      const badParent = await run(["reply", "TM-1", "--text", "ok", "--parent", "not-hex"], sandbox);
      expect(badParent.code).toBe(EXIT_VALIDATION);
      expect(badParent.stderr).toContain("64-character hex");

      const emptyRef = await run(["reply", "   ", "--text", "ok"], sandbox);
      expect(emptyRef.code).toBe(EXIT_VALIDATION);
      expect(emptyRef.stderr).toContain("Task reference cannot be empty");

      // > 50 unique mentions (direct and merged with --answer)
      const fiftyOne = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, "0")).join(",");
      const tooManyMentions = await run(["reply", "TM-1", "--text", "too many", "--mention", fiftyOne], sandbox);
      expect(tooManyMentions.code).toBe(EXIT_VALIDATION);
      expect(tooManyMentions.stderr).toContain("At most 50 mentions");

      const fiftyOther = Array.from({ length: 50 }, (_, i) => (i + 1).toString(16).padStart(64, "0")).join(",");
      const mergedOverflow = await run(["reply", "TM-1", "--answer", "--text", "overflow", "--mention", fiftyOther], sandbox);
      expect(mergedOverflow.code).toBe(EXIT_VALIDATION);
      expect(mergedOverflow.stderr).toContain("At most 50 mentions");

      // Composed --answer message exceeding 65,536 characters
      const composedOverflow = await run(["reply", "TM-1", "--answer", "--text", "a".repeat(65_530)], sandbox);
      expect(composedOverflow.code).toBe(EXIT_VALIDATION);
      expect(composedOverflow.stderr).toContain("65,536");

      // Agent with null pubkey in --mention
      fake.state.agents["team"]!.find((a) => a.id === "ba-agent")!.pubkey = null;
      const nullMention = await run(["reply", "TM-1", "--text", "ping", "--mention", "ba-agent"], sandbox);
      expect(nullMention.code).toBe(EXIT_VALIDATION);
      expect(nullMention.stderr).toContain("no profile on the relay");

      // Stdin exceeding limit (both char limit and hard byte limit)
      const hugeStdin = await run(["reply", "TM-1", "--text-stdin"], sandbox, { stdin: "a".repeat(65_537) });
      expect(hugeStdin.code).toBe(EXIT_VALIDATION);
      expect(hugeStdin.stderr).toContain("65,536");

      const overByteCap = await run(["reply", "TM-1", "--text-stdin"], sandbox, { stdin: "a".repeat(262_145) });
      expect(overByteCap.code).toBe(EXIT_VALIDATION);
      expect(overByteCap.stderr).toContain("byte limit");
    });
  });

  describe("answer", () => {
    it("answers open answer reason, supports --to fallback, dry-run, and conflict checks", async () => {
      setTaskReason("team", ROOT_1, {
        type: "answer",
        label: "Answer Brainstorm Lead",
        at: Math.floor(Date.now() / 1000) - 60,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      });

      const res = await run(["answer", "TM-1", "--text", "Keep latency under 50ms."], sandbox);
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(/^Answered TM-1 -> @Brainstorm Lead \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({
        text: "@Brainstorm Lead Keep latency under 50ms.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // No open answer reason on TM-2 -> conflict without --to, succeeds with --to
      expect((await run(["answer", "TM-2", "--text", "Hello"], sandbox)).code).toBe(EXIT_CONFLICT);

      const fallback = await run(["answer", "TM-2", "--to", "agent-lead", "--text-stdin", "--json"], sandbox, {
        stdin: "Use HTTP 200.\n",
      });
      expect(fallback.code).toBe(EXIT_OK);
      expect(JSON.parse(fallback.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        text: "@Agent Lead Use HTTP 200.",
        mentions: [TEST_AGENT_LEAD_PUBKEY],
      });

      // Dry-run JSON & text
      const dryJson = await run(["answer", "TM-1", "--text", "Preview", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "answer",
        key: "TM-1",
        payload: { text: "@Brainstorm Lead Preview", mentions: [TEST_AGENT_BRAINSTORM_PUBKEY] },
      });
      const dryText = await run(["answer", "TM-1", "--text", "Preview", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Unavailable agent -> EXIT_CONFLICT
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = null;
      expect((await run(["answer", "TM-1", "--text", "No key"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("approve", () => {
    it("approves immediately without confirmation, supports --card, --dry-run, and conflict/validation errors", async () => {
      // Dry-run shows risk level and need when present
      setTaskReason("team", ROOT_1, {
        type: "approve",
        label: "Approve save",
        at: Math.floor(Date.now() / 1000) - 60,
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: CARD_1,
        need: 2,
        level: "HIGH",
      });

      const dryJson = await run(["approve", "TM-1", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "approve",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        card: CARD_1,
        level: "HIGH",
        need: 2,
        payload: { card: CARD_1 },
      });
      const dryText = await run(["approve", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain(CARD_1);
      expect(dryText.stdout).toContain("HIGH");
      expect(fake.requests.some((r) => r.method === "POST" && r.path.endsWith("/approve"))).toBe(false);

      // Execute directly with empty stdin (zero interactive confirmation!)
      const textRes = await run(["approve", "TM-1"], sandbox, { stdin: "" });
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toMatch(new RegExp(`^Approved TM-1 \\(card ${CARD_1}, event [0-9a-f]{64}\\)\\n$`));
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/approve`)?.body).toEqual({ card: CARD_1 });

      // Now TM-1 has no open card -> EXIT_CONFLICT
      const alreadyDone = await run(["approve", "TM-1"], sandbox);
      expect(alreadyDone.code).toBe(EXIT_CONFLICT);
      expect(alreadyDone.stderr).toContain("no open approval card");

      // Re-arm approval card on TM-2 and approve with explicit --card + --json
      const card2 = "55".repeat(32);
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: card2,
      });
      const explicitRes = await run(["approve", "TM-2", "--card", card2.toUpperCase(), "--json"], sandbox);
      expect(explicitRes.code).toBe(EXIT_OK);
      expect(JSON.parse(explicitRes.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        root: ROOT_2,
        community: "team",
        card: card2,
      });

      // Invalid --card -> EXIT_VALIDATION
      expect((await run(["approve", "TM-1", "--card", "bad"], sandbox)).code).toBe(EXIT_VALIDATION);
    });
  });

  describe("reject", () => {
    it("rejects immediately without confirmation via --reason/--reason-file/--reason-stdin, dry-run, and error handling", async () => {
      const dryJson = await run(["reject", "TM-1", "--reason", "Missing rollback step", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "reject",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        card: CARD_1,
        reason: "Missing rollback step",
        payload: { card: CARD_1, reason: "Missing rollback step" },
      });
      const dryText = await run(["reject", "TM-1", "--reason", "Missing rollback step", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      const res = await run(["reject", "TM-1", "--reason", "Missing rollback step"], sandbox);
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(new RegExp(`^Rejected TM-1 \\(card ${CARD_1}, event [0-9a-f]{64}\\)\\n$`));
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/reject`)?.body).toEqual({
        card: CARD_1,
        reason: "Missing rollback step",
      });

      // Re-arm and test --reason-file + --json + explicit --card
      const reasonFile = join(sandbox.dir, "reject.txt");
      writeFileSync(reasonFile, "Fix schema migration first.\n");
      const card2 = "66".repeat(32);
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: card2,
      });
      const fileRes = await run(["reject", "TM-2", "--card", card2, "--reason-file", reasonFile, "--json"], sandbox);
      expect(fileRes.code).toBe(EXIT_OK);
      expect(JSON.parse(fileRes.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        card: card2,
        reason: "Fix schema migration first.",
      });

      // Conflict when no open card
      expect((await run(["reject", "TM-2", "--reason", "Still no card"], sandbox)).code).toBe(EXIT_CONFLICT);

      // Validation errors
      expect((await run(["reject", "TM-1"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["reject", "TM-1", "--reason", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["reject", "TM-1", "--reason", "r".repeat(2_001)], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["reject", "TM-1", "--reason", "a", "--reason-stdin"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["reject", "TM-1", "--reason", "ok", "--card", "xyz"], sandbox)).code).toBe(EXIT_VALIDATION);
    });
  });

  describe("publish", () => {
    it("sends publish and change requests from open publish reason or --to, with dry-run and validation", async () => {
      setTaskReason("team", ROOT_2, {
        type: "publish",
        label: "Say publish",
        at: Math.floor(Date.now() / 1000) - 30,
        by: "agent-lead",
        forWho: [TEST_PUBKEY],
      });

      const pubText = await run(["publish", "TM-2"], sandbox);
      expect(pubText.code).toBe(EXIT_OK);
      expect(pubText.stdout).toMatch(/^Sent publish to TM-2 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_2}/messages`)?.body).toEqual({
        text: "@Agent Lead publish",
        mentions: [TEST_AGENT_LEAD_PUBKEY],
      });

      const changeJson = await run(["publish", "TM-2", "--change", "Expose /healthz metric", "--json"], sandbox);
      expect(changeJson.code).toBe(EXIT_OK);
      expect(JSON.parse(changeJson.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        action: "change",
        text: "@Agent Lead Expose /healthz metric",
        mentions: [TEST_AGENT_LEAD_PUBKEY],
      });

      const changeText = await run(["publish", "TM-2", "--change", "Rename flag"], sandbox);
      expect(changeText.code).toBe(EXIT_OK);
      expect(changeText.stdout).toMatch(/^Requested change on TM-2 \(event [0-9a-f]{64}\)\n$/);

      // Dry-run JSON & text
      const dryJson = await run(["publish", "TM-2", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "publish",
        key: "TM-2",
        payload: { text: "@Agent Lead publish", mentions: [TEST_AGENT_LEAD_PUBKEY] },
      });
      const dryText = await run(["publish", "TM-2", "--change", "Adjust timeout", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Without publish reason -> EXIT_CONFLICT unless --to is provided
      setTaskReason("team", ROOT_2, null);
      expect((await run(["publish", "TM-2"], sandbox)).code).toBe(EXIT_CONFLICT);
      const withTo = await run(["publish", "TM-2", "--to", "Agent Lead", "--json"], sandbox);
      expect(withTo.code).toBe(EXIT_OK);
      expect(JSON.parse(withTo.stdout)).toMatchObject({ ok: true, action: "publish", text: "@Agent Lead publish" });

      // Empty or oversized --change -> EXIT_VALIDATION
      expect((await run(["publish", "TM-2", "--to", "agent-lead", "--change", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
      const longChange = await run(["publish", "TM-2", "--to", "agent-lead", "--change", "c".repeat(65_537)], sandbox);
      expect(longChange.code).toBe(EXIT_VALIDATION);
      expect(longChange.stderr).toContain("65,536");

      // Unavailable agent -> EXIT_CONFLICT
      fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!.pubkey = null;
      expect((await run(["publish", "TM-2", "--to", "agent-lead"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("decide", () => {
    it("records accepted, rejected, and done decisions with mentions: [] and supports dry-run", async () => {
      const acc = await run(["decide", "TM-1", "accepted", "--reason", "Benchmarks confirm 3x speedup."], sandbox);
      expect(acc.code).toBe(EXIT_OK);
      expect(acc.stdout).toMatch(/^Recorded decision 'accepted' on TM-1 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({
        text: "accepted: Benchmarks confirm 3x speedup.",
        mentions: [],
      });

      const rej = await run(["decide", "TM-2", "rejected", "--reason-stdin", "--json"], sandbox, {
        stdin: "Duplicate of existing worker.\n",
      });
      expect(rej.code).toBe(EXIT_OK);
      expect(JSON.parse(rej.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        decision: "rejected",
        reason: "Duplicate of existing worker.",
        text: "rejected: Duplicate of existing worker.",
      });

      const reasonFile = join(sandbox.dir, "done.txt");
      writeFileSync(reasonFile, "Shipped in release 1.2.");
      const done = await run(["decide", "TM-1", "done", "--reason-file", reasonFile, "--json"], sandbox);
      expect(done.code).toBe(EXIT_OK);
      expect(JSON.parse(done.stdout)).toMatchObject({
        ok: true,
        decision: "done",
        text: "done: Shipped in release 1.2.",
      });

      const dryJson = await run(["decide", "TM-1", "accepted", "--reason", "Dry decision", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "decide",
        key: "TM-1",
        decision: "accepted",
        reason: "Dry decision",
        payload: { text: "accepted: Dry decision", mentions: [] },
      });
      const dryText = await run(["decide", "TM-1", "done", "--reason", "Dry done", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Validation errors
      expect((await run(["decide", "TM-1", "maybe", "--reason", "Nope"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["decide", "TM-1", "accepted"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["decide", "TM-1", "accepted", "--reason", "x".repeat(65_001)], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["decide", "TM-1"], sandbox)).code).toBe(EXIT_VALIDATION);
    });
  });

  describe("nudge", () => {
    it("nudges from open reason (with and without quota bypass), --to, and --force stall fallback", async () => {
      // Open nudge reason with blocked + until preserves exact quota-bypass wording
      const until = Date.UTC(2026, 6, 15, 10, 0, 0) / 1000;
      setTaskReason("team", ROOT_1, {
        type: "nudge",
        label: "Nudge Brainstorm Lead",
        at: Math.floor(Date.now() / 1000) - 60,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        blocked: TEST_AGENT_TECH_PUBKEY,
        until,
      });

      const quotaNudge = await run(["nudge", "TM-1", "--json"], sandbox);
      expect(quotaNudge.code).toBe(EXIT_OK);
      expect(JSON.parse(quotaNudge.stdout)).toMatchObject({
        ok: true,
        key: "TM-1",
        text: "@Brainstorm Lead Tech Agent cannot answer before 15 Jul 2026 10:00 UTC (its quota is used up): please go on without it.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // Open nudge reason without blocked/until
      setTaskReason("team", ROOT_1, {
        type: "nudge",
        label: "Nudge",
        at: Math.floor(Date.now() / 1000) - 60,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      });
      const quietNudge = await run(["nudge", "TM-1"], sandbox);
      expect(quietNudge.code).toBe(EXIT_OK);
      expect(quietNudge.stdout).toMatch(/^Nudged TM-1 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({
        text: "@Brainstorm Lead the round has gone quiet: please go on.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // Clear reason: without --to/--force -> EXIT_CONFLICT
      setTaskReason("team", ROOT_1, null);
      expect((await run(["nudge", "TM-1"], sandbox)).code).toBe(EXIT_CONFLICT);

      // --force uses TEMPLATES.brainstorm.stall.nudge ("brainstorm-lead")
      const forceStall = await run(["nudge", "TM-1", "--force", "--json"], sandbox);
      expect(forceStall.code).toBe(EXIT_OK);
      expect(JSON.parse(forceStall.stdout)).toMatchObject({
        ok: true,
        text: "@Brainstorm Lead the round has gone quiet: please go on.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // --force on template without stall.nudge (TM-2 is "agent" template) -> EXIT_CONFLICT
      expect((await run(["nudge", "TM-2", "--force"], sandbox)).code).toBe(EXIT_CONFLICT);

      // --to overrides cleanly + dry-run
      const byTo = await run(["nudge", "TM-2", "--to", "hackathon-lead", "--dry-run", "--json"], sandbox);
      expect(byTo.code).toBe(EXIT_OK);
      expect(JSON.parse(byTo.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "nudge",
        key: "TM-2",
        payload: {
          text: "@Hackathon Lead the round has gone quiet: please go on.",
          mentions: [TEST_AGENT_HACKATHON_PUBKEY],
        },
      });
      const dryText = await run(["nudge", "TM-2", "--to", "hackathon-lead", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Unavailable agent -> EXIT_CONFLICT
      fake.state.agents["team"]!.find((a) => a.id === "hackathon-lead")!.pubkey = null;
      expect((await run(["nudge", "TM-2", "--to", "hackathon-lead"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("retry", () => {
    it("retries from open reason or --to, enforces quota lock guard unless --force, and supports dry-run", async () => {
      const futureUntil = Math.floor(Date.now() / 1000) + 3600;
      setTaskReason("team", ROOT_1, {
        type: "retry",
        label: "Retry",
        at: Math.floor(Date.now() / 1000) - 30,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        until: futureUntil,
      });

      // Quota lock blocks retry without --force
      const locked = await run(["retry", "TM-1"], sandbox);
      expect(locked.code).toBe(EXIT_CONFLICT);
      expect(locked.stderr).toContain("UTC");
      expect(locked.stderr).toContain("--force");

      // --force bypasses quota lock
      const forced = await run(["retry", "TM-1", "--force"], sandbox);
      expect(forced.code).toBe(EXIT_OK);
      expect(forced.stdout).toMatch(/^Requested retry on TM-1 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({
        text: "@Brainstorm Lead please retry your last turn.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // Expired quota lock passes without --force
      setTaskReason("team", ROOT_1, {
        type: "retry",
        label: "Retry",
        at: Math.floor(Date.now() / 1000) - 600,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        until: Math.floor(Date.now() / 1000) - 10,
      });
      const unlocked = await run(["retry", "TM-1", "--json"], sandbox);
      expect(unlocked.code).toBe(EXIT_OK);
      expect(JSON.parse(unlocked.stdout)).toMatchObject({
        ok: true,
        key: "TM-1",
        text: "@Brainstorm Lead please retry your last turn.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // Dry-run JSON & text
      const dryJson = await run(["retry", "TM-1", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "retry",
        key: "TM-1",
      });
      const dryText = await run(["retry", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // No retry reason on TM-2 -> conflict unless --to
      expect((await run(["retry", "TM-2"], sandbox)).code).toBe(EXIT_CONFLICT);
      const withTo = await run(["retry", "TM-2", "--to", "agent-lead", "--json"], sandbox);
      expect(withTo.code).toBe(EXIT_OK);
      expect(JSON.parse(withTo.stdout)).toMatchObject({
        ok: true,
        text: "@Agent Lead please retry your last turn.",
        mentions: [TEST_AGENT_LEAD_PUBKEY],
      });

      // Unavailable agent -> EXIT_CONFLICT
      fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!.pubkey = null;
      expect((await run(["retry", "TM-2", "--to", "agent-lead"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("unblock", () => {
    it("posts unblock updates from open reason or --to, supports dry-run and validation", async () => {
      setTaskReason("team", ROOT_1, {
        type: "unblock",
        label: "Unblock",
        at: Math.floor(Date.now() / 1000) - 20,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      });

      const res = await run(["unblock", "TM-1", "--text", "Provisioned staging credentials."], sandbox);
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(/^Posted unblock update on TM-1 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/messages`)?.body).toEqual({
        text: "@Brainstorm Lead Provisioned staging credentials.",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });

      // No unblock reason -> conflict unless --to
      expect((await run(["unblock", "TM-2", "--text", "Fixed"], sandbox)).code).toBe(EXIT_CONFLICT);
      const withTo = await run(["unblock", "TM-2", "--to", "agent-lead", "--text-stdin", "--json"], sandbox, {
        stdin: "Permissions updated.\n",
      });
      expect(withTo.code).toBe(EXIT_OK);
      expect(JSON.parse(withTo.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        text: "@Agent Lead Permissions updated.",
        mentions: [TEST_AGENT_LEAD_PUBKEY],
      });

      // Dry-run JSON & text
      const dryJson = await run(["unblock", "TM-1", "--text", "Ready now", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "unblock",
        key: "TM-1",
        payload: { text: "@Brainstorm Lead Ready now", mentions: [TEST_AGENT_BRAINSTORM_PUBKEY] },
      });
      const dryText = await run(["unblock", "TM-1", "--text", "Ready now", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Validation & unavailable agent
      expect((await run(["unblock", "TM-1"], sandbox)).code).toBe(EXIT_VALIDATION);
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = null;
      expect((await run(["unblock", "TM-1", "--text", "No key"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("resolve", () => {
    it("auto-selects newest agent kind-9 event, supports fallbacks, explicit --event, and dry-run", async () => {
      // Add a newer kind-7 reaction on TM-1 to prove resolve skips non-kind-9 events and picks card1 (machine-agent)
      const tm1 = fake.state.tasks.get(`team:${ROOT_1}`)!;
      const reactionEv: NostrEvent = {
        id: "77".repeat(32),
        pubkey: TEST_PUBKEY,
        created_at: Math.floor(Date.now() / 1000) + 10,
        kind: 7,
        tags: [["h", "ch-brainstorm"], ["e", CARD_1]],
        content: "👍",
        sig: "0".repeat(128),
      };
      tm1.events.push(reactionEv);

      const dryJson = await run(["resolve", "TM-1", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "resolve",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        event: CARD_1,
        payload: { event: CARD_1 },
      });
      const dryText = await run(["resolve", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      const textRes = await run(["resolve", "TM-1"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toMatch(new RegExp(`^Resolved TM-1 \\(answered event ${CARD_1}, reaction [0-9a-f]{64}\\)\\n$`));
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/resolve`)?.body).toEqual({ event: CARD_1 });

      // Non-agent responder (pubkey !== requester, id !== root) takes priority over requester self-reply
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      const requesterReplyId = "88".repeat(32);
      const peerReplyId = "89".repeat(32);
      tm2.events.push({
        id: peerReplyId,
        pubkey: TEST_PUBKEY, // not tm2.summary.requester (TEST_OTHER_PUBKEY) and not in agents
        created_at: Math.floor(Date.now() / 1000) - 5,
        kind: 9,
        tags: [["h", "ch-general"], ["e", ROOT_2, "", "reply"]],
        content: "Peer answer",
        sig: "0".repeat(128),
      });
      tm2.events.push({
        id: requesterReplyId,
        pubkey: TEST_OTHER_PUBKEY, // same as tm2.summary.requester
        created_at: Math.floor(Date.now() / 1000),
        kind: 9,
        tags: [["h", "ch-general"], ["e", ROOT_2, "", "reply"]],
        content: "Self follow-up",
        sig: "0".repeat(128),
      });
      const peerDry = await run(["resolve", "TM-2", "--dry-run", "--json"], sandbox);
      expect(peerDry.code).toBe(EXIT_OK);
      expect(JSON.parse(peerDry.stdout)).toMatchObject({ event: peerReplyId });

      // Fallback tier 2: requester follow-up (id !== root) when no agent/non-requester reply exists
      tm2.events = tm2.events.filter((ev) => ev.id !== peerReplyId);
      const tier2Dry = await run(["resolve", "TM-2", "--dry-run", "--json"], sandbox);
      expect(tier2Dry.code).toBe(EXIT_OK);
      expect(JSON.parse(tier2Dry.stdout)).toMatchObject({ event: requesterReplyId });

      // Fallback tier 3: only root event exists
      tm2.events = tm2.events.slice(0, 1);
      const tier3Res = await run(["resolve", "TM-2", "--json"], sandbox);
      expect(tier3Res.code).toBe(EXIT_OK);
      expect(JSON.parse(tier3Res.stdout)).toMatchObject({ ok: true, key: "TM-2", event: ROOT_2 });

      // Explicit --event succeeds when present in detail.events, fails EXIT_VALIDATION when missing or invalid
      const explicitRes = await run(["resolve", "TM-1", "--event", ROOT_1.toUpperCase(), "--json"], sandbox);
      expect(explicitRes.code).toBe(EXIT_OK);
      expect(JSON.parse(explicitRes.stdout)).toMatchObject({ ok: true, event: ROOT_1 });

      expect((await run(["resolve", "TM-1", "--event", "not-hex"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["resolve", "TM-1", "--event", "99".repeat(32)], sandbox)).code).toBe(EXIT_VALIDATION);

      // No kind-9 events at all -> EXIT_CONFLICT
      tm2.events = [];
      expect((await run(["resolve", "TM-2"], sandbox)).code).toBe(EXIT_CONFLICT);
    });
  });

  describe("cancel", () => {
    it("cancels immediately without confirmation (with or without reason), checks done/canceled conflict, and handles auth/validation", async () => {
      // Dry-run with reason (JSON and text)
      const dryJson = await run(["cancel", "TM-1", "--reason", "Superseded by TM-2", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "cancel",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        reason: "Superseded by TM-2",
        payload: { reason: "Superseded by TM-2" },
      });
      const dryText = await run(["cancel", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      // Empty --reason "" is treated as omitted
      const emptyReasonDry = await run(["cancel", "TM-1", "--reason", "", "--dry-run", "--json"], sandbox);
      expect(emptyReasonDry.code).toBe(EXIT_OK);
      const emptyDryDoc = JSON.parse(emptyReasonDry.stdout) as Record<string, unknown>;
      expect(emptyDryDoc).not.toHaveProperty("reason");
      expect(emptyDryDoc["payload"]).toEqual({});

      // Execute cancel on TM-1 with --reason-stdin (zero confirmation prompt!)
      const res = await run(["cancel", "TM-1", "--reason-stdin"], sandbox, { stdin: "No longer needed.\n" });
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(/^Canceled TM-1 \(event [0-9a-f]{64}\)\n$/);
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/cancel`)?.body).toEqual({ reason: "No longer needed." });

      // Canceling an already canceled task -> local EXIT_CONFLICT (both normal and dry-run)
      expect((await run(["cancel", "TM-1"], sandbox)).code).toBe(EXIT_CONFLICT);
      expect((await run(["cancel", "TM-1", "--dry-run"], sandbox)).code).toBe(EXIT_CONFLICT);

      // Done task -> local EXIT_CONFLICT
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2.summary.col = "done";
      tm2.state.col = "done";
      expect((await run(["cancel", "TM-2"], sandbox)).code).toBe(EXIT_CONFLICT);

      // Re-open TM-2 and cancel with no reason + --json
      tm2.summary.col = "working";
      tm2.state.col = "working";
      const noReasonRes = await run(["cancel", "TM-2", "--json"], sandbox);
      expect(noReasonRes.code).toBe(EXIT_OK);
      const noReasonDoc = JSON.parse(noReasonRes.stdout) as Record<string, unknown>;
      expect(noReasonDoc).toMatchObject({ ok: true, key: "TM-2", root: ROOT_2, community: "team" });
      expect(noReasonDoc).not.toHaveProperty("reason");
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_2}/cancel`)?.body).toEqual({});

      // Server 403 (neither requester nor owner) -> EXIT_AUTH
      tm2.summary.col = "working";
      tm2.state.col = "working";
      fake.state.owners["team"] = TEST_OTHER_PUBKEY;
      const forbidden = await run(["cancel", "TM-2", "--reason", "Unauthorized"], sandbox);
      expect(forbidden.code).toBe(EXIT_AUTH);

      // Validation errors
      expect((await run(["cancel", "TM-2", "--reason", "x".repeat(2_001)], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["cancel", "TM-2", "--reason", "a", "--reason-stdin"], sandbox)).code).toBe(EXIT_VALIDATION);
    });
  });
});
