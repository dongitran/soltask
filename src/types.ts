/** How live the server's sync view of a community is. */
export type LinkState = "connecting" | "live" | "degraded" | "closed";

export type Priority = "low" | "normal" | "high" | "urgent";

export type ColumnId = "backlog" | "queued" | "working" | "needs" | "shipping" | "done" | "canceled";

export type TemplateId =
  | "brainstorm"
  | "agent"
  | "bug"
  | "canon"
  | "hackathons"
  | "plan"
  | "discovery"
  | "ask"
  | "requirement"
  | "fixrun"
  | "remediation"
  | "incident";

export type TaskKindId = "brainstorm" | "canon" | "hackathons" | "implementation" | "bug" | "ask";

export type ReasonType = "approve" | "answer" | "publish" | "decide" | "nudge" | "retry" | "unblock";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export interface MeProfile {
  name: string | null;
  picture: string | null;
}

export interface MeCommunity {
  id: string;
  role: "owner" | "member";
  relay: string;
}

export interface MeResponse {
  pubkey: string;
  profile: MeProfile;
  communities: MeCommunity[];
}

export interface SignInResponse extends MeResponse {
  unlock: string;
}

export interface ChannelView {
  id: string;
  slug: string;
  visibility: "open" | "private";
  /** Per-agent channel rules describing who a person may mention and for what. */
  people: Record<string, string>;
  myRole?: string | null;
}

export interface CommunityView {
  id: string;
  relay: string;
  status: LinkState;
  lagSeconds: number;
  channels: ChannelView[];
  lastReconcileAt?: number | string | null;
}

export interface SyncStatus {
  state: LinkState;
  degradedSince: number | null;
  lagSeconds?: number;
}

export interface TaskReason {
  type: ReasonType;
  label: string;
  at: number;
  by: string;
  forWho: string[];
  cardId?: string;
  eventId?: string;
  need?: number;
  level?: RiskLevel;
  blocked?: string;
  until?: number;
}

export interface TaskTick {
  at: number;
  k: "a" | "p" | "m" | "card" | "ok" | "bad";
}

export interface TaskLinks {
  mr?: string;
  mrs?: string[];
  pipeline?: string;
  pipelines?: string[];
  path?: string;
}

export interface TaskItemView {
  id?: string;
  label?: string;
  title?: string;
  status?: string;
  detail?: string;
  url?: string;
  settled?: boolean;
  [key: string]: unknown;
}

export type TaskLiveness = string | Record<string, unknown> | null;

export interface TaskTyping {
  by: string;
  until: number;
}

export interface TaskState {
  col: ColumnId;
  stage: string | null;
  stageIdx: number;
  reason: TaskReason | null;
  approvals: string[];
  agentMsgs: number;
  personMsgs: number;
  ticks: TaskTick[];
  since: number;
  last: number;
  links: TaskLinks;
  stageAt: Record<string, number>;
  budget?: number;
  active: string[];
  participants?: string[];
  liveness?: TaskLiveness;
  items?: TaskItemView[];
}

export interface TaskSummary {
  key: string;
  community: string;
  root: string;
  channel: string;
  /** Workflow template slug (may include server-defined templates beyond built-in `TemplateId` values). */
  template: string;
  title: string;
  requester: string | null;
  col: ColumnId;
  stage: string | null;
  stageLabel: string | null;
  reason?: TaskReason;
  forMe: boolean;
  since: number;
  last: number;
  agentMsgs: number;
  budget?: number;
  ticks: TaskTick[];
  active: string[];
  participants?: string[];
  liveness?: TaskLiveness;
  items?: TaskItemView[];
  typing?: TaskTyping;
  links: TaskLinks;
  priority: Priority;
  labels: string[];
  version: number;
}

export interface TaskListResponse {
  status: SyncStatus & { lagSeconds: number };
  version: number;
  tasks: TaskSummary[];
}

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface TaskDetailResponse {
  task: TaskSummary & { state: TaskState };
  events: NostrEvent[];
}

export type AgentPresence = "online" | "away" | "offline" | "unknown";

export interface AgentHealthCheck {
  at: number;
  revision: string;
}

export interface AgentView {
  id: string;
  name: string;
  kind: string;
  home: string;
  channels: string[];
  description: string;
  pubkey: string | null;
  presence: AgentPresence;
  tasks: string[];
  checked: AgentHealthCheck | null;
}

export interface AgentsResponse {
  agents: AgentView[];
}

export interface PersonView {
  pubkey: string;
  name: string;
  picture: string | null;
}

export interface PeopleResponse {
  people: PersonView[];
}

export interface ActivityItem {
  event: NostrEvent;
  task: {
    key: string;
    root: string;
    title: string;
  };
}

export interface ActivityResponse {
  items: ActivityItem[];
}

export interface DraftDelivery {
  channel: string;
  entry: string;
}

export interface Draft {
  id: string;
  community: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  delivery?: DraftDelivery;
}

export interface DraftsResponse {
  drafts: Draft[];
}

export interface StreamTaskEvent {
  event: "task";
  data: {
    community: string;
    root: string;
    version: number;
  };
}

export interface StreamTypingEvent {
  event: "typing";
  data: {
    community: string;
    channel: string;
    root: string | null;
    pubkey: string;
  };
}

export interface StreamStatusEvent {
  event: "status";
  data: {
    community: string;
    state: LinkState;
    degradedSince: number | null;
  };
}

export type StreamEvent = StreamTaskEvent | StreamTypingEvent | StreamStatusEvent;

export interface ColumnInfo {
  readonly id: Exclude<ColumnId, "canceled">;
  readonly name: string;
  readonly icon: string;
  readonly hint: string;
}

export interface TemplateInfo {
  readonly id: TemplateId;
  readonly name: string;
  readonly icon: string;
  readonly channel: string | null;
  readonly entry: string | null;
  readonly budget?: number;
  readonly blurb: string;
  readonly approver: string;
  readonly outcome: string;
  readonly stages: ReadonlyArray<readonly [string, string, ColumnId]>;
  readonly on: Readonly<Record<string, string | null>>;
  readonly stall?: {
    readonly stages: readonly string[];
    readonly minutes: number;
    readonly nudge: string;
    readonly nudgeName: string;
  };
  readonly quiet?: {
    readonly from: string;
    readonly to: string;
    readonly hours: number;
  };
}

export interface TaskKindInfo {
  readonly id: TaskKindId;
  readonly name: string;
  readonly icon: string;
  readonly channel: string | null;
  readonly entry: string | null;
}

export interface ReasonInfo {
  readonly label: string;
  readonly icon: string;
  readonly verb: string;
}
