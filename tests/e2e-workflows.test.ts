import { readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_OK } from "../src/errors.js";
import type { TaskReason } from "../src/types.js";
import {
  TEST_AGENT_BRAINSTORM_PUBKEY,
  TEST_MACHINE_PUBKEY,
  TEST_NSEC,
  TEST_PUBKEY,
  startFakeServer,
  type FakeServer,
} from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for E2E test condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("end-to-end cross-command workflows", () => {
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

  function setTaskState(
    community: string,
    root: string,
    update: {
      col?: "backlog" | "queued" | "working" | "needs" | "shipping" | "done" | "canceled";
      stage?: string | null;
      stageLabel?: string | null;
      reason?: TaskReason | null;
      forMe?: boolean;
    },
  ): void {
    const stored = fake.state.tasks.get(`${community}:${root}`);
    if (stored === undefined) {
      throw new Error(`Missing fake task ${community}:${root}`);
    }
    if (update.col !== undefined) {
      stored.summary.col = update.col;
      stored.state.col = update.col;
    }
    if (update.stage !== undefined) {
      stored.summary.stage = update.stage;
      stored.state.stage = update.stage;
    }
    if (update.stageLabel !== undefined) {
      stored.summary.stageLabel = update.stageLabel;
    }
    if (update.forMe !== undefined) {
      stored.summary.forMe = update.forMe;
    }
    if (update.reason !== undefined) {
      stored.state.reason = update.reason;
      if (update.reason === null) {
        delete stored.summary.reason;
      } else {
        stored.summary.reason = update.reason;
      }
    }
    fake.state.version += 1;
    stored.summary.version = fake.state.version;
  }

  it("completes onboarding and cold-vault sync flow across discovery and inspection commands", async () => {
    // Start communities cold so `doctor --wait-live` must poll connecting -> live
    for (const community of fake.state.communities) {
      community.status = "connecting";
    }
    fake.state.communityStatusQueue.push(
      { team: "connecting", ops: "connecting" },
      { team: "live", ops: "live" },
    );

    // 1. Login via --nsec-stdin without leaking or persisting nsec
    const loginRes = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, {
      stdin: `${TEST_NSEC}\n`,
    });
    expect(loginRes.code).toBe(EXIT_OK);
    expect(loginRes.stdout).toContain("Logged in as Example User");
    expect(loginRes.stdout).not.toContain(TEST_NSEC);
    expect(loginRes.stderr).not.toContain(TEST_NSEC);

    const savedRaw = readFileSync(sandbox.configPath, "utf8");
    expect(savedRaw).not.toContain(TEST_NSEC);
    if (process.platform !== "win32") {
      expect(statSync(sandbox.configPath).mode & 0o777).toBe(0o600);
    }

    // 2. whoami --json
    const whoamiRes = await run(["whoami", "--json"], sandbox);
    expect(whoamiRes.code).toBe(EXIT_OK);
    expect(parseJson(whoamiRes.stdout)).toMatchObject({
      server: fake.url,
      pubkey: TEST_PUBKEY,
      profile: { name: "Example User" },
    });

    // 3. doctor --wait-live --json (polls connecting -> live)
    const sleeps: number[] = [];
    const doctorRes = await run(["doctor", "--wait-live", "--json"], sandbox, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(doctorRes.code).toBe(EXIT_OK);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    const doctorDoc = parseJson(doctorRes.stdout);
    expect(doctorDoc["ok"]).toBe(true);
    const checks = doctorDoc["checks"] as Array<{ name: string; ok: boolean }>;
    expect(checks.every((check) => check.ok)).toBe(true);
    expect(checks.map((check) => check.name)).toEqual(
      expect.arrayContaining(["node", "config_perms", "server_url", "auth", "communities"]),
    );
    const syncedCommunities = doctorDoc["communities"] as Array<{ id: string; status: string }>;
    expect(syncedCommunities.every((community) => community.status === "live")).toBe(true);

    // 4. communities --channels
    const communitiesRes = await run(["communities", "--channels"], sandbox);
    expect(communitiesRes.code).toBe(EXIT_OK);
    expect(communitiesRes.stdout).toContain("team");
    expect(communitiesRes.stdout).toContain("ops");
    expect(communitiesRes.stdout).toContain("#brainstorm");
    expect(communitiesRes.stdout).toContain("brainstorm-lead");
    expect(communitiesRes.stdout).toContain("#plan");

    // 5. overview --json
    const overviewRes = await run(["overview", "--json"], sandbox);
    expect(overviewRes.code).toBe(EXIT_OK);
    const overviewDoc = parseJson(overviewRes.stdout);
    expect(overviewDoc["totals"]).toMatchObject({
      backlog: 1,
      working: 1,
      needs: 1,
      for_me: 1,
      done: 0,
      total: 3,
    });

    // 6. templates --check
    const templatesRes = await run(["templates", "--check"], sandbox);
    expect(templatesRes.code).toBe(EXIT_OK);
    expect(templatesRes.stdout).toContain("AVAILABLE");
    expect(templatesRes.stdout).toContain("brainstorm");
    expect(templatesRes.stdout).toContain("yes");
    expect(templatesRes.stdout).toContain("no");

    // 7. agents --json
    const agentsRes = await run(["agents", "--json"], sandbox);
    expect(agentsRes.code).toBe(EXIT_OK);
    const agentsDoc = parseJson(agentsRes.stdout);
    const agents = agentsDoc["agents"] as Array<{ id: string; community: string; status: string }>;
    expect(agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "brainstorm-lead", community: "team", status: "working" }),
        expect.objectContaining({ id: "hackathon-lead", community: "team", status: "idle" }),
        expect.objectContaining({ id: "agent-lead", community: "team", status: "down" }),
        expect.objectContaining({ id: "plan-agent", community: "ops", status: "idle" }),
      ]),
    );

    // 8. activity --json
    const activityRes = await run(["activity", "--json"], sandbox);
    expect(activityRes.code).toBe(EXIT_OK);
    const activityDoc = parseJson(activityRes.stdout);
    const items = activityDoc["items"] as Array<{ community: string; author_name: string; task: { key: string } }>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      community: "team",
      author_name: "Machine Agent",
      task: { key: "TM-1" },
    });
  });

  it("completes the full draft-to-done lifecycle and updates overview counts", async () => {
    await signIn(fake, sandbox);

    const beforeOverview = parseJson((await run(["overview", "--community", "team", "--json"], sandbox)).stdout);
    const beforeTotals = beforeOverview["totals"] as { backlog: number; done: number };
    expect(beforeTotals.backlog).toBe(1);
    expect(beforeTotals.done).toBe(0);

    // 1. draft create
    const createDraftRes = await run(
      [
        "draft",
        "create",
        "--community",
        "team",
        "--title",
        "E2E draft title",
        "--body",
        "Draft details for end-to-end promotion.",
        "--json",
      ],
      sandbox,
    );
    expect(createDraftRes.code).toBe(EXIT_OK);
    const createdDraft = parseJson(createDraftRes.stdout);
    const draftId = String(createdDraft["id"]);
    expect(draftId).toMatch(/^[\w-]{16}$/);

    const afterCreateOverview = parseJson((await run(["overview", "--community", "team", "--json"], sandbox)).stdout);
    expect((afterCreateOverview["totals"] as { backlog: number }).backlog).toBe(beforeTotals.backlog + 1);

    // 2. draft list --json
    const draftListRes = await run(["draft", "list", "--community", "team", "--json"], sandbox);
    expect(draftListRes.code).toBe(EXIT_OK);
    const listedDrafts = (parseJson(draftListRes.stdout)["drafts"] as Array<{ id: string; title: string }>);
    expect(listedDrafts).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: draftId, title: "E2E draft title" })]),
    );

    // 3. draft show
    const draftShowRes = await run(["draft", "show", draftId], sandbox);
    expect(draftShowRes.code).toBe(EXIT_OK);
    expect(draftShowRes.stdout).toContain(`ID: ${draftId}`);
    expect(draftShowRes.stdout).toContain("Title: E2E draft title");
    expect(draftShowRes.stdout).toContain("Draft details for end-to-end promotion.");

    // 4. draft update
    const draftUpdateRes = await run(
      ["draft", "update", draftId, "--title", "Refined E2E draft title", "--json"],
      sandbox,
    );
    expect(draftUpdateRes.code).toBe(EXIT_OK);
    expect(parseJson(draftUpdateRes.stdout)).toMatchObject({
      ok: true,
      id: draftId,
      title: "Refined E2E draft title",
    });

    // 5. draft send --kind brainstorm --priority high --label e2e --json
    const draftSendRes = await run(
      ["draft", "send", draftId, "--kind", "brainstorm", "--priority", "high", "--label", "e2e", "--json"],
      sandbox,
    );
    expect(draftSendRes.code).toBe(EXIT_OK);
    const sent = parseJson(draftSendRes.stdout);
    const taskKey = String(sent["key"]);
    expect(taskKey).toBe("TM-3");
    expect(sent).toMatchObject({
      ok: true,
      draft_id: draftId,
      community: "team",
      channel: "brainstorm",
      entry: "brainstorm-lead",
      priority: "high",
      labels: ["e2e"],
    });
    expect(fake.state.drafts.has(draftId)).toBe(false);

    // 6. list --label e2e --json
    const listRes = await run(["list", "--label", "e2e", "--json"], sandbox);
    expect(listRes.code).toBe(EXIT_OK);
    const listedTasks = parseJson(listRes.stdout)["tasks"] as Array<{ key: string; priority: string; labels: string[] }>;
    expect(listedTasks).toHaveLength(1);
    expect(listedTasks[0]).toMatchObject({ key: taskKey, priority: "high", labels: ["e2e"] });

    // 7. meta <KEY> --add-label verified --json
    const metaRes = await run(["meta", taskKey, "--add-label", "verified", "--json"], sandbox);
    expect(metaRes.code).toBe(EXIT_OK);
    expect(parseJson(metaRes.stdout)).toMatchObject({
      ok: true,
      key: taskKey,
      priority: "high",
      labels: ["e2e", "verified"],
    });

    // 8. show <KEY> --tail 5 --json
    const showRes = await run(["show", taskKey, "--tail", "5", "--json"], sandbox);
    expect(showRes.code).toBe(EXIT_OK);
    const showDoc = parseJson(showRes.stdout);
    expect(showDoc["task"]).toMatchObject({
      key: taskKey,
      title: "Refined E2E draft title",
      priority: "high",
      labels: ["e2e", "verified"],
    });
    expect(showDoc["total_events"]).toBe(1);

    // 9. reply <KEY> --text ...
    const replyRes = await run(["reply", taskKey, "--text", "Verification evidence attached.", "--json"], sandbox);
    expect(replyRes.code).toBe(EXIT_OK);
    const replyDoc = parseJson(replyRes.stdout);
    expect(replyDoc).toMatchObject({
      ok: true,
      key: taskKey,
      text: "Verification evidence attached.",
    });

    // Simulate the assigned agent replying with an answer so `resolve` auto-selects it (never a human comment)
    const createdRoot = String(sent["root"]);
    const agentAnswerId = "9a".repeat(32);
    const createdStored = fake.state.tasks.get(`team:${createdRoot}`);
    expect(createdStored).toBeDefined();
    createdStored?.events.push({
      id: agentAnswerId,
      pubkey: TEST_AGENT_BRAINSTORM_PUBKEY,
      created_at: Math.floor(Date.now() / 1000),
      kind: 9,
      tags: [["h", "ch-brainstorm"], ["e", createdRoot, "", "reply"]],
      content: "Brainstorm brief completed and verified.",
      sig: "0".repeat(128),
    });

    // 10. resolve <KEY> --json (defaults to thread root)
    const resolveRes = await run(["resolve", taskKey, "--json"], sandbox);
    expect(resolveRes.code).toBe(EXIT_OK);
    expect(parseJson(resolveRes.stdout)).toMatchObject({
      ok: true,
      key: taskKey,
      event: createdRoot,
    });

    // 11. overview --json confirms backlog decremented and done incremented
    const afterOverview = parseJson((await run(["overview", "--community", "team", "--json"], sandbox)).stdout);
    const afterTotals = afterOverview["totals"] as { backlog: number; done: number };
    expect(afterTotals.backlog).toBe(beforeTotals.backlog);
    expect(afterTotals.done).toBe(beforeTotals.done + 1);
  });

  it("exercises realtime SSE watch, all workflow action commands, and session revocation on logout", async () => {
    await signIn(fake, sandbox);

    // 1. create --kind brainstorm --title ... --json
    const createRes = await run(
      [
        "create",
        "--community",
        "team",
        "--kind",
        "brainstorm",
        "--title",
        "End-to-end workflow test",
        "--body",
        "Verify live SSE watch and all action gates.",
        "--json",
      ],
      sandbox,
    );
    expect(createRes.code).toBe(EXIT_OK);
    const created = parseJson(createRes.stdout);
    const key = String(created["key"]);
    const root = String(created["root"]);
    expect(key).toBe("TM-3");

    // 2. watch <KEY> --until approve --jsonl -> push live SSE task event after task enters needs/approve
    const watchPromise = run(["watch", key, "--until", "approve", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((req) => req.path === "/api/stream"));

    const now = Math.floor(Date.now() / 1000);
    const firstCardId = "44".repeat(32);
    setTaskState("team", root, {
      col: "needs",
      stage: "card",
      stageLabel: "Save card",
      forMe: true,
      reason: {
        type: "approve",
        label: "Approve the save",
        at: now,
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: firstCardId,
        need: 1,
      },
    });
    const storedTask = fake.state.tasks.get(`team:${root}`);
    expect(storedTask).toBeDefined();
    fake.pushEvent("task", { community: "team", root, version: storedTask?.summary.version ?? 1 });

    const watchRes = await watchPromise;
    expect(watchRes.code).toBe(EXIT_OK);
    const watchFrames = parseJsonLines(watchRes.stdout);
    const matchedFrame = watchFrames.find((frame) => frame["event"] === "task" && frame["key"] === key);
    expect(matchedFrame).toMatchObject({
      event: "task",
      community: "team",
      root,
      key,
      col: "needs",
      stage: "card",
      forMe: true,
      reason: expect.objectContaining({ type: "approve", cardId: firstCardId }),
    });

    // 3. inbox --for-me --json (multi-community prefixes -c team)
    const inboxRes = await run(["inbox", "--for-me", "--json"], sandbox);
    expect(inboxRes.code).toBe(EXIT_OK);
    const inboxDoc = parseJson(inboxRes.stdout);
    const forMeItems = inboxDoc["for_me"] as Array<{ key: string; next_command: string }>;
    expect(forMeItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key, next_command: `soltask -c team approve ${key}` }),
      ]),
    );

    // 4. approve <KEY> --json (executes directly with zero prompt)
    const approveRes = await run(["approve", key, "--json"], sandbox);
    expect(approveRes.code).toBe(EXIT_OK);
    expect(parseJson(approveRes.stdout)).toMatchObject({
      ok: true,
      key,
      root,
      card: firstCardId,
    });
    expect(storedTask?.summary.col).toBe("shipping");

    // 5. reject <KEY> --reason ...
    const secondCardId = "55".repeat(32);
    setTaskState("team", root, {
      col: "needs",
      stage: "card",
      stageLabel: "Save card",
      forMe: true,
      reason: {
        type: "approve",
        label: "Approve updated diff",
        at: now,
        by: TEST_MACHINE_PUBKEY,
        forWho: [TEST_PUBKEY],
        cardId: secondCardId,
        need: 1,
      },
    });
    const rejectRes = await run(["reject", key, "--reason", "Missing rollback plan.", "--json"], sandbox);
    expect(rejectRes.code).toBe(EXIT_OK);
    expect(parseJson(rejectRes.stdout)).toMatchObject({
      ok: true,
      key,
      card: secondCardId,
      reason: "Missing rollback plan.",
    });
    expect(storedTask?.summary.col).toBe("working");

    // 6. publish <KEY> and publish <KEY> --change ...
    setTaskState("team", root, {
      col: "needs",
      stage: "describe",
      stageLabel: "Your go",
      forMe: true,
      reason: {
        type: "publish",
        label: "Say publish",
        at: now,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      },
    });
    const publishChangeRes = await run(
      ["publish", key, "--change", "Tighten the latency budget to 100ms.", "--json"],
      sandbox,
    );
    expect(publishChangeRes.code).toBe(EXIT_OK);
    expect(parseJson(publishChangeRes.stdout)).toMatchObject({
      ok: true,
      key,
      action: "change",
      text: "@Brainstorm Lead Tighten the latency budget to 100ms.",
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });

    const publishRes = await run(["publish", key, "--json"], sandbox);
    expect(publishRes.code).toBe(EXIT_OK);
    expect(parseJson(publishRes.stdout)).toMatchObject({
      ok: true,
      key,
      action: "publish",
      text: "@Brainstorm Lead publish",
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });

    // 7. decide <KEY> accepted --reason ...
    setTaskState("team", root, {
      col: "needs",
      stage: "proposal",
      stageLabel: "Proposal",
      forMe: true,
      reason: {
        type: "decide",
        label: "Decide",
        at: now,
        by: "discovery-lead",
        forWho: [TEST_PUBKEY],
      },
    });
    const decideRes = await run(
      ["decide", key, "accepted", "--reason", "Verified benchmark wins with low operational cost.", "--json"],
      sandbox,
    );
    expect(decideRes.code).toBe(EXIT_OK);
    expect(parseJson(decideRes.stdout)).toMatchObject({
      ok: true,
      key,
      decision: "accepted",
      text: "accepted: Verified benchmark wins with low operational cost.",
    });

    // 8. stall nudge & quota-locked retry (exits 4 when locked, --force exits 0)
    const futureUntil = now + 3_600;
    setTaskState("team", root, {
      col: "needs",
      stage: "r2",
      stageLabel: "Debate",
      forMe: true,
      reason: {
        type: "nudge",
        label: "Nudge",
        at: now,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        blocked: "ba-agent",
        until: futureUntil,
      },
    });
    const nudgeRes = await run(["nudge", key, "--json"], sandbox);
    expect(nudgeRes.code).toBe(EXIT_OK);
    const nudgeDoc = parseJson(nudgeRes.stdout);
    expect(nudgeDoc).toMatchObject({
      ok: true,
      key,
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });
    expect(String(nudgeDoc["text"])).toContain("@Brainstorm Lead BA Agent cannot answer before");

    setTaskState("team", root, {
      col: "needs",
      stage: "r2",
      stageLabel: "Debate",
      forMe: true,
      reason: {
        type: "retry",
        label: "Retry",
        at: now,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
        until: futureUntil,
      },
    });
    const lockedRetryRes = await run(["retry", key, "--json"], sandbox);
    expect(lockedRetryRes.code).toBe(EXIT_CONFLICT);
    expect(parseJson(lockedRetryRes.stdout)).toMatchObject({
      ok: false,
      exit_code: EXIT_CONFLICT,
    });
    expect(lockedRetryRes.stdout).toContain("quota-locked");

    const forcedRetryRes = await run(["retry", key, "--force", "--json"], sandbox);
    expect(forcedRetryRes.code).toBe(EXIT_OK);
    expect(parseJson(forcedRetryRes.stdout)).toMatchObject({
      ok: true,
      key,
      text: "@Brainstorm Lead please retry your last turn.",
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });

    // 9. unblock <KEY> --text ...
    setTaskState("team", root, {
      col: "needs",
      stage: "now",
      stageLabel: "In progress",
      forMe: true,
      reason: {
        type: "unblock",
        label: "Unblock",
        at: now,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      },
    });
    const unblockRes = await run(["unblock", key, "--text", "Provisioned staging relay permissions.", "--json"], sandbox);
    expect(unblockRes.code).toBe(EXIT_OK);
    expect(parseJson(unblockRes.stdout)).toMatchObject({
      ok: true,
      key,
      text: "@Brainstorm Lead Provisioned staging relay permissions.",
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });

    // 10. answer <KEY> --text ...
    setTaskState("team", root, {
      col: "needs",
      stage: "scope",
      stageLabel: "Scope",
      forMe: true,
      reason: {
        type: "answer",
        label: "Answer",
        at: now,
        by: "brainstorm-lead",
        forWho: [TEST_PUBKEY],
      },
    });
    const answerRes = await run(["answer", key, "--text", "Keep backward compatibility with v1 clients.", "--json"], sandbox);
    expect(answerRes.code).toBe(EXIT_OK);
    expect(parseJson(answerRes.stdout)).toMatchObject({
      ok: true,
      key,
      text: "@Brainstorm Lead Keep backward compatibility with v1 clients.",
      mentions: [TEST_AGENT_BRAINSTORM_PUBKEY],
    });

    // 11. cancel <KEY> --reason ...
    const cancelRes = await run(["cancel", key, "--reason", "Completed E2E verification run.", "--json"], sandbox);
    expect(cancelRes.code).toBe(EXIT_OK);
    expect(parseJson(cancelRes.stdout)).toMatchObject({
      ok: true,
      key,
      reason: "Completed E2E verification run.",
    });
    expect(storedTask?.summary.col).toBe("canceled");

    // 12. logout --json revokes session on server and clears saved config; whoami then exits 3
    const logoutRes = await run(["logout", "--json"], sandbox);
    expect(logoutRes.code).toBe(EXIT_OK);
    expect(parseJson(logoutRes.stdout)).toEqual({
      ok: true,
      server_revoked: true,
      config_cleared: true,
    });
    expect(fake.state.sessions.size).toBe(0);

    const whoamiAfterLogout = await run(["whoami", "--json"], sandbox);
    expect(whoamiAfterLogout.code).toBe(EXIT_AUTH);
    expect(parseJson(whoamiAfterLogout.stdout)).toMatchObject({
      ok: false,
      exit_code: EXIT_AUTH,
    });
  });

  it("persists renewed session cookies across commands and authenticates subsequent calls with the rotated cookie", async () => {
    await signIn(fake, sandbox);

    const initialConfig = sandbox.config();
    const initialCookie = String(initialConfig?.["cookie_value"] ?? "");
    const initialUnlock = String(initialConfig?.["unlock"] ?? "");
    expect(initialCookie).not.toBe("");
    expect(initialUnlock).not.toBe("");

    const rotatedSessionId = "rotated-session-e2e-01";
    fake.state.nextRenewSessionId = rotatedSessionId;

    // 1. `list` receives the rotated Set-Cookie header and persists it atomically
    const listRes = await run(["list", "--community", "team", "--json"], sandbox);
    expect(listRes.code).toBe(EXIT_OK);
    expect((parseJson(listRes.stdout)["tasks"] as unknown[]).length).toBeGreaterThanOrEqual(2);

    const updatedConfig = sandbox.config();
    expect(updatedConfig?.["cookie_value"]).toBe(rotatedSessionId);
    expect(updatedConfig?.["cookie_value"]).not.toBe(initialCookie);
    expect(updatedConfig?.["unlock"]).toBe(initialUnlock);
    expect(fake.state.sessions.has(rotatedSessionId)).toBe(true);
    expect(fake.state.sessions.has(initialCookie)).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(sandbox.configPath).mode & 0o777).toBe(0o600);
    }

    // 2. Subsequent `overview` succeeds using the rotated cookie from config
    fake.requests.length = 0;
    const overviewRes = await run(["overview", "--community", "team", "--json"], sandbox);
    expect(overviewRes.code).toBe(EXIT_OK);
    expect(parseJson(overviewRes.stdout)["totals"]).toMatchObject({
      backlog: 1,
      working: 1,
      needs: 1,
      total: 3,
    });

    const tasksReq = fake.lastRequest("GET", "/api/tasks");
    expect(tasksReq?.headers.cookie).toContain(`${fake.cookieName}=${rotatedSessionId}`);
  });
});
