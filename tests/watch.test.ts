import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_AUTH, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION, EXIT_WATCH_STOPPED } from "../src/errors.js";
import { TEST_AGENT_LEAD_PUBKEY, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for test condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("watch command (realtime SSE streaming)", () => {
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

  it("exits immediately without opening /api/stream when a target task already matches --until or is canceled", async () => {
    await signIn(fake, sandbox);

    // TM-1 is already col=needs, stage=card, reason=approve, forMe=true
    for (const cond of ["needs", "col:needs", "approve", "reason:approve", "for-me", "stage:card"]) {
      fake.requests.length = 0;
      const res = await run(["watch", "TM-1", "--until", cond, "--json"], sandbox);
      expect(res.code).toBe(EXIT_OK);
      expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(0);
      const lines = parseJsonLines(res.stdout);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ event: "task", key: "TM-1", col: "needs", stage: "card", forMe: true });
    }

    // Text mode immediate match
    fake.requests.length = 0;
    const textMatch = await run(["watch", "TM-1", "--until", "approve"], sandbox);
    expect(textMatch.code).toBe(EXIT_OK);
    expect(textMatch.stdout).toContain("TM-1");
    expect(textMatch.stdout).toContain("[needs/card]");
    expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(0);

    // Already canceled task exits EXIT_WATCH_STOPPED unless --until includes canceled
    const root2 = "33".repeat(32);
    const task2 = fake.state.tasks.get(`team:${root2}`);
    expect(task2).toBeDefined();
    if (task2 !== undefined) {
      task2.summary.col = "canceled";
      task2.state.col = "canceled";
    }

    fake.requests.length = 0;
    const canceledStop = await run(["watch", "TM-2", "--until", "done", "--jsonl"], sandbox);
    expect(canceledStop.code).toBe(EXIT_WATCH_STOPPED);
    expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(0);
    const stopLines = parseJsonLines(canceledStop.stdout);
    expect(stopLines[0]).toMatchObject({ event: "task", key: "TM-2", col: "canceled" });
    expect(stopLines[1]).toMatchObject({
      ok: false,
      event: "stopped",
      error: "task_canceled",
      exit_code: EXIT_WATCH_STOPPED,
      message: expect.stringContaining("canceled"),
    });

    // Explicitly waiting --until canceled succeeds immediately
    const waitCanceled = await run(["watch", "TM-2", "--until", "canceled"], sandbox);
    expect(waitCanceled.code).toBe(EXIT_OK);
    expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(0);
  });

  it("streams task updates for a target task until --until matches, filtering unrelated tasks and skipping typing by default", async () => {
    await signIn(fake, sandbox);
    const root1 = "11".repeat(32);
    const root2 = "33".repeat(32);

    const watchPromise = run(["watch", "TM-2", "--until", "done,approve", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    // Wait until onOpen reconciliation GET completes before mutating task2 for the review event
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= 1);
    const getsBeforeReview = fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length;

    // Unrelated task & typing should be ignored
    fake.pushEvent("task", { community: "team", root: root1, version: 4 });
    fake.pushEvent("typing", { community: "team", channel: "ch-general", root: root2, pubkey: TEST_AGENT_LEAD_PUBKEY });

    // Intermediate update for TM-2
    const task2 = fake.state.tasks.get(`team:${root2}`);
    if (task2 !== undefined) {
      task2.summary.stage = "review";
      task2.summary.stageLabel = "Review";
      task2.summary.version = 5;
      task2.state.stage = "review";
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 5 });

    // Wait briefly so intermediate detail fetch completes before final mutation
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= getsBeforeReview + 1);

    if (task2 !== undefined) {
      task2.summary.col = "done";
      task2.summary.stage = "deployed";
      task2.summary.stageLabel = "Deployed";
      task2.summary.version = 6;
      task2.state.col = "done";
      task2.state.stage = "deployed";
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 6 });

    const res = await watchPromise;
    expect(res.code).toBe(EXIT_OK);

    const events = parseJsonLines(res.stdout);
    // Status only for team (target's community), no typing, no TM-1
    expect(events.some((ev) => ev["event"] === "status" && ev["community"] === "team")).toBe(true);
    expect(events.some((ev) => ev["event"] === "status" && ev["community"] === "ops")).toBe(false);
    expect(events.some((ev) => ev["event"] === "typing")).toBe(false);
    const taskEvents = events.filter((ev) => ev["event"] === "task");
    expect(taskEvents.map((ev) => [ev["key"], ev["col"], ev["stage"]])).toEqual([
      ["TM-2", "working", "review"],
      ["TM-2", "done", "deployed"],
    ]);
  });

  it("exits EXIT_WATCH_STOPPED if a watched target task is canceled during streaming", async () => {
    await signIn(fake, sandbox);
    const root2 = "33".repeat(32);

    const watchPromise = run(["watch", "TM-2", "--until", "done"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= 1);

    const task2 = fake.state.tasks.get(`team:${root2}`);
    if (task2 !== undefined) {
      task2.summary.col = "canceled";
      task2.state.col = "canceled";
      task2.summary.version = 9;
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 9 });

    const res = await watchPromise;
    expect(res.code).toBe(EXIT_WATCH_STOPPED);
    expect(res.stdout).toContain("TM-2");
    expect(res.stderr).toContain("canceled");
  });

  it("supports timed streaming tail (EXIT_OK), timed --until (EXIT_WATCH_STOPPED), --col filtering, and --include-typing", async () => {
    await signIn(fake, sandbox);
    const root1 = "11".repeat(32);
    const root2 = "33".repeat(32);

    // Timed tail without --until exits EXIT_OK, filters --col needs, emits typing with --include-typing
    const tailPromise = run(
      ["watch", "--community", "team", "--col", "needs", "--include-typing", "--timeout", "0.18", "--jsonl"],
      sandbox,
    );
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    fake.pushEvent("typing", { community: "team", channel: "ch-brainstorm", root: root1, pubkey: TEST_AGENT_LEAD_PUBKEY });
    fake.pushEvent("task", { community: "team", root: root2, version: 4 }); // working -> filtered out by --col needs
    fake.pushEvent("task", { community: "team", root: root1, version: 4 }); // needs -> emitted

    const tailRes = await tailPromise;
    expect(tailRes.code).toBe(EXIT_OK);
    const tailEvents = parseJsonLines(tailRes.stdout);
    expect(tailEvents.some((ev) => ev["event"] === "typing")).toBe(true);
    const emittedTasks = tailEvents.filter((ev) => ev["event"] === "task");
    expect(emittedTasks).toHaveLength(1);
    expect(emittedTasks[0]).toMatchObject({ key: "TM-1", col: "needs" });

    // Timed --until exits EXIT_WATCH_STOPPED (JSON + text)
    const timeoutJson = await run(["watch", "TM-2", "--until", "done", "--timeout", "0.06", "--json"], sandbox);
    expect(timeoutJson.code).toBe(EXIT_WATCH_STOPPED);
    const timeoutLines = parseJsonLines(timeoutJson.stdout);
    expect(timeoutLines.at(-1)).toMatchObject({
      ok: false,
      event: "timeout",
      error: "watch_timeout",
      exit_code: EXIT_WATCH_STOPPED,
      message: expect.stringContaining("timed out"),
    });

    const timeoutText = await run(["watch", "TM-2", "--until", "done", "--timeout", "0.06"], sandbox);
    expect(timeoutText.code).toBe(EXIT_WATCH_STOPPED);
    expect(timeoutText.stderr).toContain("timed out");
  });

  it("reconnects cleanly after stream close or retryable 503, and rethrows non-retryable 401 or redirect immediately", async () => {
    await signIn(fake, sandbox);
    const root2 = "33".repeat(32);

    // 1. Reconnect after server closes stream
    const sleeps: number[] = [];
    const reconnectPromise = run(["watch", "TM-2", "--until", "done", "--jsonl"], sandbox, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    await waitFor(() => fake.requests.filter((r) => r.path === "/api/stream").length === 1);
    fake.closeStreams();

    await waitFor(() => fake.requests.filter((r) => r.path === "/api/stream").length === 2);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);

    const task2 = fake.state.tasks.get(`team:${root2}`);
    if (task2 !== undefined) {
      task2.summary.col = "done";
      task2.state.col = "done";
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 10 });
    const reconnected = await reconnectPromise;
    expect(reconnected.code).toBe(EXIT_OK);

    // Reset task2 back to working and test retryable 503 then recovery
    if (task2 !== undefined) {
      task2.summary.col = "working";
      task2.state.col = "working";
    }
    fake.requests.length = 0;
    fake.state.scripted.set("GET /api/stream", [{ status: 503, body: { error: "temporarily_unavailable" } }]);
    const retryPromise = run(["watch", "TM-2", "--until", "done", "--jsonl"], sandbox, {
      sleepFn: async () => undefined,
    });
    await waitFor(() => fake.requests.filter((r) => r.path === "/api/stream").length === 2);
    if (task2 !== undefined) {
      task2.summary.col = "done";
      task2.state.col = "done";
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 11 });
    expect((await retryPromise).code).toBe(EXIT_OK);

    // Non-retryable 401 -> exits EXIT_AUTH immediately without reconnecting
    if (task2 !== undefined) {
      task2.summary.col = "working";
      task2.state.col = "working";
    }
    fake.requests.length = 0;
    fake.state.scripted.set("GET /api/stream", { status: 401, body: { error: "Sign in again." } });
    const authFail = await run(["watch", "TM-2", "--until", "done"], sandbox, { sleepFn: async () => undefined });
    expect(authFail.code).toBe(EXIT_AUTH);
    expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(1);

    // Non-retryable redirect -> exits EXIT_RUNTIME immediately without reconnecting
    fake.requests.length = 0;
    fake.state.scripted.set("GET /api/stream", { status: 302, headers: { location: "https://other.example.com/login" } });
    const redirectFail = await run(["watch", "TM-2", "--until", "done"], sandbox, { sleepFn: async () => undefined });
    expect(redirectFail.code).toBe(EXIT_RUNTIME);
    expect(redirectFail.stderr).toContain("redirect");
    expect(fake.requests.filter((r) => r.path === "/api/stream")).toHaveLength(1);
  });

  it("handles SIGINT and SIGTERM cleanly with EXIT_WATCH_STOPPED and removes process listeners", async () => {
    await signIn(fake, sandbox);

    const sigintBefore = process.listeners("SIGINT");
    const sigtermBefore = process.listeners("SIGTERM");

    const watchText = run(["watch", "--timeout", "5"], sandbox);
    await waitFor(() => process.listeners("SIGINT").length > sigintBefore.length);
    const addedSigint = process.listeners("SIGINT").find((fn) => !sigintBefore.includes(fn));
    expect(addedSigint).toBeDefined();
    addedSigint?.("SIGINT");

    const textRes = await watchText;
    expect(textRes.code).toBe(EXIT_WATCH_STOPPED);
    expect(textRes.stderr).toContain("SIGINT");
    expect(process.listeners("SIGINT")).toEqual(sigintBefore);
    expect(process.listeners("SIGTERM")).toEqual(sigtermBefore);

    // SIGTERM in JSONL mode
    const watchJson = run(["watch", "--jsonl", "--timeout", "5"], sandbox);
    await waitFor(() => process.listeners("SIGTERM").length > sigtermBefore.length);
    const addedSigterm = process.listeners("SIGTERM").find((fn) => !sigtermBefore.includes(fn));
    expect(addedSigterm).toBeDefined();
    addedSigterm?.("SIGTERM");

    const jsonRes = await watchJson;
    expect(jsonRes.code).toBe(EXIT_WATCH_STOPPED);
    expect(parseJsonLines(jsonRes.stdout).at(-1)).toMatchObject({
      ok: false,
      event: "stopped",
      error: "interrupted",
      exit_code: EXIT_WATCH_STOPPED,
      message: expect.stringContaining("SIGTERM"),
      signal: "SIGTERM",
    });
    expect(process.listeners("SIGINT")).toEqual(sigintBefore);
    expect(process.listeners("SIGTERM")).toEqual(sigtermBefore);
  });

  it("validates --until, --col, --timeout and supports --wait-live before streaming", async () => {
    await signIn(fake, sandbox);

    expect((await run(["watch", "--until", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--col", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--until", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--until", "col:bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--until", "reason:bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--until", "stage:"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--until", "unknown:foo"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--col", "bogus"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--timeout", "0"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--timeout", "-2"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--timeout", "abc"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["watch", "--timeout", "2147484"], sandbox)).code).toBe(EXIT_VALIDATION);

    fake.state.communityStatusQueue = [
      { team: "connecting", ops: "live" },
      { team: "live", ops: "live" },
    ];
    const waited = await run(["watch", "--wait-live", "--timeout", "0.05", "--jsonl"], sandbox, {
      sleepFn: async () => undefined,
    });
    expect(waited.code).toBe(EXIT_OK);
    expect(fake.requests.filter((r) => r.path === "/api/communities").length).toBeGreaterThanOrEqual(2);
  });

  it("handles text typing events, Retry-After backoff, default sleep cancellation, and --col hidden match emission", async () => {
    await signIn(fake, sandbox);
    const root2 = "33".repeat(32);

    // Text mode typing + --col filtering where final --until match is still emitted
    const textWatch = run(["watch", "TM-2", "--include-typing", "--col", "needs", "--until", "col:canceled"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= 1);

    // Typing for wrong root is ignored; typing for target root is printed in text mode
    fake.pushEvent("typing", { community: "team", channel: "ch-general", root: "11".repeat(32), pubkey: TEST_AGENT_LEAD_PUBKEY });
    fake.pushEvent("typing", { community: "team", channel: "ch-general", root: root2, pubkey: TEST_AGENT_LEAD_PUBKEY });
    const task2 = fake.state.tasks.get(`team:${root2}`);
    if (task2 !== undefined) {
      task2.summary.col = "canceled";
      task2.state.col = "canceled";
    }
    fake.pushEvent("task", { community: "team", root: root2, version: 12 });

    const textRes = await textWatch;
    expect(textRes.code).toBe(EXIT_OK);
    expect(textRes.stdout).toContain("typing team");
    expect(textRes.stdout).toContain("TM-2");
    expect(textRes.stdout).toContain("[canceled/");

    // Retry-After header respected on 429 and default timers/promises sleep aborts cleanly on timeout
    fake.requests.length = 0;
    const delays: number[] = [];
    fake.state.scripted.set("GET /api/stream", [
      { status: 429, headers: { "retry-after": "1" }, body: { error: "slow_down" } },
    ]);
    const retryAfterPromise = run(["watch", "--timeout", "0.08", "--jsonl"], sandbox, {
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });
    expect((await retryAfterPromise).code).toBe(EXIT_OK);
    expect(delays).toContain(1000);

    // Default sleep (no sleepFn override) aborts cleanly when timeout fires during backoff after stream close
    fake.requests.length = 0;
    const defaultSleepPromise = run(["watch", "--timeout", "0.08"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    fake.closeStreams();
    expect((await defaultSleepPromise).code).toBe(EXIT_OK);
  });

  it("eliminates TOCTOU connect/reconnect races via onOpen, checks community-wide --until on connect, skips 404 events, respects Retry-After up to 60s, bounds startup with --timeout, and sanitizes text output", async () => {
    await signIn(fake, sandbox);
    const root2 = "33".repeat(32);
    const task2 = fake.state.tasks.get(`team:${root2}`)!;

    // 1. TOCTOU initial connect race: task transitions to done right as /api/stream connects (no SSE task event sent!)
    fake.state.onStreamConnect = () => {
      task2.summary.col = "done";
      task2.state.col = "done";
      task2.summary.version = 20;
    };
    const connectRace = await run(["watch", "TM-2", "--until", "done", "--timeout", "1", "--jsonl"], sandbox);
    expect(connectRace.code).toBe(EXIT_OK);
    const raceFrames = parseJsonLines(connectRace.stdout);
    expect(raceFrames.some((f) => f["event"] === "task" && f["key"] === "TM-2" && f["col"] === "done")).toBe(true);
    fake.state.onStreamConnect = null;

    // 2. Reconnect race: stream drops, task transitions while disconnected, reconnect onOpen reconciles and exits 0 without new SSE frame!
    task2.summary.col = "working";
    task2.state.col = "working";
    task2.summary.version = 21;
    fake.requests.length = 0;
    const reconnectRacePromise = run(["watch", "TM-2", "--until", "done", "--timeout", "2", "--jsonl"], sandbox, {
      sleepFn: async () => undefined,
    });
    await waitFor(() => fake.requests.filter((r) => r.path === "/api/stream").length === 1);
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= 1);
    // Drop stream, mutate while disconnected (NO pushEvent!)
    task2.summary.col = "done";
    task2.state.col = "done";
    task2.summary.version = 22;
    fake.closeStreams();
    const reconnectRaceRes = await reconnectRacePromise;
    expect(reconnectRaceRes.code).toBe(EXIT_OK);
    expect(parseJsonLines(reconnectRaceRes.stdout).some((f) => f["event"] === "task" && f["col"] === "done")).toBe(true);

    // 3. Community-wide --until (target === null): TM-1 is already col=needs -> onOpen scan exits 0 immediately without any SSE frame!
    const commUntil = await run(["watch", "-c", "team", "--until", "needs", "--timeout", "1", "--jsonl"], sandbox);
    expect(commUntil.code).toBe(EXIT_OK);
    expect(parseJsonLines(commUntil.stdout).some((f) => f["event"] === "task" && f["key"] === "TM-1")).toBe(true);

    // 4. Community-wide watch skips 404 task events cleanly instead of crashing
    fake.requests.length = 0;
    const skip404Promise = run(["watch", "-c", "team", "--timeout", "0.18", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    fake.pushEvent("task", { community: "team", root: "ff".repeat(32), version: 99 }); // 404 -> skipped
    fake.pushEvent("task", { community: "team", root: "11".repeat(32), version: 5 }); // valid -> emitted
    const skip404Res = await skip404Promise;
    expect(skip404Res.code).toBe(EXIT_OK);
    expect(parseJsonLines(skip404Res.stdout).some((f) => f["event"] === "task" && f["key"] === "TM-1")).toBe(true);

    // 5. Retry-After > 2s (e.g. 15s) respected up to 60,000 ms (not capped at 2,000 ms!)
    fake.requests.length = 0;
    const retryAfterDelays: number[] = [];
    fake.state.scripted.set("GET /api/stream", [
      { status: 429, headers: { "retry-after": "15" }, body: { error: "slow_down" } },
      { status: 429, headers: { "retry-after": "120" }, body: { error: "slow_down" } },
    ]);
    const bigRetryPromise = run(["watch", "--timeout", "0.15", "--jsonl"], sandbox, {
      sleepFn: async (ms) => {
        retryAfterDelays.push(ms);
      },
    });
    expect((await bigRetryPromise).code).toBe(EXIT_OK);
    expect(retryAfterDelays).toContain(15_000);
    expect(retryAfterDelays).toContain(60_000);

    // 6. --timeout bounds startup (--wait-live stuck connecting exits cleanly at timeout!)
    const team = fake.state.communities.find((c) => c.id === "team")!;
    team.status = "connecting";
    const startupTimeout = await run(["watch", "-c", "team", "--wait-live", "--until", "done", "--timeout", "0.05", "--jsonl"], sandbox, {
      sleepFn: async (ms, sig) =>
        new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          sig?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(sig.reason ?? new Error("aborted"));
          });
        }),
    });
    expect(startupTimeout.code).toBe(EXIT_WATCH_STOPPED);
    expect(parseJsonLines(startupTimeout.stdout).at(-1)).toMatchObject({
      ok: false,
      event: "timeout",
      error: "watch_timeout",
      exit_code: EXIT_WATCH_STOPPED,
    });
    team.status = "live";

    // 7. Sanitizes task.col and task.reason.type in text output + warns on --col backlog
    const tm1 = fake.state.tasks.get(`team:${"11".repeat(32)}`)!;
    (tm1.summary as { col: string }).col = "needs\x1b[31m";
    (tm1.summary.reason as { type: string }).type = "approve\x1b[31m";
    const dirtyWatch = await run(["watch", "TM-1", "--col", "backlog", "--until", "for-me"], sandbox);
    expect(dirtyWatch.code).toBe(EXIT_OK);
    expect(dirtyWatch.stdout).not.toContain("\x1b");
    expect(dirtyWatch.stderr).toContain("draft list");
  });

  it("grows backoff on fast-closing streams even after status frames, detects version resets, deduplicates burst GETs, passes etag on board reconnects, and rethrows sleepFn bugs", async () => {
    await signIn(fake, sandbox);
    const root1 = "11".repeat(32);
    const root2 = "33".repeat(32);
    const task2 = fake.state.tasks.get(`team:${root2}`)!;

    // 1. Fast-closing stream that sends opening status frame MUST NOT reset backoffMs (200 -> 400 -> 800)
    const fastDelays: number[] = [];
    let connectAttempts = 0;
    const fastCloseFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/stream")) {
        connectAttempts += 1;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('event: status\ndata: {"community":"team","state":"live","degradedSince":null}\n\n'),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return fetch(input, init);
    };
    const fastClose = await run(["watch", "-c", "team", "--jsonl"], sandbox, {
      clientOptions: { fetchFn: fastCloseFetch },
      sleepFn: async (ms) => {
        fastDelays.push(ms);
        if (fastDelays.length >= 3) {
          throw new Error("stop_after_three");
        }
      },
    });
    // Non-abort sleepFn exception is rethrown cleanly (not silently swallowed!)
    expect(fastClose.code).toBe(EXIT_RUNTIME);
    expect(connectAttempts).toBe(3);
    expect(fastDelays).toEqual([200, 400, 800]);

    // 2. Targeted watch: server restart resetting version (10 -> 1) still emits state change, and duplicate version skips detail GET
    task2.summary.col = "working";
    task2.summary.stage = "impl";
    task2.summary.version = 10;
    task2.state.col = "working";
    task2.state.stage = "impl";
    fake.requests.length = 0;
    const resetWatch = run(["watch", "TM-2", "--until", "done", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= 1);
    const detailCountBeforeDup = fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length;

    // Duplicate version 10 event MUST NOT trigger a redundant detail GET
    fake.pushEvent("task", { community: "team", root: root2, version: 10 });
    await new Promise((r) => setTimeout(r, 40));
    expect(fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length).toBe(detailCountBeforeDup);

    // Server restart drops version 10 -> 1 with real state transition (stage -> review), then version 2 -> done
    task2.summary.stage = "review";
    task2.summary.version = 1;
    task2.state.stage = "review";
    fake.pushEvent("task", { community: "team", root: root2, version: 1 });
    await waitFor(() => fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`).length >= detailCountBeforeDup + 1);

    task2.summary.col = "done";
    task2.summary.stage = "deployed";
    task2.summary.version = 2;
    task2.state.col = "done";
    task2.state.stage = "deployed";
    fake.pushEvent("task", { community: "team", root: root2, version: 2 });

    const resetRes = await resetWatch;
    expect(resetRes.code).toBe(EXIT_OK);
    const resetTasks = parseJsonLines(resetRes.stdout).filter((ev) => ev["event"] === "task");
    expect(resetTasks.map((ev) => [ev["version"], ev["stage"], ev["col"]])).toEqual([
      [1, "review", "working"],
      [2, "deployed", "done"],
    ]);

    // 3. Board-wide watch deduplicates repeated (community, root, version) bursts AND skips duplicate detail GETs
    fake.requests.length = 0;
    const dedupPromise = run(["watch", "-c", "team", "--timeout", "0.18", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    fake.pushEvent("task", { community: "team", root: root1, version: 42 });
    fake.pushEvent("task", { community: "team", root: root1, version: 42 });
    fake.pushEvent("task", { community: "team", root: root1, version: 42 });
    const dedupRes = await dedupPromise;
    expect(dedupRes.code).toBe(EXIT_OK);
    expect(fake.requests.filter((r) => r.path === `/api/tasks/team/${root1}`)).toHaveLength(1);

    // 4. Board-wide --until reconnect passes If-None-Match (etag) on subsequent onOpen checks
    task2.summary.col = "working";
    task2.state.col = "working";
    const tm1 = fake.state.tasks.get(`team:${root1}`)!;
    const prevTm1Col = tm1.summary.col;
    tm1.summary.col = "working";
    tm1.state.col = "working";
    fake.requests.length = 0;
    const etagWatch = run(["watch", "-c", "team", "--until", "done", "--timeout", "1", "--jsonl"], sandbox, {
      sleepFn: async () => undefined,
    });
    await waitFor(() => fake.requests.filter((r) => r.path === "/api/tasks").length >= 1);
    fake.closeStreams();
    await waitFor(() => fake.requests.filter((r) => r.path === "/api/tasks").length >= 2);
    const secondTasksReq = fake.requests.filter((r) => r.path === "/api/tasks")[1];
    expect(secondTasksReq?.headers["if-none-match"]).toBeDefined();
    task2.summary.col = "done";
    task2.state.col = "done";
    task2.summary.version = 30;
    fake.pushEvent("task", { community: "team", root: root2, version: 30 });
    expect((await etagWatch).code).toBe(EXIT_OK);
    tm1.summary.col = prevTm1Col;
    tm1.state.col = prevTm1Col;

    // 5. 64-hex direct ref skips redundant initial onOpen detail GET (1 detail GET total on startup)
    task2.summary.col = "working";
    task2.state.col = "working";
    task2.summary.version = 31;
    fake.requests.length = 0;
    const hexWatch = run(["watch", `team:${root2}`, "--until", "done", "--timeout", "0.12", "--jsonl"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    const hexRes = await hexWatch;
    expect(hexRes.code).toBe(EXIT_WATCH_STOPPED);
    expect(fake.requests.filter((r) => r.path === `/api/tasks/team/${root2}`)).toHaveLength(1);

    // 6. SOLTASK_SSE_IDLE_MS env var triggers reconnect and onOpen reconciliation on silent stream
    fake.requests.length = 0;
    let idleAttempt = 0;
    const silentOnceFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/stream")) {
        idleAttempt += 1;
        if (idleAttempt === 1) {
          return new Response(
            new ReadableStream({
              start() {
                // Silent socket hang; task completes AFTER initial onOpen while stream is silent
                setTimeout(() => {
                  task2.summary.col = "done";
                  task2.state.col = "done";
                  task2.summary.version = 32;
                }, 25);
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
      }
      return fetch(input, init);
    };
    const idleReconnect = await run(["watch", "TM-2", "--until", "done", "--timeout", "2", "--jsonl"], sandbox, {
      env: { SOLTASK_SSE_IDLE_MS: "50" },
      clientOptions: { fetchFn: silentOnceFetch },
      sleepFn: async () => undefined,
    });
    expect(idleReconnect.code).toBe(EXIT_OK);
    expect(idleAttempt).toBe(2);

    // 7. watch --help documents [--include-typing]; --include-typing resolves agent & channel names lazily; multi-community task lines include community
    const watchHelp = await run(["watch", "--help"], sandbox);
    expect(watchHelp.code).toBe(EXIT_OK);
    expect(watchHelp.stdout).toContain("[--include-typing]");

    fake.requests.length = 0;
    const multiTextPromise = run(["watch", "--include-typing", "--timeout", "0.22"], sandbox);
    await waitFor(() => fake.requests.some((r) => r.path === "/api/stream"));
    // No agents/people fetched before a typing event arrives
    expect(fake.requests.some((r) => r.path === "/api/agents")).toBe(false);
    fake.pushEvent("typing", { community: "team", channel: "ch-general", root: root2, pubkey: TEST_AGENT_LEAD_PUBKEY });
    fake.pushEvent("task", { community: "team", root: root1, version: 55 });
    const multiTextRes = await multiTextPromise;
    expect(multiTextRes.code).toBe(EXIT_OK);
    expect(multiTextRes.stdout).toContain("Agent Lead");
    expect(multiTextRes.stdout).toContain("#general");
    expect(multiTextRes.stdout).toContain("team:TM-1");
  });
});
