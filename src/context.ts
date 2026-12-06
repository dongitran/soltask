import type { ApiClient, ApiClientOptions } from "./client.js";
import type { SelfUpdateRuntime } from "./self-update/run.js";
import type { SkillSyncRuntime } from "./skills/sync.js";
import type { JsonObject } from "./util.js";

export type InputStream = NodeJS.ReadableStream & { isTTY?: boolean };

export interface GlobalOptions {
  server: string | undefined;
  config: string | undefined;
  community: string | undefined;
  json: boolean;
  dryRun: boolean;
  waitLive: boolean;
}

/** Everything a command reads from the machine it runs on; tests substitute each piece. */
export interface RuntimeIO {
  stdin: InputStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  platform: NodeJS.Platform;
  hostname: () => string;
  nodeVersion: string;
  clientOptions?: ApiClientOptions;
  /** Test seam: how `--wait-live` or retry loops sleep. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test seam: overrides for automatic and manual self-update runtime dependencies. */
  selfUpdate?: Partial<SelfUpdateRuntime>;
  /** Test seam: overrides for automatic and explicit skill sync runtime dependencies. */
  skillSync?: Partial<SkillSyncRuntime>;
}

export type OptionValue = string | boolean | readonly (string | boolean)[] | undefined;

export interface OptionSpec {
  type: "boolean" | "string";
  short?: string;
  multiple?: boolean;
  description: string;
  /** Name of the value in help, e.g. `PATH`. */
  placeholder?: string;
  /** The only values accepted, checked for every string option that declares them; `--help` lists them. */
  choices?: readonly string[];
  /** What is used when the option is left out, as `--help` shows it. */
  default?: string;
}

export interface CommandContext {
  global: GlobalOptions;
  values: Readonly<Record<string, OptionValue>>;
  positionals: readonly string[];
  io: RuntimeIO;
  configPath: string;
  /** The saved config, read on first use. Throws a `CliError` when the file cannot be used. */
  config(): JsonObject;
  /** An API client for the resolved server and session, built on first use. */
  client(): ApiClient;
  /** Resolved default community (`--community`, `SOLTASK_COMMUNITY`, then saved config `community`). */
  community(): string | undefined;
  flag(name: string): boolean;
  opt(name: string): string | undefined;
  optList(name: string): string[];
}

export type CommandHandler = (ctx: CommandContext) => Promise<number>;

export interface CommandSpec {
  name: string;
  summary: string;
  /** Usage after the program name, e.g. `login [--nsec-stdin | --nsec-file PATH | --nsec VALUE]`. */
  usage: string;
  options?: Readonly<Record<string, OptionSpec>>;
  /** Positional arguments after the command (and its subcommand): how few and how many. */
  positionals?: { min: number; max: number };
  /** A command with subcommands is only a namespace; each subcommand carries its own options and handler. */
  subcommands?: readonly CommandSpec[];
  handler?: CommandHandler;
}
