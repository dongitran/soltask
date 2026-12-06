import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import type { ActivityItem, NostrEvent, ReasonType, TaskReason, TaskState, TaskSummary } from "../src/types.js";
import {
  TEST_AGENT_BRAINSTORM_PUBKEY,
  TEST_AGENT_LEAD_PUBKEY,
  TEST_MACHINE_PUBKEY,
  TEST_OTHER_PUBKEY,
  TEST_PUBKEY,
  startFakeServer,
  type FakeServer,
} from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

function addTask(
  fake: FakeServer,
  overrides: Partial<TaskSummary> & { key: string; root: string; community?: string },
  events?: NostrEvent[],
): TaskSummary {
  const now = Math.floor(Date.now() / 1000);
  const community = overrides.community ?? "team";
  const summary: TaskSummary = {
    community,
    channel: community === "ops" ? "ch-plan" : "ch-brainstorm",
    template: community === "ops" ? "plan" : "brainstorm",
    title: `Task ${overrides.key}`,
    requester: TEST_PUBKEY,
    col: "working",
    stage: "frame",
    stageLabel: "Frame",
    forMe: false,
    since: now - 500,
    last: now - 100,
    agentMsgs: 1,
    ticks: [{ at: now - 500, k: "p" }],
    active: [],
    links: {},
    priority: "normal",
    labels: [],
    version: fake.state.version + 1,
    ...overrides,
  };
  const state: TaskState = {
    col: summary.col,
    stage: summary.stage,
    stageIdx: 1,
    reason: summary.reason ?? null,
    approvals: [],
    agentMsgs: summary.agentMsgs,
    personMsgs: 1,
    ticks: summary.ticks,
    since: summary.since,
    last: summary.last,
    links: summary.links,
    stageAt: {},
    ...(summary.budget === undefined ? {} : { budget: summary.budget }),
    active: summary.active,
  };
  const defaultEvents: NostrEvent[] = events ?? [
    {
      id: summary.root,
      pubkey: summary.requester ?? TEST_PUBKEY,
      created_at: summary.since,
      kind: 9,
      tags: [["h", summary.channel]],
      content: summary.title,
      sig: "0".repeat(128),
    },
  ];
  fake.state.tasks.set(`${community}:${summary.root}`, { summary, state, events: defaultEvents });
  return summary;
}

