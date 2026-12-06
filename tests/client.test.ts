import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient, UNLOCK_HEADER, describeNonJson, parseSetCookie, retryDelayMs } from "../src/client.js";
import type { SessionAuth } from "../src/config.js";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { withOutputSinks } from "../src/output.js";
import type { StreamEvent, TaskListResponse } from "../src/types.js";
import {
  TEST_BEARER_TOKEN,
  TEST_NSEC,
  TEST_NSEC_UNAUTH,
  startFakeServer,
  type FakeServer,
} from "./helpers/fake-server.js";

describe("client pure helpers", () => {
  it("parses Set-Cookie headers including multiple cookies, Expires commas, preferredName, and cleared cookies", () => {
    const headers = new Headers();
    headers.append("set-cookie", "other=1; Path=/");
    headers.append("set-cookie", "task_board_session_3000=sid_abc; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600");
    expect(parseSetCookie(headers)).toEqual({ name: "task_board_session_3000", value: "sid_abc", cleared: false });
    expect(parseSetCookie(headers, "other")).toEqual({ name: "other", value: "1", cleared: false });

    const combined = [
      "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, task_board_session_80=sid_xyz; Path=/",
    ];
    expect(parseSetCookie(combined)).toEqual({ name: "task_board_session_80", value: "sid_xyz", cleared: false });
    expect(parseSetCookie(["task_board_session_80=; Max-Age=0; Path=/"])).toEqual({
      name: "task_board_session_80",
      value: "",
      cleared: true,
    });
    expect(parseSetCookie(["task_board_session_80=old; Max-Age=0"])).toEqual({
      name: "task_board_session_80",
      value: "old",
      cleared: true,
    });
    expect(parseSetCookie([])).toBeNull();
  });

  it("describes non-JSON bodies safely and parses Retry-After delays", () => {
    expect(describeNonJson("<html><head><title>Bad Gateway</title></head></html>", "text/html")).toBe(
      'an HTML page: "Bad Gateway"',
    );
    expect(describeNonJson("   ", "text/plain")).toBe("an empty text/plain body");
    expect(describeNonJson("oops", "application/xml")).toBe('an application/xml body: "oops"');
    expect(describeNonJson("oops", "text/plain")).toBe('a text/plain body: "oops"');
    expect(describeNonJson("oops", "")).toBe('a non-JSON body: "oops"');
    expect(describeNonJson("<html><body><h1>Service Down</h1><script>x()</script></body></html>", "text/html")).toBe(
      'an HTML page: "Service Down"',
    );
    expect(describeNonJson("<html><body><script>bad()</script><p>Plain &amp; &lt;ok&gt;</p></body></html>", "text/html")).toBe(
      'an HTML page: "Plain & <ok>"',
    );

    // Mock Headers without getSetCookie uses fallback get("set-cookie")
    const legacyHeaders = {
      get: (name: string) => (name.toLowerCase() === "set-cookie" ? "task_board_session_80=fallback_sid; Path=/" : null),
    } as unknown as Headers;
    expect(parseSetCookie(legacyHeaders)).toEqual({ name: "task_board_session_80", value: "fallback_sid", cleared: false });

    expect(retryDelayMs("2")).toBe(2000);
    expect(retryDelayMs("5")).toBe(5000);
    expect(retryDelayMs("6")).toBeNull();
    expect(retryDelayMs("not-a-number")).toBeNull();
    expect(retryDelayMs(undefined)).toBeNull();
  });
});

