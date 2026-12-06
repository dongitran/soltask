import { normalizeServerUrl, sameServerScope, saveConfig, withoutSessionFields } from "../config.js";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, out } from "../output.js";
import { nonEmptyString, oneLine, type JsonObject } from "../util.js";
import { PROGRAM } from "../version.js";

const UNSETTABLE_KEYS: ReadonlySet<string> = new Set(["community", "server"]);

type AuthMode = "cookie" | "bearer" | "none";

function detectSavedAuthMode(cfg: Readonly<JsonObject>): AuthMode {
  const hasCookie =
    nonEmptyString(cfg["cookie_name"]) !== undefined &&
    nonEmptyString(cfg["cookie_value"]) !== undefined &&
    nonEmptyString(cfg["unlock"]) !== undefined;
  if (hasCookie) {
    return "cookie";
  }
  if (nonEmptyString(cfg["token"]) !== undefined) {
    return "bearer";
  }
  return "none";
}

/** `config show`: displays non-sensitive local CLI configuration without printing session secrets. */
export function cmdConfigShow(ctx: CommandContext): Promise<number> {
  const cfg = ctx.config();
  const server = nonEmptyString(cfg["server"]) ?? null;
  const community = nonEmptyString(cfg["community"]) ?? null;
  const pubkey = nonEmptyString(cfg["pubkey"]) ?? null;
  const authMode = detectSavedAuthMode(cfg);
  const savedAt = nonEmptyString(cfg["saved_at"]) ?? null;

  if (ctx.global.json) {
    emitJson({
      config_path: ctx.configPath,
      server,
      community,
      pubkey,
      auth_mode: authMode,
      saved_at: savedAt,
    });
    return Promise.resolve(EXIT_OK);
  }

  out(`Config: ${displayText(ctx.configPath)}`);
  out(`Server: ${server === null ? "(not set)" : displayText(server)}`);
  out(`Community: ${community === null ? "(not set)" : displayText(community)}`);
  out(`Pubkey: ${pubkey === null ? "(not set)" : displayText(pubkey)}`);
  out(`Auth mode: ${authMode}`);
  out(`Saved at: ${savedAt === null ? "(not set)" : displayText(savedAt)}`);
  return Promise.resolve(EXIT_OK);
}

