import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { ApiClient, type ApiClientOptions } from "./client.js";
import { buildRegistry } from "./commands/index.js";
import { selfUpdateRuntimeFor } from "./commands/self-update.js";
import { skillSyncRuntimeFor } from "./commands/skill.js";
import {
  ENV_COMMUNITY,
  ENV_CONFIG,
  ENV_COOKIE,
  ENV_SERVER,
  ENV_UNLOCK_KEY,
  hasEnvCredentials,
  hasSavedCredentials,
  isWithinServerScope,
  loadConfig,
  resolveCommunity,
  resolveConfigPath,
  resolveServer,
  resolveSession,
  resolveSseIdleTimeoutMs,
  sameServerOrigin,
  type SessionAuth,
} from "./config.js";
import { renewCookieIfMatching } from "./config-store.js";
import type {
  CommandContext,
  CommandSpec,
  GlobalOptions,
  OptionSpec,
  OptionValue,
  RuntimeIO,
} from "./context.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION, errorToJson } from "./errors.js";
import { emitJson, emitJsonLine, errOut, out, withOutputSinks, type TextSink } from "./output.js";
import { SELF_UPDATE_COMMAND } from "./self-update/policy.js";
import { runSelfUpdate } from "./self-update/run.js";
import { SKILL_SYNC_COMMAND } from "./skills/policy.js";
import { runCachedSkillSync } from "./skills/sync.js";
import { errorCode, errorMessage, nonEmptyString, oneLine, stripControls, type JsonObject } from "./util.js";
import { PROGRAM, VERSION } from "./version.js";

const DESCRIPTION = "Zero-dependency CLI for task board management, workflow automation, and realtime monitoring";

export const GLOBAL_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  server: { type: "string", placeholder: "URL", description: `Server base URL (default: ${ENV_SERVER}, then the saved login)` },
  config: {
    type: "string",
    placeholder: "PATH",
    description:
      `Config file (default: ${ENV_CONFIG}, then $XDG_CONFIG_HOME/soltask/config.json or ~/.config/soltask/config.json; ` +
      "%APPDATA%\\soltask\\config.json on Windows)",
  },
  community: {
    type: "string",
    short: "c",
    placeholder: "ID",
    description: `Target community ID (default: ${ENV_COMMUNITY}, then saved config)`,
  },
  json: { type: "boolean", description: "Print machine-readable JSON" },
  "dry-run": { type: "boolean", description: "Show what would happen without changing anything" },
  "wait-live": { type: "boolean", description: "Wait for cold communities to catch up before returning status or data" },
  version: { type: "boolean", short: "V", description: "Print the version and exit" },
  help: { type: "boolean", short: "h", description: "Show help" },
};

export interface RunOverrides extends Partial<RuntimeIO> {
  stdout?: TextSink;
  stderr?: TextSink;
}

type ParseOptions = Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }>;

function toParseOptions(...groups: ReadonlyArray<Readonly<Record<string, OptionSpec>> | undefined>): ParseOptions {
  const result: ParseOptions = {};
  for (const group of groups) {
    for (const [name, spec] of Object.entries(group ?? {})) {
      result[name] = {
        type: spec.type,
        ...(spec.short === undefined ? {} : { short: spec.short }),
        ...(spec.multiple === true ? { multiple: true } : {}),
      };
    }
  }
  return result;
}

/** The first positional argument (the command or subcommand word) and where it sits, reading leniently past unknown options. */
function firstPositional(args: readonly string[], options: ParseOptions): { value: string; index: number } | undefined {
  const { tokens } = parseArgs({ args: [...args], options, strict: false, allowPositionals: true, tokens: true });
  for (const token of tokens) {
    if (token.kind === "positional") {
      return { value: token.value, index: token.index };
    }
    if (token.kind === "option-terminator") {
      break;
    }
  }
  return undefined;
}

