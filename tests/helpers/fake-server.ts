import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MAX_EVENT_CONTENT_BYTES, canStart, hackathonDrafters, HACKATHON_DRAFTER_HINT, PRIORITIES, TASK_KINDS, templateOf, utf8ByteLength } from "../../src/domain.js";
import type {
  ActivityItem,
  AgentView,
  ChannelView,
  CommunityView,
  Draft,
  LinkState,
  MeResponse,
  NostrEvent,
  PersonView,
  Priority,
  TaskDetailResponse,
  TaskKindId,
  TaskState,
  TaskSummary,
} from "../../src/types.js";

// Reusable in-process fake task-board server for tests across PRs.
// Uses invented neutral data only and dynamically constructed synthetic test keys.

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** Dynamically constructs a synthetic 63-char nsec-shaped string without embedding a literal secret in source. */
export function makeSyntheticNsec(fillChar = "q"): string {
  const ch = BECH32_CHARSET.includes(fillChar) ? fillChar : "q";
  return `${"nsec"}1${ch.repeat(58)}`;
}

export const TEST_NSEC = makeSyntheticNsec("q");
export const TEST_NSEC_UNAUTH = makeSyntheticNsec("z");
export const TEST_PUBKEY = "a".repeat(64);
export const TEST_OTHER_PUBKEY = "9".repeat(64);
export const TEST_AGENT_BRAINSTORM_PUBKEY = "b".repeat(64);
export const TEST_AGENT_HACKATHON_PUBKEY = "c".repeat(64);
export const TEST_AGENT_BA_PUBKEY = "d".repeat(64);
export const TEST_AGENT_TECH_PUBKEY = "e".repeat(64);
export const TEST_AGENT_LEAD_PUBKEY = "f".repeat(64);
export const TEST_MACHINE_PUBKEY = "1".repeat(64);
export const TEST_BEARER_TOKEN = "tok_example123";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  rawBody: Buffer;
  body: unknown;
}

export interface StoredSession {
  id: string;
  unlock: string;
  pubkey: string;
}

export interface ScriptedResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  raw?: string | Buffer;
}

export interface StoredTask {
  summary: TaskSummary;
  state: TaskState;
  events: NostrEvent[];
  /** When true, omitted from `GET /api/tasks` list scans (simulating >30d archived tasks), but still served by `GET /api/tasks/:c/:root`. */
  archived?: boolean;
}

interface ActiveStream {
  sessionId: string | null;
  res: ServerResponse;
}

export interface FakeState {
  sessions: Map<string, StoredSession>;
  bearerTokens: Set<string>;
  me: MeResponse;
  communities: CommunityView[];
  prefixes: Record<string, string>;
  owners: Record<string, string>;
  agents: Record<string, AgentView[]>;
  people: Record<string, PersonView[]>;
  tasks: Map<string, StoredTask>;
  taskSeq: Record<string, number>;
  drafts: Map<string, Draft>;
  activity: Record<string, ActivityItem[]>;
  version: number;
  /** Optional status updates popped one-by-one on each `GET /api/communities` call (to test waitUntilLive). */
  communityStatusQueue: Array<Record<string, LinkState>>;
  /** When set, the next authenticated response sends this renewed session cookie ID and rotates the stored session. */
  nextRenewSessionId: string | null;
  /** Next N `POST /api/session` attempts answer 429 with optional Retry-After. */
  rateLimit: { remaining: number; retryAfter: number | null };
  /** When true, `POST /api/session` answers 503 relay unreachable. */
  relayUnreachable: boolean;
  /** Override responses keyed by `"METHOD /path"`. */
  scripted: Map<string, ScriptedResponse | ScriptedResponse[]>;
  /** Extra headers added to every response (e.g. `x-cli-min-version`). */
  extraHeaders: Record<string, string>;
  /** When true, the next `POST /api/tasks` creates the task and returns `{ root, key: null }`. */
  nextCreateKeyNull: boolean;
  /** When set, the next `PUT /api/tasks/:community/:root/meta` answers with this failure once. */
  failNextMetaPut: { status: number; body: Record<string, unknown> } | null;
  /** Optional hook invoked each time `GET /api/stream` accepts a connection (1-based count). */
  onStreamConnect: ((connectionNumber: number) => void) | null;
}

export interface FakeServer {
  url: string;
  port: number;
  cookieName: string;
  requests: RecordedRequest[];
  state: FakeState;
  pushEvent(event: string, data: unknown): void;
  pushRawSse(chunk: string): void;
  closeStreams(): void;
  lastRequest(method: string, path: string): RecordedRequest | undefined;
  close(): Promise<void>;
}

export interface FakeServerOptions {
  /** Serve everything under this path prefix (`/prefix`), as a reverse proxy does; other paths answer 404. */
  basePath?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const DRAFT_ID_RE = /^[\w-]{16}$/;
const UNLOCK_RE = /^[\w-]{43}$/;
const NOW = (): number => Math.floor(Date.now() / 1000);

function cookieOf(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      return v.join("=");
    }
  }
  return undefined;
}