describe("ApiClient against fake server", () => {
  let fake: FakeServer;
  let session: SessionAuth;

  beforeEach(async () => {
    fake = await startFakeServer();
    const anon = new ApiClient(fake.url);
    const { data, cookie } = await anon.signIn(TEST_NSEC);
    expect(cookie).not.toBeNull();
    session = {
      mode: "cookie",
      source: "config",
      cookieName: cookie!.name,
      cookieValue: cookie!.value,
      unlock: data.unlock,
    };
  });

  afterEach(async () => {
    await fake.close();
  });

  it("authenticates with Cookie + X-Task-Board-Key, renews rotated Set-Cookie transparently, and supports Bearer mode", async () => {
    const renewed: Array<{ name: string; value: string }> = [];
    const client = new ApiClient(fake.url, session, {
      onCookieRenewed: (cookie) => renewed.push(cookie),
    });

    const me = await client.me();
    expect(me.profile.name).toBe("Example User");
    const lastMe = fake.lastRequest("GET", "/api/me");
    expect(lastMe?.headers.cookie).toBe(`${session.mode === "cookie" ? `${session.cookieName}=${session.cookieValue}` : ""}`);
    expect(lastMe?.headers[UNLOCK_HEADER.toLowerCase()]).toBe(session.mode === "cookie" ? session.unlock : "");

    // Trigger cookie renewal on the next authenticated call
    fake.state.nextRenewSessionId = "renewed_session_id_42";
    await client.me();
    expect(renewed).toEqual([{ name: fake.cookieName, value: "renewed_session_id_42" }]);
    // Subsequent call automatically uses the renewed cookie value!
    await client.me();
    expect(fake.lastRequest("GET", "/api/me")?.headers.cookie).toBe(`${fake.cookieName}=renewed_session_id_42`);

    // Bearer mode
    const bearerClient = new ApiClient(fake.url, { mode: "bearer", source: "env", token: TEST_BEARER_TOKEN });
    const bearerMe = await bearerClient.me();
    expect(bearerMe.pubkey).toBe(me.pubkey);
    expect(fake.lastRequest("GET", "/api/me")?.headers.authorization).toBe(`Bearer ${TEST_BEARER_TOKEN}`);
  });

  it("handles ETag / 304 Not Modified, base paths, and full fake-server API routes", async () => {
    const client = new ApiClient(fake.url, session);
    const first = await client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: "team" } });
    expect(first.status).toBe(200);
    expect(first.etag).not.toBeNull();
    expect(first.body.tasks.length).toBeGreaterThanOrEqual(2);

    const cached = await client.request<TaskListResponse | undefined>("GET", "/api/tasks", {
      query: { community: "team" },
      etag: first.etag!,
    });
    expect(cached.status).toBe(304);
    expect(cached.body).toBeUndefined();

    // Create task, update meta, post message, approve/reject/resolve/cancel, drafts, agents, people, activity
    const created = await client.request<{ root: string; key: string }>("POST", "/api/tasks", {
      jsonBody: { community: "team", channel: "ch-brainstorm", entry: "brainstorm-lead", title: "New idea", body: "Details" },
    });
    expect(created.status).toBe(201);
    expect(created.body.key).toBe("TM-3");

    const detail = await client.request<{ task: { key: string }; events: unknown[] }>("GET", `/api/tasks/team/${created.body.root}`);
    expect(detail.body.task.key).toBe("TM-3");

    const meta = await client.request<{ priority: string; labels: string[] }>("PUT", `/api/tasks/team/${created.body.root}/meta`, {
      jsonBody: { priority: "high", labels: ["cli"] },
    });
    expect(meta.body).toEqual({ priority: "high", labels: ["cli"] });

    const msg = await client.request<{ id: string }>("POST", `/api/tasks/team/${created.body.root}/messages`, {
      jsonBody: { text: "Looks great" },
    });
    expect(msg.status).toBe(202);

    const resolved = await client.request<{ id: string }>("POST", `/api/tasks/team/${created.body.root}/resolve`, {
      jsonBody: { event: msg.body.id },
    });
    expect(resolved.status).toBe(202);

    // Drafts CRUD
    const draft = await client.request<{ id: string }>("POST", "/api/drafts", {
      jsonBody: { community: "team", body: "Draft title\n\nBody" },
    });
    expect(draft.body.id).toMatch(/^[\w-]{16}$/);
    const putDraft = await client.request("PUT", `/api/drafts/${draft.body.id}`, { jsonBody: { body: "Updated title" } });
    expect(putDraft.status).toBe(204);
    const delDraft = await client.request("DELETE", `/api/drafts/${draft.body.id}`);
    expect(delDraft.status).toBe(204);

    // Agents, people, activity
    const agentsRes = await client.request<{ agents: unknown[] }>("GET", "/api/agents", { query: { community: "team" } });
    expect(agentsRes.body.agents.length).toBeGreaterThan(0);
    const peopleRes = await client.request<{ people: unknown[] }>("GET", "/api/people", { query: { community: "team" } });
    expect(peopleRes.body.people.length).toBeGreaterThan(0);
    const actRes = await client.request<{ items: unknown[] }>("GET", "/api/activity", { query: { community: "team", limit: 10 } });
    expect(actRes.body.items.length).toBeGreaterThan(0);

    // Reverse proxy basePath works identically
    const proxied = await startFakeServer({ basePath: "/board" });
    try {
      const pClient = new ApiClient(proxied.url, { mode: "bearer", source: "env", token: TEST_BEARER_TOKEN });
      const pMe = await pClient.me();
      expect(pMe.profile.name).toBe("Example User");
    } finally {
      await proxied.close();
    }
  });

  it("refuses redirects, forbids browser headers, enforces response caps, and retries short 429s", async () => {
    const client = new ApiClient(fake.url, session, {
      sleepFn: async () => undefined,
      maxResponseBytes: 64,
    });

    // Forbidden browser header
    await expect(client.request("GET", "/api/me", { headers: { Origin: "https://evil.example.com" } })).rejects.toThrow(
      /never sends the Origin header/,
    );

    // Redirect refused with redacted Location (query/userinfo stripped)
    fake.state.scripted.set("GET /api/me", {
      status: 302,
      headers: { location: "https://user:pw@other.example.com/login?token=secret#frag" },
      raw: "",
    });
    try {
      await client.me();
      expect.unreachable("should refuse redirect");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).payload["error"]).toBe("redirect_refused");
      expect((err as CliError).message).not.toContain("secret");
      expect((err as CliError).message).not.toContain("pw");
    }

    // Response exceeding maxResponseBytes is rejected
    fake.state.scripted.set("GET /api/me", { status: 200, body: { padding: "x".repeat(200) } });
    await expect(client.me()).rejects.toThrow(/exceeded 64 bytes/);

    // Short 429 retried cleanly
    fake.state.scripted.set("GET /api/me", [
      { status: 429, headers: { "retry-after": "1" }, body: { error: "rate_limited", message: "Slow down" } },
      { status: 200, body: fake.state.me },
    ]);
    const okClient = new ApiClient(fake.url, session, { sleepFn: async () => undefined });
    expect((await okClient.me()).pubkey).toBe(fake.state.me.pubkey);

    // Long 429 is NOT retried and exposes retryAfter
    fake.state.scripted.set("GET /api/me", {
      status: 429,
      headers: { "retry-after": "60" },
      body: { error: "rate_limited", message: "Wait a minute." },
    });
    try {
      await okClient.me();
      expect.unreachable("should fail 429");
    } catch (err) {
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).retryAfter).toBe(60);
    }

    // 403 / 409 / 422 exit codes
    const anon = new ApiClient(fake.url);
    await expect(anon.signIn(TEST_NSEC_UNAUTH)).rejects.toMatchObject({ exitCode: EXIT_AUTH });
    await expect(anon.signIn("not-an-nsec")).rejects.toMatchObject({ exitCode: EXIT_VALIDATION });
    await expect(
      okClient.request("POST", `/api/tasks/team/${"11".repeat(32)}/approve`, { jsonBody: { card: "wrong" } }),
    ).rejects.toMatchObject({ exitCode: EXIT_CONFLICT });

    // Non-loopback HTTP emits cleartext warning once
    const stderr: string[] = [];
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(fake.state.me), { status: 200, headers: { "content-type": "application/json" } });
    const httpClient = new ApiClient("http://board.example.com", session, { fetchFn: mockFetch });
    await withOutputSinks(
      { stdout: { write: () => undefined }, stderr: { write: (c) => stderr.push(c) } },
      async () => {
        await httpClient.me();
        await httpClient.me();
      },
    );
    expect(stderr.filter((line) => line.includes("unencrypted HTTP"))).toHaveLength(1);
  });

  it("waitUntilLive polls cold communities until live and returns cleanly on degraded or timeout", async () => {
    const sleeps: number[] = [];
    const client = new ApiClient(fake.url, session, {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    fake.state.communityStatusQueue = [
      { team: "connecting", ops: "live" },
      { team: "connecting", ops: "live" },
      { team: "live", ops: "live" },
    ];
    const waited = await client.waitUntilLive(["team"], 5_000);
    expect(waited.allLive).toBe(true);
    expect(waited.timedOut).toBe(false);
    expect(waited.statuses).toEqual({ team: "live" });
    expect(sleeps.length).toBe(2);

    // Degraded returns immediately without failing
    fake.state.communityStatusQueue = [{ team: "degraded", ops: "live" }];
    const degraded = await client.waitUntilLive(["team"], 5_000);
    expect(degraded.allLive).toBe(false);
    expect(degraded.timedOut).toBe(false);
    expect(degraded.statuses).toEqual({ team: "degraded" });

    // Zero timeout on connecting stops right away and reports timedOut
    fake.state.communityStatusQueue = [{ team: "connecting" }];
    const timedOut = await client.waitUntilLive(["team"], 0);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.statuses).toEqual({ team: "connecting" });
  });

  it("streamEvents parses multi-chunk SSE frames, skips keepalives, renews cookies, and exits cleanly on abort or close", async () => {
    const renewed: Array<{ name: string; value: string }> = [];
    const client = new ApiClient(fake.url, session, {
      onCookieRenewed: (cookie) => renewed.push(cookie),
    });
    fake.state.nextRenewSessionId = "sse_renewed_sid";

    const ac = new AbortController();
    const received: StreamEvent[] = [];
    const iter = client.streamEvents({ signal: ac.signal });

    // Read the two opening status events (team, ops)
    const first = await iter.next();
    expect(first.done).toBe(false);
    received.push(first.value as StreamEvent);
    const second = await iter.next();
    expect(second.done).toBe(false);
    received.push(second.value as StreamEvent);
    expect(renewed).toEqual([{ name: fake.cookieName, value: "sse_renewed_sid" }]);

    // Push a keepalive comment + a task event split across multiple chunks + a typing event
    fake.pushRawSse(": keepalive\n\n");
    fake.pushRawSse("event: task\nda");
    fake.pushRawSse('ta: {"community":"team","root":"aaa","version":9}\n\n');
    fake.pushEvent("typing", { community: "team", channel: "ch-brainstorm", root: "aaa", pubkey: "b".repeat(64) });

    const third = await iter.next();
    const fourth = await iter.next();
    received.push(third.value as StreamEvent, fourth.value as StreamEvent);

    expect(received.map((e) => e.event)).toEqual(["status", "status", "task", "typing"]);
    expect(received[2]).toEqual({ event: "task", data: { community: "team", root: "aaa", version: 9 } });

    // Abort cleanly terminates the generator without throwing
    ac.abort();
    const done = await iter.next();
    expect(done.done).toBe(true);

    // Server closing stream cleanly finishes the generator so callers can reconnect
    const iter2 = client.streamEvents();
    await iter2.next();
    await iter2.next();
    fake.closeStreams();
    const ended = await iter2.next();
    expect(ended.done).toBe(true);

    // Unauthenticated SSE throws EXIT_AUTH
    const badClient = new ApiClient(fake.url, { mode: "bearer", source: "env", token: "tok_bad" });
    try {
      for await (const _ev of badClient.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should fail 401");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_AUTH);
    }

    // Redirect on SSE is refused
    fake.state.scripted.set("GET /api/stream", {
      status: 302,
      headers: { location: "https://other.example.com/stream" },
      raw: "",
    });
    try {
      for await (const _ev of client.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should refuse redirect");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
      expect((err as CliError).payload["error"]).toBe("redirect_refused");
    }
  });

  it("handles transport failures, timeouts, invalid payloads, streaming size caps, and malformed SSE frames cleanly", async () => {
    // 1. Streaming chunk cap without content-length
    const bigStreamFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("x".repeat(50)));
            controller.enqueue(new TextEncoder().encode("y".repeat(50)));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const smallCap = new ApiClient("https://board.example.com", session, { maxResponseBytes: 60, fetchFn: bigStreamFetch });
    await expect(smallCap.me()).rejects.toThrow(/exceeded 60 bytes/);

    // 2. Non-JSON, JSON primitive, invalid UTF-8 on 2xx; non-JSON & primitive on 500; IMF-fixdate & body retry_after on 429
    fake.state.scripted.set("GET /api/me", { status: 200, headers: { "content-type": "text/html" }, raw: "<html><title>Login</title></html>" });
    const client = new ApiClient(fake.url, session, { sleepFn: async () => undefined });
    await expect(client.me()).rejects.toThrow(/HTML page: "Login"/);

    fake.state.scripted.set("GET /api/me", { status: 200, headers: { "content-type": "application/json" }, raw: Buffer.from([0xff, 0xfe]) });
    await expect(client.me()).rejects.toThrow(/invalid UTF-8/);

    fake.state.scripted.set("GET /api/me", { status: 500, headers: { "content-type": "text/plain" }, raw: "upstream crash" });
    await expect(client.me()).rejects.toThrow(/HTTP 500.*upstream crash/);

    fake.state.scripted.set("GET /api/me", { status: 500, headers: { "content-type": "application/json" }, raw: "42" });
    await expect(client.me()).rejects.toThrow(/HTTP 500.*42/);

    const futureDate = new Date(Date.now() + 90_000).toUTCString();
    fake.state.scripted.set("GET /api/me", {
      status: 429,
      headers: { "retry-after": futureDate },
      body: { error: "rate_limited", message: "Too fast" },
    });
    await expect(client.me()).rejects.toMatchObject({ retryable: true });

    fake.state.scripted.set("GET /api/me", {
      status: 429,
      body: { error: "rate_limited", message: "Too fast", retry_after: 12 },
    });
    await expect(client.me()).rejects.toMatchObject({ retryAfter: 12 });

    // Non-array from /api/communities
    fake.state.scripted.set("GET /api/communities", { status: 200, body: { wrong: true } });
    await expect(client.communities()).rejects.toThrow(/Expected an array/);
    fake.state.scripted.delete("GET /api/communities");

    // Non-http redirect Location redaction
    fake.state.scripted.set("GET /api/me", { status: 301, headers: { location: "ftp://files.example.com/a" }, raw: "" });
    await expect(client.me()).rejects.toThrow(/ftp:\/\/\.\.\./);

    // 3. Transport errors: Timeout, Abort, TLS (non-retryable), AggregateError (retryable), redirect cause
    const makeErrClient = (errToThrow: unknown): ApiClient =>
      new ApiClient("https://board.example.com", session, {
        fetchFn: async () => {
          throw errToThrow;
        },
      });
    const timeoutErr = new Error("timed out");
    timeoutErr.name = "TimeoutError";
    await expect(makeErrClient(timeoutErr).me()).rejects.toMatchObject({ retryable: true });

    const tlsErr = new TypeError("fetch failed", { cause: Object.assign(new Error("self signed"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }) });
    await expect(makeErrClient(tlsErr).me()).rejects.toMatchObject({ retryable: false });

    const aggErr = new TypeError("fetch failed", {
      cause: new AggregateError([Object.assign(new Error("refused"), { code: "ECONNREFUSED" })], "all failed"),
    });
    await expect(makeErrClient(aggErr).me()).rejects.toMatchObject({ retryable: true });

    const redirCause = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    await expect(makeErrClient(redirCause).me()).rejects.toMatchObject({ payload: { error: "redirect_refused" } });

    const abortCtl = new AbortController();
    abortCtl.abort();
    await expect(makeErrClient(new Error("aborted")).me(abortCtl.signal)).rejects.toThrow(/was aborted/);

    // 4. SSE edge cases: forbidden header, malformed/unknown frames, CRLF + final unterminated frame, null body, stream error
    await expect(async () => {
      for await (const _e of client.streamEvents({ headers: { "Sec-Fetch-Site": "same-origin" } })) {
        // unreachable
      }
    }).rejects.toThrow(/never sends/);

    const sseFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode("event: unknown\r\ndata: {}\r\n\r\n"));
            controller.enqueue(enc.encode("event: task\r\ndata: not-json\r\n\r\n"));
            controller.enqueue(enc.encode('event: task\r\ndata: {"bad":true}\r\n\r\n'));
            controller.enqueue(enc.encode('event: typing\r\ndata: {"bad":true}\r\n\r\n'));
            controller.enqueue(enc.encode('event: status\r\ndata: {"bad":true}\r\n\r\n'));
            // Final frame without trailing blank line still flushes on EOF
            controller.enqueue(enc.encode('event: status\r\ndata: {"community":"team","state":"live","degradedSince":null}'));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const sseClient = new ApiClient("https://board.example.com", session, { fetchFn: sseFetch });
    const frames: StreamEvent[] = [];
    for await (const ev of sseClient.streamEvents()) {
      frames.push(ev);
    }
    expect(frames).toEqual([{ event: "status", data: { community: "team", state: "live", degradedSince: null } }]);

    // waitUntilLive aborted during sleep stops cleanly
    const waitAc = new AbortController();
    fake.state.communityStatusQueue = [{ team: "connecting", ops: "live" }];
    const abortWaitClient = new ApiClient(fake.url, session, {
      sleepFn: async () => {
        waitAc.abort();
        throw new Error("aborted");
      },
    });
    const abortedRes = await abortWaitClient.waitUntilLive(["team"], 5_000, waitAc.signal);
    expect(abortedRes.statuses).toEqual({ team: "connecting" });
  });
});