const FULL_DASH_DRAFT_ID_RE = /^-[\w-]{15}$/;
const SINGLE_DASH_DRAFT_ID_RE = /^-[^-][\w-]{4,14}$/;
const NEGATIVE_NUMBER_RE = /^-\d/;

function without(args: readonly string[], index: number): string[] {
  return args.filter((_, position) => position !== index);
}

function buildOptionMaps(options: ParseOptions): {
  longTypes: Map<string, "boolean" | "string">;
  shortTypes: Map<string, "boolean" | "string">;
} {
  const longTypes = new Map<string, "boolean" | "string">();
  const shortTypes = new Map<string, "boolean" | "string">();
  for (const [name, spec] of Object.entries(options)) {
    longTypes.set(name, spec.type);
    if (spec.short !== undefined) {
      shortTypes.set(spec.short, spec.type);
    }
  }
  return { longTypes, shortTypes };
}

function isKnownOptionToken(
  token: string,
  longTypes: ReadonlyMap<string, "boolean" | "string">,
  shortTypes: ReadonlyMap<string, "boolean" | "string">,
): boolean {
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    return longTypes.has(name);
  }
  if (token.length === 2 && token.startsWith("-")) {
    return shortTypes.has(token[1] ?? "");
  }
  return false;
}

/**
 * Safely rewrites `["--opt", next]` to `["--opt=" + next]` ONLY for unambiguous non-flag values
 * (containing whitespace/newline, starting with a negative digit, or a 16-char dash draft ID for `--id`/`--draft-id`)
 * so typos like `--title --dryrun` or `--title -v` are never silently swallowed as values.
 */
function normalizeDashOptionValues(args: readonly string[], options: ParseOptions): string[] {
  const { longTypes, shortTypes } = buildOptionMaps(options);
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--") {
      normalized.push(...args.slice(i));
      break;
    }
    if (token.startsWith("--") && !token.includes("=")) {
      const name = token.slice(2);
      const kind = longTypes.get(name);
      if (kind === "string" && i + 1 < args.length) {
        const next = args[i + 1];
        if (next !== undefined) {
          const isUnambiguousValue =
            next.startsWith("-") &&
            next !== "--" &&
            !isKnownOptionToken(next, longTypes, shortTypes) &&
            (/\s/.test(next) ||
              NEGATIVE_NUMBER_RE.test(next) ||
              ((name === "id" || name === "draft-id") && FULL_DASH_DRAFT_ID_RE.test(next)));
          if (isUnambiguousValue) {
            normalized.push(`${token}=${next}`);
            i += 1;
            continue;
          }
          normalized.push(token, next);
          i += 1;
          continue;
        }
      }
    } else if (token.length === 2 && token.startsWith("-") && shortTypes.get(token[1] ?? "") === "string" && i + 1 < args.length) {
      const next = args[i + 1];
      if (next !== undefined) {
        normalized.push(token, next);
        i += 1;
        continue;
      }
    }
    normalized.push(token);
  }
  return normalized;
}

function isDashDraftIdToken(token: string): boolean {
  if (token.startsWith("--")) {
    return FULL_DASH_DRAFT_ID_RE.test(token) && /[A-Z0-9_]/.test(token);
  }
  return SINGLE_DASH_DRAFT_ID_RE.test(token);
}

/**
 * Extracts leading-dash base64url draft IDs/prefixes (`-…` or mixed-case/digit 16-char `--…`) as positionals before
 * strict `parseArgs`, stopping at `--` and skipping registered options (and never hijacking lowercase kebab `--flag`s).
 */
