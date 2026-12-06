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

      // P2-5: multiline explicit --title rejected
      const multiLineTitle = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Line 1\nLine 2"],
        sandbox,
      );
      expect(multiLineTitle.code).toBe(EXIT_VALIDATION);
      expect(multiLineTitle.stderr).toContain("single line");

      // P0-3: multi-byte UTF-8 body exceeding 65,536 bytes fails before --dry-run reports ok:true
      const utf8Heavy = "ệ".repeat(21_845); // 21,845 chars (< 60,000), 65,535 bytes -> composed > 65,536
      const dryUtf8 = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "UTF8", "--body", utf8Heavy, "--dry-run"],
        sandbox,
      );
      expect(dryUtf8.code).toBe(EXIT_VALIDATION);
      expect(dryUtf8.stderr).toContain("65,536");
    });

    it("handles key:null create responses (P0-2), partial PUT /meta failures (P1-6), and sanitizes labels in dry-run text", async () => {
      // Sanitize labels in dry-run text output
      const dirtyLabelDry = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Clean", "--label", "bad\x1b[31mlabel", "--dry-run"],
        sandbox,
      );
      expect(dirtyLabelDry.code).toBe(EXIT_OK);
      expect(dirtyLabelDry.stdout).not.toContain("\x1b");

      // P0-2: POST /api/tasks returns key: null
      fake.state.nextCreateKeyNull = true;
      const keyNullJson = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Null key task", "--priority", "high", "--json"],
        sandbox,
      );
      expect(keyNullJson.code).toBe(EXIT_OK);
      expect(JSON.parse(keyNullJson.stdout)).toMatchObject({
        ok: true,
        key: null,
        community: "team",
        meta_applied: false,
      });
      expect(fake.requests.some((r) => r.method === "PUT" && r.path.endsWith("/meta"))).toBe(false);

      fake.state.nextCreateKeyNull = true;
      const keyNullText = await run(
        ["create", "--community", "team", "--kind", "brainstorm", "--title", "Null key text", "--priority", "urgent"],
        sandbox,
      );
      expect(keyNullText.code).toBe(EXIT_OK);
      expect(keyNullText.stderr).toContain("without assigning a key");
      expect(keyNullText.stderr).toContain("skipped applying priority/labels");

      // P1-6: PUT /meta fails after POST /api/tasks 201 -> non-retryable structured partial error
      fake.state.failNextMetaPut = { status: 500, body: { error: "meta_boom" } };
      const metaFail = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "brainstorm",
          "--title",
          "Partial meta failure",
          "--priority",
          "high",
          "--label",
          "ops",
          "--json",
        ],
        sandbox,
      );
      expect(metaFail.code).toBe(EXIT_RUNTIME);
      const failDoc = JSON.parse(metaFail.stdout) as Record<string, unknown>;
      expect(failDoc).toMatchObject({
        ok: false,
        error: "meta_update_failed",
        partial: true,
        created: true,
        community: "team",
        retryable: false,
      });
      expect(typeof failDoc["key"]).toBe("string");
      expect(typeof failDoc["root"]).toBe("string");
      expect(String(failDoc["message"])).toContain("Do NOT re-run");
      expect(String(failDoc["message"])).toContain("soltask meta");

      // Reject Unicode line/paragraph separators and VT/FF/NEL in --title
      for (const sep of ["\u000b", "\u000c", "\u0085", "\u2028", "\u2029"]) {
        expect(
          (await run(["create", "--community", "team", "--kind", "brainstorm", "--title", `Line1${sep}Line2`], sandbox)).code,
        ).toBe(EXIT_VALIDATION);
      }

      // PUT /meta failure safely shell-quotes labels with spaces/metacharacters in the recovery hint
      fake.state.failNextMetaPut = { status: 500, body: { error: "meta_boom" } };
      const metaQuoted = await run(
        [
          "create",
          "--community",
          "team",
          "--kind",
          "brainstorm",
          "--title",
          "Quoted recovery hint",
          "--label",
          "needs review",
          "--json",
        ],
        sandbox,
      );
      expect(metaQuoted.code).toBe(EXIT_RUNTIME);
      expect(String(JSON.parse(metaQuoted.stdout)["message"])).toContain("--labels 'needs review'");
    });
  });

  describe("reply", () => {
    it("posts replies via --text, --text-file, --text-stdin with mentions, parent, and dry-run", async () => {
      const parentId = CARD_1;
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

      // P1-11: --parent event ID must belong to the task's thread
      const missingParent = await run(["reply", "TM-1", "--text", "ok", "--parent", "44".repeat(32)], sandbox);
      expect(missingParent.code).toBe(EXIT_VALIDATION);
      expect(missingParent.stderr).toContain("does not belong");

      // P0-3: multi-byte UTF-8 > 65,536 bytes fails even in --dry-run
      const utf8Reply = await run(["reply", "TM-1", "--text", "ệ".repeat(21_846), "--dry-run"], sandbox);
      expect(utf8Reply.code).toBe(EXIT_VALIDATION);
      expect(utf8Reply.stderr).toContain("65,536");

      const emptyRef = await run(["reply", "   ", "--text", "ok"], sandbox);
      expect(emptyRef.code).toBe(EXIT_VALIDATION);
      expect(emptyRef.stderr).toContain("Task reference cannot be empty");

      // > 50 unique mentions (direct and merged with --answer)
      const fiftyOne = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, "0")).join(",");
      const tooManyMentions = await run(["reply", "TM-1", "--text", "too many", "--mention", fiftyOne], sandbox);
      expect(tooManyMentions.code).toBe(EXIT_VALIDATION);
      expect(tooManyMentions.stderr).toContain("At most 50 mentions");

      const fiftyOther = Array.from({ length: 50 }, (_, i) => (i + 1).toString(16).padStart(64, "0")).join(",");
      setTaskReason("team", ROOT_1, {
        type: "answer",
        label: "Answer Machine Agent",
        at: Math.floor(Date.now() / 1000) - 60,
        by: "machine-agent",
        forWho: [TEST_PUBKEY],
      });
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

      // P0-3: UTF-8 > 65,536 bytes fails in --dry-run
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = TEST_AGENT_BRAINSTORM_PUBKEY;
      expect((await run(["answer", "TM-1", "--text", "ệ".repeat(21_845), "--dry-run"], sandbox)).code).toBe(EXIT_VALIDATION);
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
        approvals_count: 0,
        payload: { card: CARD_1 },
      });
      const dryText = await run(["approve", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain(CARD_1);
      expect(dryText.stdout).toContain("HIGH");
      expect(dryText.stdout).toContain("0/2");
      expect(fake.requests.some((r) => r.method === "POST" && r.path.endsWith("/approve"))).toBe(false);

      // Execute directly with empty stdin (zero interactive confirmation!) and surface post-approval count (1/2)
      const textRes = await run(["approve", "TM-1"], sandbox, { stdin: "" });
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toMatch(new RegExp(`^Approved TM-1 \\(card ${CARD_1}, risk=HIGH, approvals=1/2, event [0-9a-f]{64}\\)\\n$`));
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/approve`)?.body).toEqual({ card: CARD_1 });

      // Now TM-1 has no open card -> EXIT_CONFLICT (including explicit stale --card dry-run without --force)
      const alreadyDone = await run(["approve", "TM-1"], sandbox);
      expect(alreadyDone.code).toBe(EXIT_CONFLICT);
      expect(alreadyDone.stderr).toContain("no open approval card");

      const closedCardDry = await run(["approve", "TM-1", "--card", CARD_1, "--dry-run", "--json"], sandbox);
      expect(closedCardDry.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(closedCardDry.stdout)).toMatchObject({ ok: false, error: "card_not_open" });

      const closedCardForcedDry = await run(["approve", "TM-1", "--card", CARD_1, "--force", "--dry-run"], sandbox);
      expect(closedCardForcedDry.code).toBe(EXIT_OK);

      // Re-arm approval card on TM-2 and test mismatched --card rejection vs matching --card + --json
      const card2 = "55".repeat(32);
      fake.state.tasks.get(`team:${ROOT_2}`)!.summary.forMe = true;
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: card2,
      });
      const mismatchedCard = await run(["approve", "TM-2", "--card", "54".repeat(32), "--dry-run", "--json"], sandbox);
      expect(mismatchedCard.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(mismatchedCard.stdout)).toMatchObject({ ok: false, error: "card_not_open" });

      const explicitRes = await run(["approve", "TM-2", "--card", card2.toUpperCase(), "--json"], sandbox);
      expect(explicitRes.code).toBe(EXIT_OK);
      expect(JSON.parse(explicitRes.stdout)).toMatchObject({
        ok: true,
        key: "TM-2",
        root: ROOT_2,
        community: "team",
        card: card2,
        approvals_before: 0,
        approvals_count: 1,
      });

      // Invalid --card -> EXIT_VALIDATION
      expect((await run(["approve", "TM-1", "--card", "bad"], sandbox)).code).toBe(EXIT_VALIDATION);

      // P1-1: forMe=false eligibility guard -> not_eligible_approver vs already_approved, bypassed by --force or explicit --card
      const card3 = "56".repeat(32);
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2.summary.forMe = false;
      tm2.state.approvals = [];
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_OTHER_PUBKEY],
        cardId: card3,
        need: 2,
        level: "HIGH",
      });

      const notEligible = await run(["approve", "TM-2", "--json"], sandbox);
      expect(notEligible.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(notEligible.stdout)).toMatchObject({
        ok: false,
        error: "not_for_me",
        waiting_on: ["Reviewer One"],
      });
      expect(JSON.parse(notEligible.stdout)["message"]).toContain("--force");

      // --force by an ineligible user (forMe=false, 0 approvals) MUST NOT increment approvals_count
      const forcedIneligible = await run(["approve", "TM-2", "--force", "--json"], sandbox);
      expect(forcedIneligible.code).toBe(EXIT_OK);
      expect(JSON.parse(forcedIneligible.stdout)).toMatchObject({
        ok: true,
        card: card3,
        level: "HIGH",
        need: 2,
        approvals_before: 0,
        approvals_count: 0,
      });

      // Re-arm card3 with already-approved user -> already_approved; --force keeps approvals_count=1
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_OTHER_PUBKEY],
        cardId: card3,
        need: 2,
        level: "HIGH",
      });
      tm2.state.approvals = [TEST_PUBKEY];
      const alreadyApproved = await run(["approve", "TM-2", "--json"], sandbox);
      expect(alreadyApproved.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(alreadyApproved.stdout)).toMatchObject({
        ok: false,
        error: "already_approved",
        waiting_on: ["Reviewer One"],
      });

      // --force overrides the eligibility guard and keeps approvals_count=1 (does not double-count)
      const forcedApprove = await run(["approve", "TM-2", "--force", "--json"], sandbox);
      expect(forcedApprove.code).toBe(EXIT_OK);
      expect(JSON.parse(forcedApprove.stdout)).toMatchObject({
        ok: true,
        card: card3,
        level: "HIGH",
        need: 2,
        approvals_before: 1,
        approvals_count: 1,
      });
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

      // P1-1: reject also enforces forMe eligibility guard unless --force or --card
      const card3 = "67".repeat(32);
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2.summary.forMe = false;
      tm2.state.approvals = [];
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_OTHER_PUBKEY],
        cardId: card3,
      });
      const rejectNotElig = await run(["reject", "TM-2", "--reason", "Wait", "--json"], sandbox);
      expect(rejectNotElig.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(rejectNotElig.stdout)).toMatchObject({ ok: false, error: "not_for_me" });

      // Closed/mismatched --card on reject --dry-run fails EXIT_CONFLICT without --force
      const rejectClosedCard = await run(
        ["reject", "TM-2", "--card", "68".repeat(32), "--reason", "Wrong card", "--dry-run", "--json"],
        sandbox,
      );
      expect(rejectClosedCard.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(rejectClosedCard.stdout)).toMatchObject({ ok: false, error: "card_not_open" });

      // HIGH-risk prior approver (already in state.approvals, forMe=false) IS permitted to reject without --force
      tm2.state.approvals = [TEST_PUBKEY];
      const rejectPriorApprover = await run(["reject", "TM-2", "--reason", "Found regression after approving", "--json"], sandbox);
      expect(rejectPriorApprover.code).toBe(EXIT_OK);
      expect(JSON.parse(rejectPriorApprover.stdout)).toMatchObject({ ok: true, card: card3 });

      // Re-arm ineligible card and test --force override
      tm2.state.approvals = [];
      setTaskReason("team", ROOT_2, {
        type: "approve",
        label: "Approve",
        at: Math.floor(Date.now() / 1000),
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_OTHER_PUBKEY],
        cardId: card3,
      });
      const rejectForced = await run(["reject", "TM-2", "--reason", "Override", "--force", "--json"], sandbox);
      expect(rejectForced.code).toBe(EXIT_OK);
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

      // P1-13 & P0-3: publish --change-file, --change-stdin, and UTF-8 65,536-byte validation
      fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!.pubkey = TEST_AGENT_LEAD_PUBKEY;
      const changeFile = join(sandbox.dir, "change.txt");
      writeFileSync(changeFile, "Add retry backoff metric.\n");
      const fromFile = await run(["publish", "TM-2", "--to", "agent-lead", "--change-file", changeFile, "--json"], sandbox);
      expect(fromFile.code).toBe(EXIT_OK);
      expect(JSON.parse(fromFile.stdout)).toMatchObject({
        ok: true,
        action: "change",
        text: "@Agent Lead Add retry backoff metric.",
      });

      const fromStdin = await run(["publish", "TM-2", "--to", "agent-lead", "--change-stdin", "--json"], sandbox, {
        stdin: "Update alert thresholds.\n",
      });
      expect(fromStdin.code).toBe(EXIT_OK);
      expect(JSON.parse(fromStdin.stdout)).toMatchObject({
        ok: true,
        action: "change",
        text: "@Agent Lead Update alert thresholds.",
      });

      expect(
        (await run(["publish", "TM-2", "--to", "agent-lead", "--change", "ệ".repeat(21_845), "--dry-run"], sandbox)).code,
      ).toBe(EXIT_VALIDATION);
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
      // P0-3: UTF-8 > 65,536 bytes fails in --dry-run
      expect((await run(["decide", "TM-1", "accepted", "--reason", "ệ".repeat(21_845), "--dry-run"], sandbox)).code).toBe(
        EXIT_VALIDATION,
      );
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

      // Live P0: --force on server-defined unknown template (`remediation`, `incident`) returns clean EXIT_CONFLICT (no TypeError!)
      const tm2Stored = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2Stored.summary.template = "remediation";
      const unknownTplNudge = await run(["nudge", "TM-2", "--force"], sandbox);
      expect(unknownTplNudge.code).toBe(EXIT_CONFLICT);
      expect(unknownTplNudge.stderr).toContain("remediation");
      expect(unknownTplNudge.stderr).not.toContain("TypeError");
      tm2Stored.summary.template = "agent";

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
      expect((await run(["unblock", "TM-1", "--text", "ệ".repeat(21_845), "--dry-run"], sandbox)).code).toBe(EXIT_VALIDATION);
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = null;
      expect((await run(["unblock", "TM-1", "--text", "No key"], sandbox)).code).toBe(EXIT_CONFLICT);
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = TEST_AGENT_BRAINSTORM_PUBKEY;

      // Machine-reported unblock reason refuses @mentioning a machine agent unless --to <LLM_AGENT> is passed
      const tm1 = fake.state.tasks.get(`team:${ROOT_1}`)!;
      tm1.summary.template = "remediation";
      setTaskReason("team", ROOT_1, {
        type: "unblock",
        label: "CI blocked",
        at: Math.floor(Date.now() / 1000) - 10,
        by: "machine-agent",
        forWho: [TEST_PUBKEY],
      });
      const machineMonitoring = await run(["unblock", "TM-1", "--text", "Fixed pipeline", "--json"], sandbox);
      expect(machineMonitoring.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(machineMonitoring.stdout)).toMatchObject({
        ok: false,
        error: "machine_not_mentionable",
      });
      expect(String(JSON.parse(machineMonitoring.stdout)["message"])).toContain("soltask resolve TM-1");
      expect(String(JSON.parse(machineMonitoring.stdout)["message"])).toContain("soltask reply TM-1");

      // Non-monitoring machine unblock guides to reply or --to
      tm1.summary.template = "brainstorm";
      setTaskReason("team", ROOT_1, {
        type: "unblock",
        label: "Gate error",
        at: Math.floor(Date.now() / 1000) - 10,
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
      });
      const machineOther = await run(["unblock", "TM-1", "--text", "Retried", "--json"], sandbox);
      expect(machineOther.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(machineOther.stdout)).toMatchObject({ ok: false, error: "machine_not_mentionable" });
      expect(String(JSON.parse(machineOther.stdout)["message"])).not.toContain("soltask resolve");
      expect(String(JSON.parse(machineOther.stdout)["message"])).toContain("soltask reply TM-1");

      // Explicit --to <LLM_AGENT> overrides machine reason.by cleanly
      const overrideTo = await run(["unblock", "TM-1", "--to", "brainstorm-lead", "--text", "Ready to continue", "--json"], sandbox);
      expect(overrideTo.code).toBe(EXIT_OK);
      expect(JSON.parse(overrideTo.stdout)).toMatchObject({
        ok: true,
        text: "@Brainstorm Lead Ready to continue",
        mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
      });
    });
  });

  describe("resolve", () => {
    it("defaults to task.root without extra agents/detail GETs, guards closed tasks unless --force, and validates explicit --event", async () => {
      const now = Math.floor(Date.now() / 1000);
      const tm1 = fake.state.tasks.get(`team:${ROOT_1}`)!;
      const agentAnswerId = "75".repeat(32);
      const reactionEv: NostrEvent = {
        id: "77".repeat(32),
        pubkey: TEST_PUBKEY,
        created_at: now + 10,
        kind: 7,
        tags: [["h", "ch-brainstorm"], ["e", agentAnswerId]],
        content: "👍",
        sig: "0".repeat(128),
      };
      tm1.events.push(
        {
          id: agentAnswerId,
          pubkey: TEST_AGENT_BRAINSTORM_PUBKEY,
          created_at: now - 50,
          kind: 9,
          tags: [["h", "ch-brainstorm"], ["e", ROOT_1, "", "reply"]],
          content: "Here is the brainstorm brief answer.",
          sig: "0".repeat(128),
        },
        reactionEv,
      );

      // Default resolve targets task.root with ZERO /api/agents and ZERO /api/tasks/:c/:root GETs!
      fake.requests.length = 0;
      const dryJson = await run(["resolve", "TM-1", "-c", "team", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "resolve",
        key: "TM-1",
        root: ROOT_1,
        community: "team",
        event: ROOT_1,
        payload: { event: ROOT_1 },
      });
      expect(fake.requests.some((r) => r.path === "/api/agents")).toBe(false);
      expect(fake.requests.some((r) => r.path === `/api/tasks/team/${ROOT_1}`)).toBe(false);

      const dryText = await run(["resolve", "TM-1", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");
      expect(dryText.stdout).toContain(ROOT_1);

      const textRes = await run(["resolve", "TM-1"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toMatch(new RegExp(`^Resolved TM-1 \\(event ${ROOT_1}, reaction [0-9a-f]{64}\\)\\n$`));
      expect(fake.lastRequest("POST", `/api/tasks/team/${ROOT_1}/resolve`)?.body).toEqual({ event: ROOT_1 });

      // Resolving an already-done or canceled task fails EXIT_CONFLICT (task_already_closed) unless --force
      const alreadyDone = await run(["resolve", "TM-1", "--json"], sandbox);
      expect(alreadyDone.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(alreadyDone.stdout)).toMatchObject({
        ok: false,
        error: "task_already_closed",
        key: "TM-1",
        col: "done",
      });
      const forcedDone = await run(["resolve", "TM-1", "--force", "--dry-run", "--json"], sandbox);
      expect(forcedDone.code).toBe(EXIT_OK);
      expect(JSON.parse(forcedDone.stdout)).toMatchObject({ ok: true, event: ROOT_1 });

      // Alert-only thread with zero agent replies still defaults cleanly to task.root
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;
      tm2.summary.template = "incident";
      const alertDry = await run(["resolve", "TM-2", "--dry-run", "--json"], sandbox);
      expect(alertDry.code).toBe(EXIT_OK);
      expect(JSON.parse(alertDry.stdout)).toMatchObject({ ok: true, event: ROOT_2 });

      // Explicit --event succeeds for kind-9 event, fails EXIT_VALIDATION for kind-7 reaction, missing, or invalid hex
      const peerReplyId = "89".repeat(32);
      tm2.events.push({
        id: peerReplyId,
        pubkey: TEST_PUBKEY,
        created_at: now - 5,
        kind: 9,
        tags: [["h", "ch-general"], ["e", ROOT_2, "", "reply"]],
        content: "Human colleague comment",
        sig: "0".repeat(128),
      });
      const explicitRes = await run(["resolve", "TM-2", "--event", peerReplyId.toUpperCase(), "--json"], sandbox);
      expect(explicitRes.code).toBe(EXIT_OK);
      expect(JSON.parse(explicitRes.stdout)).toMatchObject({ ok: true, event: peerReplyId });

      const explicitReaction = await run(["resolve", "TM-1", "--event", reactionEv.id, "--force"], sandbox);
      expect(explicitReaction.code).toBe(EXIT_VALIDATION);
      expect(explicitReaction.stderr).toContain("kind 7");

      expect((await run(["resolve", "TM-1", "--event", "not-hex"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["resolve", "TM-1", "--event", "99".repeat(32), "--force"], sandbox)).code).toBe(EXIT_VALIDATION);

      // Canceled task also blocked without --force
      tm2.summary.col = "canceled";
      tm2.state.col = "canceled";
      const canceledRes = await run(["resolve", "TM-2", "--json"], sandbox);
      expect(canceledRes.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(canceledRes.stdout)).toMatchObject({ ok: false, error: "task_already_closed", col: "canceled" });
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

  describe("PR #10 structured conflict codes, action guards, --kind aliases, dry-run parity, and waterfalls", () => {
    it("maps --kind agent and --kind plan aliases to kind='ask' on the wire and parallelizes Wave 1 in create", async () => {
      fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!.presence = "online";

      // --kind agent -> defaults #general / agent-lead, wire kind="ask"
      const agentDry = await run(
        ["create", "-c", "team", "--kind", "agent", "--title", "Agent task", "--body", "Line 1\nLine 2", "--dry-run", "--json"],
        sandbox,
      );
      expect(agentDry.code).toBe(EXIT_OK);
      const agentDryDoc = JSON.parse(agentDry.stdout) as { payload: Record<string, unknown>; channel: string; entry: string };
      expect(agentDryDoc.channel).toBe("general");
      expect(agentDryDoc.entry).toBe("agent-lead");
      expect(agentDryDoc.payload["kind"]).toBe("ask");

      // create --dry-run preserves newlines in Preview:
      const multiLineDry = await run(
        ["create", "-c", "team", "--kind", "agent", "--title", "Multi", "--body", "First line\nSecond line", "--dry-run"],
        sandbox,
      );
      expect(multiLineDry.code).toBe(EXIT_OK);
      expect(multiLineDry.stdout).toContain("First line\nSecond line");

      // Live create with --kind agent sends kind: "ask" on wire
      const agentLive = await run(
        ["create", "-c", "team", "--kind", "agent", "--title", "Live agent task", "--json"],
        sandbox,
      );
      expect(agentLive.code).toBe(EXIT_OK);
      expect(fake.lastRequest("POST", "/api/tasks")?.body).toMatchObject({ kind: "ask", entry: "agent-lead" });

      // --kind plan -> defaults #plan / plan-agent in ops, wire kind="ask"
      const planDry = await run(
        ["create", "-c", "ops", "--kind", "plan", "--title", "Plan task", "--dry-run", "--json"],
        sandbox,
      );
      expect(planDry.code).toBe(EXIT_OK);
      const planDryDoc = JSON.parse(planDry.stdout) as { payload: Record<string, unknown>; channel: string; entry: string };
      expect(planDryDoc.channel).toBe("plan");
      expect(planDryDoc.entry).toBe("plan-agent");
      expect(planDryDoc.payload["kind"]).toBe("ask");

      // Wave 1 parallelization in create when -c is known: communities + agents + tasks all in parallel
      let inFlight = 0;
      let maxInFlight = 0;
      const parallelRes = await run(
        ["create", "-c", "team", "--kind", "brainstorm", "--title", "Parallel wave", "--dry-run", "--json"],
        sandbox,
        {
          clientOptions: {
            fetchFn: async (input, init) => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await new Promise((r) => setTimeout(r, 15));
              try {
                return await fetch(input, init);
              } finally {
                inFlight -= 1;
              }
            },
          },
        },
      );
      expect(parallelRes.code).toBe(EXIT_OK);
      expect(maxInFlight).toBeGreaterThanOrEqual(3);
    });

    it("enforces structured conflict error codes, reply/answer dry-run text+mentions, reply --answer guard, decide/nudge closed guards, and cancel preflight", async () => {
      const tm1 = fake.state.tasks.get(`team:${ROOT_1}`)!;
      const tm2 = fake.state.tasks.get(`team:${ROOT_2}`)!;

      // 1. reply --answer rejects non-answer reason with wrong_task_reason unless --force
      const wrongAnswer = await run(["reply", "TM-1", "--answer", "--text", "hi", "--json"], sandbox);
      expect(wrongAnswer.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(wrongAnswer.stdout)).toMatchObject({ ok: false, error: "wrong_task_reason" });

      const forcedAnswer = await run(["reply", "TM-1", "--answer", "--force", "--text", "hi", "--dry-run"], sandbox);
      expect(forcedAnswer.code).toBe(EXIT_OK);
      expect(forcedAnswer.stdout).toContain("Text: @Machine Agent hi");
      expect(forcedAnswer.stdout).toContain("Mentions:");

      // answer --dry-run text shows composed Text: and Mentions:
      setTaskReason("team", ROOT_1, {
        type: "answer",
        label: "Answer Brainstorm Lead",
        at: Math.floor(Date.now() / 1000) - 10,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      });
      const answerDryText = await run(["answer", "TM-1", "--text", "Go with B", "--dry-run"], sandbox);
      expect(answerDryText.code).toBe(EXIT_OK);
      expect(answerDryText.stdout).toContain("Text: @Brainstorm Lead Go with B");
      expect(answerDryText.stdout).toContain("Mentions:");

      // 2. Structured conflict codes: no_open_card, wrong_task_reason, quota_locked (+ until & retry_after), task_already_closed
      const noCard = await run(["approve", "TM-2", "--json"], sandbox);
      expect(noCard.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(noCard.stdout)).toMatchObject({ ok: false, error: "no_open_card" });

      const wrongNudge = await run(["nudge", "TM-2", "--json"], sandbox);
      expect(wrongNudge.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(wrongNudge.stdout)).toMatchObject({ ok: false, error: "wrong_task_reason" });

      const futureUntil = Math.floor(Date.now() / 1000) + 120;
      setTaskReason("team", ROOT_2, {
        type: "retry",
        label: "Retry after quota",
        at: Math.floor(Date.now() / 1000) - 10,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        until: futureUntil,
      });
      const quotaLocked = await run(["retry", "TM-2", "--json"], sandbox);
      expect(quotaLocked.code).toBe(EXIT_CONFLICT);
      const quotaDoc = JSON.parse(quotaLocked.stdout) as { error: string; until: number; retry_after: number };
      expect(quotaDoc.error).toBe("quota_locked");
      expect(quotaDoc.until).toBe(futureUntil);
      expect(quotaDoc.retry_after).toBeGreaterThan(0);

      // 3. decide eliminates wasted loadDirectory() & detail GET AND guards closed tasks unless --force
      fake.requests.length = 0;
      const decideOpen = await run(["decide", "-c", "team", "TM-1", "accepted", "--reason", "Looks good", "--dry-run", "--json"], sandbox);
      expect(decideOpen.code).toBe(EXIT_OK);
      expect(fake.requests.some((r) => r.path === "/api/agents")).toBe(false);
      expect(fake.requests.some((r) => r.path === "/api/people")).toBe(false);
      expect(fake.requests.some((r) => r.path === `/api/tasks/team/${ROOT_1}`)).toBe(false);

      tm1.summary.col = "done";
      tm1.state.col = "done";
      const decideClosed = await run(["decide", "TM-1", "done", "--reason", "Closing", "--json"], sandbox);
      expect(decideClosed.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(decideClosed.stdout)).toMatchObject({ ok: false, error: "task_already_closed" });

      const decideForced = await run(["decide", "TM-1", "done", "--reason", "Re-recording", "--force", "--dry-run", "--json"], sandbox);
      expect(decideForced.code).toBe(EXIT_OK);

      // 4. nudge guards closed tasks with task_already_closed even under --force without --to
      tm1.summary.col = "canceled";
      tm1.state.col = "canceled";
      const nudgeCanceledForce = await run(["nudge", "TM-1", "--force", "--json"], sandbox);
      expect(nudgeCanceledForce.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(nudgeCanceledForce.stdout)).toMatchObject({ ok: false, error: "task_already_closed" });

      // Explicit --to + --force overrides closed guard on nudge
      const nudgeCanceledOverride = await run(["nudge", "TM-1", "--to", "brainstorm-lead", "--force", "--dry-run", "--json"], sandbox);
      expect(nudgeCanceledOverride.code).toBe(EXIT_OK);

      // 5. cancel uses resolveTaskTarget (ZERO detail GET on key ref), emits task_already_closed, and warns in --dry-run if member is not requester/admin
      const cancelClosed = await run(["cancel", "TM-1", "--json"], sandbox);
      expect(cancelClosed.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(cancelClosed.stdout)).toMatchObject({ ok: false, error: "task_already_closed" });

      fake.requests.length = 0;
      const cancelDryNoDetail = await run(["cancel", "-c", "team", "TM-2", "--dry-run", "--json"], sandbox);
      expect(cancelDryNoDetail.code).toBe(EXIT_OK);
      expect(fake.requests.some((r) => r.path === `/api/tasks/team/${ROOT_2}`)).toBe(false);

      // Member trying to cancel another requester's task -> dry-run authorization warning
      const savedCfg = sandbox.config()!;
      savedCfg["communities"] = [{ id: "team", role: "member", relay: "wss://relay.example.com/team" }];
      sandbox.writeConfig(savedCfg);
      const unauthDry = await run(["cancel", "-c", "team", "TM-2", "--dry-run", "--json"], sandbox);
      expect(unauthDry.code).toBe(EXIT_OK);
      const unauthDoc = JSON.parse(unauthDry.stdout) as { warnings?: string[] };
      expect(unauthDoc.warnings?.length).toBeGreaterThan(0);

      // Channel admin on remediation/incident task -> NO warning
      tm2.summary.template = "remediation";
      const chGen = fake.state.communities.find((c) => c.id === "team")!.channels.find((ch) => ch.id === tm2.summary.channel)!;
      chGen.myRole = "admin";
      const adminDry = await run(["cancel", "-c", "team", "TM-2", "--dry-run", "--json"], sandbox);
      expect(adminDry.code).toBe(EXIT_OK);
      expect(JSON.parse(adminDry.stdout)).not.toHaveProperty("warnings");
    });
  });
});
