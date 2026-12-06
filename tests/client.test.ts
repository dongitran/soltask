import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient,
  MAX_SSE_EVENT_BYTES,
  MAX_SSE_LINE_BYTES,
  UNLOCK_HEADER,
  describeNonJson,
  parseSetCookie,
  retryDelayMs,
} from "../src/client.js";
import type { SessionAuth } from "../src/config.js";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_RUNTIME, EXIT_VALIDATION, errorToJson } from "../src/errors.js";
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

    // Legacy single-string get("set-cookie") fallback splits comma-joined headers without breaking Expires dates or `expires=` in cookie values
    const legacyCombined = {
      get: (name: string) =>
        name.toLowerCase() === "set-cookie"
          ? "a=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/, task_board_session_80=sid_xyz; Path=/"
          : null,
    } as unknown as Headers;
    expect(parseSetCookie(legacyCombined)).toEqual({ name: "task_board_session_80", value: "sid_xyz", cleared: false });

    const legacyValueWithExpires = {
      get: (name: string) =>
        name.toLowerCase() === "set-cookie"
          ? "foo=myexpires=1, task_board_session_80=real_tok; Path=/"
          : null,
    } as unknown as Headers;
    expect(parseSetCookie(legacyValueWithExpires)).toEqual({
      name: "task_board_session_80",
      value: "real_tok",
      cleared: false,
    });

    // Individual headers from getSetCookie() or string[] are NEVER re-split (a comma in value is rejected by RFC 6265 instead of silently truncated)
    const commaHeaders = new Headers();
    commaHeaders.append("set-cookie", "task_board_session_80=part1,foo=part2; Path=/");
    expect(parseSetCookie(commaHeaders)).toBeNull();
    expect(parseSetCookie(["task_board_session_80=part1,foo=part2; Path=/"])).toBeNull();

    // Max-Age <= 0 (0, 00, -1) and past Expires (compared against response Date or referenceNowMs) mark cleared: true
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
    expect(parseSetCookie(["task_board_session_80=deleted; Max-Age=-1; Path=/"])).toEqual({
      name: "task_board_session_80",
      value: "deleted",
      cleared: true,
    });
    expect(parseSetCookie(["task_board_session_80=deleted; Max-Age=00; Path=/"])).toEqual({
      name: "task_board_session_80",
      value: "deleted",
      cleared: true,
    });
    expect(parseSetCookie(["task_board_session_80=expired; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/"])).toEqual({
      name: "task_board_session_80",
      value: "expired",
      cleared: true,
    });
    // Uses response Date header as reference clock for Expires= so client clock skew does not falsely expire short-lived cookies
    const skewedHeaders = new Headers();
    skewedHeaders.set("date", "Wed, 01 Jan 2020 00:00:00 GMT");
    skewedHeaders.append("set-cookie", "task_board_session_80=valid_at_server; Expires=Wed, 01 Jan 2020 01:00:00 GMT; Path=/");
    expect(parseSetCookie(skewedHeaders)).toEqual({
      name: "task_board_session_80",
      value: "valid_at_server",
      cleared: false,
    });
    const expiredAtServer = new Headers();
    expiredAtServer.set("date", "Wed, 01 Jan 2020 02:00:00 GMT");
    expiredAtServer.append("set-cookie", "task_board_session_80=old_at_server; Expires=Wed, 01 Jan 2020 01:00:00 GMT; Path=/");
    expect(parseSetCookie(expiredAtServer)).toEqual({
      name: "task_board_session_80",
      value: "old_at_server",
      cleared: true,
    });

    // Duplicate Set-Cookie headers follow RFC 6265 last-wins semantics
    expect(
      parseSetCookie([
        "task_board_session_80=; Max-Age=0; Path=/",
        "task_board_session_80=fresh_tok; Path=/",
      ]),
    ).toEqual({ name: "task_board_session_80", value: "fresh_tok", cleared: false });
    expect(
      parseSetCookie([
        "task_board_session_80=stale_tok; Path=/",
        "task_board_session_80=deleted; Max-Age=-1; Path=/",
      ]),
    ).toEqual({ name: "task_board_session_80", value: "deleted", cleared: true });

    // Rejects invalid RFC 9110 cookie names or disallowed RFC 6265 cookie-value characters in Set-Cookie
    expect(parseSetCookie(["bad(name)=val; Path=/"])).toBeNull();
    expect(parseSetCookie(["task_board_session_80=val\r\nInjected: 1; Path=/"])).toBeNull();
    expect(parseSetCookie(["task_board_session_80=val\u00e9; Path=/"])).toBeNull();
    expect(parseSetCookie(["task_board_session_80=val with space; Path=/"])).toBeNull();
    expect(parseSetCookie(['task_board_session_80="quoted_ok"; Path=/'])).toEqual({
      name: "task_board_session_80",
      value: '"quoted_ok"',
      cleared: false,
    });
    // Proxy-safe mid-session renewal: when preferredName is provided, never fall back to unrelated proxy cookies
    expect(parseSetCookie(["__cf_bm=proxy_tok; Path=/", "AWSALB=lb_tok; Path=/"], "task_board_session_3000")).toBeNull();
    expect(
      parseSetCookie(
        ["__cf_bm=proxy_tok; Path=/", "task_board_session_4000=rotated; Path=/"],
        "custom_session",
      ),
    ).toEqual({ name: "task_board_session_4000", value: "rotated", cleared: false });
    // Initial login (preferredName omitted) still falls back to parsed[0]
    expect(parseSetCookie(["custom_session=init_val; Path=/"])).toEqual({
      name: "custom_session",
      value: "init_val",
      cleared: false,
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
    expect(describeNonJson("<html><body><style>body{color:red}</style><p>Styled</p></body></html>", "text/html")).toBe(
      'an HTML page: "Styled"',
    );
    expect(describeNonJson("<html><body><titlebar>Not title</titlebar><p>Body</p></body></html>", "text/html")).toBe(
      'an HTML page: "Not title Body"',
    );
    // Bounded 8192-char linear scan: hostile backtracking HTML cannot hang and tags past 8192 are ignored
    const hostileStart = performance.now();
    expect(describeNonJson(`${"<title>".repeat(50_000)}`, "text/html")).toContain("an HTML page");
    expect(describeNonJson(`${"<title>".repeat(1000)}`, "text/html")).toBe("an HTML page");
    expect(describeNonJson(`${"<script>".repeat(50_000)}`, "text/html")).toBe("an HTML page");
    expect(describeNonJson(`${"<".repeat(200_000)}`, "text/html")).toContain("an HTML page");
    expect(describeNonJson(`${" ".repeat(9000)}<title>Past Limit</title>`, "text/html")).toBe("an HTML page");
    expect(performance.now() - hostileStart).toBeLessThan(200);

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
    const bearerRenewed: Array<{ name: string; value: string }> = [];
    const bearerClient = new ApiClient(
      fake.url,
      { mode: "bearer", source: "env", token: TEST_BEARER_TOKEN },
      { onCookieRenewed: (cookie) => bearerRenewed.push(cookie) },
    );
    fake.state.scripted.set("GET /api/me", {
      status: 200,
      headers: { "set-cookie": `${fake.cookieName}=should_not_renew; Path=/` },
      body: fake.state.me,
    });
    const bearerMe = await bearerClient.me();
    expect(bearerMe.pubkey).toBe(me.pubkey);
    expect(fake.lastRequest("GET", "/api/me")?.headers.authorization).toBe(`Bearer ${TEST_BEARER_TOKEN}`);
    expect(bearerRenewed).toEqual([]);

    // Non-2xx responses (401/500/304) and non-2xx SSE responses must never renew cookies
    renewed.length = 0;
    const prevCookie = client.session?.mode === "cookie" ? client.session.cookieValue : "";
    fake.state.scripted.set("GET /api/me", {
      status: 500,
      headers: { "set-cookie": `${fake.cookieName}=bad_500_sid; Path=/` },
      body: { error: "boom" },
    });
    await expect(client.me()).rejects.toThrow(CliError);
    expect(renewed).toEqual([]);
    expect(client.session?.mode === "cookie" ? client.session.cookieValue : "").toBe(prevCookie);

    fake.state.scripted.set("GET /api/stream", {
      status: 500,
      headers: { "set-cookie": `${fake.cookieName}=bad_sse_500; Path=/` },
      body: { error: "sse_boom" },
    });
    await expect(async () => {
      for await (const _ev of client.streamEvents()) {
        // unreachable
      }
    }).rejects.toThrow(CliError);
    expect(renewed).toEqual([]);
    expect(client.session?.mode === "cookie" ? client.session.cookieValue : "").toBe(prevCookie);

    // Proxy cookies during mid-session 200 must never overwrite session cookie
    fake.state.scripted.set("GET /api/me", {
      status: 200,
      headers: { "set-cookie": "__cf_bm=cf_proxy_cookie; Path=/" },
      body: fake.state.me,
    });
    await client.me();
    expect(renewed).toEqual([]);
    expect(client.session?.mode === "cookie" ? client.session.cookieValue : "").toBe(prevCookie);

    // Cleared cookie (Max-Age=-1) during 200 must never overwrite the live session cookie with "deleted"
    fake.state.scripted.set("GET /api/me", {
      status: 200,
      headers: { "set-cookie": `${fake.cookieName}=deleted; Max-Age=-1; Path=/` },
      body: fake.state.me,
    });
    await client.me();
    expect(renewed).toEqual([]);
    expect(client.session?.mode === "cookie" ? client.session.cookieValue : "").toBe(prevCookie);
  });

  it("handles ETag / 304 Not Modified, base paths, and full fake-server API routes", async () => {
    const client = new ApiClient(fake.url, session);
    const first = await client.request<TaskListResponse>("GET", "/api/tasks", { query: { community: "team" } });
    expect(first.status).toBe(200);
    expect(Object.getPrototypeOf(first.headers)).toBeNull();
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
    const putDraft = await client.request("PUT", `/api/drafts/${draft.body.id}`, {
      jsonBody: { body: "Updated title" },
      allowEmpty: true,
    });
    expect(putDraft.status).toBe(204);
    const delDraft = await client.request("DELETE", `/api/drafts/${draft.body.id}`, { allowEmpty: true });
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
    expect(Object.getPrototypeOf(waited.statuses)).toBeNull();
    expect(sleeps.length).toBe(2);

    // Vacuous truth guard: empty list or missing requested community is NOT allLive
    fake.state.scripted.set("GET /api/communities", { status: 200, body: [] });
    const emptyWait = await client.waitUntilLive(undefined, 0);
    expect(emptyWait.allLive).toBe(false);
    fake.state.scripted.delete("GET /api/communities");

    fake.state.communityStatusQueue = [{ team: "live", ops: "live" }];
    const partialWait = await client.waitUntilLive(["team", "missing"], 0);
    expect(partialWait.allLive).toBe(false);

    // Non-finite timeoutMs falls back to DEFAULT_WAIT_LIVE_TIMEOUT_MS instead of NaN
    fake.state.communityStatusQueue = [
      { team: "connecting", ops: "live" },
      { team: "live", ops: "live" },
    ];
    const nanTimeout = await client.waitUntilLive(["team"], Number.NaN);
    expect(nanTimeout.allLive).toBe(true);
    expect(nanTimeout.timedOut).toBe(false);

    // Poll request itself is bounded by remaining deadline so a stalled poll doesn't overshoot timeoutMs
    let pollCalls = 0;
    const slowPollClient = new ApiClient(fake.url, session, {
      sleepFn: async () => undefined,
      fetchFn: async (_input, init) => {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(JSON.stringify([{ id: "team", relay: "wss://example.com", status: "connecting", lagSeconds: 0, channels: [] }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
        });
      },
    });
    const slowStart = performance.now();
    const slowRes = await slowPollClient.waitUntilLive(["team"], 45);
    expect(performance.now() - slowStart).toBeLessThan(400);
    expect(slowRes.timedOut).toBe(true);
    expect(slowRes.allLive).toBe(false);

    // Sub-millisecond timer skew: poll.budget aborting before performance.now() reaches deadline still reports timedOut=true
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const earlyBudgetAc = new AbortController();
    let skewCalls = 0;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (skewCalls === 1 && ms <= 5_000) {
        return earlyBudgetAc.signal;
      }
      return originalTimeout(ms);
    });
    try {
      const skewClient = new ApiClient(fake.url, session, {
        timeoutMs: 30_000,
        sleepFn: async () => undefined,
        fetchFn: async (_input, init) => {
          skewCalls += 1;
          if (skewCalls === 1) {
            return new Response(
              JSON.stringify([{ id: "team", relay: "wss://example.com", status: "connecting", lagSeconds: 0, channels: [] }]),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
            queueMicrotask(() => earlyBudgetAc.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
          });
        },
      });
      const skewRes = await skewClient.waitUntilLive(["team"], 5_000);
      expect(skewRes.timedOut).toBe(true);
      expect(skewRes.allLive).toBe(false);
      expect(skewRes.statuses).toEqual({ team: "connecting" });
    } finally {
      timeoutSpy.mockRestore();
    }

    // External caller abort while catching up stops early with timedOut=false
    const callerAc = new AbortController();
    const abortClient = new ApiClient(fake.url, session, {
      sleepFn: async (_ms, sig) => {
        callerAc.abort();
        if (sig?.aborted === true) {
          throw new Error("aborted");
        }
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify([{ id: "team", relay: "wss://example.com", status: "connecting", lagSeconds: 0, channels: [] }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const abortedRes = await abortClient.waitUntilLive(["team"], 5_000, callerAc.signal);
    expect(abortedRes.timedOut).toBe(false);
    expect(abortedRes.allLive).toBe(false);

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

    // Uniform HTTP error contract: always attaches status, includes retry_after on any retryable status (e.g. 503),
    // and normalizes bareHumanError to http_<status> + server_error
    fake.state.scripted.set("GET /api/me", {
      status: 503,
      headers: { "retry-after": "15" },
      body: { error: "maintenance", message: "Upgrading" },
    });
    try {
      await client.me();
      expect.unreachable("should fail 503");
    } catch (err) {
      expect(errorToJson(err as CliError)).toMatchObject({
        ok: false,
        error: "maintenance",
        status: 503,
        retryable: true,
        retry_after: 15,
      });
    }

    fake.state.scripted.set("GET /api/me", {
      status: 404,
      body: { error: "No task here." },
    });
    try {
      await client.me();
      expect.unreachable("should fail 404");
    } catch (err) {
      const cliErr = err as CliError;
      expect(cliErr.message).toBe("HTTP 404: No task here.");
      expect(errorToJson(cliErr)).toMatchObject({
        ok: false,
        error: "http_404",
        server_error: "No task here.",
        status: 404,
        retryable: false,
      });
    }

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

    // Invalid header TypeError never echoes raw credentials
    const headerErr = new TypeError('Headers.append: "Bearer SUPER_SECRET_999\\r\\n" is an invalid header value.');
    try {
      await makeErrClient(headerErr).me();
      expect.unreachable("should fail with generic header error");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(false);
      expect((err as CliError).message).toContain("Invalid HTTP header value");
      expect((err as CliError).message).not.toContain("SUPER_SECRET_999");
    }

    const abortCtl = new AbortController();
    abortCtl.abort();
    await expect(makeErrClient(new Error("aborted")).me(abortCtl.signal)).rejects.toThrow(/was aborted/);

    // 3b. Non-idempotent POST safety: ambiguous errors (500/502/504/timeout/ECONNRESET) are retryable: false,
    // 429 & 503 stay retryable: true, and 429 is NOT auto-retried unless idempotent: true
    for (const status of [500, 502, 504]) {
      fake.state.scripted.set("POST /api/tasks/team/root1/messages", {
        status,
        body: { error: "The relay did not answer in time." },
      });
      await expect(
        client.request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "hi" } }),
      ).rejects.toMatchObject({ retryable: false });
    }
    for (const status of [429, 503]) {
      fake.state.scripted.set("POST /api/tasks/team/root1/messages", {
        status,
        headers: { "retry-after": "1" },
        body: { error: "temporarily_unavailable", message: "Busy" },
      });
      await expect(
        client.request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "hi" } }),
      ).rejects.toMatchObject({ retryable: true });
    }
    await expect(
      makeErrClient(timeoutErr).request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "hi" } }),
    ).rejects.toMatchObject({ retryable: false });
    const resetErr = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    await expect(
      makeErrClient(resetErr).request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "hi" } }),
    ).rejects.toMatchObject({ retryable: false });

    // Non-idempotent POST does NOT auto-retry short 429; idempotent POST (e.g. with draftId) DOES auto-retry and marks 504 retryable
    let nonIdemPostHits = 0;
    const post429Fetch: typeof fetch = async () => {
      nonIdemPostHits += 1;
      if (nonIdemPostHits === 1) {
        return new Response(JSON.stringify({ error: "rate_limited", message: "Slow down" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0.05" },
        });
      }
      return new Response(JSON.stringify({ id: "ev1" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    };
    const post429Client = new ApiClient("https://board.example.com", session, {
      fetchFn: post429Fetch,
      sleepFn: async () => undefined,
    });
    await expect(
      post429Client.request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "once" } }),
    ).rejects.toMatchObject({ retryable: true });
    expect(nonIdemPostHits).toBe(1);

    nonIdemPostHits = 0;
    const idemRes = await post429Client.request<{ id: string }>("POST", "/api/tasks", {
      jsonBody: { draftId: "draft_0000000001" },
      idempotent: true,
    });
    expect(idemRes.status).toBe(202);
    expect(nonIdemPostHits).toBe(2);
    fake.state.scripted.set("POST /api/tasks", { status: 504, body: { error: "timeout" } });
    await expect(
      client.request("POST", "/api/tasks", { jsonBody: { draftId: "draft_0000000001" }, idempotent: true }),
    ).rejects.toMatchObject({ retryable: true });
    fake.state.scripted.delete("POST /api/tasks");
    fake.state.scripted.delete("POST /api/tasks/team/root1/messages");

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
            // Final frame without trailing blank line MUST be discarded on EOF (WHATWG SSE §9.2.5/6)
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
    expect(frames).toEqual([]);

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

  it("hardens SSE streaming with handshake timeout, Content-Type validation, onOpen hook, line endings, and bounds", async () => {
    expect(MAX_SSE_LINE_BYTES).toBe(256 * 1024);
    expect(MAX_SSE_EVENT_BYTES).toBe(1024 * 1024);

    // 1. Handshake timeout cancels a hung fetchFn and throws retryable CliError
    const hungFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    const hungClient = new ApiClient("https://board.example.com", session, { timeoutMs: 40, fetchFn: hungFetch });
    try {
      for await (const _ev of hungClient.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should time out handshake");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).message).toContain("timed out");
    }

    // 2. Handshake timer is cleared once open so long-lived SSE streams survive past timeoutMs
    let streamSignalAborted = false;
    const longLivedFetch: typeof fetch = async (_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        streamSignalAborted = true;
      });
      return new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                new TextEncoder().encode('event: status\ndata: {"community":"team","state":"live","degradedSince":null}\n\n'),
              );
              controller.close();
            }, 80);
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    };
    const openOrder: string[] = [];
    const longLivedClient = new ApiClient("https://board.example.com", session, { timeoutMs: 35, fetchFn: longLivedFetch });
    const longEvents: StreamEvent[] = [];
    for await (const ev of longLivedClient.streamEvents({
      onOpen: async () => {
        await Promise.resolve();
        openOrder.push("open");
      },
    })) {
      openOrder.push(`event:${ev.event}`);
      longEvents.push(ev);
    }
    expect(streamSignalAborted).toBe(false);
    expect(openOrder).toEqual(["open", "event:status"]);
    expect(longEvents).toHaveLength(1);

    // 3. Non-SSE 200 text/html cancels body, skips cookie renewal and onOpen, and throws retryable CliError via describeNonJson
    let htmlCanceled = false;
    let htmlOnOpenCalled = false;
    const htmlRenewed: Array<{ name: string; value: string }> = [];
    const htmlFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<html><title>Proxy Maintenance</title></html>"));
          },
          cancel() {
            htmlCanceled = true;
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": `${fake.cookieName}=bad_proxy_sid; Path=/`,
          },
        },
      );
    const htmlClient = new ApiClient("https://board.example.com", session, {
      timeoutMs: 100,
      fetchFn: htmlFetch,
      onCookieRenewed: (c) => htmlRenewed.push(c),
    });
    try {
      for await (const _ev of htmlClient.streamEvents({
        onOpen: () => {
          htmlOnOpenCalled = true;
        },
      })) {
        // unreachable
      }
      expect.unreachable("should reject non-SSE 200 text/html");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).message).toContain('an HTML page: "Proxy Maintenance"');
    }
    expect(htmlCanceled).toBe(true);
    expect(htmlOnOpenCalled).toBe(false);
    expect(htmlRenewed).toEqual([]);

    // 4. Parses \r, \n, \r\n, split \r + \n across chunks, and skips buffering unknown events (>1 MiB unknown data allowed)
    const mixedLineFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            // Standalone \r endings
            controller.enqueue(enc.encode('event: task\rdata: {"community":"team","root":"r1","version":1}\r\r'));
            // Split \r\n across chunk boundary
            controller.enqueue(enc.encode("event: task\r"));
            controller.enqueue(enc.encode('\ndata: {"community":"team","root":"r2","version":2}\r'));
            controller.enqueue(enc.encode("\n\r\n"));
            // Huge unknown event (> 1 MiB across valid lines) must be skipped without throwing
            controller.enqueue(enc.encode("event: custom_noise\n"));
            const noiseLine = `data: ${"z".repeat(64 * 1024)}\n`;
            for (let i = 0; i < 20; i += 1) {
              controller.enqueue(enc.encode(noiseLine));
            }
            controller.enqueue(enc.encode("\n"));
            // Valid event after noise still works
            controller.enqueue(enc.encode('event: status\ndata: {"community":"team","state":"live","degradedSince":null}\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const mixedClient = new ApiClient("https://board.example.com", session, { fetchFn: mixedLineFetch });
    const mixedEvents: StreamEvent[] = [];
    for await (const ev of mixedClient.streamEvents()) {
      mixedEvents.push(ev);
    }
    expect(mixedEvents).toEqual([
      { event: "task", data: { community: "team", root: "r1", version: 1 } },
      { event: "task", data: { community: "team", root: "r2", version: 2 } },
      { event: "status", data: { community: "team", state: "live", degradedSince: null } },
    ]);

    // 5. Line exceeding MAX_SSE_LINE_BYTES throws retryable CliError (even without trailing newline)
    const longLineFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(`: ${"a".repeat(MAX_SSE_LINE_BYTES)}`));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const longLineClient = new ApiClient("https://board.example.com", session, { fetchFn: longLineFetch });
    try {
      for await (const _ev of longLineClient.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should fail on oversized SSE line");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).message).toContain(String(MAX_SSE_LINE_BYTES));
    }

    // 6. Known event data exceeding MAX_SSE_EVENT_BYTES throws retryable CliError
    const hugeEventFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode("event: task\n"));
            const chunkLine = `data: ${"b".repeat(128 * 1024)}\n`;
            for (let i = 0; i < 9; i += 1) {
              controller.enqueue(enc.encode(chunkLine));
            }
            controller.enqueue(enc.encode("\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const hugeEventClient = new ApiClient("https://board.example.com", session, { fetchFn: hugeEventFetch });
    try {
      for await (const _ev of hugeEventClient.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should fail on oversized SSE event");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).message).toContain(String(MAX_SSE_EVENT_BYTES));
    }
  });

  it("enforces opt-in allowEmpty on 204/205, runtime response shape guards, HTTP-date Retry-After, and strips retry_after when non-retryable", async () => {
    // 1. HTTP-date Retry-After support in retryDelayMs
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    expect(retryDelayMs("Mon, 01 Jun 2026 12:00:03 GMT", now)).toBe(3_000);
    expect(retryDelayMs("Mon, 01 Jun 2026 11:59:55 GMT", now)).toBe(0);
    expect(retryDelayMs("Mon, 01 Jun 2026 12:00:10 GMT", now)).toBeNull();

    // 2. Unexpected 204/205 without allowEmpty: true throws invalid_response
    const empty204Client = new ApiClient("https://board.example.com", session, {
      fetchFn: async () => new Response(null, { status: 204 }),
    });
    await expect(empty204Client.request("GET", "/api/tasks", { query: { community: "team" } })).rejects.toMatchObject({
      exitCode: EXIT_RUNTIME,
      payload: { error: "invalid_response" },
    });

    // 3. Runtime shape guards reject malformed responses on core GET endpoints
    const badEndpoints: Array<[string, Record<string, unknown>]> = [
      ["/api/tasks", { ok: true }],
      ["/api/tasks/team/root1", { task: { key: "TM-1" } }],
      ["/api/agents", { ok: true }],
      ["/api/people", { ok: true }],
      ["/api/activity", { events: [] }],
    ];
    for (const [path, body] of badEndpoints) {
      const badClient = new ApiClient("https://board.example.com", session, {
        fetchFn: async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      });
      await expect(badClient.request("GET", path)).rejects.toMatchObject({
        exitCode: EXIT_RUNTIME,
        payload: { error: "invalid_response" },
      });
    }

    // 4. buildHttpError strips raw server retry_after when retryable === false
    const nonRetryableClient = new ApiClient("https://board.example.com", session, {
      fetchFn: async () =>
        new Response(JSON.stringify({ error: "quota_exceeded", message: "Locked", retry_after: 42 }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
    });
    try {
      await nonRetryableClient.request("POST", "/api/tasks/team/root1/messages", { jsonBody: { text: "hi" } });
      expect.unreachable("should fail with 409");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      const json = errorToJson(err as CliError);
      expect(json["retryable"]).toBe(false);
      expect(json).not.toHaveProperty("retry_after");
    }
  });

  it("hardens SSE against stalled 502 bodies, idle socket hangs, data-before-event, empty chunks between CR/LF, and retry directives", async () => {
    // 1. Handshake timer remains active across a stalled !response.ok (502) error body
    let stalledCanceled = false;
    const stalled502Fetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start() {
            // Never enqueues or closes (simulates stalled proxy 502 body)
          },
          cancel() {
            stalledCanceled = true;
          },
        }),
        { status: 502, headers: { "content-type": "text/html" } },
      );
    const stalled502Client = new ApiClient("https://board.example.com", session, {
      timeoutMs: 40,
      fetchFn: stalled502Fetch,
    });
    try {
      for await (const _ev of stalled502Client.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should time out stalled 502 body");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).message).toContain("timed out");
    }
    expect(stalledCanceled).toBe(true);

    // 2. SSE idle watchdog resets on keepalive comments and aborts silent stalled sockets with sse_idle_timeout
    let idleCanceled = false;
    const idleStallFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            // Send two keepalives at 25ms & 50ms (within 60ms idle window), then stall silently
            setTimeout(() => controller.enqueue(enc.encode(": keepalive\n")), 20);
            setTimeout(() => controller.enqueue(enc.encode(": keepalive\n")), 40);
          },
          cancel() {
            idleCanceled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const idleClient = new ApiClient("https://board.example.com", session, {
      timeoutMs: 500,
      sseIdleTimeoutMs: 65,
      fetchFn: idleStallFetch,
    });
    const idleStart = Date.now();
    try {
      for await (const _ev of idleClient.streamEvents()) {
        // unreachable
      }
      expect.unreachable("should fire sse_idle_timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).retryable).toBe(true);
      expect((err as CliError).payload["error"]).toBe("sse_idle_timeout");
      // Must have survived the keepalives (~40ms) before timing out (~40ms + 65ms = 105ms)
      expect(Date.now() - idleStart).toBeGreaterThanOrEqual(80);
    }
    expect(idleCanceled).toBe(true);

    // 3. WHATWG §9.2.6: data-before-event, empty chunk between \r and \n, and bounded retry: hints
    const retryHints: number[] = [];
    const whatwgFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            // data: BEFORE event:
            controller.enqueue(enc.encode('data: {"community":"team","root":"r_before","version":7}\nevent: task\n\n'));
            // \r at chunk end -> empty chunk -> \n at next chunk start (must NOT emit phantom blank line!)
            controller.enqueue(enc.encode("event: task\r"));
            controller.enqueue(new Uint8Array(0));
            controller.enqueue(enc.encode('\ndata: {"community":"team","root":"r_empty_chunk","version":8}\r\n\r\n'));
            // retry: directives (valid, too small -> clamped 200, too large -> clamped 60000, invalid -> ignored)
            controller.enqueue(enc.encode("retry: 50\nretry: 1500\nretry: 999999\nretry: abc\nretry: -5\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const whatwgClient = new ApiClient("https://board.example.com", session, { fetchFn: whatwgFetch });
    const whatwgEvents: StreamEvent[] = [];
    for await (const ev of whatwgClient.streamEvents({ onRetryHint: (ms) => retryHints.push(ms) })) {
      whatwgEvents.push(ev);
    }
    expect(whatwgEvents).toEqual([
      { event: "task", data: { community: "team", root: "r_before", version: 7 } },
      { event: "task", data: { community: "team", root: "r_empty_chunk", version: 8 } },
    ]);
    expect(retryHints).toEqual([200, 1_500, 60_000]);
  });
});