function extractDashDraftIds(
  args: readonly string[],
  options: ParseOptions,
): { args: string[]; draftIds: string[] } {
  const { longTypes, shortTypes } = buildOptionMaps(options);
  const filtered: string[] = [];
  const draftIds: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--") {
      filtered.push(...args.slice(i));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const kind = longTypes.get(name);
      if (kind !== undefined) {
        filtered.push(token);
        if (eq === -1 && kind === "string" && i + 1 < args.length) {
          const next = args[i + 1];
          if (next !== undefined) {
            filtered.push(next);
            i += 1;
          }
        }
        continue;
      }
      if (isDashDraftIdToken(token)) {
        draftIds.push(token);
        continue;
      }
      filtered.push(token);
      continue;
    }
    if (token.length === 2 && token.startsWith("-")) {
      const kind = shortTypes.get(token[1] ?? "");
      if (kind !== undefined) {
        filtered.push(token);
        if (kind === "string" && i + 1 < args.length) {
          const next = args[i + 1];
          if (next !== undefined) {
            filtered.push(next);
            i += 1;
          }
        }
        continue;
      }
    }
    if (isDashDraftIdToken(token)) {
      draftIds.push(token);
      continue;
    }
    filtered.push(token);
  }
  return { args: filtered, draftIds };
}

interface Parsed {
  path: CommandSpec[];
  spec: CommandSpec | undefined;
  values: Record<string, OptionValue>;
  positionals: string[];
  global: GlobalOptions;
  wantsVersion: boolean;
  wantsHelp: boolean;
}

