import type { JsonObject } from "./util.js";

export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_VALIDATION = 2;
export const EXIT_AUTH = 3;
export const EXIT_CONFLICT = 4;
export const EXIT_WATCH_STOPPED = 5;

export interface CliErrorOptions {
  exitCode?: number;
  /** The structured body emitted under `--json`; defaults to a generic `cli_error`. */
  payload?: JsonObject;
  /** True when the failure is transient (HTTP 408/429/5xx or non-TLS transport fault) and a caller may retry. */
  retryable?: boolean;
  /** Whole seconds the server asked the caller to wait before retrying, when known. */
  retryAfter?: number | null;
}

/** A failure the CLI reports on its own: the message goes to stderr (or JSON to stdout) and the exit code is one of 1..5. */
export class CliError extends Error {
  readonly exitCode: number;
  readonly payload: JsonObject;
  readonly retryable: boolean;
  readonly retryAfter: number | null;

  constructor(message: string, options: CliErrorOptions = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = options.exitCode ?? EXIT_RUNTIME;
    this.payload = options.payload ?? { ok: false, error: "cli_error", message };
    this.retryable = options.retryable ?? false;
    this.retryAfter = options.retryAfter ?? null;
  }
}

/** Maps an HTTP status to the CLI exit code: auth 3, conflict 4, bad input 2, anything else 1. */
export function exitCodeForStatus(status: number): number {
  if (status === 401 || status === 403) {
    return EXIT_AUTH;
  }
  if (status === 409 || status === 428) {
    return EXIT_CONFLICT;
  }
  if (status === 400 || status === 422) {
    return EXIT_VALIDATION;
  }
  return EXIT_RUNTIME;
}

/** The `--json` error document: the server's own fields first, then the fields every consumer can rely on. */
export function errorToJson(err: CliError): JsonObject {
  const rawCode = err.payload["error"];
  const code = typeof rawCode === "string" && rawCode.trim() !== "" ? rawCode : "cli_error";
  return {
    ...err.payload,
    ok: false,
    error: code,
    message: err.message,
    exit_code: err.exitCode,
    retryable: err.retryable,
    ...(err.retryAfter !== null ? { retry_after: err.retryAfter } : {}),
  };
}