describe("read commands (communities, overview, templates, list, inbox, show, agents, activity)", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    fake = await startFakeServer();
    sandbox = new Sandbox();
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  describe("communities", () => {
    it("renders communities table, --channels with startable entries via canStart, and JSON output", async () => {
      await signIn(fake, sandbox);

      const textRes = await run(["communities"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toContain("COMMUNITY");
      expect(textRes.stdout).toContain("STATUS");
      expect(textRes.stdout).toContain("LAG");
      expect(textRes.stdout).toContain("CHANNELS");
      expect(textRes.stdout).toContain("RELAY");
      expect(textRes.stdout).toContain("team");
      expect(textRes.stdout).toContain("ops");
      expect(textRes.stdout).toContain("wss://relay.example.com/team");
      expect(textRes.stderr).toBe("");

      const chRes = await run(["communities", "--channels"], sandbox);
      expect(chRes.code).toBe(EXIT_OK);
      expect(chRes.stdout).toContain("#brainstorm");
      expect(chRes.stdout).toContain("brainstorm-lead");
      // machine-agent has "Only answers in the thread" -> canStart() is false
      expect(chRes.stdout).not.toContain("machine-agent");
      expect(chRes.stdout).toContain("#ops-private");
      expect(chRes.stdout).toContain("private");
      expect(chRes.stdout).toContain("#plan");
      expect(chRes.stdout).toContain("plan-agent");

      const jsonRes = await run(["communities", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      const parsed = JSON.parse(jsonRes.stdout) as { communities: Array<{ id: string; status: string; channels: unknown[] }> };
      expect(parsed.communities).toHaveLength(2);
      expect(parsed.communities[0]).toMatchObject({ id: "team", status: "live" });

      // Live fields: lastReconcileAt renders RECONCILED column and myRole renders MY ROLE column in --channels
      const teamComm = fake.state.communities.find((c) => c.id === "team")!;
      teamComm.lastReconcileAt = 1_700_000_000;
      teamComm.channels[0]!.myRole = "admin";
      const liveFieldsRes = await run(["communities", "--channels"], sandbox);
      expect(liveFieldsRes.code).toBe(EXIT_OK);
      expect(liveFieldsRes.stdout).toContain("RECONCILED");
      expect(liveFieldsRes.stdout).toContain("2023-11-14 22:13:20Z");
      expect(liveFieldsRes.stdout).toContain("MY ROLE");
      expect(liveFieldsRes.stdout).toContain("admin");
    });

    it("warns on non-live communities in text mode, honors --wait-live, and handles empty communities", async () => {
      await signIn(fake, sandbox);

      const team = fake.state.communities.find((c) => c.id === "team");
      if (team !== undefined) {
        team.status = "degraded";
        team.lagSeconds = 12;
      }

      const degradedText = await run(["communities"], sandbox);
      expect(degradedText.code).toBe(EXIT_OK);
      expect(degradedText.stderr).toContain("Warning: community team is degraded (lag 12s); pass --wait-live to wait.");

      const degradedJson = await run(["communities", "--json"], sandbox);
      expect(degradedJson.code).toBe(EXIT_OK);
      expect(degradedJson.stderr).toBe("");
      expect(JSON.parse(degradedJson.stdout)).toMatchObject({
        communities: expect.arrayContaining([expect.objectContaining({ id: "team", status: "degraded", lagSeconds: 12 })]),
      });

      fake.state.communityStatusQueue = [
        { team: "connecting", ops: "live" },
        { team: "live", ops: "live" },
      ];
      if (team !== undefined) {
        team.lagSeconds = 0;
      }
      const waited = await run(["communities", "--wait-live"], sandbox, { sleepFn: async () => undefined });
      expect(waited.code).toBe(EXIT_OK);
      expect(waited.stderr).toBe("");

      fake.state.communities = [];
      const empty = await run(["communities"], sandbox);
      expect(empty.code).toBe(EXIT_OK);
      expect(empty.stdout).toContain("No communities");
    });
  });

  describe("overview", () => {
    it("summarizes counts across all communities including drafts backlog and totals row, and supports --community", async () => {
      await signIn(fake, sandbox);

      addTask(fake, { key: "TM-3", root: "44".repeat(32), col: "queued", stage: "sent" });
      addTask(fake, { key: "TM-4", root: "55".repeat(32), col: "shipping", stage: "saving" });
      addTask(fake, { key: "TM-5", root: "66".repeat(32), col: "done", stage: "saved" });
      addTask(fake, { key: "TM-6", root: "77".repeat(32), col: "canceled", stage: "frame" });
      addTask(fake, { key: "OPS-1", root: "88".repeat(32), community: "ops", col: "needs", forMe: true });

      const multiJson = await run(["overview", "--json"], sandbox);
      expect(multiJson.code).toBe(EXIT_OK);
      const doc = JSON.parse(multiJson.stdout) as {
        communities: Array<Record<string, unknown>>;
        totals: Record<string, number>;
      };
      expect(doc.communities).toHaveLength(2);
      expect(doc.communities[0]).toMatchObject({
        id: "team",
        status: "live",
        lagSeconds: 0,
        backlog: 1,
        queued: 1,
        working: 1,
        needs: 1,
        shipping: 1,
        open: 4,
        done: 1,
        canceled: 1,
        for_me: 1,
        total: 7,
      });
      expect(doc.communities[1]).toMatchObject({
        id: "ops",
        status: "live",
        backlog: 0,
        needs: 1,
        open: 1,
        for_me: 1,
        total: 1,
      });
      expect(doc.totals).toEqual({
        backlog: 1,
        queued: 1,
        working: 1,
        needs: 2,
        shipping: 1,
        open: 5,
        done: 1,
        canceled: 1,
        for_me: 2,
        total: 8,
      });

      const multiText = await run(["overview"], sandbox);
      expect(multiText.code).toBe(EXIT_OK);
      expect(multiText.stdout).toContain("COMMUNITY");
      expect(multiText.stdout).toContain("FOR ME");
      expect(multiText.stdout).toContain("CANCELED");
      expect(multiText.stdout).toContain("TOTAL");

      const singleJson = await run(["overview", "--community", "ops", "--json"], sandbox);
      expect(singleJson.code).toBe(EXIT_OK);
      const singleDoc = JSON.parse(singleJson.stdout) as { communities: Array<{ id: string }>; totals: { total: number } };
      expect(singleDoc.communities).toHaveLength(1);
      expect(singleDoc.communities[0]?.id).toBe("ops");
      expect(singleDoc.totals.total).toBe(1);

      const singleText = await run(["overview", "--community", "ops"], sandbox);
      expect(singleText.code).toBe(EXIT_OK);
      expect(singleText.stdout).toContain("ops");
      expect(singleText.stdout).not.toMatch(/^TOTAL\s/m);
    });

    it("warns on degraded community and respects --wait-live", async () => {
      await signIn(fake, sandbox);
      const team = fake.state.communities.find((c) => c.id === "team");
      if (team !== undefined) {
        team.status = "connecting";
        team.lagSeconds = 7;
      }

      const warnRes = await run(["overview", "--community", "team"], sandbox);
      expect(warnRes.code).toBe(EXIT_OK);
      expect(warnRes.stderr).toContain("Warning: community team is connecting (lag 7s); pass --wait-live to wait.");

      fake.state.communityStatusQueue = [
        { team: "connecting", ops: "live" },
        { team: "live", ops: "live" },
      ];
      const waitedRes = await run(["overview", "--community", "team", "--wait-live"], sandbox, { sleepFn: async () => undefined });
      expect(waitedRes.code).toBe(EXIT_OK);
      expect(waitedRes.stderr).toBe("");
    });
  });

  describe("templates", () => {
    it("works completely offline by default, supports --all and single template inspection, and validates unknown IDs", async () => {
      // No signIn, no server configured: offline!
      const listText = await run(["templates"], sandbox);
      expect(listText.code).toBe(EXIT_OK);
      expect(listText.stdout).toContain("TEMPLATE");
      expect(listText.stdout).toContain("brainstorm");
      expect(listText.stdout).toContain("ask");
      expect(listText.stdout).not.toContain("fixrun");
      expect(fake.requests).toHaveLength(0);

      const listJson = await run(["templates", "--json"], sandbox);
      expect(listJson.code).toBe(EXIT_OK);
      const parsed = JSON.parse(listJson.stdout) as { templates: Array<{ id: string }>; task_kinds: Record<string, unknown> };
      expect(parsed.templates.map((t) => t.id)).toEqual(["brainstorm", "agent", "bug", "plan", "canon", "hackathons", "ask"]);
      expect(parsed.task_kinds).toHaveProperty("brainstorm");
      expect(parsed.task_kinds).toHaveProperty("ask");

      const allText = await run(["templates", "--all"], sandbox);
      expect(allText.code).toBe(EXIT_OK);
      expect(allText.stdout).toContain("discovery");
      expect(allText.stdout).toContain("requirement");
      expect(allText.stdout).toContain("fixrun");
      expect(allText.stdout).toContain("remediation");
      expect(allText.stdout).toContain("incident");
      expect(allText.stdout).toContain("Outcome:");

      // Built-in monitoring templates (remediation, incident) exit 0 offline
      const singleRem = await run(["templates", "remediation", "--json"], sandbox);
      expect(singleRem.code).toBe(EXIT_OK);
      expect(JSON.parse(singleRem.stdout)).toMatchObject({ template: { id: "remediation", channel: "monitoring" } });

      const singleInc = await run(["templates", "incident"], sandbox);
      expect(singleInc.code).toBe(EXIT_OK);
      expect(singleInc.stdout).toContain("Incident (incident)");

      const singleBrainstorm = await run(["templates", "brainstorm"], sandbox);
      expect(singleBrainstorm.code).toBe(EXIT_OK);
      expect(singleBrainstorm.stdout).toContain("Brainstorm");
      expect(singleBrainstorm.stdout).toContain("Save card");
      expect(singleBrainstorm.stdout).toContain("Stall:");
      expect(singleBrainstorm.stdout).toContain("Budget:");

      const singleAsk = await run(["templates", "ask"], sandbox);
      expect(singleAsk.code).toBe(EXIT_OK);
      expect(singleAsk.stdout).toContain("Quiet:");

      const singleJson = await run(["templates", "canon", "--json"], sandbox);
      expect(singleJson.code).toBe(EXIT_OK);
      expect(JSON.parse(singleJson.stdout)).toMatchObject({
        template: { id: "canon", channel: "canon", entry: "canon-lead" },
      });

      // Unknown valid slug degrades gracefully offline (exit 0), while invalid slug syntax fails EXIT_VALIDATION
      const customOffline = await run(["templates", "custom-workflow", "--json"], sandbox);
      expect(customOffline.code).toBe(EXIT_OK);
      expect(JSON.parse(customOffline.stdout)).toMatchObject({
        template: { id: "custom-workflow", known: false },
      });

      const invalidSlug = await run(["templates", "bad/slug"], sandbox);
      expect(invalidSlug.code).toBe(EXIT_VALIDATION);
    });

    it("annotates availability when --check or explicit --community is passed", async () => {
      await signIn(fake, sandbox);

      const checkedAll = await run(["templates", "--check", "--json"], sandbox);
      expect(checkedAll.code).toBe(EXIT_OK);
      const allDoc = JSON.parse(checkedAll.stdout) as {
        templates: Array<{ id: string; available: boolean }>;
      };
      const byId = new Map(allDoc.templates.map((t) => [t.id, t.available]));
      expect(byId.get("brainstorm")).toBe(true);
      expect(byId.get("plan")).toBe(true); // #plan exists on ops
      expect(byId.get("bug")).toBe(false); // #bug-hunt not on team or ops
      expect(byId.get("ask")).toBe(true);

      const checkedTeam = await run(["templates", "--community", "team", "--json"], sandbox);
      expect(checkedTeam.code).toBe(EXIT_OK);
      const teamDoc = JSON.parse(checkedTeam.stdout) as {
        templates: Array<{ id: string; available: boolean }>;
      };
      const teamById = new Map(teamDoc.templates.map((t) => [t.id, t.available]));
      expect(teamById.get("brainstorm")).toBe(true);
      expect(teamById.get("plan")).toBe(false); // #plan is only in ops
      expect(teamById.get("ask")).toBe(true);

      const checkedText = await run(["templates", "--check"], sandbox);
      expect(checkedText.code).toBe(EXIT_OK);
      expect(checkedText.stdout).toContain("AVAILABLE");

      const singleChecked = await run(["templates", "bug", "--community", "team"], sandbox);
      expect(singleChecked.code).toBe(EXIT_OK);
      expect(singleChecked.stdout).toContain("Available: no");

      const badComm = await run(["templates", "--community", "ghost"], sandbox);
      expect(badComm.code).toBe(EXIT_RUNTIME);

      // UX P2-1: templates --check honors SOLTASK_COMMUNITY / saved default community, while plain templates stays offline
      fake.requests.length = 0;
      const offlineWithEnv = await run(["templates", "--json"], sandbox, { env: { SOLTASK_COMMUNITY: "team" } });
      expect(offlineWithEnv.code).toBe(EXIT_OK);
      expect(fake.requests).toHaveLength(0);

      const envChecked = await run(["templates", "--check", "--json"], sandbox, { env: { SOLTASK_COMMUNITY: "team" } });
      expect(envChecked.code).toBe(EXIT_OK);
      const envDoc = JSON.parse(envChecked.stdout) as { templates: Array<{ id: string; available: boolean }> };
      const envById = new Map(envDoc.templates.map((t) => [t.id, t.available]));
      expect(envById.get("brainstorm")).toBe(true);
      expect(envById.get("plan")).toBe(false);

      // Unknown valid slug with --check inspects live tasks on the server gracefully
      addTask(fake, {
        key: "TM-90",
        root: "90".repeat(32),
        template: "deploy_audit",
        stage: "verify",
        stageLabel: "Verify",
      });
      const customChecked = await run(["templates", "deploy_audit", "--check", "-c", "team", "--json"], sandbox);
      expect(customChecked.code).toBe(EXIT_OK);
      expect(JSON.parse(customChecked.stdout)).toMatchObject({
        template: { id: "deploy_audit", known: false, source: "server", available: true, task_count: 1 },
      });
    });
  });

  describe("list", () => {
    it("lists tasks across all communities, supports filtering, sorting, compact, limit, and validation", async () => {
      await signIn(fake, sandbox);
      const now = Math.floor(Date.now() / 1000);
      addTask(fake, {
        key: "TM-10",
        root: "44".repeat(32),
        channel: "ch-canon",
        template: "canon",
        title: "Define auth policy",
        col: "done",
        stage: "published",
        stageLabel: "Published",
        priority: "urgent",
        labels: ["Security", "Backend"],
        since: now - 50,
        last: now - 10,
      });
      addTask(fake, {
        key: "OPS-1",
        root: "55".repeat(32),
        community: "ops",
        channel: "ch-plan",
        template: "plan",
        title: "Rollout monitoring",
        col: "queued",
        stage: "sent",
        stageLabel: "Sent",
        priority: "low",
        labels: ["infra"],
        since: now - 400,
        last: now - 200,
      });

      // Default multi-community list (sorted by last desc)
      const allJson = await run(["list", "--json"], sandbox);
      expect(allJson.code).toBe(EXIT_OK);
      const allDoc = JSON.parse(allJson.stdout) as {
        tasks: TaskSummary[];
        communities: Array<{ id: string; status: string; lagSeconds: number }>;
        total: number;
      };
      expect(allDoc.total).toBe(4);
      expect(allDoc.tasks.map((t) => t.key)).toEqual(["TM-10", "TM-2", "TM-1", "OPS-1"]);
      expect(allDoc.communities).toHaveLength(2);

      // Multi-community text shows COMMUNITY column; single-community omits it
      const multiText = await run(["list"], sandbox);
      expect(multiText.code).toBe(EXIT_OK);
      expect(multiText.stdout).toContain("COMMUNITY");
      expect(multiText.stdout).toContain("OPS-1");

      const singleText = await run(["list", "--community", "team"], sandbox);
      expect(singleText.code).toBe(EXIT_OK);
      expect(singleText.stdout).not.toContain("COMMUNITY");
      expect(singleText.stdout).not.toContain("OPS-1");

      // --col single non-alias sends col query to server
      fake.requests.length = 0;
      const singleCol = await run(["list", "--community", "team", "--col", "needs", "--json"], sandbox);
      expect(singleCol.code).toBe(EXIT_OK);
      expect(fake.lastRequest("GET", "/api/tasks")?.query["col"]).toBe("needs");
      expect((JSON.parse(singleCol.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      // --col open expands to queued,working,needs,shipping without sending col=open to server
      fake.requests.length = 0;
      const openCol = await run(["list", "--col", "open", "--json"], sandbox);
      expect(openCol.code).toBe(EXIT_OK);
      expect(fake.lastRequest("GET", "/api/tasks")?.query["col"]).toBeUndefined();
      expect((JSON.parse(openCol.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-2", "TM-1", "OPS-1"]);

      // --col multi CSV
      const multiCol = await run(["list", "--col", "done,queued", "--json"], sandbox);
      expect(multiCol.code).toBe(EXIT_OK);
      expect((JSON.parse(multiCol.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "OPS-1"]);

      // --channel by #slug and ID
      const bySlug = await run(["list", "--channel", "#BRAINSTORM", "--json"], sandbox);
      expect(bySlug.code).toBe(EXIT_OK);
      expect((JSON.parse(bySlug.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      const byId = await run(["list", "--channel", "ch-plan", "--json"], sandbox);
      expect(byId.code).toBe(EXIT_OK);
      expect((JSON.parse(byId.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["OPS-1"]);

      // --template, --reason, --priority, --label, --for-me, --mine
      const byTpl = await run(["list", "--template", "canon,plan", "--json"], sandbox);
      expect((JSON.parse(byTpl.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "OPS-1"]);

      const byReason = await run(["list", "--reason", "approve", "--json"], sandbox);
      expect((JSON.parse(byReason.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      const byPrio = await run(["list", "--priority", "urgent,high", "--json"], sandbox);
      expect((JSON.parse(byPrio.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "TM-2"]);

      const byLabel = await run(["list", "--label", "backend", "--json"], sandbox);
      expect((JSON.parse(byLabel.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "TM-1"]);

      const byForMe = await run(["list", "--for-me", "--json"], sandbox);
      expect((JSON.parse(byForMe.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      fake.requests.length = 0;
      const byMine = await run(["list", "--community", "team", "--mine", "--json"], sandbox);
      expect(byMine.code).toBe(EXIT_OK);
      expect(fake.lastRequest("GET", "/api/tasks")?.query["mine"]).toBe("1");

      // --q does NOT send server-side q param (client-side filters across title, key, labels, stageLabel, channel, active agents)
      fake.requests.length = 0;
      const byQ = await run(["list", "--community", "team", "--q", "caching", "--json"], sandbox);
      expect(byQ.code).toBe(EXIT_OK);
      expect(fake.lastRequest("GET", "/api/tasks")?.query["q"]).toBeUndefined();
      expect((JSON.parse(byQ.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      // --sort priority, since, key (natural order TM-1, TM-2, TM-10)
      const sortPrio = await run(["list", "--sort", "priority", "--json"], sandbox);
      expect((JSON.parse(sortPrio.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "TM-2", "TM-1", "OPS-1"]);

      const sortKey = await run(["list", "--community", "team", "--sort", "key", "--json"], sandbox);
      expect((JSON.parse(sortKey.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1", "TM-2", "TM-10"]);

      const sortSince = await run(["list", "--community", "team", "--sort", "since", "--json"], sandbox);
      expect((JSON.parse(sortSince.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-10", "TM-1", "TM-2"]);

      // --limit and --compact (with returned & truncated signals and human footer)
      const limited = await run(["list", "--community", "team", "--sort", "key", "--limit", "2", "--compact", "--json"], sandbox);
      expect(limited.code).toBe(EXIT_OK);
      const limitedDoc = JSON.parse(limited.stdout) as {
        tasks: Array<Record<string, unknown>>;
        total: number;
        returned: number;
        truncated: boolean;
      };
      expect(limitedDoc.tasks).toHaveLength(2);
      expect(limitedDoc.total).toBe(3);
      expect(limitedDoc.returned).toBe(2);
      expect(limitedDoc.truncated).toBe(true);
      expect(Object.keys(limitedDoc.tasks[0] ?? {}).sort()).toEqual(
        ["col", "community", "forMe", "key", "last", "priority", "reason", "stage", "title"],
      );

      const limitedText = await run(["list", "--community", "team", "--limit", "2"], sandbox);
      expect(limitedText.code).toBe(EXIT_OK);
      expect(limitedText.stdout).toContain("Showing 2 of 3 tasks.");

      const compactText = await run(["list", "--compact"], sandbox);
      expect(compactText.code).toBe(EXIT_OK);
      expect(compactText.stdout).not.toContain("UPDATED");

      // Empty result text
      const none = await run(["list", "--label", "does-not-exist"], sandbox);
      expect(none.code).toBe(EXIT_OK);
      expect(none.stdout).toContain("No tasks match.");

      // Validation errors
      expect((await run(["list", "--col", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--template", "bad/slug"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--template", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--reason", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--priority", "extreme"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--risk", "extreme"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--requester", "not-a-pubkey"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--limit", "0"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--sort", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--channel", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    });

    it("supports unscripted --q across key/labels/stage/channel/active agent, custom server templates, --labels, --risk, --requester, risk badge, and --col backlog note", async () => {
      await signIn(fake, sandbox);

      // Add a server-defined template task (remediation) with HIGH risk and another requester
      addTask(fake, {
        key: "TM-30",
        root: "a0".repeat(32),
        template: "remediation",
        title: "Mitigate alert storm",
        requester: TEST_OTHER_PUBKEY,
        col: "needs",
        stage: "card",
        stageLabel: "Approval gate",
        forMe: true,
        active: [],
        participants: ["machine-agent", TEST_AGENT_LEAD_PUBKEY],
        labels: ["sre", "incident"],
        reason: {
          type: "approve",
          label: "Approve remediation",
          at: Math.floor(Date.now() / 1000) - 30,
          by: TEST_MACHINE_PUBKEY,
          forWho: [TEST_PUBKEY],
          level: "HIGH",
          need: 2,
        },
      });

      // Unscripted --q matches key, stageLabel, label, #channel slug, and active agent name/id!
      const byKey = await run(["list", "--community", "team", "--q", "TM-2", "--json"], sandbox);
      expect(byKey.code).toBe(EXIT_OK);
      expect((JSON.parse(byKey.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-2"]);

      const byStage = await run(["list", "--community", "team", "--q", "save card", "--json"], sandbox);
      expect((JSON.parse(byStage.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      const byChannelSlug = await run(["list", "--community", "team", "--q", "#general", "--json"], sandbox);
      expect((JSON.parse(byChannelSlug.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-2"]);

      const byActiveAgent = await run(["list", "--community", "team", "--q", "Brainstorm Lead", "--json"], sandbox);
      expect((JSON.parse(byActiveAgent.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      // Live participants search matches both IDs and resolved display names even when active is empty
      const byParticipantName = await run(["list", "--community", "team", "--q", "Machine Agent", "--json"], sandbox);
      expect((JSON.parse(byParticipantName.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-30"]);
      const byParticipantLead = await run(["list", "--community", "team", "--q", "Agent Lead", "--json"], sandbox);
      expect((JSON.parse(byParticipantLead.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key).sort()).toEqual(["TM-2", "TM-30"]);

      // Custom server template slug (`remediation`, `incident`) accepted
      const byCustomTpl = await run(["list", "--template", "remediation,incident", "--json"], sandbox);
      expect(byCustomTpl.code).toBe(EXIT_OK);
      expect((JSON.parse(byCustomTpl.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-30"]);

      // --labels alias merges with --label
      const byLabelsAlias = await run(["list", "--labels", "sre", "--label", "incident", "--json"], sandbox);
      expect(byLabelsAlias.code).toBe(EXIT_OK);
      expect((JSON.parse(byLabelsAlias.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-30"]);

      // --risk filter (case-insensitive) and risk badge in REASON cell
      const byRisk = await run(["list", "--risk", "high", "--json"], sandbox);
      expect(byRisk.code).toBe(EXIT_OK);
      expect((JSON.parse(byRisk.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-30"]);

      const riskText = await run(["list", "--risk", "high"], sandbox);
      expect(riskText.code).toBe(EXIT_OK);
      expect(riskText.stdout).toContain("approve [HIGH] (you)");

      // --requester me (both saved config and bearer token fallback to /api/me) and explicit 64-hex pubkey
      const byReqMe = await run(["list", "--community", "team", "--requester", "me", "--json"], sandbox);
      expect(byReqMe.code).toBe(EXIT_OK);
      expect((JSON.parse(byReqMe.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      const byReqMeBearer = await run(["list", "--server", fake.url, "--community", "team", "--requester", "me", "--json"], sandbox, {
        env: { SOLTASK_TOKEN: "tok_example123" },
      });
      expect(byReqMeBearer.code).toBe(EXIT_OK);
      expect((JSON.parse(byReqMeBearer.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key)).toEqual(["TM-1"]);

      const byReqOther = await run(["list", "--community", "team", "--requester", TEST_OTHER_PUBKEY, "--json"], sandbox);
      expect(byReqOther.code).toBe(EXIT_OK);
      expect((JSON.parse(byReqOther.stdout) as { tasks: TaskSummary[] }).tasks.map((t) => t.key).sort()).toEqual(["TM-2", "TM-30"]);

      // --col backlog emits stderr note in text mode
      const backlogNote = await run(["list", "--col", "backlog"], sandbox);
      expect(backlogNote.code).toBe(EXIT_OK);
      expect(backlogNote.stderr).toContain("soltask draft list");

      const backlogJson = await run(["list", "--col", "backlog", "--json"], sandbox);
      expect(backlogJson.code).toBe(EXIT_OK);
      expect(backlogJson.stderr).toBe("");
    });
  });

  describe("inbox", () => {
    it("splits for_me and waiting_on_others sorted oldest first, resolves actor names, and emits next_command for every reason type", async () => {
      await signIn(fake, sandbox);
      const now = Math.floor(Date.now() / 1000);

      const reasons: Array<{
        key: string;
        type: ReasonType;
        forMe: boolean;
        atOffset: number;
        template?: string;
        forWho?: string[];
        by?: string;
      }> = [
        { key: "TM-10", type: "answer", forMe: true, atOffset: 900 },
        { key: "TM-11", type: "publish", forMe: true, atOffset: 500 },
        { key: "TM-12", type: "decide", forMe: false, atOffset: 800, template: "discovery", forWho: ["*"] },
        { key: "TM-13", type: "nudge", forMe: false, atOffset: 700 },
        { key: "TM-14", type: "retry", forMe: false, atOffset: 600 },
        { key: "TM-15", type: "unblock", forMe: false, atOffset: 400 },
      ];
      reasons.forEach((item, idx) => {
        const reason: TaskReason = {
          type: item.type,
          label: `Need ${item.type}`,
          at: now - item.atOffset,
          by: item.by ?? TEST_AGENT_BRAINSTORM_PUBKEY,
          forWho: item.forWho ?? (item.forMe ? [TEST_PUBKEY] : [TEST_OTHER_PUBKEY]),
        };
        addTask(fake, {
          key: item.key,
          root: `${String(idx + 40).padStart(2, "0")}`.repeat(32),
          ...(item.template === undefined ? {} : { template: item.template }),
          col: "needs",
          reason,
          forMe: item.forMe,
          since: now - item.atOffset,
        });
      });

      const jsonRes = await run(["inbox", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      const doc = JSON.parse(jsonRes.stdout) as {
        for_me: Array<{ key: string; by_name: string; next_command: string | null; waiting_on: string[] }>;
        waiting_on_others: Array<{ key: string; by_name: string; next_command: string | null; waiting_on: string[] }>;
        total: number;
      };
      // Oldest first: TM-10 (900s), TM-11 (500s), TM-1 (120s) — multi-community prefixes `-c team`
      expect(doc.for_me.map((t) => t.key)).toEqual(["TM-10", "TM-11", "TM-1"]);
      expect(doc.for_me[0]?.by_name).toBe("Brainstorm Lead");
      expect(doc.for_me[0]?.next_command).toBe('soltask -c team answer TM-10 --text "<reply>"');
      expect(doc.for_me[1]?.next_command).toBe("soltask -c team publish TM-11");
      expect(doc.for_me[2]?.by_name).toBe("Machine Agent");
      expect(doc.for_me[2]?.next_command).toBe("soltask -c team approve TM-1");

      // Single-community inbox omits `-c` prefix
      const singleCommInbox = await run(["inbox", "-c", "team", "--for-me", "--json"], sandbox);
      expect(singleCommInbox.code).toBe(EXIT_OK);
      const singleInboxDoc = JSON.parse(singleCommInbox.stdout) as { for_me: Array<{ next_command: string | null }> };
      expect(singleInboxDoc.for_me[0]?.next_command).toBe('soltask answer TM-10 --text "<reply>"');
      expect(singleInboxDoc.for_me[2]?.next_command).toBe("soltask approve TM-1");

      // Waiting on others oldest first: TM-12 (800s), TM-13 (700s), TM-14 (600s), TM-15 (400s)
      // unblock with forMe=false must NOT suggest an unactionable next_command (returns null!)
      expect(doc.waiting_on_others.map((t) => t.key)).toEqual(["TM-12", "TM-13", "TM-14", "TM-15"]);
      expect(doc.waiting_on_others.map((t) => t.next_command)).toEqual([
        'soltask -c team decide TM-12 <accepted|rejected|done> --reason "<reason>"',
        "soltask -c team nudge TM-13",
        "soltask -c team retry TM-14",
        null,
      ]);
      expect(doc.waiting_on_others[0]?.waiting_on).toEqual(["*"]);
      expect(doc.waiting_on_others[1]?.waiting_on).toEqual(["Reviewer One"]);
      expect(doc.total).toBe(7);

      // Quota-locked retry & HIGH risk badge in inbox
      const futureUntil = now + 3_600;
      const tm14 = fake.state.tasks.get(`team:${"44".repeat(32)}`);
      if (tm14?.summary.reason !== undefined) {
        tm14.summary.reason.until = futureUntil;
      }
      const tm1Stored = fake.state.tasks.get(`team:${"11".repeat(32)}`);
      if (tm1Stored?.summary.reason !== undefined) {
        tm1Stored.summary.reason.level = "HIGH";
      }

      const lockedInboxJson = await run(["inbox", "--json"], sandbox);
      const lockedDoc = JSON.parse(lockedInboxJson.stdout) as {
        waiting_on_others: Array<{ key: string; next_command: string | null; blocked_until?: number }>;
      };
      const tm14Row = lockedDoc.waiting_on_others.find((t) => t.key === "TM-14");
      expect(tm14Row?.next_command).toBeNull();
      expect(tm14Row?.blocked_until).toBe(futureUntil);

      // Text output shows both groups, WAITING ON, risk badge, wait until, and NEXT column; --compact hides NEXT
      const textRes = await run(["inbox"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toContain("For you (3)");
      expect(textRes.stdout).toContain("Waiting on others (4)");
      expect(textRes.stdout).toContain("WAITING ON");
      expect(textRes.stdout).toContain("Reviewer One");
      expect(textRes.stdout).toContain("approve [HIGH]");
      expect(textRes.stdout).toContain("wait until");
      expect(textRes.stdout).toContain("NEXT");
      expect(textRes.stdout).toContain("soltask -c team approve TM-1");

      const compactRes = await run(["inbox", "--compact"], sandbox);
      expect(compactRes.code).toBe(EXIT_OK);
      expect(compactRes.stdout).not.toContain("NEXT");

      // --for-me omits Waiting on others
      const forMeOnly = await run(["inbox", "--for-me"], sandbox);
      expect(forMeOnly.code).toBe(EXIT_OK);
      expect(forMeOnly.stdout).toContain("For you (3)");
      expect(forMeOnly.stdout).not.toContain("Waiting on others");

      // --limit caps returned items while reporting pre-limit total and truncation metadata
      const limited = await run(["inbox", "--limit", "4", "--json"], sandbox);
      expect(limited.code).toBe(EXIT_OK);
      const limDoc = JSON.parse(limited.stdout) as {
        for_me: unknown[];
        waiting_on_others: unknown[];
        total: number;
        returned: number;
        total_for_me: number;
        total_waiting: number;
        truncated: boolean;
      };
      expect(limDoc.for_me).toHaveLength(3);
      expect(limDoc.waiting_on_others).toHaveLength(1);
      expect(limDoc.total).toBe(7);
      expect(limDoc.returned).toBe(4);
      expect(limDoc.total_for_me).toBe(3);
      expect(limDoc.total_waiting).toBe(4);
      expect(limDoc.truncated).toBe(true);

      const limitedText = await run(["inbox", "--limit", "4"], sandbox);
      expect(limitedText.code).toBe(EXIT_OK);
      expect(limitedText.stdout).toContain("Showing 4 of 7 inbox tasks.");

      expect((await run(["inbox", "--limit", "-5"], sandbox)).code).toBe(EXIT_VALIDATION);

      // Clear inbox
      fake.state.tasks.clear();
      const empty = await run(["inbox"], sandbox);
      expect(empty.code).toBe(EXIT_OK);
      expect(empty.stdout).toContain("Inbox is clear.");
    });

    it("matches live ActionPanel next_command rules for remediation/incident decide, restricted decide, and machine unblock", async () => {
      await signIn(fake, sandbox);
      fake.state.tasks.clear();
      const now = Math.floor(Date.now() / 1000);

      // 1. remediation decide (forMe=true, non-wildcard) -> soltask resolve
      addTask(fake, {
        key: "TM-50",
        root: "50".repeat(32),
        template: "remediation",
        col: "needs",
        forMe: true,
        since: now - 500,
        reason: { type: "decide", label: "Partial remediation", at: now - 500, by: "machine-agent", forWho: [TEST_PUBKEY] },
      });
      // 2. incident decide (forMe=false, non-wildcard) -> null (not eligible!)
      addTask(fake, {
        key: "TM-51",
        root: "51".repeat(32),
        template: "incident",
        col: "needs",
        forMe: false,
        since: now - 400,
        reason: { type: "decide", label: "Acknowledge P1", at: now - 400, by: "machine-agent", forWho: [TEST_OTHER_PUBKEY] },
      });
      // 3. remediation unblock by machine agent (forMe=true) -> soltask resolve
      addTask(fake, {
        key: "TM-52",
        root: "52".repeat(32),
        template: "remediation",
        col: "needs",
        forMe: true,
        since: now - 300,
        reason: { type: "unblock", label: "CI blocked", at: now - 300, by: TEST_MACHINE_PUBKEY, forWho: [TEST_PUBKEY] },
      });
      // 4. brainstorm unblock by machine agent (forMe=true) -> soltask reply
      addTask(fake, {
        key: "TM-53",
        root: "53".repeat(32),
        template: "brainstorm",
        col: "needs",
        forMe: true,
        since: now - 200,
        reason: { type: "unblock", label: "Gate error", at: now - 200, by: "machine-agent", forWho: [TEST_PUBKEY] },
      });
      // 5. discovery decide (forMe=true, non-wildcard) -> soltask decide
      addTask(fake, {
        key: "TM-54",
        root: "54".repeat(32),
        template: "discovery",
        col: "needs",
        forMe: true,
        since: now - 100,
        reason: { type: "decide", label: "Proposal", at: now - 100, by: "brainstorm-lead", forWho: [TEST_PUBKEY] },
      });

      const res = await run(["inbox", "-c", "team", "--json"], sandbox);
      expect(res.code).toBe(EXIT_OK);
      const doc = JSON.parse(res.stdout) as {
        for_me: Array<{ key: string; next_command: string | null }>;
        waiting_on_others: Array<{ key: string; next_command: string | null }>;
      };
      expect(doc.for_me.map((t) => [t.key, t.next_command])).toEqual([
        ["TM-50", "soltask resolve TM-50"],
        ["TM-52", "soltask resolve TM-52"],
        ["TM-53", 'soltask reply TM-53 --text "<note>"'],
        ["TM-54", 'soltask decide TM-54 <accepted|rejected|done> --reason "<reason>"'],
      ]);
      expect(doc.waiting_on_others.map((t) => [t.key, t.next_command])).toEqual([["TM-51", null]]);

      // show also uses the same ActionPanel next_command rules with resolved agents
      const showRem = await run(["show", "-c", "team", "TM-50", "--json"], sandbox);
      expect(showRem.code).toBe(EXIT_OK);
      expect((JSON.parse(showRem.stdout) as { next_command: string | null }).next_command).toBe("soltask resolve TM-50");

      const showMachineUnblock = await run(["show", "-c", "team", "TM-53", "--json"], sandbox);
      expect(showMachineUnblock.code).toBe(EXIT_OK);
      expect((JSON.parse(showMachineUnblock.stdout) as { next_command: string | null }).next_command).toBe(
        'soltask reply TM-53 --text "<note>"',
      );

      // Untrusted shell metacharacters in task.key are POSIX single-quoted in next_command
      addTask(fake, {
        key: "TM-55; id #",
        root: "55".repeat(32),
        template: "brainstorm",
        col: "needs",
        forMe: true,
        since: now - 50,
        reason: { type: "approve", label: "Approve", at: now - 50, by: "machine-agent", forWho: [TEST_PUBKEY], cardId: "22".repeat(32) },
      });
      const quotedInbox = await run(["inbox", "--for-me", "--json"], sandbox);
      expect(quotedInbox.code).toBe(EXIT_OK);
      const quotedItems = (JSON.parse(quotedInbox.stdout) as { for_me: Array<{ key: string; next_command: string | null }> }).for_me;
      const hostileRow = quotedItems.find((item) => item.key === "TM-55; id #");
      expect(hostileRow?.next_command).toBe("soltask -c team approve 'TM-55; id #'");
    });
  });

  describe("show", () => {
    it("displays metadata header, open reason details, resolved actor names, timeline, --tail, --full, and --raw", async () => {
      await signIn(fake, sandbox);
      const now = Math.floor(Date.now() / 1000);
      const root1 = "11".repeat(32);
      const stored = fake.state.tasks.get(`team:${root1}`);
      expect(stored).toBeDefined();
      if (stored !== undefined) {
        stored.summary.links = { mr: "!12", pipeline: "#99", path: "docs/brainstorms/cache.md" };
        stored.state.links = stored.summary.links;
        stored.state.approvals = [TEST_OTHER_PUBKEY];
        stored.summary.typing = { by: TEST_AGENT_BRAINSTORM_PUBKEY, until: now + 60 };
        if (stored.summary.reason !== undefined) {
          stored.summary.reason.level = "HIGH";
          stored.summary.reason.need = 2;
          stored.summary.reason.blocked = TEST_AGENT_LEAD_PUBKEY;
          stored.summary.reason.until = now + 3600;
        }
        stored.events[1]!.tags.push(["save-card", "1"]);
        stored.events.push({
          id: "99".repeat(32),
          pubkey: TEST_AGENT_BRAINSTORM_PUBKEY,
          created_at: now - 60,
          kind: 9,
          tags: [["h", "ch-brainstorm"], ["e", root1, "", "reply"]],
          content: `Long body:\n${"x".repeat(600)}\u001b[31m`,
          sig: "f".repeat(128),
        });
        stored.events.push({
          id: "98".repeat(32),
          pubkey: TEST_PUBKEY,
          created_at: now - 30,
          kind: 7,
          tags: [["h", "ch-brainstorm"], ["e", root1]],
          content: "👍",
          sig: "f".repeat(128),
        });
      }

      // By key (case-insensitive)
      const textRes = await run(["show", "tm-1"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toContain("Key: TM-1");
      expect(textRes.stdout).toContain(`Root: ${root1}`);
      expect(textRes.stdout).toContain("Title: Explore caching strategy");
      expect(textRes.stdout).toContain("Community: team");
      expect(textRes.stdout).toContain("#brainstorm");
      expect(textRes.stdout).toContain("Requester: Example User");
      expect(textRes.stdout).toContain("Budget: 4/120");
      expect(textRes.stdout).toContain("Approvals: 1/2 (Reviewer One)");
      expect(textRes.stdout).toContain("Waiting on: Example User");
      expect(textRes.stdout).toContain("Typing: Brainstorm Lead");
      expect(textRes.stdout).toContain("Next: soltask -c team approve TM-1");
      expect(textRes.stdout).toContain("!12");
      expect(textRes.stdout).toContain("#99");
      expect(textRes.stdout).toContain("docs/brainstorms/cache.md");
      expect(textRes.stdout).toContain("Active: Brainstorm Lead");
      expect(textRes.stdout).toContain("HIGH");
      expect(textRes.stdout).toContain("cardId=");
      expect(textRes.stdout).toContain("Example User (person):");
      expect(textRes.stdout).toContain("Machine Agent (agent): [CARD] Save card ready");
      expect(textRes.stdout).toContain("Example User (person): reacted 👍");
      // Default truncates > 500 chars and strips escape control byte
      expect(textRes.stdout).toContain("\u2026");
      expect(textRes.stdout).not.toContain("\u001b");

      // --full avoids truncation
      const fullRes = await run(["show", root1.slice(0, 10), "--full"], sandbox);
      expect(fullRes.code).toBe(EXIT_OK);
      expect(fullRes.stdout).toContain("x".repeat(600));

      // --tail 3 in JSON reports sliced events, kind/is_reaction/card_tags, and enriched top-level fields
      const tailJson = await run(["show", "TM-1", "--tail", "3", "--json"], sandbox);
      expect(tailJson.code).toBe(EXIT_OK);
      const tailDoc = JSON.parse(tailJson.stdout) as {
        task: TaskSummary;
        channel: { slug: string } | null;
        events: Array<Record<string, unknown>>;
        total_events: number;
        resolved_names: Record<string, string>;
        for_me: boolean;
        waiting_on: string[];
        approvals_resolved: string[];
        next_command: string | null;
      };
      expect(tailDoc.task.key).toBe("TM-1");
      expect(tailDoc.channel?.slug).toBe("brainstorm");
      expect(tailDoc.events).toHaveLength(3);
      expect(tailDoc.total_events).toBe(4);
      expect(tailDoc.events[0]).toMatchObject({ kind: 9, is_reaction: false, card_tags: ["save-card"] });
      expect(tailDoc.events[2]).toMatchObject({ kind: 7, is_reaction: true, card_tags: [] });
      expect(tailDoc.events[0]).not.toHaveProperty("sig");
      expect(tailDoc.events[0]).not.toHaveProperty("tags");
      expect(tailDoc.for_me).toBe(true);
      expect(tailDoc.waiting_on).toEqual(["Example User"]);
      expect(tailDoc.approvals_resolved).toEqual(["Reviewer One"]);
      expect(tailDoc.next_command).toBe("soltask -c team approve TM-1");
      expect(tailDoc.resolved_names[TEST_PUBKEY]).toBe("Example User");
      expect(tailDoc.resolved_names[TEST_OTHER_PUBKEY]).toBe("Reviewer One");
      expect(tailDoc.resolved_names[TEST_MACHINE_PUBKEY]).toBe("Machine Agent");

      // --raw includes kind/tags/sig in JSON and prints them in text
      const rawJson = await run(["show", "TM-1", "--raw", "--json"], sandbox);
      expect(rawJson.code).toBe(EXIT_OK);
      const rawDoc = JSON.parse(rawJson.stdout) as { events: NostrEvent[] };
      expect(rawDoc.events).toHaveLength(4);
      expect(rawDoc.events[0]).toMatchObject({ kind: 9, sig: "0".repeat(128) });
      expect(Array.isArray(rawDoc.events[0]?.tags)).toBe(true);

      const rawText = await run(["show", "TM-1", "--raw", "--tail", "2"], sandbox);
      expect(rawText.code).toBe(EXIT_OK);
      expect(rawText.stdout).toContain("kind=9");
      expect(rawText.stdout).toContain("tags=");

      // Validation and not found
      expect((await run(["show", "TM-1", "--tail", "0"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["show"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["show", "TM-999"], sandbox)).code).toBe(EXIT_RUNTIME);
    });

    it("renders live fields (items, participants, plural links, liveness, Opened by, reason.eventId) and strips monitor comments in text mode", async () => {
      await signIn(fake, sandbox);
      const now = Math.floor(Date.now() / 1000);
      const remRoot = "b1".repeat(32);
      addTask(
        fake,
        {
          key: "TM-70",
          root: remRoot,
          template: "remediation",
          title: "Security scans failing",
          requester: null,
          col: "needs",
          stage: "card",
          stageLabel: "Partial remediation",
          forMe: true,
          active: [],
          participants: ["machine-agent", "brainstorm-lead"],
          liveness: "quiet (12m)",
          links: {
            mr: "!1114",
            mrs: ["!1114", "!1115"],
            pipeline: "#901",
            pipelines: ["#901", "#902"],
          },
          items: [
            { id: "i1", label: "MR !1114", status: "blocked", detail: "Draft", url: "https://git.example.com/mr/1114", settled: false },
            { id: "i2", label: "MR !1115", status: "merged", detail: "PASS", settled: true },
          ],
          reason: {
            type: "decide",
            label: "Partial remediation",
            at: now - 60,
            by: "machine-agent",
            forWho: [TEST_PUBKEY],
            eventId: remRoot,
          },
        },
        [
          {
            id: remRoot,
            pubkey: TEST_MACHINE_PUBKEY,
            created_at: now - 120,
            kind: 9,
            tags: [["h", "ch-brainstorm"]],
            content: "Alert fired for pipeline\n<!-- monitor fp=70a67c99befc kind=event sev=P2 -->",
            sig: "0".repeat(128),
          },
        ],
      );

      const textRes = await run(["show", "-c", "team", "TM-70"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toContain("Opened by: Machine Agent");
      expect(textRes.stdout).not.toContain("Requester: -");
      expect(textRes.stdout).toContain("Participants: Machine Agent, Brainstorm Lead");
      expect(textRes.stdout).toContain("MRs: !1114, !1115");
      expect(textRes.stdout).toContain("Pipelines: #901, #902");
      expect(textRes.stdout).not.toContain("Links: mr=");
      expect(textRes.stdout).toContain("Liveness: quiet (12m)");
      expect(textRes.stdout).toContain("Items (1/2 settled):");
      expect(textRes.stdout).toContain("[blocked] MR !1114");
      expect(textRes.stdout).toContain("https://git.example.com/mr/1114");
      expect(textRes.stdout).toContain("[merged] MR !1115");
      expect(textRes.stdout).toContain(`eventId=${remRoot}`);
      expect(textRes.stdout).toContain("Alert fired for pipeline");
      expect(textRes.stdout).not.toContain("<!-- monitor");

      // --raw and --json preserve the HTML monitor comment verbatim
      const rawText = await run(["show", "-c", "team", "TM-70", "--raw"], sandbox);
      expect(rawText.code).toBe(EXIT_OK);
      expect(rawText.stdout).toContain("<!-- monitor fp=70a67c99befc kind=event sev=P2 -->");

      const jsonRes = await run(["show", "-c", "team", "TM-70", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      const doc = JSON.parse(jsonRes.stdout) as { events: Array<{ content: string }>; task: { items?: unknown[] } };
      expect(doc.events[0]?.content).toContain("<!-- monitor fp=70a67c99befc kind=event sev=P2 -->");
      expect(doc.task.items).toHaveLength(2);
    });
  });

  describe("agents", () => {
    it("lists agents across communities, computes status, and filters by --status, --channel, --kind, --q", async () => {
      await signIn(fake, sandbox);

      const allJson = await run(["agents", "--json"], sandbox);
      expect(allJson.code).toBe(EXIT_OK);
      const doc = JSON.parse(allJson.stdout) as {
        agents: Array<{ id: string; community: string; status: string }>;
      };
      expect(doc.agents).toHaveLength(7);
      const statusMap = new Map(doc.agents.map((a) => [a.id, a.status]));
      expect(statusMap.get("brainstorm-lead")).toBe("working");
      expect(statusMap.get("hackathon-lead")).toBe("idle");
      expect(statusMap.get("tech-agent")).toBe("away");
      expect(statusMap.get("agent-lead")).toBe("down");
      expect(statusMap.get("machine-agent")).toBe("key");

      const multiText = await run(["agents"], sandbox);
      expect(multiText.code).toBe(EXIT_OK);
      expect(multiText.stdout).toContain("COMMUNITY");
      expect(multiText.stdout).toContain("abc1234");

      const singleText = await run(["agents", "--community", "ops"], sandbox);
      expect(singleText.code).toBe(EXIT_OK);
      expect(singleText.stdout).not.toContain("COMMUNITY");
      expect(singleText.stdout).toContain("plan-agent");

      const byStatus = await run(["agents", "--status", "down,away", "--json"], sandbox);
      expect(byStatus.code).toBe(EXIT_OK);
      expect((JSON.parse(byStatus.stdout) as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual([
        "tech-agent",
        "agent-lead",
      ]);

      const byChannel = await run(["agents", "--channel", "#canon", "--json"], sandbox);
      expect((JSON.parse(byChannel.stdout) as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual([
        "ba-agent",
        "tech-agent",
        "machine-agent",
      ]);

      const byKind = await run(["agents", "--kind", "machine", "--json"], sandbox);
      expect((JSON.parse(byKind.stdout) as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual(["machine-agent"]);

      const byQ = await run(["agents", "--q", "rollout", "--json"], sandbox);
      expect((JSON.parse(byQ.stdout) as { agents: Array<{ id: string }> }).agents.map((a) => a.id)).toEqual(["plan-agent"]);

      const empty = await run(["agents", "--q", "no-such-agent"], sandbox);
      expect(empty.code).toBe(EXIT_OK);
      expect(empty.stdout).toContain("No agents match.");

      expect((await run(["agents", "--status", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["agents", "--channel", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    });
  });

  describe("activity", () => {
    it("merges and sorts activity across communities descending by created_at, resolves authors, and enforces --limit", async () => {
      await signIn(fake, sandbox);
      const now = Math.floor(Date.now() / 1000);
      const opsEvent: ActivityItem = {
        event: {
          id: "aa".repeat(32),
          pubkey: "2".repeat(64),
          created_at: now - 30,
          kind: 9,
          tags: [["h", "ch-plan"]],
          content: "Drafted rollout step 1",
          sig: "0".repeat(128),
        },
        task: { key: "OPS-1", root: "88".repeat(32), title: "Rollout monitoring" },
      };
      fake.state.activity["ops"] = [opsEvent];

      const jsonRes = await run(["activity", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      const doc = JSON.parse(jsonRes.stdout) as {
        items: Array<{ community: string; author_name: string; task: { key: string } }>;
        returned: number;
        truncated: boolean;
      };
      expect(doc.items).toHaveLength(2);
      expect(doc.returned).toBe(2);
      expect(doc.truncated).toBe(false);
      expect(doc.items[0]).toMatchObject({ community: "ops", author_name: "Plan Agent", task: { key: "OPS-1" } });
      expect(doc.items[1]).toMatchObject({ community: "team", author_name: "Machine Agent", task: { key: "TM-1" } });

      const limited = await run(["activity", "--limit", "1", "--json"], sandbox);
      expect(limited.code).toBe(EXIT_OK);
      const limitedActDoc = JSON.parse(limited.stdout) as { items: unknown[]; returned: number; truncated: boolean };
      expect(limitedActDoc.items).toHaveLength(1);
      expect(limitedActDoc.returned).toBe(1);
      expect(limitedActDoc.truncated).toBe(true);

      const limitedActText = await run(["activity", "--limit", "1"], sandbox);
      expect(limitedActText.code).toBe(EXIT_OK);
      expect(limitedActText.stdout).toContain("Showing 1 activity item");

      const textRes = await run(["activity"], sandbox);
      expect(textRes.code).toBe(EXIT_OK);
      expect(textRes.stdout).toContain("TIME");
      expect(textRes.stdout).toContain("COMMUNITY");
      expect(textRes.stdout).toContain("Plan Agent");
      expect(textRes.stdout).toContain("Drafted rollout step 1");

      const singleComm = await run(["activity", "--community", "team"], sandbox);
      expect(singleComm.code).toBe(EXIT_OK);
      expect(singleComm.stdout).not.toContain("COMMUNITY");
      expect(singleComm.stdout).toContain("TM-1");

      expect((await run(["activity", "--limit", "0"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["activity", "--limit", "201"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["activity", "--type", "invalid"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["activity", "--task", "   "], sandbox)).code).toBe(EXIT_VALIDATION);

      // UX P1-13: --type (cards, people, failures), --task filter, and event.id tie-breaker
      const tiedAt = now - 10;
      fake.state.activity["team"] = [
        {
          event: {
            id: "cc".repeat(32),
            pubkey: TEST_MACHINE_PUBKEY,
            created_at: tiedAt,
            kind: 9,
            tags: [["h", "ch-brainstorm"], ["merge-review", "1"]],
            content: "Merge review card",
            sig: "0".repeat(128),
          },
          task: { key: "TM-1", root: "11".repeat(32), title: "Explore caching strategy" },
        },
        {
          event: {
            id: "bb".repeat(32),
            pubkey: TEST_PUBKEY,
            created_at: tiedAt,
            kind: 9,
            tags: [["h", "ch-brainstorm"]],
            content: "reject: missing tests",
            sig: "0".repeat(128),
          },
          task: { key: "TM-1", root: "11".repeat(32), title: "Explore caching strategy" },
        },
      ];
      const byCards = await run(["activity", "--type", "cards", "--json"], sandbox);
      expect(byCards.code).toBe(EXIT_OK);
      expect((JSON.parse(byCards.stdout) as { items: Array<{ event: { id: string }; signal: string }> }).items).toMatchObject([
        { event: { id: "bb".repeat(32) }, signal: "reject" },
        { event: { id: "cc".repeat(32) }, signal: "card" },
      ]);

      const byPeople = await run(["activity", "--type", "people", "--json"], sandbox);
      expect(byPeople.code).toBe(EXIT_OK);
      expect((JSON.parse(byPeople.stdout) as { items: Array<{ event: { id: string } }> }).items.map((i) => i.event.id)).toEqual([
        "bb".repeat(32),
      ]);

      // Protocol failures only (not human prose or reject/canceled!)
      fake.state.activity["team"].push(
        {
          event: {
            id: "dd".repeat(32),
            pubkey: TEST_AGENT_BRAINSTORM_PUBKEY,
            created_at: tiedAt - 1,
            kind: 9,
            tags: [["h", "ch-brainstorm"]],
            content: "⛔ CI BLOCKED — pipeline failed on MR !9",
            sig: "0".repeat(128),
          },
          task: { key: "TM-1", root: "11".repeat(32), title: "Explore caching strategy" },
        },
        {
          event: {
            id: "ee".repeat(32),
            pubkey: TEST_PUBKEY,
            created_at: tiedAt - 2,
            kind: 9,
            tags: [["h", "ch-brainstorm"], ["e", "11".repeat(32), "", "reply"]],
            content: "Both blockers resolved, fixing previous failed job",
            sig: "0".repeat(128),
          },
          task: { key: "TM-1", root: "11".repeat(32), title: "Explore caching strategy" },
        },
      );
      const byFailures = await run(["activity", "--type", "failures", "--json"], sandbox);
      expect(byFailures.code).toBe(EXIT_OK);
      expect((JSON.parse(byFailures.stdout) as { items: Array<{ event: { id: string }; signal: string }> }).items).toMatchObject([
        { event: { id: "dd".repeat(32) }, signal: "ci-blocked" },
      ]);

      const byTask = await run(["activity", "--task", "ops-1", "--json"], sandbox);
      expect(byTask.code).toBe(EXIT_OK);
      expect((JSON.parse(byTask.stdout) as { items: Array<{ task: { key: string } }> }).items.map((i) => i.task.key)).toEqual([
        "OPS-1",
      ]);

      // Scoped <community>:<key> filter in activity --task
      const byScopedTask = await run(["activity", "--task", "team:TM-1", "--json"], sandbox);
      expect(byScopedTask.code).toBe(EXIT_OK);
      const scopedItems = (JSON.parse(byScopedTask.stdout) as { items: Array<{ community: string; task: { key: string } }> }).items;
      expect(scopedItems.length).toBeGreaterThan(0);
      expect(scopedItems.every((i) => i.community === "team" && i.task.key === "TM-1")).toBe(true);

      // Explicit activity --task <other>:<KEY> overrides configured default community (-c team)
      const overrideScoped = await run(["activity", "-c", "team", "--task", "ops:OPS-1", "--json"], sandbox);
      expect(overrideScoped.code).toBe(EXIT_OK);
      const overrideItems = (
        JSON.parse(overrideScoped.stdout) as { items: Array<{ community: string; task: { key: string } }> }
      ).items;
      expect(overrideItems.length).toBeGreaterThan(0);
      expect(overrideItems.every((i) => i.community === "ops" && i.task.key === "OPS-1")).toBe(true);

      // Deterministic event.id tie-breaker when timestamps match ("bb..." < "cc...")
      const tied = await run(["activity", "-c", "team", "--json"], sandbox);
      expect((JSON.parse(tied.stdout) as { items: Array<{ event: { id: string } }> }).items.slice(0, 2).map((i) => i.event.id)).toEqual([
        "bb".repeat(32),
        "cc".repeat(32),
      ]);

      fake.state.activity["team"] = [];
      fake.state.activity["ops"] = [];
      const empty = await run(["activity"], sandbox);
      expect(empty.code).toBe(EXIT_OK);
      expect(empty.stdout).toContain("No recent activity.");
    });
  });

  describe("edge cases and empty states", () => {
    it("handles empty channels, empty overview, waiting-only inbox, empty thread events, and degraded warnings", async () => {
      await signIn(fake, sandbox);

      const ops = fake.state.communities.find((c) => c.id === "ops");
      if (ops !== undefined) {
        ops.channels = [];
      }
      const emptyCh = await run(["communities", "--channels"], sandbox);
      expect(emptyCh.code).toBe(EXIT_OK);
      expect(emptyCh.stdout).toContain("(none)");

      // Waiting-only inbox (for_me empty -> prints (none) under For you)
      const root1 = "11".repeat(32);
      const task1 = fake.state.tasks.get(`team:${root1}`);
      if (task1 !== undefined) {
        task1.summary.forMe = false;
      }
      const waitingOnly = await run(["inbox"], sandbox);
      expect(waitingOnly.code).toBe(EXIT_OK);
      expect(waitingOnly.stdout).toContain("For you (0)");
      expect(waitingOnly.stdout).toContain("Waiting on others (1)");

      // Show task with 0 events and unknown actor pubkey
      if (task1 !== undefined) {
        task1.events = [];
        task1.summary.requester = null;
        task1.summary.active = [];
        task1.summary.labels = [];
        task1.summary.links = {};
        delete task1.summary.reason;
        task1.state.reason = null;
      }
      const noEvents = await run(["show", "TM-1"], sandbox);
      expect(noEvents.code).toBe(EXIT_OK);
      expect(noEvents.stdout).toContain("(no events)");

      // Unknown pubkey role in show
      if (task1 !== undefined) {
        task1.events = [
          {
            id: "ee".repeat(32),
            pubkey: "7".repeat(64),
            created_at: Math.floor(Date.now() / 1000) - 10,
            kind: 9,
            tags: [],
            content: "External reply",
            sig: "0".repeat(128),
          },
        ];
      }
      const unknownRole = await run(["show", "TM-1"], sandbox);
      expect(unknownRole.code).toBe(EXIT_OK);
      expect(unknownRole.stdout).toContain("(unknown): External reply");

      // Empty communities in overview
      fake.state.communities = [];
      const emptyOverview = await run(["overview"], sandbox);
      expect(emptyOverview.code).toBe(EXIT_OK);
      expect(emptyOverview.stdout).toContain("No communities configured.");
    });

    it("rejects empty filter strings, omits COMMUNITY in single-community inbox, always emits total_events + tie-breaker/reactions in show, renders never vs - in agents, and parallelizes Wave 1 fetches", async () => {
      await signIn(fake, sandbox);

      // 1. Explicit empty string flags rejected with EXIT_VALIDATION
      expect((await run(["list", "--col", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--priority", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--reason", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--label", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--labels", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--label", "backend", "--label", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["list", "--labels", "backend", "--labels", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["agents", "--status", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["agents", "--kind", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["agents", "--kind", "   "], sandbox)).code).toBe(EXIT_VALIDATION);

      // list --help documents reason types
      const listHelp = await run(["list", "--help"], sandbox);
      expect(listHelp.stdout).toContain("approve, answer, publish, decide, nudge, retry, unblock");

      // 2. Single-community inbox omits redundant COMMUNITY column, multi-community keeps it
      const singleInboxText = await run(["inbox", "-c", "team"], sandbox);
      expect(singleInboxText.code).toBe(EXIT_OK);
      expect(singleInboxText.stdout).not.toContain("COMMUNITY");
      const multiInboxText = await run(["inbox"], sandbox);
      expect(multiInboxText.code).toBe(EXIT_OK);
      expect(multiInboxText.stdout).toContain("COMMUNITY");

      // 3. show --json always includes total_events (even without --tail), sorts tied timestamps by id, renders empty '+' reaction and target
      const root1 = "11".repeat(32);
      const task1 = fake.state.tasks.get(`team:${root1}`)!;
      const tieTs = Math.floor(Date.now() / 1000) - 5;
      task1.events.push(
        {
          id: "fe".repeat(32),
          pubkey: TEST_PUBKEY,
          created_at: tieTs,
          kind: 7,
          tags: [["e", root1]],
          content: "",
          sig: "0".repeat(128),
        },
        {
          id: "fa".repeat(32),
          pubkey: TEST_PUBKEY,
          created_at: tieTs,
          kind: 9,
          tags: [["e", root1, "", "reply"]],
          content: "Earlier ID at same second",
          sig: "0".repeat(128),
        },
      );
      const showJson = await run(["show", "-c", "team", "TM-1", "--json"], sandbox);
      expect(showJson.code).toBe(EXIT_OK);
      const showDoc = JSON.parse(showJson.stdout) as { total_events: number; events: Array<{ id: string }> };
      expect(showDoc.total_events).toBe(task1.events.length);
      const lastTwoIds = showDoc.events.slice(-2).map((e) => e.id);
      expect(lastTwoIds).toEqual(["fa".repeat(32), "fe".repeat(32)]);

      const showText = await run(["show", "-c", "team", "TM-1"], sandbox);
      expect(showText.code).toBe(EXIT_OK);
      expect(showText.stdout).toContain(`reacted + (on ${root1.slice(0, 8)})`);

      // 4. agents renders 'never' for unchecked acp agents vs '-' for non-acp keys, and offline machine stays 'key'
      const teamAgents = fake.state.agents["team"]!;
      teamAgents.push({
        id: "unchecked-acp",
        name: "Unchecked ACP",
        kind: "acp",
        home: "#general",
        channels: ["general"],
        description: "Never checked ACP",
        pubkey: "9".repeat(64),
        presence: "online",
        tasks: [],
        checked: null,
      });
      const machineAgent = teamAgents.find((a) => a.kind === "machine")!;
      machineAgent.presence = "offline";
      machineAgent.checked = null;
      const agentsText = await run(["agents", "-c", "team"], sandbox);
      expect(agentsText.code).toBe(EXIT_OK);
      const acpLine = agentsText.stdout.split("\n").find((l) => l.includes("unchecked-acp")) ?? "";
      const machineLine = agentsText.stdout.split("\n").find((l) => l.includes(machineAgent.id)) ?? "";
      expect(acpLine).toContain("never");
      expect(machineLine).toContain("key");
      expect(machineLine).not.toContain("never");

      // 5. Wave 1 parallelization probe: inbox, activity, list --q, agents, and show all issue Wave 1 calls concurrently when -c is set
      const measureMaxConcurrent = async (args: string[]): Promise<number> => {
        let inFlight = 0;
        let maxInFlight = 0;
        const trackedFetch: typeof fetch = async (input, init) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          try {
            return await fetch(input, init);
          } finally {
            inFlight -= 1;
          }
        };
        const res = await run(args, sandbox, { clientOptions: { fetchFn: trackedFetch } });
        expect(res.code).toBe(EXIT_OK);
        return maxInFlight;
      };
      expect(await measureMaxConcurrent(["inbox", "-c", "team", "--json"])).toBeGreaterThanOrEqual(3);
      expect(await measureMaxConcurrent(["activity", "-c", "team", "--json"])).toBeGreaterThanOrEqual(4);
      expect(await measureMaxConcurrent(["list", "-c", "team", "--q", "caching", "--json"])).toBeGreaterThanOrEqual(3);
      expect(await measureMaxConcurrent(["agents", "-c", "team", "--json"])).toBeGreaterThanOrEqual(2);
      expect(await measureMaxConcurrent(["show", `team:${root1}`, "--json"])).toBeGreaterThanOrEqual(4);
    });
  });
});