function parseCommandLine(argv: readonly string[], registry: readonly CommandSpec[]): Parsed {
  const path: CommandSpec[] = [];
  let rest = [...argv];
  const first = firstPositional(rest, toParseOptions(GLOBAL_OPTIONS));
  if (first?.value === "help") {
    return parseCommandLine([...without(rest, first.index), "--help"], registry);
  }
  if (first !== undefined) {
    const command = registry.find((candidate) => candidate.name === first.value);
    if (command === undefined) {
      throw new CliError(`Unknown command: ${first.value}. Run '${PROGRAM} --help' to list the commands.`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    path.push(command);
    rest = without(rest, first.index);
    if (command.subcommands !== undefined) {
      const second = firstPositional(
        rest,
        toParseOptions(GLOBAL_OPTIONS, command.options, ...command.subcommands.map((candidate) => candidate.options)),
      );
      if (second !== undefined) {
        const sub = command.subcommands.find((candidate) => candidate.name === second.value);
        if (sub === undefined) {
          throw new CliError(`Unknown ${command.name} subcommand: ${second.value}`, { exitCode: EXIT_VALIDATION });
        }
        path.push(sub);
        rest = without(rest, second.index);
      }
    }
  }

  const spec = path[path.length - 1];
  const parseOpts = toParseOptions(GLOBAL_OPTIONS, ...path.map((step) => step.options));
  const normalizedArgs = normalizeDashOptionValues(rest, parseOpts);
  const expectsDraftId = path[0]?.name === "draft" && (spec?.positionals?.max ?? 0) > 0;
  const prepared = expectsDraftId ? extractDashDraftIds(normalizedArgs, parseOpts) : { args: normalizedArgs, draftIds: [] };
  let parsed;
  try {
    parsed = parseArgs({
      args: prepared.args,
      options: parseOpts,
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    const code = errorCode(err);
    const rawMessage = errorMessage(err);
    const message =
      code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
        ? oneLine(rawMessage).replace(/\s+/g, " ").trim()
        : oneLine(rawMessage.split(/\.\s+/)[0] ?? "Invalid arguments").trim();
    const unknownOption = code === "ERR_PARSE_ARGS_UNKNOWN_OPTION";
    const where = [PROGRAM, ...path.map((step) => step.name)].join(" ");
    throw new CliError(unknownOption ? `${message}. Run '${where} --help' to list its options.` : message, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const values = parsed.values as Record<string, OptionValue>;
  return {
    path,
    spec,
    values,
    positionals: [...parsed.positionals, ...prepared.draftIds],
    global: {
      server: typeof values["server"] === "string" ? values["server"] : undefined,
      config: typeof values["config"] === "string" ? values["config"] : undefined,
      community: typeof values["community"] === "string" ? values["community"] : undefined,
      json: values["json"] === true,
      dryRun: values["dry-run"] === true,
      waitLive: values["wait-live"] === true,
    },
    wantsVersion: values["version"] === true,
    wantsHelp: values["help"] === true,
  };
}

function checkChoices(path: readonly CommandSpec[], values: Readonly<Record<string, OptionValue>>): void {
  for (const step of path) {
    for (const [name, option] of Object.entries(step.options ?? {})) {
      const value = values[name];
      if (option.choices === undefined || value === undefined || typeof value === "boolean") {
        continue;
      }
      for (const item of typeof value === "string" ? [value] : value) {
        if (typeof item === "string" && !option.choices.includes(item)) {
          throw new CliError(`--${name} must be one of: ${option.choices.join(", ")} (got '${item}')`, {
            exitCode: EXIT_VALIDATION,
          });
        }
      }
    }
  }
}

function optionLine(name: string, spec: OptionSpec): [string, string] {
  const short = spec.short === undefined ? "" : `-${spec.short}, `;
  const value = spec.type === "string" ? ` ${spec.placeholder ?? "VALUE"}` : "";
  const notes = [
    ...(spec.choices === undefined ? [] : [`one of: ${spec.choices.join(", ")}`]),
    ...(spec.default === undefined ? [] : [`default: ${spec.default}`]),
  ];
  return [`${short}--${name}${value}`, notes.length === 0 ? spec.description : `${spec.description} (${notes.join("; ")})`];
}

function table(rows: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(0, ...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

function renderHelp(path: readonly CommandSpec[], registry: readonly CommandSpec[]): string {
  const lines: string[] = [];
  const spec = path[path.length - 1];
  if (spec === undefined) {
    lines.push(`${PROGRAM} ${VERSION}`, DESCRIPTION, "", `Usage: ${PROGRAM} [global options] <command> [command options]`, "", "Commands:");
    lines.push(
      ...table([
        ...registry.map((command): [string, string] => [command.name, command.summary]),
        ["help [command]", `Show help; the same as '${PROGRAM} <command> --help'`],
      ]),
    );
  } else {
    lines.push(`Usage: ${PROGRAM} [global options] ${spec.usage}`, "", spec.summary);
    if (spec.subcommands !== undefined) {
      lines.push("", "Subcommands:", ...table(spec.subcommands.map((sub): [string, string] => [sub.name, sub.summary])));
    }
    const own = path.flatMap((step) => Object.entries(step.options ?? {}));
    if (own.length > 0) {
      lines.push("", "Options:", ...table(own.map(([name, option]) => optionLine(name, option))));
    }
  }
  lines.push("", "Global options (accepted before or after the command):");
  lines.push(...table(Object.entries(GLOBAL_OPTIONS).map(([name, option]) => optionLine(name, option))));
  if (spec === undefined) {
    lines.push("", `Run '${PROGRAM} <command> --help' for the options of one command.`);
  }
  return lines.join("\n");
}

/** Builds a diagnostic hint explaining why no session credentials resolved for `serverUrl`. */
export function buildMissingAuthHint(cfg: Readonly<JsonObject>, serverUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  const hasCookieEnv = nonEmptyString(env[ENV_COOKIE]) !== undefined;
  const hasUnlockEnv = nonEmptyString(env[ENV_UNLOCK_KEY]) !== undefined;
  if (hasCookieEnv !== hasUnlockEnv) {
    return `(Both ${ENV_COOKIE} and ${ENV_UNLOCK_KEY} are required for cookie auth.)`;
  }
  if (hasCookieEnv && hasUnlockEnv) {
    return `(${ENV_COOKIE} must be formatted as name=value.)`;
  }
  const savedServer = nonEmptyString(cfg["server"]);
  if (!hasEnvCredentials(env) && hasSavedCredentials(cfg) && savedServer !== undefined) {
    if (!sameServerOrigin(serverUrl, savedServer)) {
      return `(A saved login exists for ${savedServer}, which has a different origin.)`;
    }
    if (!isWithinServerScope(serverUrl, savedServer)) {
      return `(A saved login exists for ${savedServer}, which has a different base path.)`;
    }
  }
  return undefined;
}

/**
 * Builds a concurrency-safe cookie renewal callback for config-backed cookie sessions.
 * Re-reads the config file immediately before saving and aborts silently if the user logged out,
 * switched accounts, or switched server origins in the meantime.
 */
export function createCookieRenewalHandler(
  configPath: string,
  serverUrl: string,
  session: SessionAuth | null,
  onUpdate?: (updated: JsonObject) => void,
): ((cookie: { name: string; value: string }, issuedAtMs?: number) => void) | undefined {
  if (session?.source !== "config" || session.mode !== "cookie") {
    return undefined;
  }
  const expectedUnlock = session.unlock;
  return (cookie: { name: string; value: string }, issuedAtMs?: number): void => {
    try {
      const updated = renewCookieIfMatching(
        configPath,
        { serverUrl, unlock: expectedUnlock },
        { name: cookie.name, value: cookie.value },
        issuedAtMs,
      );
      if (updated !== null) {
        onUpdate?.(updated);
      }
    } catch (err) {
      errOut(`Warning: could not persist renewed session cookie: ${stripControls(errorMessage(err))}`);
    }
  };
}

function makeContext(parsed: Parsed, io: RuntimeIO): CommandContext {
  const configPath = resolveConfigPath(parsed.global.config, { env: io.env, platform: io.platform });
  let config: JsonObject | undefined;
  let client: ApiClient | undefined;

  const lastString = (value: OptionValue): string | undefined => {
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const item: unknown = value[i];
        if (typeof item === "string") {
          return item;
        }
      }
      return undefined;
    }
    return undefined;
  };

  const ctx: CommandContext = {
    global: parsed.global,
    values: parsed.values,
    positionals: parsed.positionals,
    io,
    configPath,
    config: () => {
      config ??= loadConfig(configPath);
      return config;
    },
    community: () => resolveCommunity(parsed.global.community, ctx.config(), io.env),
    client: () => {
      if (client === undefined) {
        const cfg = ctx.config();
        const serverUrl = resolveServer(parsed.global.server, cfg, io.env);
        const session = resolveSession(cfg, serverUrl, io.env);
        const missingAuthHint = session === null ? buildMissingAuthHint(cfg, serverUrl, io.env) : undefined;
        const onCookieRenewed = createCookieRenewalHandler(configPath, serverUrl, session, (updated) => {
          config = updated;
        });
        const sseIdleTimeoutMs = resolveSseIdleTimeoutMs(io.env);
        const clientOpts: ApiClientOptions = {
          ...(io.sleepFn === undefined ? {} : { sleepFn: io.sleepFn }),
          ...(sseIdleTimeoutMs === undefined ? {} : { sseIdleTimeoutMs }),
          ...io.clientOptions,
          ...(missingAuthHint === undefined ? {} : { missingAuthHint }),
          ...(onCookieRenewed === undefined ? {} : { onCookieRenewed }),
        };
        client = new ApiClient(serverUrl, session, clientOpts);
      }
      return client;
    },
    flag: (name) => parsed.values[name] === true,
    opt: (name) => lastString(parsed.values[name]),
    optList: (name) => {
      const value = parsed.values[name];
      const items: readonly unknown[] = Array.isArray(value) ? (value as unknown[]) : [value];
      return items.filter((item): item is string => typeof item === "string");
    },
  };
  return ctx;
}

function isDebugEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env["SOLTASK_DEBUG"];
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function reportError(err: unknown, json: boolean, jsonl: boolean, io: RuntimeIO): number {
  let cliError: CliError;
  if (err instanceof CliError) {
    cliError = err;
  } else {
    const message = `Unexpected error: ${errorMessage(err)}`;
    cliError = new CliError(message, {
      exitCode: EXIT_RUNTIME,
      payload: { ok: false, error: "unexpected_error", message },
    });
    if (isDebugEnabled(io.env) && err instanceof Error && err.stack !== undefined) {
      errOut(stripControls(err.stack));
    }
  }
  if (jsonl) {
    emitJsonLine(errorToJson(cliError));
  } else if (json) {
    emitJson(errorToJson(cliError));
  } else {
    errOut(stripControls(cliError.message));
  }
  return cliError.exitCode;
}

async function execute(argv: readonly string[], io: RuntimeIO): Promise<number> {
  let json = argv.includes("--json");
  let jsonl =
    argv.includes("--jsonl") ||
    (json && firstPositional(argv, toParseOptions(GLOBAL_OPTIONS))?.value === "watch");
  try {
    const registry = buildRegistry();
    const parsed = parseCommandLine(argv, registry);
    json = parsed.global.json;
    jsonl = parsed.values["jsonl"] === true || (parsed.spec?.name === "watch" && json);
    if (parsed.wantsVersion) {
      if (json) {
        emitJson({ version: VERSION });
      } else {
        out(`${PROGRAM} ${VERSION}`);
      }
      return EXIT_OK;
    }
    if (parsed.wantsHelp || parsed.spec === undefined) {
      out(renderHelp(parsed.path, registry));
      return EXIT_OK;
    }
    const spec = parsed.spec;
    if (spec.handler === undefined) {
      const names = (spec.subcommands ?? []).map((sub) => sub.name).join(", ");
      throw new CliError(`'${spec.name}' needs a subcommand: ${names}`, { exitCode: EXIT_VALIDATION });
    }
    checkChoices(parsed.path, parsed.values);
    const { min, max } = spec.positionals ?? { min: 0, max: 0 };
    if (parsed.positionals.length < min || parsed.positionals.length > max) {
      throw new CliError(`Usage: ${PROGRAM} ${spec.usage}`, { exitCode: EXIT_VALIDATION });
    }
    const ctx = makeContext(parsed, io);
    const commandPath = parsed.path.map((step) => step.name).join(" ");
    if (commandPath !== SELF_UPDATE_COMMAND && commandPath !== SKILL_SYNC_COMMAND) {
      try {
        const outcome = await runSelfUpdate(
          {
            configPath: ctx.configPath,
            cwd: io.cwd,
            commandPath,
            dryRun: parsed.global.dryRun,
          },
          selfUpdateRuntimeFor(io, argv),
        );
        if (outcome.kind === "updated" && outcome.exitCode !== undefined) {
          return outcome.exitCode;
        }
      } catch {
        // Fail open: an unexpected updater fault must never block normal CLI commands.
      }
      try {
        runCachedSkillSync(
          {
            configPath: ctx.configPath,
            cwd: io.cwd,
            commandPath,
            dryRun: parsed.global.dryRun,
          },
          skillSyncRuntimeFor(io, argv),
        );
      } catch {
        // Fail open: an unexpected skill sync fault must never block normal CLI commands.
      }
    }
    return await spec.handler(ctx);
  } catch (err) {
    return reportError(err, json, jsonl, io);
  }
}

/**
 * Runs one command line and returns the exit code; it never throws and never calls `process.exit`.
 * `overrides` lets tests replace streams, environment, working directory, and transport seams.
 */
export async function runCli(argv: readonly string[], overrides: RunOverrides = {}): Promise<number> {
  const { stdout, stderr, ...ioOverrides } = overrides;
  const io: RuntimeIO = {
    stdin: process.stdin,
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    hostname,
    nodeVersion: process.versions.node,
    ...ioOverrides,
  };
  return withOutputSinks({ stdout: stdout ?? process.stdout, stderr: stderr ?? process.stderr }, () => execute(argv, io));
}
