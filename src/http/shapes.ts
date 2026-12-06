import { CliError, EXIT_RUNTIME } from "../errors.js";
import type {
  ActivityResponse,
  AgentsResponse,
  PeopleResponse,
  TaskDetailResponse,
  TaskListResponse,
} from "../types.js";
import { isObject } from "../util.js";

function invalidShapeError(label: string, detail: string): CliError {
  const message = `Unexpected ${label} response: ${detail}.`;
  return new CliError(message, {
    exitCode: EXIT_RUNTIME,
    payload: { ok: false, error: "invalid_response", message },
  });
}

export function assertTaskListResponse(body: unknown, label = "GET /api/tasks"): TaskListResponse {
  if (!isObject(body) || !Array.isArray(body["tasks"])) {
    throw invalidShapeError(label, '"tasks" must be an array');
  }
  return body as unknown as TaskListResponse;
}

export function assertTaskDetailResponse(body: unknown, label = "GET /api/tasks/:community/:root"): TaskDetailResponse {
  if (!isObject(body) || !isObject(body["task"]) || !Array.isArray(body["events"])) {
    throw invalidShapeError(label, '"task" must be an object and "events" must be an array');
  }
  return body as unknown as TaskDetailResponse;
}

export function assertAgentsResponse(body: unknown, label = "GET /api/agents"): AgentsResponse {
  if (!isObject(body) || !Array.isArray(body["agents"])) {
    throw invalidShapeError(label, '"agents" must be an array');
  }
  return body as unknown as AgentsResponse;
}

export function assertPeopleResponse(body: unknown, label = "GET /api/people"): PeopleResponse {
  if (!isObject(body) || !Array.isArray(body["people"])) {
    throw invalidShapeError(label, '"people" must be an array');
  }
  return body as unknown as PeopleResponse;
}

export function assertActivityResponse(body: unknown, label = "GET /api/activity"): ActivityResponse {
  if (!isObject(body) || !Array.isArray(body["items"])) {
    throw invalidShapeError(label, '"items" must be an array');
  }
  return body as unknown as ActivityResponse;
}

const TASK_DETAIL_PATH_RE = /^\/api\/tasks\/[^/]+\/[^/]+$/;

/** Validates known read-endpoint JSON response envelopes at runtime so malformed payloads fail cleanly. */
export function validateEndpointShape(method: string, path: string, body: unknown): void {
  if (method.toUpperCase() !== "GET") {
    return;
  }
  const cleanPath = path.replace(/\/+$/, "");
  if (cleanPath === "/api/tasks") {
    assertTaskListResponse(body, `GET ${path}`);
  } else if (TASK_DETAIL_PATH_RE.test(cleanPath)) {
    assertTaskDetailResponse(body, `GET ${path}`);
  } else if (cleanPath === "/api/agents") {
    assertAgentsResponse(body, `GET ${path}`);
  } else if (cleanPath === "/api/people") {
    assertPeopleResponse(body, `GET ${path}`);
  } else if (cleanPath === "/api/activity") {
    assertActivityResponse(body, `GET ${path}`);
  }
}
