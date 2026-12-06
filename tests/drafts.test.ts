import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_CONFLICT, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

describe("draft commands (list, show, create, update, delete, send, retry)", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    fake = await startFakeServer();
    sandbox = new Sandbox();
    await signIn(fake, sandbox);
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  describe("help and subcommand dispatch", () => {
    it("shows draft help and rejects missing or unknown subcommands", async () => {
      const help = await run(["draft", "--help"], sandbox);
      expect(help.code).toBe(EXIT_OK);
      for (const sub of ["list", "show", "create", "update", "delete", "send", "retry"]) {
        expect(help.stdout).toContain(sub);
      }

      const missing = await run(["draft"], sandbox);
      expect(missing.code).toBe(EXIT_VALIDATION);
      expect(missing.stderr).toContain("needs a subcommand");

      const bogus = await run(["draft", "unknown"], sandbox);
      expect(bogus.code).toBe(EXIT_VALIDATION);
      expect(bogus.stderr).toContain("Unknown draft subcommand");
    });
  });

  describe("draft list", () => {
    it("lists drafts in table and JSON, supports --community, --all, --q, and pending delivery status", async () => {
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("draft_0000000002", {
        id: "draft_0000000002",
        community: "ops",
        body: "Ops rollout plan\n\nStep one details.",
        createdAt: now - 200,
        updatedAt: now - 100,
        delivery: { channel: "ch-plan", entry: "plan-agent" },
      });

      const tableRes = await run(["draft", "list"], sandbox);
      expect(tableRes.code).toBe(EXIT_OK);
      expect(tableRes.stdout).toContain("ID");
      expect(tableRes.stdout).toContain("COMMUNITY");
      expect(tableRes.stdout).toContain("STATUS");
      expect(tableRes.stdout).toContain("TITLE");
      expect(tableRes.stdout).toContain("UPDATED");
      expect(tableRes.stdout).toContain("draft_0000000001");
      expect(tableRes.stdout).toContain("draft_0000000002");
      expect(tableRes.stdout).toContain("pending delivery");
      expect(tableRes.stdout).toContain("Draft proposal");
      expect(tableRes.stdout).toContain("Ops rollout plan");

      const byComm = await run(["draft", "list", "--community", "ops", "--json"], sandbox);
      expect(byComm.code).toBe(EXIT_OK);
      const byCommJson = JSON.parse(byComm.stdout) as { drafts: Array<{ id: string; title: string }>; total: number };
      expect(byCommJson.total).toBe(1);
      expect(byCommJson.drafts[0]).toMatchObject({ id: "draft_0000000002", title: "Ops rollout plan" });

      // Default community from env filters unless --all is passed
      const envFiltered = await run(["draft", "list", "--json"], sandbox, { env: { SOLTASK_COMMUNITY: "team" } });
      expect(envFiltered.code).toBe(EXIT_OK);
      expect(JSON.parse(envFiltered.stdout)).toMatchObject({ total: 1 });

      const envAll = await run(["draft", "list", "--all", "--json"], sandbox, { env: { SOLTASK_COMMUNITY: "team" } });
      expect(envAll.code).toBe(EXIT_OK);
      expect(JSON.parse(envAll.stdout)).toMatchObject({ total: 2 });

      // --q matches case-insensitively against id, community, and body
      const qBody = await run(["draft", "list", "--q", "STEP ONE", "--json"], sandbox);
      expect(qBody.code).toBe(EXIT_OK);
      expect(JSON.parse(qBody.stdout)).toMatchObject({ total: 1 });

      const qNone = await run(["draft", "list", "--q", "no-such-match"], sandbox);
      expect(qNone.code).toBe(EXIT_OK);
      expect(qNone.stdout.trim()).toBe("No drafts found.");

      // Malformed /api/drafts payload fails cleanly
      fake.state.scripted.set("GET /api/drafts", { status: 200, body: { broken: true } });
      const badRes = await run(["draft", "list"], sandbox);
      expect(badRes.code).toBe(EXIT_RUNTIME);
      expect(badRes.stderr).toContain("drafts");
    });
  });

  describe("draft show", () => {
    it("shows draft details by exact ID or >=6-char unique prefix, sanitizing control chars", async () => {
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("abcdef1234567890", {
        id: "abcdef1234567890",
        community: "team",
        body: "Clean title\n\nBody with \u001b[31mescape\u001b[0m text.",
        createdAt: now - 500,
        updatedAt: now - 300,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });

      const byPrefix = await run(["draft", "show", "abcdef"], sandbox);
      expect(byPrefix.code).toBe(EXIT_OK);
      expect(byPrefix.stdout).toContain("ID: abcdef1234567890");
      expect(byPrefix.stdout).toContain("Community: team");
      expect(byPrefix.stdout).toContain("pending delivery");
      expect(byPrefix.stdout).toContain("ch-brainstorm");
      expect(byPrefix.stdout).toContain("brainstorm-lead");
      expect(byPrefix.stdout).toContain("Title: Clean title");
      expect(byPrefix.stdout).not.toContain("\u001b");
      expect(byPrefix.stdout).toContain("Body with [31mescape[0m text.");

      const jsonRes = await run(["draft", "show", "draft_0000000001", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({
        title: "Draft proposal",
        body: "Details for review.",
        draft: { id: "draft_0000000001", community: "team" },
      });

      // Title-only draft omits trailing body section
      fake.state.drafts.set("titleonly0000001", {
        id: "titleonly0000001",
        community: "team",
        body: "Title only draft",
        createdAt: now - 100,
        updatedAt: now - 50,
      });
      const titleOnlyShow = await run(["draft", "show", "titleonly0000001"], sandbox);
      expect(titleOnlyShow.code).toBe(EXIT_OK);
      expect(titleOnlyShow.stdout).toContain("Title: Title only draft");
      expect(titleOnlyShow.stdout).not.toContain("\n\n");
    });

    it("rejects ambiguous prefix, short non-exact ID, empty ID, and missing draft", async () => {
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("draft_0000000009", {
        id: "draft_0000000009",
        community: "team",
        body: "Another draft",
        createdAt: now,
        updatedAt: now,
      });

      const ambig = await run(["draft", "show", "draft_000"], sandbox);
      expect(ambig.code).toBe(EXIT_VALIDATION);
      expect(ambig.stderr).toContain("Ambiguous");

      // Prefix shorter than 6 chars does not prefix-match
      const tooShort = await run(["draft", "show", "draft"], sandbox);
      expect(tooShort.code).toBe(EXIT_RUNTIME);
      expect(tooShort.stderr).toContain("Draft not found");

      const empty = await run(["draft", "show", "   "], sandbox);
      expect(empty.code).toBe(EXIT_VALIDATION);

      const missing = await run(["draft", "show", "zzzzzz9999999999", "--json"], sandbox);
      expect(missing.code).toBe(EXIT_RUNTIME);
      expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: "not_found", status: 404 });
    });
  });

  describe("draft create", () => {
    it("creates drafts with --title, --body, --body-file, --body-stdin, and explicit --id", async () => {
      const titleAndBody = await run(
        ["draft", "create", "--community", "team", "--title", "Cache plan", "--body", "Use Redis LRU.", "--id", "custom_id_123456"],
        sandbox,
      );
      expect(titleAndBody.code).toBe(EXIT_OK);
      expect(titleAndBody.stdout.trim()).toBe("Created draft custom_id_123456 in team: Cache plan");
      expect(fake.state.drafts.get("custom_id_123456")?.body).toBe("Cache plan\n\nUse Redis LRU.");

      const titleOnly = await run(["draft", "create", "--community", "team", "--title", "Quick idea", "--json"], sandbox);
      expect(titleOnly.code).toBe(EXIT_OK);
      const titleOnlyJson = JSON.parse(titleOnly.stdout) as { ok: boolean; id: string; community: string; title: string };
      expect(titleOnlyJson).toMatchObject({ ok: true, community: "team", title: "Quick idea" });
      expect(titleOnlyJson.id).toMatch(/^[\w-]{16}$/);
      expect(fake.state.drafts.get(titleOnlyJson.id)?.body).toBe("Quick idea");

      const bodyFile = join(sandbox.dir, "draft.md");
      writeFileSync(bodyFile, "File title\n\nParagraph from file.\n");
      const fromFile = await run(["draft", "create", "--community", "ops", "--body-file", bodyFile, "--json"], sandbox);
      expect(fromFile.code).toBe(EXIT_OK);
      const fromFileJson = JSON.parse(fromFile.stdout) as { id: string; community: string; title: string };
      expect(fromFileJson).toMatchObject({ community: "ops", title: "File title" });
      expect(fake.state.drafts.get(fromFileJson.id)?.body).toBe("File title\n\nParagraph from file.");

      const fromStdin = await run(["draft", "create", "--community", "team", "--body-stdin", "--json"], sandbox, {
        stdin: "Stdin title\n\nFrom stdin body.",
      });
      expect(fromStdin.code).toBe(EXIT_OK);
      expect(JSON.parse(fromStdin.stdout)).toMatchObject({ ok: true, community: "team", title: "Stdin title" });
    });

    it("auto-selects single community and fails with available list when multiple communities exist", async () => {
      const multi = await run(["draft", "create", "--title", "Needs community"], sandbox);
      expect(multi.code).toBe(EXIT_VALIDATION);
      expect(multi.stderr).toContain("team");
      expect(multi.stderr).toContain("ops");

      // Shrink server communities to 1 -> auto-selects it
      fake.state.communities = [fake.state.communities[0]!];
      const auto = await run(["draft", "create", "--title", "Auto selected", "--json"], sandbox);
      expect(auto.code).toBe(EXIT_OK);
      expect(JSON.parse(auto.stdout)).toMatchObject({ ok: true, community: "team", title: "Auto selected" });

      // Zero communities -> validation error
      fake.state.communities = [];
      const none = await run(["draft", "create", "--title", "No communities"], sandbox);
      expect(none.code).toBe(EXIT_VALIDATION);
    });

    it("supports --dry-run without posting and rejects invalid flags, IDs, empty content, and oversized input", async () => {
      const requestsBefore = fake.requests.length;
      const dryJson = await run(
        ["draft", "create", "--community", "team", "--title", "Dry title", "--body", "Dry body", "--dry-run", "--json"],
        sandbox,
      );
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "draft.create",
        community: "team",
        title: "Dry title",
        body: "Dry body",
      });
      expect(fake.requests.length).toBe(requestsBefore);

      const dryText = await run(
        ["draft", "create", "--community", "team", "--title", "Dry text", "--id", "dry_id_000000001", "--dry-run"],
        sandbox,
      );
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");
      expect(dryText.stdout).toContain("dry_id_000000001");

      // Multiple body sources
      const clash = await run(
        ["draft", "create", "--community", "team", "--body", "a", "--body-stdin"],
        sandbox,
        { stdin: "b" },
      );
      expect(clash.code).toBe(EXIT_VALIDATION);

      // Invalid explicit --id
      const badId = await run(["draft", "create", "--community", "team", "--title", "Hi", "--id", "short"], sandbox);
      expect(badId.code).toBe(EXIT_VALIDATION);

      // Empty content / empty --title / empty --body-file
      expect((await run(["draft", "create", "--community", "team"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["draft", "create", "--community", "team", "--title", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["draft", "create", "--community", "team", "--body-file", "  "], sandbox)).code).toBe(EXIT_VALIDATION);

      // Oversized body (> 65,536 bytes) and oversized stdin
      const hugeBody = await run(["draft", "create", "--community", "team", "--body", "a".repeat(65_537)], sandbox);
      expect(hugeBody.code).toBe(EXIT_VALIDATION);

      const hugeStdin = await run(["draft", "create", "--community", "team", "--body-stdin"], sandbox, {
        stdin: "a".repeat(65_537),
      });
      expect(hugeStdin.code).toBe(EXIT_VALIDATION);

      // Unexpected response missing id
      fake.state.scripted.set("POST /api/drafts", { status: 200, body: {} });
      const badResp = await run(["draft", "create", "--community", "team", "--title", "Missing id"], sandbox);
      expect(badResp.code).toBe(EXIT_RUNTIME);
      fake.state.scripted.delete("POST /api/drafts");

      // P2-5: multiline explicit --title rejected
      const multiLineTitle = await run(
        ["draft", "create", "--community", "team", "--title", "Line 1\nLine 2"],
        sandbox,
      );
      expect(multiLineTitle.code).toBe(EXIT_VALIDATION);
      expect(multiLineTitle.stderr).toContain("single line");

      // P2-7: draft create honors --wait-live in resolveTargetCommunity
      fake.state.communityStatusQueue = [
        { team: "connecting", ops: "live" },
        { team: "live", ops: "live" },
      ];
      fake.requests.length = 0;
      const waitLiveDraft = await run(
        ["draft", "create", "--community", "team", "--title", "Wait live draft", "--wait-live", "--json"],
        sandbox,
        { sleepFn: async () => undefined },
      );
      expect(waitLiveDraft.code).toBe(EXIT_OK);
      expect(fake.requests.filter((r) => r.path === "/api/communities").length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("draft update", () => {
    it("merges title/body edits, supports --replace, --body-file, --body-stdin, and --dry-run", async () => {
      // Update only title, keeping existing body
      const titleOnly = await run(["draft", "update", "draft_0000000001", "--title", "Renamed proposal"], sandbox);
      expect(titleOnly.code).toBe(EXIT_OK);
      expect(titleOnly.stdout.trim()).toBe("Updated draft draft_0000000001: Renamed proposal");
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Renamed proposal\n\nDetails for review.");

      // Update only body via prefix match, keeping title
      const bodyOnly = await run(["draft", "update", "draft_000000", "--body", "Updated details.", "--json"], sandbox);
      expect(bodyOnly.code).toBe(EXIT_OK);
      expect(JSON.parse(bodyOnly.stdout)).toEqual({
        ok: true,
        id: "draft_0000000001",
        community: "team",
        title: "Renamed proposal",
      });
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Renamed proposal\n\nUpdated details.");

      // Clear body while keeping title
      const clearBody = await run(["draft", "update", "draft_0000000001", "--body", ""], sandbox);
      expect(clearBody.code).toBe(EXIT_OK);
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Renamed proposal");

      // --replace replaces full markdown verbatim via --body-stdin
      const replaced = await run(["draft", "update", "draft_0000000001", "--replace", "--body-stdin", "--json"], sandbox, {
        stdin: "Brand new title\n\nBrand new body",
      });
      expect(replaced.code).toBe(EXIT_OK);
      expect(JSON.parse(replaced.stdout)).toMatchObject({ ok: true, title: "Brand new title" });
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Brand new title\n\nBrand new body");

      // Update body via --body-file
      const updateFile = join(sandbox.dir, "update-body.md");
      writeFileSync(updateFile, "Body loaded from file.\n");
      const fromFile = await run(["draft", "update", "draft_0000000001", "--body-file", updateFile], sandbox);
      expect(fromFile.code).toBe(EXIT_OK);
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Brand new title\n\nBody loaded from file.");

      // Restore body for subsequent dry-run assertions
      fake.state.drafts.get("draft_0000000001")!.body = "Brand new title\n\nBrand new body";

      // --dry-run does not send PUT
      const dryJson = await run(
        ["draft", "update", "draft_0000000001", "--title", "Dry updated", "--dry-run", "--json"],
        sandbox,
      );
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "draft.update",
        id: "draft_0000000001",
        title: "Dry updated",
        body: "Brand new body",
      });
      expect(fake.state.drafts.get("draft_0000000001")?.body).toBe("Brand new title\n\nBrand new body");

      const dryText = await run(["draft", "update", "draft_0000000001", "--title", "Dry text", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");
    });

    it("fails early with EXIT_CONFLICT on pending delivery and validates option combinations", async () => {
      // Missing any update flag
      expect((await run(["draft", "update", "draft_0000000001"], sandbox)).code).toBe(EXIT_VALIDATION);
      // --replace combined with --title
      expect(
        (await run(["draft", "update", "draft_0000000001", "--replace", "--title", "X", "--body", "Y"], sandbox)).code,
      ).toBe(EXIT_VALIDATION);
      // --replace without body source (only --title is already caught; test --replace alone)
      expect((await run(["draft", "update", "draft_0000000001", "--replace"], sandbox)).code).toBe(EXIT_VALIDATION);
      // --replace with empty body
      expect((await run(["draft", "update", "draft_0000000001", "--replace", "--body", "   "], sandbox)).code).toBe(
        EXIT_VALIDATION,
      );
      // Oversized update
      expect((await run(["draft", "update", "draft_0000000001", "--body", "b".repeat(65_537)], sandbox)).code).toBe(
        EXIT_VALIDATION,
      );
      // P2-5: multiline --title rejected
      const multiUpdateTitle = await run(["draft", "update", "draft_0000000001", "--title", "One\r\nTwo"], sandbox);
      expect(multiUpdateTitle.code).toBe(EXIT_VALIDATION);
      expect(multiUpdateTitle.stderr).toContain("single line");

      // Pending delivery -> EXIT_CONFLICT before any PUT
      fake.state.drafts.get("draft_0000000001")!.delivery = { channel: "ch-brainstorm", entry: "brainstorm-lead" };
      const conflict = await run(["draft", "update", "draft_0000000001", "--title", "Cannot edit"], sandbox);
      expect(conflict.code).toBe(EXIT_CONFLICT);
      expect(conflict.stderr).toContain("draft retry");
      expect(fake.lastRequest("PUT", "/api/drafts/draft_0000000001")).toBeUndefined();
    });
  });

  describe("draft delete", () => {
    it("deletes directly without confirmation prompt, supports --dry-run, and refuses pending delivery", async () => {
      const dryJson = await run(["draft", "delete", "draft_0000000001", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "draft.delete",
        id: "draft_0000000001",
        community: "team",
      });
      expect(fake.state.drafts.has("draft_0000000001")).toBe(true);

      const dryText = await run(["draft", "delete", "draft_0000000001", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      const delText = await run(["draft", "delete", "draft_000000"], sandbox);
      expect(delText.code).toBe(EXIT_OK);
      expect(delText.stdout.trim()).toBe("Deleted draft draft_0000000001.");
      expect(fake.state.drafts.has("draft_0000000001")).toBe(false);

      // Recreate for JSON delete test
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("draft_0000000002", {
        id: "draft_0000000002",
        community: "team",
        body: "To delete as json",
        createdAt: now,
        updatedAt: now,
      });
      const delJson = await run(["draft", "delete", "draft_0000000002", "--json"], sandbox);
      expect(delJson.code).toBe(EXIT_OK);
      expect(JSON.parse(delJson.stdout)).toEqual({
        ok: true,
        deleted: true,
        id: "draft_0000000002",
        community: "team",
      });

      // Pending delivery -> EXIT_CONFLICT
      fake.state.drafts.set("draft_0000000003", {
        id: "draft_0000000003",
        community: "team",
        body: "Locked draft",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      const conflict = await run(["draft", "delete", "draft_0000000003"], sandbox);
      expect(conflict.code).toBe(EXIT_CONFLICT);
      expect(fake.state.drafts.has("draft_0000000003")).toBe(true);
    });
  });

  describe("draft send", () => {
    it("sends a draft via --kind, follows up with priority/labels meta, and deletes the draft on server", async () => {
      const res = await run(
        [
          "draft",
          "send",
          "draft_0000000001",
          "--kind",
          "brainstorm",
          "--priority",
          "high",
          "--labels",
          "backend,api",
          "--label",
          "api",
          "--label",
          "q4",
        ],
        sandbox,
      );
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toMatch(
        /^Sent draft draft_0000000001 as TM-3 \([0-9a-f]{64}\) in team #brainstorm -> @Brainstorm Lead\n$/,
      );
      expect(fake.state.drafts.has("draft_0000000001")).toBe(false);

      const postReq = fake.lastRequest("POST", "/api/tasks");
      expect(postReq?.body).toEqual({
        community: "team",
        channel: "ch-brainstorm",
        entry: "brainstorm-lead",
        title: "Draft proposal",
        body: "Details for review.",
        draftId: "draft_0000000001",
        kind: "brainstorm",
      });

      // Verify follow-up PUT /api/tasks/team/:root/meta updated stored task
      const created = [...fake.state.tasks.values()].find((t) => t.summary.key === "TM-3");
      expect(created?.summary.priority).toBe("high");
      expect(created?.summary.labels).toEqual(["backend", "api", "q4"]);
    });

    it("supports --channel/--entry, --wait-live, JSON output, warnings, and skips meta PUT when priority is normal with no labels", async () => {
      const now = Math.floor(Date.now() / 1000);
      // Put a shipping apply task so preflight produces a warning
      const applyRoot = "44".repeat(32);
      fake.state.tasks.set(`team:${applyRoot}`, {
        summary: {
          key: "TM-9",
          community: "team",
          root: applyRoot,
          channel: "ch-general",
          template: "agent",
          title: "Applying infra",
          requester: null,
          col: "shipping",
          stage: "apply",
          stageLabel: "Apply",
          forMe: false,
          since: now - 60,
          last: now - 30,
          agentMsgs: 1,
          ticks: [],
          active: [],
          links: {},
          priority: "normal",
          labels: [],
          version: 1,
        },
        state: {
          col: "shipping",
          stage: "apply",
          stageIdx: 8,
          reason: null,
          approvals: [],
          agentMsgs: 1,
          personMsgs: 1,
          ticks: [],
          since: now - 60,
          last: now - 30,
          links: {},
          stageAt: {},
          active: [],
        },
        events: [],
      });

      fake.state.communityStatusQueue = [
        { team: "connecting", ops: "live" },
        { team: "live", ops: "live" },
      ];

      const jsonRes = await run(
        [
          "draft",
          "send",
          "draft_0000000001",
          "--channel",
          "brainstorm",
          "--entry",
          "Brainstorm Lead",
          "--priority",
          "normal",
          "--wait-live",
          "--json",
        ],
        sandbox,
        { sleepFn: async () => undefined },
      );
      expect(jsonRes.code).toBe(EXIT_OK);
      const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        ok: true,
        draft_id: "draft_0000000001",
        key: "TM-3",
        community: "team",
        channel: "brainstorm",
        entry: "brainstorm-lead",
        template: "brainstorm",
        priority: "normal",
        labels: [],
      });
      expect(Array.isArray(parsed["warnings"])).toBe(true);
      expect((parsed["warnings"] as string[])[0]).toContain("TM-9");
      // No PUT /meta request when priority is normal and labels empty
      expect(fake.requests.some((r) => r.method === "PUT" && r.path.endsWith("/meta"))).toBe(false);
    });

    it("supports --dry-run (valid and blocked) and emits warnings to stderr in text mode", async () => {
      // Valid dry-run JSON
      const dryOk = await run(
        [
          "draft",
          "send",
          "draft_0000000001",
          "--kind",
          "brainstorm",
          "--priority",
          "urgent",
          "--label",
          "triage",
          "--dry-run",
          "--json",
        ],
        sandbox,
      );
      expect(dryOk.code).toBe(EXIT_OK);
      expect(JSON.parse(dryOk.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "draft.send",
        draft_id: "draft_0000000001",
        community: "team",
        channel: { id: "ch-brainstorm", slug: "brainstorm" },
        entry: { id: "brainstorm-lead", name: "Brainstorm Lead" },
        template: "brainstorm",
        blockers: [],
        warnings: [],
        payload: {
          community: "team",
          channel: "ch-brainstorm",
          entry: "brainstorm-lead",
          draftId: "draft_0000000001",
          kind: "brainstorm",
        },
        meta: { priority: "urgent", labels: ["triage"] },
      });
      expect(fake.lastRequest("POST", "/api/tasks")).toBeUndefined();

      // Blocked dry-run (no kind or channel) -> EXIT_VALIDATION, blockers on stderr (matching create --dry-run)
      const dryBlocked = await run(["draft", "send", "draft_0000000001", "--dry-run"], sandbox);
      expect(dryBlocked.code).toBe(EXIT_VALIDATION);
      expect(dryBlocked.stderr).toContain("Blocker:");
      expect(dryBlocked.stderr).toContain("Choose a task kind or channel.");

      // Live blocked draft send emits unified error: "preflight_failed"
      const liveBlocked = await run(["draft", "send", "draft_0000000001", "--json"], sandbox);
      expect(liveBlocked.code).toBe(EXIT_VALIDATION);
      expect(JSON.parse(liveBlocked.stdout)).toMatchObject({ ok: false, error: "preflight_failed" });

      // --kind agent alias maps to kind="ask" on the wire with #general / agent-lead defaults
      fake.state.agents["team"]!.find((a) => a.id === "agent-lead")!.presence = "online";
      const aliasDry = await run(["draft", "send", "draft_0000000001", "--kind", "agent", "--dry-run", "--json"], sandbox);
      expect(aliasDry.code).toBe(EXIT_OK);
      expect(JSON.parse(aliasDry.stdout)).toMatchObject({
        ok: true,
        action: "draft.send",
        channel: { slug: "general" },
        entry: { id: "agent-lead" },
        payload: { kind: "ask" },
      });

      // Dry-run text with unknown agent presence warning and meta summary -> emitted cleanly
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.presence = "unknown";
      const dryWarn = await run(
        ["draft", "send", "draft_0000000001", "--kind", "brainstorm", "--priority", "high", "--label", "triage", "--dry-run"],
        sandbox,
      );
      expect(dryWarn.code).toBe(EXIT_OK);
      expect(dryWarn.stderr).toContain("no recent presence");
      expect(dryWarn.stdout).toContain("Channel: #brainstorm");
      expect(dryWarn.stdout).toContain("Meta: priority=high, labels=triage");
    });

    it("allows --force to bypass offline agent blocker, but NEVER bypasses structural blockers", async () => {
      // agent-lead in #general is offline in fake-server default state
      const blockedOffline = await run(
        ["draft", "send", "draft_0000000001", "--channel", "general", "--entry", "agent-lead"],
        sandbox,
      );
      expect(blockedOffline.code).toBe(EXIT_VALIDATION);
      expect(blockedOffline.stderr).toContain("is down");
      expect(fake.lastRequest("POST", "/api/tasks")).toBeUndefined();

      // --force bypasses offline agent
      const forced = await run(
        ["draft", "send", "draft_0000000001", "--channel", "general", "--entry", "agent-lead", "--force", "--json"],
        sandbox,
      );
      expect(forced.code).toBe(EXIT_OK);
      expect(JSON.parse(forced.stdout)).toMatchObject({
        ok: true,
        draft_id: "draft_0000000001",
        channel: "general",
        entry: "agent-lead",
      });

      // Recreate draft to test structural blockers that --force CANNOT bypass
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("draft_0000000002", {
        id: "draft_0000000002",
        community: "team",
        body: "Hackathon without drafter\n\nNeeds a drafter mention.",
        createdAt: now,
        updatedAt: now,
      });

      // implementation kind cannot be forced
      const implBlocked = await run(["draft", "send", "draft_0000000002", "--kind", "implementation", "--force"], sandbox);
      expect(implBlocked.code).toBe(EXIT_VALIDATION);
      expect(implBlocked.stderr).toContain("Implementation tasks");

      // missing hackathon drafter cannot be forced (even if hackathon-lead is offline!)
      fake.state.agents["team"]!.find((a) => a.id === "hackathon-lead")!.presence = "offline";
      const hackBlocked = await run(["draft", "send", "draft_0000000002", "--kind", "hackathons", "--force"], sandbox);
      expect(hackBlocked.code).toBe(EXIT_VALIDATION);
      expect(hackBlocked.stderr).toContain("@BA Agent or @Tech Agent");

      // named hackathon drafter with missing relay pubkey cannot be forced either
      fake.state.drafts.set("draft_0000000004", {
        id: "draft_0000000004",
        community: "team",
        body: "Hackathon with unavailable drafter\n\nPlease have @BA Agent draft this.",
        createdAt: now,
        updatedAt: now,
      });
      fake.state.agents["team"]!.find((a) => a.id === "ba-agent")!.pubkey = null;
      const drafterMissing = await run(["draft", "send", "draft_0000000004", "--kind", "hackathons", "--force"], sandbox);
      expect(drafterMissing.code).toBe(EXIT_VALIDATION);
      expect(drafterMissing.stderr).toContain("drafter is unavailable");

      // valid hackathon draft with offline lead succeeds under --force once drafter is available
      fake.state.agents["team"]!.find((a) => a.id === "ba-agent")!.pubkey = "d".repeat(64);
      const hackForcedOk = await run(["draft", "send", "draft_0000000004", "--kind", "hackathons", "--force"], sandbox);
      expect(hackForcedOk.code).toBe(EXIT_OK);
      expect(hackForcedOk.stderr).toContain("bypassed with --force");

      // in-thread-only entry agent cannot be forced
      const threadOnly = await run(
        ["draft", "send", "draft_0000000002", "--channel", "brainstorm", "--entry", "machine-agent", "--force"],
        sandbox,
      );
      expect(threadOnly.code).toBe(EXIT_VALIDATION);
      expect(threadOnly.stderr).toContain("existing thread");

      // missing relay pubkey cannot be forced
      fake.state.agents["team"]!.find((a) => a.id === "brainstorm-lead")!.pubkey = null;
      const noPubkey = await run(["draft", "send", "draft_0000000002", "--kind", "brainstorm", "--force"], sandbox);
      expect(noPubkey.code).toBe(EXIT_VALIDATION);
      expect(noPubkey.stderr).toContain("no profile on the relay");
    });

    it("validates title length, body length, label count, label length, and choice options before write", async () => {
      const now = Math.floor(Date.now() / 1000);

      // Invalid --kind choice
      expect((await run(["draft", "send", "draft_0000000001", "--kind", "invalid"], sandbox)).code).toBe(EXIT_VALIDATION);
      // Invalid --priority choice
      expect(
        (await run(["draft", "send", "draft_0000000001", "--kind", "brainstorm", "--priority", "critical"], sandbox)).code,
      ).toBe(EXIT_VALIDATION);

      // > 10 labels
      const tooManyLabels = await run(
        [
          "draft",
          "send",
          "draft_0000000001",
          "--kind",
          "brainstorm",
          "--labels",
          "l1,l2,l3,l4,l5,l6,l7,l8,l9,l10,l11",
        ],
        sandbox,
      );
      expect(tooManyLabels.code).toBe(EXIT_VALIDATION);

      // Label > 40 chars
      const longLabel = await run(
        ["draft", "send", "draft_0000000001", "--kind", "brainstorm", "--label", "x".repeat(41)],
        sandbox,
      );
      expect(longLabel.code).toBe(EXIT_VALIDATION);

      // Title > 200 chars
      fake.state.drafts.set("draft_longtitle1", {
        id: "draft_longtitle1",
        community: "team",
        body: "t".repeat(201),
        createdAt: now,
        updatedAt: now,
      });
      const longTitle = await run(["draft", "send", "draft_longtitle1", "--kind", "brainstorm"], sandbox);
      expect(longTitle.code).toBe(EXIT_VALIDATION);
      expect(longTitle.stderr).toContain("200");

      // Body > 60,000 chars
      fake.state.drafts.set("draft_longbody01", {
        id: "draft_longbody01",
        community: "team",
        body: `Short title\n\n${"b".repeat(60_001)}`,
        createdAt: now,
        updatedAt: now,
      });
      const longBody = await run(["draft", "send", "draft_longbody01", "--kind", "brainstorm"], sandbox);
      expect(longBody.code).toBe(EXIT_VALIDATION);
      expect(longBody.stderr).toContain("60000");

      expect(fake.lastRequest("POST", "/api/tasks")).toBeUndefined();
    });

    it("guards pending-delivery overrides (P0-5), enforces UTF-8 65536-byte limit before dry-run (P0-3), handles key:null (P0-2) and partial PUT /meta failures (P1-6)", async () => {
      const now = Math.floor(Date.now() / 1000);

      // P0-5: draft send rejects --kind / --channel / --entry on pending-delivery draft with EXIT_CONFLICT
      fake.state.drafts.set("draft_pending001", {
        id: "draft_pending001",
        community: "team",
        body: "Pending draft\n\nDetails",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      const overrideKind = await run(["draft", "send", "draft_pending001", "--kind", "canon", "--json"], sandbox);
      expect(overrideKind.code).toBe(EXIT_CONFLICT);
      expect(JSON.parse(overrideKind.stdout)).toMatchObject({ ok: false, error: "draft_pending_delivery" });
      expect((await run(["draft", "send", "draft_pending001", "--channel", "canon"], sandbox)).code).toBe(EXIT_CONFLICT);
      expect((await run(["draft", "send", "draft_pending001", "--entry", "canon-lead"], sandbox)).code).toBe(EXIT_CONFLICT);

      // P0-3: multi-byte UTF-8 body (< 60,000 chars, > 65,536 bytes when composed with @Agent prefix) fails in dry-run & live!
      fake.state.drafts.set("draft_utf8heavy1", {
        id: "draft_utf8heavy1",
        community: "team",
        body: `UTF8 title\n\n${"ệ".repeat(21_845)}`, // 21,845 * 3 = 65,535 bytes + title + @Brainstorm Lead > 65,536!
        createdAt: now,
        updatedAt: now,
      });
      const dryUtf8 = await run(["draft", "send", "draft_utf8heavy1", "--kind", "brainstorm", "--dry-run"], sandbox);
      expect(dryUtf8.code).toBe(EXIT_VALIDATION);
      expect(dryUtf8.stderr).toContain("65,536");

      // P0-2: POST /api/tasks returns key: null -> succeeds with key: null, skips PUT /meta with meta_applied: false
      fake.state.nextCreateKeyNull = true;
      const keyNullJson = await run(
        ["draft", "send", "draft_0000000001", "--kind", "brainstorm", "--priority", "high", "--label", "ops", "--json"],
        sandbox,
      );
      expect(keyNullJson.code).toBe(EXIT_OK);
      expect(JSON.parse(keyNullJson.stdout)).toMatchObject({
        ok: true,
        draft_id: "draft_0000000001",
        key: null,
        meta_applied: false,
      });
      expect(fake.requests.some((r) => r.method === "PUT" && r.path.endsWith("/meta"))).toBe(false);

      // Text mode key: null prints root and emits warning to stderr
      fake.state.drafts.set("draft_keynull002", {
        id: "draft_keynull002",
        community: "team",
        body: "Key null text mode",
        createdAt: now,
        updatedAt: now,
      });
      fake.state.nextCreateKeyNull = true;
      const keyNullText = await run(["draft", "send", "draft_keynull002", "--kind", "brainstorm", "--priority", "urgent"], sandbox);
      expect(keyNullText.code).toBe(EXIT_OK);
      expect(keyNullText.stderr).toContain("without assigning a key");
      expect(keyNullText.stderr).toContain("skipped applying priority/labels");

      // P1-6: PUT /meta fails after POST /api/tasks 201 -> non-retryable structured partial error with key, root, draft_id, meta command
      fake.state.drafts.set("draft_metafail01", {
        id: "draft_metafail01",
        community: "team",
        body: "Meta partial fail draft",
        createdAt: now,
        updatedAt: now,
      });
      fake.state.failNextMetaPut = { status: 500, body: { error: "meta_boom" } };
      const metaFail = await run(
        ["draft", "send", "draft_metafail01", "--kind", "brainstorm", "--priority", "high", "--label", "urgent-tag", "--json"],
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
        draft_id: "draft_metafail01",
        retryable: false,
      });
      expect(typeof failDoc["key"]).toBe("string");
      expect(typeof failDoc["root"]).toBe("string");
      expect(String(failDoc["message"])).toContain("soltask meta");
    });
  });

  describe("draft retry", () => {
    it("retries a pending-delivery draft in text, JSON, and --dry-run modes, and rejects non-pending drafts with EXIT_CONFLICT", async () => {
      // Non-pending draft -> EXIT_CONFLICT
      const notPending = await run(["draft", "retry", "draft_0000000001"], sandbox);
      expect(notPending.code).toBe(EXIT_CONFLICT);
      expect(notPending.stderr).toContain("not waiting for delivery confirmation");
      expect(notPending.stderr).toContain("soltask draft send");

      // Mark pending delivery
      fake.state.drafts.get("draft_0000000001")!.delivery = {
        channel: "ch-brainstorm",
        entry: "brainstorm-lead",
      };

      const dryJson = await run(["draft", "retry", "draft_0000000001", "--dry-run", "--json"], sandbox);
      expect(dryJson.code).toBe(EXIT_OK);
      expect(JSON.parse(dryJson.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "draft.retry",
        draft_id: "draft_0000000001",
        community: "team",
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
        title: "Draft proposal",
        body: "Details for review.",
      });
      expect(fake.lastRequest("POST", "/api/tasks")).toBeUndefined();

      const dryText = await run(["draft", "retry", "draft_0000000001", "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run:");

      const retried = await run(["draft", "retry", "draft_000000"], sandbox);
      expect(retried.code).toBe(EXIT_OK);
      expect(retried.stdout).toMatch(/^Retried draft draft_0000000001 -> TM-3 \([0-9a-f]{64}\) in team\n$/);
      expect(fake.state.drafts.has("draft_0000000001")).toBe(false);

      // Retry another pending draft in JSON mode
      const now = Math.floor(Date.now() / 1000);
      fake.state.drafts.set("draft_retry_json", {
        id: "draft_retry_json",
        community: "ops",
        body: "Retry ops plan",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-plan", entry: "plan-agent" },
      });
      const retriedJson = await run(["draft", "retry", "draft_retry_json", "--json"], sandbox);
      expect(retriedJson.code).toBe(EXIT_OK);
      expect(JSON.parse(retriedJson.stdout)).toMatchObject({
        ok: true,
        draft_id: "draft_retry_json",
        key: "OPS-1",
        community: "ops",
        delivery: { channel: "ch-plan", entry: "plan-agent" },
      });

      // P1-13 + P0-3 + P0-2 + P1-6 on draft retry: --priority, --labels, --label, UTF-8 byte check, key:null, partial meta fail
      fake.state.drafts.set("draft_retry_meta", {
        id: "draft_retry_meta",
        community: "team",
        body: "Retry with meta\n\nDetails",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      const retryDryMeta = await run(
        ["draft", "retry", "draft_retry_meta", "--priority", "high", "--labels", "a,b", "--label", "c", "--dry-run", "--json"],
        sandbox,
      );
      expect(retryDryMeta.code).toBe(EXIT_OK);
      expect(JSON.parse(retryDryMeta.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        meta: { priority: "high", labels: ["a", "b", "c"] },
      });

      const retryLiveMeta = await run(
        ["draft", "retry", "draft_retry_meta", "--priority", "high", "--labels", "a,b", "--label", "c", "--json"],
        sandbox,
      );
      expect(retryLiveMeta.code).toBe(EXIT_OK);
      const retryDoc = JSON.parse(retryLiveMeta.stdout) as { key: string; root: string; priority: string; labels: string[] };
      expect(retryDoc).toMatchObject({ priority: "high", labels: ["a", "b", "c"] });
      expect(fake.state.tasks.get(`team:${retryDoc.root}`)?.summary).toMatchObject({ priority: "high", labels: ["a", "b", "c"] });

      // UTF-8 byte limit on draft retry before dry-run
      fake.state.drafts.set("draft_retry_utf8", {
        id: "draft_retry_utf8",
        community: "team",
        body: `Title\n\n${"ệ".repeat(21_845)}`,
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      expect((await run(["draft", "retry", "draft_retry_utf8", "--dry-run"], sandbox)).code).toBe(EXIT_VALIDATION);

      // key: null on draft retry
      fake.state.drafts.set("draft_retry_null", {
        id: "draft_retry_null",
        community: "team",
        body: "Retry key null",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      fake.state.nextCreateKeyNull = true;
      const retryNull = await run(["draft", "retry", "draft_retry_null", "--priority", "urgent", "--json"], sandbox);
      expect(retryNull.code).toBe(EXIT_OK);
      expect(JSON.parse(retryNull.stdout)).toMatchObject({ ok: true, key: null, meta_applied: false });

      // partial PUT /meta fail on draft retry
      fake.state.drafts.set("draft_retry_pmet", {
        id: "draft_retry_pmet",
        community: "team",
        body: "Retry partial meta fail",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      });
      fake.state.failNextMetaPut = { status: 503, body: { error: "meta_down" } };
      const retryMetaFail = await run(["draft", "retry", "draft_retry_pmet", "--priority", "urgent", "--json"], sandbox);
      expect(retryMetaFail.code).toBe(EXIT_RUNTIME);
      expect(JSON.parse(retryMetaFail.stdout)).toMatchObject({
        ok: false,
        error: "meta_update_failed",
        partial: true,
        created: true,
        draft_id: "draft_retry_pmet",
        retryable: false,
      });

      // Unexpected server response missing key/root fails cleanly on retry and send
      fake.state.drafts.set("draft_bad_resp01", {
        id: "draft_bad_resp01",
        community: "ops",
        body: "Will fail bad response",
        createdAt: now,
        updatedAt: now,
        delivery: { channel: "ch-plan", entry: "plan-agent" },
      });
      fake.state.scripted.set("POST /api/tasks", { status: 201, body: {} });
      const badRetry = await run(["draft", "retry", "draft_bad_resp01"], sandbox);
      expect(badRetry.code).toBe(EXIT_RUNTIME);
      const badSend = await run(["draft", "send", "draft_bad_resp01"], sandbox);
      expect(badSend.code).toBe(EXIT_RUNTIME);
    });
  });
});