function makeDefaultState(): FakeState {
  const now = NOW();
  const teamChannels: ChannelView[] = [
    {
      id: "ch-brainstorm",
      slug: "brainstorm",
      visibility: "open",
      people: {
        "brainstorm-lead": "Start a brainstorm session",
        "machine-agent": "Only answers in the thread",
      },
    },
    {
      id: "ch-hackathons",
      slug: "hackathons",
      visibility: "open",
      people: {
        "hackathon-lead": "Start a researched hackathon run",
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
      },
    },
    {
      id: "ch-canon",
      slug: "canon",
      visibility: "open",
      people: {
        "canon-lead": "Propose a canon rule",
      },
    },
    {
      id: "ch-private",
      slug: "ops-private",
      visibility: "private",
      people: {
        "brainstorm-lead": "Private question",
      },
    },
  ];
  const opsChannels: ChannelView[] = [
    {
      id: "ch-plan",
      slug: "plan",
      visibility: "open",
      people: {
        "plan-agent": "Draft a rollout plan",
      },
    },
  ];

  const root1 = "11".repeat(32);
  const card1 = "22".repeat(32);
  const root2 = "33".repeat(32);

  const task1Reason = {
    type: "approve" as const,
    label: "Approve the save",
    at: now - 120,
    by: TEST_MACHINE_PUBKEY,
    forWho: [TEST_PUBKEY],
    cardId: card1,
    need: 1,
  };
  const task1Summary: TaskSummary = {
    key: "TM-1",
    community: "team",
    root: root1,
    channel: "ch-brainstorm",
    template: "brainstorm",
    title: "Explore caching strategy",
    requester: TEST_PUBKEY,
    col: "needs",
    stage: "card",
    stageLabel: "Save card",
    reason: task1Reason,
    forMe: true,
    since: now - 120,
    last: now - 120,
    agentMsgs: 4,
    budget: 120,
    ticks: [
      { at: now - 600, k: "p" },
      { at: now - 300, k: "a" },
      { at: now - 120, k: "card" },
    ],
    active: [TEST_AGENT_BRAINSTORM_PUBKEY],
    links: { mr: "!12" },
    priority: "normal",
    labels: ["backend"],
    version: 3,
  };
  const task1State: TaskState = {
    col: "needs",
    stage: "card",
    stageIdx: 6,
    reason: task1Reason,
    approvals: [],
    agentMsgs: 4,
    personMsgs: 1,
    ticks: task1Summary.ticks,
    since: now - 120,
    last: now - 120,
    links: { mr: "!12" },
    stageAt: { sent: now - 600, card: now - 120 },
    budget: 120,
    active: [TEST_AGENT_BRAINSTORM_PUBKEY],
  };
  const task1Events: NostrEvent[] = [
    {
      id: root1,
      pubkey: TEST_PUBKEY,
      created_at: now - 600,
      kind: 9,
      tags: [["h", "ch-brainstorm"], ["p", TEST_AGENT_BRAINSTORM_PUBKEY]],
      content: "@Brainstorm Lead Explore caching strategy",
      sig: "0".repeat(128),
    },
    {
      id: card1,
      pubkey: TEST_MACHINE_PUBKEY,
      created_at: now - 120,
      kind: 9,
      tags: [["h", "ch-brainstorm"], ["e", root1, "", "reply"], ["p", TEST_PUBKEY]],
      content: "Save card ready for approval (MR !12).",
      sig: "0".repeat(128),
    },
  ];

  const task2Summary: TaskSummary = {
    key: "TM-2",
    community: "team",
    root: root2,
    channel: "ch-general",
    template: "agent",
    title: "Add status probe",
    requester: TEST_OTHER_PUBKEY,
    col: "working",
    stage: "build",
    stageLabel: "Build",
    forMe: false,
    since: now - 300,
    last: now - 60,
    agentMsgs: 2,
    ticks: [{ at: now - 300, k: "p" }, { at: now - 60, k: "a" }],
    active: [TEST_AGENT_LEAD_PUBKEY],
    links: {},
    priority: "high",
    labels: [],
    version: 2,
  };
  const task2State: TaskState = {
    col: "working",
    stage: "build",
    stageIdx: 2,
    reason: null,
    approvals: [],
    agentMsgs: 2,
    personMsgs: 1,
    ticks: task2Summary.ticks,
    since: now - 300,
    last: now - 60,
    links: {},
    stageAt: { sent: now - 300, build: now - 60 },
    active: [TEST_AGENT_LEAD_PUBKEY],
  };
  const task2Events: NostrEvent[] = [
    {
      id: root2,
      pubkey: TEST_OTHER_PUBKEY,
      created_at: now - 300,
      kind: 9,
      tags: [["h", "ch-general"], ["p", TEST_AGENT_LEAD_PUBKEY]],
      content: "@Agent Lead Add status probe",
      sig: "0".repeat(128),
    },
  ];

  const tasks = new Map<string, StoredTask>();
  tasks.set(`team:${root1}`, { summary: task1Summary, state: task1State, events: task1Events });
  tasks.set(`team:${root2}`, { summary: task2Summary, state: task2State, events: task2Events });

  const drafts = new Map<string, Draft>();
  drafts.set("draft_0000000001", {
    id: "draft_0000000001",
    community: "team",
    body: "Draft proposal\n\nDetails for review.",
    createdAt: now - 900,
    updatedAt: now - 900,
  });

  const teamAgents: AgentView[] = [
    {
      id: "brainstorm-lead",
      name: "Brainstorm Lead",
      kind: "acp",
      home: "brainstorm",
      channels: ["brainstorm", "ops-private"],
      description: "Frames ideas and moderates debate rounds.",
      pubkey: TEST_AGENT_BRAINSTORM_PUBKEY,
      presence: "online",
      tasks: ["TM-1"],
      checked: { at: now - 300, revision: "abc1234deadbeef" },
    },
    {
      id: "hackathon-lead",
      name: "Hackathon Lead",
      kind: "acp",
      home: "hackathons",
      channels: ["hackathons"],
      description: "Researches runs and hands off to drafters.",
      pubkey: TEST_AGENT_HACKATHON_PUBKEY,
      presence: "online",
      tasks: [],
      checked: { at: now - 400, revision: "def5678cafebabe" },
    },
    {
      id: "ba-agent",
      name: "BA Agent",
      kind: "acp",
      home: "hackathons",
      channels: ["hackathons", "canon"],
      description: "Drafts functional specifications.",
      pubkey: TEST_AGENT_BA_PUBKEY,
      presence: "online",
      tasks: [],
      checked: null,
    },
    {
      id: "tech-agent",
      name: "Tech Agent",
      kind: "acp",
      home: "hackathons",
      channels: ["hackathons", "canon"],
      description: "Drafts technical designs.",
      pubkey: TEST_AGENT_TECH_PUBKEY,
      presence: "away",
      tasks: [],
      checked: null,
    },
    {
      id: "agent-lead",
      name: "Agent Lead",
      kind: "acp",
      home: "general",
      channels: ["general"],
      description: "Coordinates agent requests.",
      pubkey: TEST_AGENT_LEAD_PUBKEY,
      presence: "offline",
      tasks: ["TM-2"],
      checked: null,
    },
    {
      id: "machine-agent",
      name: "Machine Agent",
      kind: "machine",
      home: "_community",
      channels: ["brainstorm", "hackathons", "canon"],
      description: "Automated merge and approval gate.",
      pubkey: TEST_MACHINE_PUBKEY,
      presence: "unknown",
      tasks: [],
      checked: null,
    },
  ];

  const opsAgents: AgentView[] = [
    {
      id: "plan-agent",
      name: "Plan Agent",
      kind: "acp",
      home: "plan",
      channels: ["plan"],
      description: "Maintains rollout plans.",
      pubkey: "2".repeat(64),
      presence: "online",
      tasks: [],
      checked: null,
    },
  ];

  return {
    sessions: new Map(),
    bearerTokens: new Set([TEST_BEARER_TOKEN]),
    me: {
      pubkey: TEST_PUBKEY,
      profile: { name: "Example User", picture: null },
      communities: [
        { id: "team", role: "owner", relay: "wss://relay.example.com/team" },
        { id: "ops", role: "member", relay: "wss://relay.example.com/ops" },
      ],
    },
    communities: [
      { id: "team", relay: "wss://relay.example.com/team", status: "live", lagSeconds: 0, channels: teamChannels },
      { id: "ops", relay: "wss://relay.example.com/ops", status: "live", lagSeconds: 1, channels: opsChannels },
    ],
    prefixes: { team: "TM", ops: "OPS" },
    owners: { team: TEST_PUBKEY, ops: TEST_OTHER_PUBKEY },
    agents: { team: teamAgents, ops: opsAgents },
    people: {
      team: [
        { pubkey: TEST_PUBKEY, name: "Example User", picture: null },
        { pubkey: TEST_OTHER_PUBKEY, name: "Reviewer One", picture: null },
      ],
      ops: [{ pubkey: TEST_PUBKEY, name: "Example User", picture: null }],
    },
    tasks,
    taskSeq: { team: 2, ops: 0 },
    drafts,
    activity: {
      team: [
        {
          event: task1Events[1]!,
          task: { key: "TM-1", root: root1, title: task1Summary.title },
        },
      ],
      ops: [],
    },
    version: 3,
    communityStatusQueue: [],
    nextRenewSessionId: null,
    rateLimit: { remaining: 0, retryAfter: null },
    relayUnreachable: false,
    scripted: new Map(),
    extraHeaders: {},
    nextCreateKeyNull: false,
    failNextMetaPut: null,
    onStreamConnect: null,
  };
}

