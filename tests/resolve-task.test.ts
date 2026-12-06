import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import type { NostrEvent, TaskState, TaskSummary } from "../src/types.js";
import { TEST_PUBKEY, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

function addArchivedTask(
  fake: FakeServer,
  community: string,
  key: string,
  root: string,
  col: "done" | "canceled" = "done",
): void {
  const now = Math.floor(Date.now() / 1000);
  const old = now - 40 * 86_400;
  const summary: TaskSummary = {
    key,
    community,
    root,
    channel: community === "ops" ? "ch-plan" : "ch-brainstorm",
    template: community === "ops" ? "plan" : "brainstorm",
    title: `Archived ${key}`,
    requester: TEST_PUBKEY,
    col,
    stage: col === "done" ? "saved" : "frame",
    stageLabel: col === "done" ? "Saved" : "Frame",
    forMe: false,
    since: old,
    last: old,
    agentMsgs: 2,
    ticks: [{ at: old, k: "p" }],
    active: [],
    links: {},
    priority: "normal",
    labels: ["archived"],
    version: fake.state.version + 1,
  };
  const state: TaskState = {
    col,
    stage: summary.stage,
    stageIdx: 8,
    reason: null,
    approvals: [],
    agentMsgs: 2,
    personMsgs: 1,
    ticks: summary.ticks,
    since: old,
    last: old,
    links: {},
    stageAt: {},
    active: [],
  };
  const events: NostrEvent[] = [
    {
      id: root,
      pubkey: TEST_PUBKEY,
      created_at: old,
      kind: 9,
      tags: [["h", summary.channel]],
      content: `Archived root ${key}`,
      sig: "0".repeat(128),
    },
  ];
  fake.state.tasks.set(`${community}:${root}`, { summary, state, events, archived: true });
}

describe("shared task resolver (<community>:<ref>, 64-hex fast path, archived tasks, wait-live timeout)", () => {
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

  it("parses <community>:<ref> prefix across show, meta, and action commands, overriding -c cleanly", async () => {
    const root1 = "11".repeat(32);

    // Scoped key overrides `-c ops`
    const showScoped = await run(["show", "-c", "ops", "team:TM-1", "--json"], sandbox);
    expect(showScoped.code).toBe(EXIT_OK);
    expect(JSON.parse(showScoped.stdout)).toMatchObject({ task: { key: "TM-1", community: "team" } });

    // Scoped 64-hex root overrides `-c ops` and skips GET /api/tasks list scan completely!
    fake.requests.length = 0;
    const metaScoped = await run(["meta", "-c", "ops", `team:${root1}`, "--json"], sandbox);
    expect(metaScoped.code).toBe(EXIT_OK);
    expect(JSON.parse(metaScoped.stdout)).toMatchObject({ key: "TM-1", root: root1, community: "team" });
    expect(fake.requests.filter((r) => r.path === "/api/tasks")).toHaveLength(0);
    expect(fake.requests.filter((r) => r.path === `/api/tasks/team/${root1}`)).toHaveLength(1);

    // Action command (`reply --dry-run`) also uses fast path with 0 /api/tasks scans
    fake.requests.length = 0;
    const replyFast = await run(["reply", `team:${root1}`, "--text", "Fast path check", "--dry-run", "--json"], sandbox);
    expect(replyFast.code).toBe(EXIT_OK);
    expect(JSON.parse(replyFast.stdout)).toMatchObject({ ok: true, key: "TM-1", community: "team", root: root1 });
    expect(fake.requests.filter((r) => r.path === "/api/tasks")).toHaveLength(0);

    // Invalid scoped refs fail with EXIT_VALIDATION
    expect((await run(["show", "team:"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["show", ":TM-1"], sandbox)).code).toBe(EXIT_VALIDATION);
  });

  it("reaches archived (>30d) tasks directly when community is known and by fallback probing when community is unknown", async () => {
    const archivedRoot = "ab".repeat(32);
    addArchivedTask(fake, "ops", "OPS-99", archivedRoot, "done");

    // 1. Known community via -c + 64-hex root -> 0 list scans, reaches archived task directly
    fake.requests.length = 0;
    const directShow = await run(["show", "-c", "ops", archivedRoot, "--json"], sandbox);
    expect(directShow.code).toBe(EXIT_OK);
    expect(JSON.parse(directShow.stdout)).toMatchObject({ task: { key: "OPS-99", community: "ops", root: archivedRoot } });
    expect(fake.requests.filter((r) => r.path === "/api/tasks")).toHaveLength(0);

    // 2. Unknown community + 64-hex root -> scans /api/tasks, then probes GET /api/tasks/:c/:root allowing 404
    fake.requests.length = 0;
    const probedShow = await run(["show", archivedRoot, "--json"], sandbox);
    expect(probedShow.code).toBe(EXIT_OK);
    expect(JSON.parse(probedShow.stdout)).toMatchObject({ task: { key: "OPS-99", community: "ops", root: archivedRoot } });
    expect(fake.requests.filter((r) => r.path === `/api/tasks/team/${archivedRoot}`)).toHaveLength(1);
    expect(fake.requests.filter((r) => r.path === `/api/tasks/ops/${archivedRoot}`)).toHaveLength(1);

    // 3. Unknown community + archived root present in TWO communities -> EXIT_VALIDATION ambiguous_task_ref
    addArchivedTask(fake, "team", "TM-99", archivedRoot, "canceled");
    const ambig = await run(["show", archivedRoot, "--json"], sandbox);
    expect(ambig.code).toBe(EXIT_VALIDATION);
    expect(JSON.parse(ambig.stdout)).toMatchObject({ ok: false, error: "ambiguous_task_ref" });

    // 4. Scoped ref resolves the ambiguity cleanly
    const scoped = await run(["meta", `team:${archivedRoot}`, "--json"], sandbox);
    expect(scoped.code).toBe(EXIT_OK);
    expect(JSON.parse(scoped.stdout)).toMatchObject({ key: "TM-99", community: "team" });

    // 5. Missing 64-hex root across all communities -> EXIT_RUNTIME not_found
    const missing = await run(["show", "ff".repeat(32), "--json"], sandbox);
    expect(missing.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: "not_found", status: 404 });

    // 6. Direct single-task 404 (scoped 64-hex lookup) also normalizes error to "not_found" preserving status & server_error
    const directMissing = await run(["show", `team:${"ee".repeat(32)}`, "--json"], sandbox);
    expect(directMissing.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(directMissing.stdout)).toMatchObject({
      ok: false,
      error: "not_found",
      status: 404,
      server_error: expect.any(String),
    });
  });

  it("warns on stderr in non-JSON mode when --wait-live times out, stays silent in JSON mode, and forwards AbortSignal", async () => {
    const { resolveTaskTarget } = await import("../src/commands/resolve-task.js");
    const { ApiClient } = await import("../src/client.js");
    const { withOutputSinks } = await import("../src/output.js");
    const { TEST_BEARER_TOKEN } = await import("./helpers/fake-server.js");

    const team = fake.state.communities.find((c) => c.id === "team");
    if (team !== undefined) {
      team.status = "connecting";
    }
    const root1 = "11".repeat(32);

    const abortError = (signal: AbortSignal): Error =>
      signal.reason instanceof Error ? signal.reason : new Error("aborted");

    const makeCtx = (json: boolean) => {
      const client = new ApiClient(fake.url, { mode: "bearer", source: "env", token: TEST_BEARER_TOKEN }, {
        sleepFn: async (ms, signal) => {
          if (signal?.aborted === true) {
            throw abortError(signal);
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(signal !== undefined ? abortError(signal) : new Error("aborted"));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, ms + 5);
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      });
      return {
        global: { server: fake.url, config: undefined, community: "team", json, dryRun: false, waitLive: true },
        values: {},
        positionals: [],
        io: {
          stdin: process.stdin,
          env: {},
          cwd: sandbox.dir,
          platform: process.platform,
          hostname: () => "localhost",
          nodeVersion: process.versions.node,
        },
        configPath: sandbox.configPath,
        config: () => ({}),
        client: () => client,
        community: () => "team",
        flag: () => false,
        opt: () => undefined,
        optList: () => [],
      };
    };

    const textErr: string[] = [];
    const textResolved = await withOutputSinks(
      { stdout: { write: () => true }, stderr: { write: (s) => { textErr.push(s); return true; } } },
      () => resolveTaskTarget(makeCtx(false), root1, { waitLiveTimeoutMs: 150 }),
    );
    expect(textResolved.task.key).toBe("TM-1");
    expect(textErr.join("")).toContain("timed out waiting for communities");
    expect(textErr.join("")).toContain("team=connecting");

    const jsonErr: string[] = [];
    const jsonResolved = await withOutputSinks(
      { stdout: { write: () => true }, stderr: { write: (s) => { jsonErr.push(s); return true; } } },
      () => resolveTaskTarget(makeCtx(true), root1, { waitLiveTimeoutMs: 150 }),
    );
    expect(jsonResolved.task.key).toBe("TM-1");
    expect(jsonErr.join("")).toBe("");

    // Aborted signal cancels resolution immediately
    const aborted = new AbortController();
    aborted.abort(new Error("stop-now"));
    await expect(resolveTaskTarget(makeCtx(false), "TM-1", { signal: aborted.signal, waitLiveTimeoutMs: 5000 })).rejects.toThrow(
      /aborted/i,
    );
  });
});