/** `config set <KEY> <VALUE>`: sets `community` or `server` in the local config file. */
export function cmdConfigSet(ctx: CommandContext): Promise<number> {
  const key = (ctx.positionals[0] ?? "").trim().toLowerCase();
  const rawValue = ctx.positionals[1] ?? "";

  let value: string;
  if (key === "community") {
    const trimmed = rawValue.trim();
    if (trimmed === "" || oneLine(trimmed) !== trimmed || /\s/.test(trimmed)) {
      throw new CliError("Community ID must be a non-empty value without whitespace or control characters.", {
        exitCode: EXIT_VALIDATION,
      });
    }
    value = trimmed;
  } else if (key === "server") {
    if (rawValue.trim() === "") {
      throw new CliError("Server URL cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    value = normalizeServerUrl(rawValue);
  } else {
    throw new CliError(`Unsupported config key '${key}'. Supported keys: community, server.`, {
      exitCode: EXIT_VALIDATION,
    });
  }

  const cfg = ctx.config();
  const previous = nonEmptyString(cfg[key]) ?? null;
  const isServer = key === "server";
  const scopeChanged = isServer && previous !== null && !sameServerScope(previous, value);
  const shouldClearSession = isServer && (previous === null || !sameServerScope(previous, value));
  const { config: stripped, removed: sessionCleared } = shouldClearSession
    ? withoutSessionFields(cfg)
    : { config: { ...cfg }, removed: false };
  const communityCleared = scopeChanged && Object.hasOwn(stripped, "community");
  const previousCommunity = communityCleared ? nonEmptyString(cfg["community"]) : undefined;
  if (communityCleared) {
    delete stripped["community"];
  }
  const serverClearFields = isServer
    ? { session_cleared: sessionCleared, community_cleared: communityCleared }
    : {};

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "config.set",
      config_path: ctx.configPath,
      key,
      value,
      previous,
      ...serverClearFields,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would set ${key}=${displayText(value)} in ${displayText(ctx.configPath)}.`);
      if (sessionCleared) {
        out(
          `Dry run: would clear saved session${previous === null ? "" : ` for ${displayText(previous)}`}; run '${PROGRAM} login' for ${displayText(value)}.`,
        );
      }
      if (communityCleared) {
        out(
          `Dry run: would clear saved community${previousCommunity === undefined ? "" : ` '${displayText(previousCommunity)}'`}.`,
        );
      }
    }
    return Promise.resolve(EXIT_OK);
  }

  const nextCfg: JsonObject = { ...stripped, [key]: value };
  saveConfig(ctx.configPath, nextCfg);

  if (ctx.global.json) {
    emitJson({
      ok: true,
      config_path: ctx.configPath,
      key,
      value,
      previous,
      ...serverClearFields,
    });
  } else {
    out(`Set ${key}=${displayText(value)} in ${displayText(ctx.configPath)}.`);
    if (sessionCleared) {
      out(
        `Cleared saved session${previous === null ? "" : ` for ${displayText(previous)}`}; run '${PROGRAM} login' for ${displayText(value)}.`,
      );
    }
    if (communityCleared) {
      out(`Cleared saved community${previousCommunity === undefined ? "" : ` '${displayText(previousCommunity)}'`}.`);
    }
  }
  return Promise.resolve(EXIT_OK);
}

/** `config unset <KEY>`: removes `community` or `server` (and any server-bound session/community) from the local config file. */
export function cmdConfigUnset(ctx: CommandContext): Promise<number> {
  const key = (ctx.positionals[0] ?? "").trim().toLowerCase();
  if (!UNSETTABLE_KEYS.has(key)) {
    throw new CliError(`Unsupported config key '${key}'. Supported keys for unset: community, server.`, {
      exitCode: EXIT_VALIDATION,
    });
  }

  const cfg = ctx.config();
  const isServer = key === "server";
  const existed = Object.hasOwn(cfg, key);
  const previous = nonEmptyString(cfg[key]) ?? null;
  const { config: stripped, removed: sessionCleared } = isServer
    ? withoutSessionFields(cfg)
    : { config: { ...cfg }, removed: false };
  const communityCleared = isServer && Object.hasOwn(stripped, "community");
  const previousCommunity = communityCleared ? nonEmptyString(cfg["community"]) : undefined;
  if (communityCleared) {
    delete stripped["community"];
  }
  delete stripped[key];
  const serverClearFields = isServer
    ? { session_cleared: sessionCleared, community_cleared: communityCleared }
    : {};

  if (ctx.global.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "config.unset",
      config_path: ctx.configPath,
      key,
      removed: existed,
      previous,
      ...serverClearFields,
    };
    if (ctx.global.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would unset ${key} in ${displayText(ctx.configPath)}.`);
      if (sessionCleared) {
        out(`Dry run: would clear saved session${previous !== null ? ` for ${displayText(previous)}` : ""}.`);
      }
      if (communityCleared) {
        out(
          `Dry run: would clear saved community${previousCommunity === undefined ? "" : ` '${displayText(previousCommunity)}'`}.`,
        );
      }
    }
    return Promise.resolve(EXIT_OK);
  }

  if (existed || sessionCleared || communityCleared) {
    saveConfig(ctx.configPath, stripped);
  }

  if (ctx.global.json) {
    emitJson({
      ok: true,
      config_path: ctx.configPath,
      key,
      removed: existed,
      previous,
      ...serverClearFields,
    });
  } else {
    if (existed) {
      out(`Unset ${key} in ${displayText(ctx.configPath)}.`);
    } else {
      out(`Config key '${key}' was not set.`);
    }
    if (sessionCleared) {
      out(`Cleared saved session${previous !== null ? ` for ${displayText(previous)}` : ""}.`);
    }
    if (communityCleared) {
      out(`Cleared saved community${previousCommunity === undefined ? "" : ` '${displayText(previousCommunity)}'`}.`);
    }
  }
  return Promise.resolve(EXIT_OK);
}

const configSubcommands: readonly CommandSpec[] = [
  {
    name: "show",
    summary: "Show saved CLI configuration without printing session secrets",
    usage: "config show",
    positionals: { min: 0, max: 0 },
    handler: cmdConfigShow,
  },
  {
    name: "set",
    summary: "Set default community or server URL in local config",
    usage: "config set <community|server> <VALUE>",
    positionals: { min: 2, max: 2 },
    handler: cmdConfigSet,
  },
  {
    name: "unset",
    summary: "Remove default community or server URL from local config",
    usage: "config unset <community|server>",
    positionals: { min: 1, max: 1 },
    handler: cmdConfigUnset,
  },
];

export const configCommands: readonly CommandSpec[] = [
  {
    name: "config",
    summary: "Inspect or update local CLI configuration (show, set, unset)",
    usage: "config <show|set|unset>",
    subcommands: configSubcommands,
  },
];