export async function startFakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const state = makeDefaultState();
  const requests: RecordedRequest[] = [];
  const streams = new Set<ActiveStream>();
  let streamConnectCount = 0;
  let port = 0;

  const cookieName = (): string => `task_board_session_${port}`;

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const merged: Record<string, string> = { ...state.extraHeaders, ...headers };
    if (status === 204 || status === 304) {
      res.writeHead(status, merged);
      res.end();
      return;
    }
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, { "content-type": "application/json", "content-length": String(payload.byteLength), ...merged });
    res.end(payload);
  };

  const authenticate = (req: IncomingMessage): { pubkey: string; sessionId: string | null; renewHeader?: string } | null => {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7);
      if (state.bearerTokens.has(token)) {
        return { pubkey: state.me.pubkey, sessionId: null };
      }
      return null;
    }
    const sid = cookieOf(req.headers.cookie, cookieName());
    const unlock = typeof req.headers["x-task-board-key"] === "string" ? req.headers["x-task-board-key"] : undefined;
    if (sid === undefined || unlock === undefined || !UNLOCK_RE.test(unlock)) {
      return null;
    }
    const stored = state.sessions.get(sid);
    if (stored === undefined || stored.unlock !== unlock) {
      return null;
    }
    let renewHeader: string | undefined;
    if (state.nextRenewSessionId !== null) {
      const nextId = state.nextRenewSessionId;
      state.nextRenewSessionId = null;
      state.sessions.delete(sid);
      state.sessions.set(nextId, { ...stored, id: nextId });
      renewHeader = `${cookieName()}=${nextId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
      return { pubkey: stored.pubkey, sessionId: nextId, renewHeader };
    }
    return { pubkey: stored.pubkey, sessionId: sid };
  };

  const popScripted = (key: string): ScriptedResponse | undefined => {
    const entry = state.scripted.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (Array.isArray(entry)) {
      const next = entry.shift();
      if (entry.length === 0) {
        state.scripted.delete(key);
      }
      return next;
    }
    return entry;
  };

  const handle = (req: IncomingMessage, res: ServerResponse, rawBody: Buffer): void => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    if (basePath !== "" && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      send(res, 404, { error: "No such route." });
      return;
    }
    const path = basePath === "" ? url.pathname : url.pathname.slice(basePath.length) || "/";
    const query = Object.fromEntries(url.searchParams.entries());
    let body: unknown;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        body = undefined;
      }
    }
    requests.push({ method, path, query, headers: req.headers, rawBody, body });

    const scripted = popScripted(`${method} ${path}`);
    if (scripted !== undefined) {
      if (scripted.raw !== undefined) {
        res.writeHead(scripted.status, { ...state.extraHeaders, ...(scripted.headers ?? {}) });
        res.end(scripted.raw);
      } else {
        send(res, scripted.status, scripted.body ?? {}, scripted.headers);
      }
      return;
    }

    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      send(res, 403, { error: "This request did not come from this site." });
      return;
    }
    if (req.headers["transfer-encoding"] !== undefined) {
      send(res, 400, { error: "Transfer-Encoding is not supported" });
      return;
    }
    const hasBody = rawBody.length > 0;
    if (hasBody && req.headers["content-length"] === undefined) {
      send(res, 400, { error: "Missing or invalid Content-Length header" });
      return;
    }
    if (hasBody && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
      send(res, 415, { error: "Unsupported media type" });
      return;
    }

    const obj = (value: unknown): Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

    // POST /api/session
    if (method === "POST" && path === "/api/session") {
      if (state.rateLimit.remaining > 0) {
        state.rateLimit.remaining -= 1;
        const retry = state.rateLimit.retryAfter;
        send(
          res,
          429,
          { error: "Too many sign-ins from this address: wait a minute." },
          retry === null ? {} : { "retry-after": String(retry) },
        );
        return;
      }
      const nsec = obj(body)["nsec"];
      if (typeof nsec !== "string") {
        send(res, 422, { error: "That is not a private key: it should start with nsec1." });
        return;
      }
      const trimmed = nsec.trim();
      if (trimmed.startsWith("npub1")) {
        send(res, 422, { error: "That is your public key (npub). Paste the private key, which starts with nsec1." });
        return;
      }
      if (trimmed.startsWith("ncryptsec1")) {
        send(res, 422, { error: "That is an encrypted backup (ncryptsec). Paste the private key, which starts with nsec1." });
        return;
      }
      if (!/^nsec1[02-9ac-hj-np-z]{58}$/.test(trimmed)) {
        send(res, 422, { error: "That is not a private key: it should start with nsec1." });
        return;
      }
      if (state.relayUnreachable) {
        send(res, 503, { error: "The relay did not answer: try again in a minute." });
        return;
      }
      if (trimmed === TEST_NSEC_UNAUTH) {
        send(res, 403, { error: `This key is not a member of ${state.communities.map((c) => c.id).join(" or ")}.` });
        return;
      }
      const sid = randomBytes(24).toString("base64url");
      const unlock = randomBytes(32).toString("base64url");
      state.sessions.set(sid, { id: sid, unlock, pubkey: state.me.pubkey });
      const setCookie = `${cookieName()}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
      send(res, 200, { ...state.me, unlock }, { "set-cookie": setCookie });
      return;
    }

    // All remaining routes require a valid session.
    const auth = authenticate(req);
    if (auth === null) {
      send(res, 401, { error: "Sign in again." });
      return;
    }
    const authHeaders: Record<string, string> = auth.renewHeader === undefined ? {} : { "set-cookie": auth.renewHeader };

    // DELETE /api/session
    if (method === "DELETE" && path === "/api/session") {
      if (auth.sessionId !== null) {
        state.sessions.delete(auth.sessionId);
        for (const stream of [...streams]) {
          if (stream.sessionId === auth.sessionId) {
            streams.delete(stream);
            stream.res.end();
          }
        }
      }
      send(res, 204, undefined, { "set-cookie": `${cookieName()}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
      return;
    }

    // GET /api/me
    if (method === "GET" && path === "/api/me") {
      send(res, 200, state.me, authHeaders);
      return;
    }

    // GET /api/communities
    if (method === "GET" && path === "/api/communities") {
      const nextStates = state.communityStatusQueue.shift();
      if (nextStates !== undefined) {
        for (const community of state.communities) {
          const override = nextStates[community.id];
          if (override !== undefined) {
            community.status = override;
          }
        }
      }
      send(res, 200, state.communities, authHeaders);
      return;
    }

    // GET /api/stream (SSE)
    if (method === "GET" && path === "/api/stream") {
      streamConnectCount += 1;
      state.onStreamConnect?.(streamConnectCount);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        ...state.extraHeaders,
        ...authHeaders,
      });
      const active: ActiveStream = { sessionId: auth.sessionId, res };
      streams.add(active);
      res.once("close", () => streams.delete(active));
      for (const community of state.communities) {
        const frame = `event: status\ndata: ${JSON.stringify({
          community: community.id,
          state: community.status,
          degradedSince: community.status === "degraded" ? NOW() - 30 : null,
        })}\n\n`;
        res.write(frame);
      }
      return;
    }

    // GET /api/tasks
    if (method === "GET" && path === "/api/tasks") {
      const communityId = query["community"] ?? "";
      const community = state.communities.find((c) => c.id === communityId);
      if (community === undefined) {
        send(res, 404, { error: "No such community here." }, authHeaders);
        return;
      }
      const etag = `"v${state.version}-${auth.pubkey.slice(0, 16)}"`;
      if (req.headers["if-none-match"] === etag) {
        send(res, 304, undefined, { ...authHeaders, etag });
        return;
      }
      const col = query["col"];
      const words = query["q"]?.trim().toLowerCase();
      const mine = query["mine"];
      const list: TaskSummary[] = [];
      for (const stored of state.tasks.values()) {
        if (stored.archived === true) {
          continue;
        }
        if (stored.summary.community !== communityId) {
          continue;
        }
        if (col !== undefined && col !== "" && stored.summary.col !== col) {
          continue;
        }
        if (words !== undefined && words !== "" && !stored.summary.title.toLowerCase().includes(words)) {
          continue;
        }
        if (mine === "1" && stored.summary.requester !== auth.pubkey && !stored.summary.forMe) {
          continue;
        }
        list.push(stored.summary);
      }
      send(
        res,
        200,
        {
          status: { state: community.status, degradedSince: null, lagSeconds: community.lagSeconds },
          version: state.version,
          tasks: list,
        },
        { ...authHeaders, etag },
      );
      return;
    }

    // POST /api/tasks
    if (method === "POST" && path === "/api/tasks") {
      const data = obj(body);
      const communityId = typeof data["community"] === "string" ? data["community"] : "";
      const community = state.communities.find((c) => c.id === communityId);
      const channel = community?.channels.find((c) => c.id === data["channel"]);
      const agent = (state.agents[communityId] ?? []).find((a) => a.id === data["entry"]);
      const title = typeof data["title"] === "string" && data["title"].trim() !== "" && data["title"].length <= 200 ? data["title"].trim() : null;
      const detail = typeof data["body"] === "string" && data["body"].length <= 60_000 ? data["body"].trim() : null;
      if (community === undefined || channel === undefined || agent === undefined || title === null || detail === null) {
        send(res, 422, { error: "A task needs a community, a channel, an entry agent and a title." }, authHeaders);
        return;
      }
      const draftId = data["draftId"];
      if (draftId !== undefined && (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId))) {
        send(res, 404, { error: "No draft here." }, authHeaders);
        return;
      }
      const kind = data["kind"];
      if (kind !== undefined) {
        if (typeof kind !== "string" || !Object.hasOwn(TASK_KINDS, kind)) {
          send(res, 422, { error: "Choose a kind of work." }, authHeaders);
          return;
        }
        const workflow = TASK_KINDS[kind as TaskKindId];
        if (workflow.channel !== null && (workflow.channel !== channel.slug || workflow.entry !== agent.id)) {
          send(res, 422, { error: `${workflow.name} uses its assigned lead in #${workflow.channel}.` }, authHeaders);
          return;
        }
      }
      const rule = channel.people[agent.id];
      if (rule === undefined || !canStart(rule)) {
        send(res, 422, { error: `${agent.name} takes work in ${channel.slug} only inside a task.` }, authHeaders);
        return;
      }
      if (agent.pubkey === null) {
        send(res, 409, { error: `${agent.name} has no profile on the relay yet.` }, authHeaders);
        return;
      }
      const message = detail !== "" ? `${title}\n\n${detail}` : title;
      const rootContent = `@${agent.name} ${message}`;
      if (utf8ByteLength(rootContent) > MAX_EVENT_CONTENT_BYTES) {
        send(res, 422, { error: "Message exceeds the 65,536-byte UTF-8 limit." }, authHeaders);
        return;
      }
      if (templateOf(agent.id, channel.slug) === "hackathons") {
        const [drafter, second] = hackathonDrafters(message);
        if (drafter === undefined || second !== undefined) {
          send(res, 422, { error: HACKATHON_DRAFTER_HINT }, authHeaders);
          return;
        }
      }
      const seq = (state.taskSeq[communityId] ?? 0) + 1;
      state.taskSeq[communityId] = seq;
      state.version += 1;
      const root = randomBytes(32).toString("hex");
      const keyNull = state.nextCreateKeyNull;
      state.nextCreateKeyNull = false;
      const key = `${state.prefixes[communityId] ?? "T"}-${seq}`;
      const now = NOW();
      const tpl = templateOf(agent.id, channel.slug);
      const summary: TaskSummary = {
        key,
        community: communityId,
        root,
        channel: channel.id,
        template: tpl,
        title,
        requester: auth.pubkey,
        col: "queued",
        stage: "sent",
        stageLabel: "Sent",
        forMe: false,
        since: now,
        last: now,
        agentMsgs: 0,
        ticks: [{ at: now, k: "p" }],
        active: [],
        links: {},
        priority: "normal",
        labels: [],
        version: state.version,
      };
      const taskState: TaskState = {
        col: "queued",
        stage: "sent",
        stageIdx: 0,
        reason: null,
        approvals: [],
        agentMsgs: 0,
        personMsgs: 1,
        ticks: summary.ticks,
        since: now,
        last: now,
        links: {},
        stageAt: { sent: now },
        active: [],
      };
      const rootEvent: NostrEvent = {
        id: root,
        pubkey: auth.pubkey,
        created_at: now,
        kind: 9,
        tags: [["h", channel.id], ["p", agent.pubkey]],
        content: rootContent,
        sig: "0".repeat(128),
      };
      state.tasks.set(`${communityId}:${root}`, { summary, state: taskState, events: [rootEvent] });
      if (typeof draftId === "string") {
        state.drafts.delete(draftId);
      }
      send(res, 201, { root, key: keyNull ? null : key }, authHeaders);
      return;
    }

    // /api/tasks/:community/:root[/:action]
    const taskRoute = /^\/api\/tasks\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (taskRoute !== null) {
      const communityId = decodeURIComponent(taskRoute[1] ?? "");
      const root = decodeURIComponent(taskRoute[2] ?? "");
      const action = taskRoute[3];
      const stored = state.tasks.get(`${communityId}:${root}`);
      if (stored === undefined) {
        send(res, 404, { error: "No task here." }, authHeaders);
        return;
      }
      if (method === "GET" && action === undefined) {
        const detail: TaskDetailResponse = {
          task: { ...stored.summary, state: stored.state },
          events: stored.events,
        };
        send(res, 200, detail, authHeaders);
        return;
      }
      if (method === "PUT" && action === "meta") {
        if (state.failNextMetaPut !== null) {
          const failure = state.failNextMetaPut;
          state.failNextMetaPut = null;
          send(res, failure.status, failure.body, authHeaders);
          return;
        }
        const data = obj(body);
        const priority = typeof data["priority"] === "string" && (PRIORITIES as readonly string[]).includes(data["priority"])
          ? (data["priority"] as Priority)
          : null;
        const labels =
          Array.isArray(data["labels"]) &&
          data["labels"].length <= 10 &&
          data["labels"].every((label) => typeof label === "string" && label.length <= 40)
            ? (data["labels"] as string[])
            : null;
        if (priority === null || labels === null) {
          send(res, 422, { error: "priority is low, normal, high or urgent; labels at most 10 of 40 characters" }, authHeaders);
          return;
        }
        stored.summary.priority = priority;
        stored.summary.labels = labels;
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 200, { priority, labels }, authHeaders);
        return;
      }
      if (method === "POST" && action === "messages") {
        const data = obj(body);
        const text =
          typeof data["text"] === "string" &&
          data["text"].trim() !== "" &&
          data["text"].length <= 65_536 &&
          utf8ByteLength(data["text"]) <= MAX_EVENT_CONTENT_BYTES
            ? data["text"]
            : null;
        const mentions = data["mentions"] === undefined ? [] : data["mentions"];
        if (
          text === null ||
          !Array.isArray(mentions) ||
          mentions.length > 50 ||
          !mentions.every((p) => typeof p === "string" && HEX64.test(p))
        ) {
          send(res, 422, { error: "A message needs text; mentions are at most 50 pubkeys." }, authHeaders);
          return;
        }
        const id = randomBytes(32).toString("hex");
        stored.events.push({
          id,
          pubkey: auth.pubkey,
          created_at: NOW(),
          kind: 9,
          tags: [["h", stored.summary.channel], ["e", root, "", "reply"], ...(mentions as string[]).map((p) => ["p", p])],
          content: text,
          sig: "0".repeat(128),
        });
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 202, { id }, authHeaders);
        return;
      }
      if (method === "POST" && action === "approve") {
        const card = obj(body)["card"];
        if (typeof card !== "string" || stored.state.reason?.type !== "approve" || stored.state.reason.cardId !== card) {
          send(res, 409, { error: "This card no longer asks for approval." }, authHeaders);
          return;
        }
        const id = randomBytes(32).toString("hex");
        stored.events.push({
          id,
          pubkey: auth.pubkey,
          created_at: NOW(),
          kind: 9,
          tags: [["h", stored.summary.channel], ["e", root, "", "root"], ["e", card, "", "reply"]],
          content: "approve",
          sig: "0".repeat(128),
        });
        stored.state.reason = null;
        delete stored.summary.reason;
        stored.summary.col = "shipping";
        stored.state.col = "shipping";
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 202, { id }, authHeaders);
        return;
      }
      if (method === "POST" && action === "reject") {
        const data = obj(body);
        const reason = typeof data["reason"] === "string" && data["reason"].trim() !== "" && data["reason"].length <= 2_000 ? data["reason"].trim() : null;
        if (reason === null) {
          send(res, 422, { error: "A rejection needs a reason." }, authHeaders);
          return;
        }
        const card = data["card"];
        if (typeof card !== "string" || stored.state.reason?.type !== "approve" || stored.state.reason.cardId !== card) {
          send(res, 409, { error: "This card no longer asks for approval." }, authHeaders);
          return;
        }
        const id = randomBytes(32).toString("hex");
        stored.events.push({
          id,
          pubkey: auth.pubkey,
          created_at: NOW(),
          kind: 9,
          tags: [["h", stored.summary.channel], ["e", root, "", "root"], ["e", card, "", "reply"]],
          content: `reject: ${reason}`,
          sig: "0".repeat(128),
        });
        stored.state.reason = null;
        delete stored.summary.reason;
        stored.summary.col = "working";
        stored.state.col = "working";
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 202, { id }, authHeaders);
        return;
      }
      if (method === "POST" && action === "resolve") {
        const eventId = obj(body)["event"];
        if (typeof eventId !== "string" || !stored.events.some((ev) => ev.id === eventId)) {
          send(res, 422, { error: "Resolve an answer of this task." }, authHeaders);
          return;
        }
        const id = randomBytes(32).toString("hex");
        stored.events.push({
          id,
          pubkey: auth.pubkey,
          created_at: NOW(),
          kind: 7,
          tags: [["h", stored.summary.channel], ["e", eventId]],
          content: "✅",
          sig: "0".repeat(128),
        });
        stored.summary.col = "done";
        stored.state.col = "done";
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 202, { id }, authHeaders);
        return;
      }
      if (method === "POST" && action === "cancel") {
        const owner = state.owners[communityId];
        if (stored.summary.requester !== auth.pubkey && owner !== auth.pubkey) {
          send(res, 403, { error: "Only the person who asked for this task, or the community's owner, can cancel it." }, authHeaders);
          return;
        }
        if (stored.summary.col === "done" || stored.summary.col === "canceled") {
          send(res, 409, { error: "This task is already over." }, authHeaders);
          return;
        }
        const rawReason = obj(body)["reason"];
        const reason =
          rawReason === undefined || rawReason === ""
            ? ""
            : typeof rawReason === "string" && rawReason.trim() !== "" && rawReason.length <= 2_000
              ? rawReason.trim()
              : null;
        if (reason === null) {
          send(res, 422, { error: "A reason is text, at most 2,000 characters." }, authHeaders);
          return;
        }
        const id = randomBytes(32).toString("hex");
        stored.events.push({
          id,
          pubkey: auth.pubkey,
          created_at: NOW(),
          kind: 9,
          tags: [["h", stored.summary.channel], ["e", root, "", "reply"]],
          content: reason !== "" ? `🗑️ Canceled — ${reason}` : "🗑️ Canceled",
          sig: "0".repeat(128),
        });
        stored.summary.col = "canceled";
        stored.state.col = "canceled";
        state.version += 1;
        stored.summary.version = state.version;
        send(res, 202, { id }, authHeaders);
        return;
      }
    }

    // /api/drafts[/:id]
    if (method === "GET" && path === "/api/drafts") {
      send(res, 200, { drafts: [...state.drafts.values()] }, authHeaders);
      return;
    }
    if (method === "POST" && path === "/api/drafts") {
      const data = obj(body);
      const communityId = typeof data["community"] === "string" ? data["community"] : "";
      if (!state.communities.some((c) => c.id === communityId)) {
        send(res, 422, { error: "Choose a configured community." }, authHeaders);
        return;
      }
      const rawId = data["id"];
      if (rawId !== undefined && (typeof rawId !== "string" || !DRAFT_ID_RE.test(rawId))) {
        send(res, 422, { error: "The draft ID is invalid." }, authHeaders);
        return;
      }
      const draftBody = data["body"];
      if (typeof draftBody !== "string" || draftBody.trim() === "" || draftBody.length > 65_536) {
        send(res, 422, { error: "A draft needs text of at most 65,536 characters." }, authHeaders);
        return;
      }
      const id = rawId ?? randomBytes(12).toString("base64url");
      const existing = state.drafts.get(id);
      if (existing?.delivery !== undefined) {
        send(res, 409, { error: "The draft is waiting for delivery confirmation." }, authHeaders);
        return;
      }
      const now = NOW();
      state.drafts.set(id, { id, community: communityId, body: draftBody, createdAt: now, updatedAt: now });
      send(res, 200, { id }, authHeaders);
      return;
    }
    const draftRoute = /^\/api\/drafts\/([^/]+)$/.exec(path);
    if (draftRoute !== null) {
      const id = decodeURIComponent(draftRoute[1] ?? "");
      const existing = state.drafts.get(id);
      if (existing === undefined) {
        send(res, 404, { error: "No draft here." }, authHeaders);
        return;
      }
      if (existing.delivery !== undefined) {
        send(res, 409, { error: "The draft is waiting for delivery confirmation." }, authHeaders);
        return;
      }
      if (method === "PUT") {
        const draftBody = obj(body)["body"];
        if (typeof draftBody !== "string" || draftBody.trim() === "" || draftBody.length > 65_536) {
          send(res, 422, { error: "A draft needs text of at most 65,536 characters." }, authHeaders);
          return;
        }
        existing.body = draftBody;
        existing.updatedAt = NOW();
        send(res, 204, undefined, authHeaders);
        return;
      }
      if (method === "DELETE") {
        state.drafts.delete(id);
        send(res, 204, undefined, authHeaders);
        return;
      }
    }

    // GET /api/agents
    if (method === "GET" && path === "/api/agents") {
      const communityId = query["community"] ?? "";
      if (!state.communities.some((c) => c.id === communityId)) {
        send(res, 404, { error: "No such community here." }, authHeaders);
        return;
      }
      send(res, 200, { agents: state.agents[communityId] ?? [] }, authHeaders);
      return;
    }

    // GET /api/people
    if (method === "GET" && path === "/api/people") {
      const communityId = query["community"] ?? "";
      if (!state.communities.some((c) => c.id === communityId)) {
        send(res, 404, { error: "No such community here." }, authHeaders);
        return;
      }
      send(res, 200, { people: state.people[communityId] ?? [] }, authHeaders);
      return;
    }

    // GET /api/activity
    if (method === "GET" && path === "/api/activity") {
      const communityId = query["community"] ?? "";
      if (!state.communities.some((c) => c.id === communityId)) {
        send(res, 404, { error: "No such community here." }, authHeaders);
        return;
      }
      const limit = Math.min(200, Math.max(1, Number.parseInt(query["limit"] ?? "90", 10) || 90));
      const items: ActivityItem[] = (state.activity[communityId] ?? []).slice(0, limit);
      send(res, 200, { items }, authHeaders);
      return;
    }

    send(res, 404, { error: "No such route." }, authHeaders);
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handle(req, res, Buffer.concat(chunks)));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}${basePath}`,
    port,
    cookieName: cookieName(),
    requests,
    state,
    pushEvent: (event: string, data: unknown) => {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const stream of [...streams]) {
        stream.res.write(frame);
      }
    },
    pushRawSse: (chunk: string) => {
      for (const stream of [...streams]) {
        stream.res.write(chunk);
      }
    },
    closeStreams: () => {
      for (const stream of [...streams]) {
        streams.delete(stream);
        stream.res.end();
      }
    },
    lastRequest: (method: string, path: string) =>
      [...requests].reverse().find((request) => request.method === method && request.path === path),
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const stream of [...streams]) {
          streams.delete(stream);
          stream.res.end();
        }
        server.closeAllConnections();
        server.close((err) => (err === undefined ? resolve() : reject(err)));
      }),
  };
}
