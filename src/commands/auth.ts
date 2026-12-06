import { statSync } from "node:fs";
import { resolve } from "node:path";
import { ApiClient, type ApiClientOptions } from "../client.js";
import { buildMissingAuthHint, createCookieRenewalHandler } from "../cli.js";
import {
  COOKIE_NAME_RE,
  ENV_NSEC,
  ENV_SERVER,
  SESSION_CONFIG_KEYS,
  configPermWarning,
  hasEnvCredentials,
  hasSavedCredentials,
  inspectConfigFile,
  isNonLoopbackHttp,
  isSafeCookieValue,
  isSafeHeaderValue,
  isWithinServerScope,
  loadConfig,
  normalizeServerUrl,
  resolveServer,
  resolveSession,
  sameServerScope,
  saveConfig,
  withoutSessionFields,
  type CookieSessionAuth,
} from "../config.js";
import type { CommandContext, CommandSpec, InputStream, OptionSpec } from "../context.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { readUtf8File } from "../fsutil.js";
import { displayText, emitJson, errOut, formatTable, out } from "../output.js";
import type { CommunityView, MeCommunity, MeProfile, MeResponse } from "../types.js";
import { errorMessage, isObject, nonEmptyString, stripControls, utcNowIso, type JsonObject } from "../util.js";
import { PROGRAM, PROTOCOL_VERSION } from "../version.js";

const MIN_NODE_MAJOR = 22;
const MAX_SECRET_BYTES = 4096;

async function readSecretFromStdin(stream: InputStream, maxBytes: number = MAX_SECRET_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CliError(`Stdin secret exceeds the ${maxBytes}-byte limit.`, { exitCode: EXIT_VALIDATION });
    }
    chunks.push(buf);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).trim();
  } catch {
    throw new CliError("Stdin secret is not valid UTF-8.", { exitCode: EXIT_VALIDATION });
  }
}

function readSecretFromFile(ctx: CommandContext, rawPath: string): string {
  const resolvedPath = resolve(ctx.io.cwd, rawPath.trim());
  const content = readUtf8File(resolvedPath, MAX_SECRET_BYTES, ctx.io.platform).trim();
  if (ctx.io.platform !== "win32") {
    try {
      const mode = statSync(resolvedPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        errOut(
          `Warning: secret key file ${displayText(resolvedPath)} has loose permissions (0${mode.toString(8)}); run chmod 600 on it.`,
        );
      }
    } catch {
      // Best-effort permission check after reading.
    }
  }
  return content;
}

type NsecSource = "nsec-stdin" | "nsec-file" | "nsec-flag" | "env";

function selectNsecSource(ctx: CommandContext): { source: NsecSource; filePath?: string; flagValue?: string; envValue?: string } {
  const fromStdin = ctx.flag("nsec-stdin");
  const filePath = ctx.opt("nsec-file");
  const flagValue = ctx.opt("nsec");
  const explicitCount = (fromStdin ? 1 : 0) + (filePath !== undefined ? 1 : 0) + (flagValue !== undefined ? 1 : 0);
  if (explicitCount > 1) {
    throw new CliError("Pass only one of --nsec-stdin, --nsec-file, or --nsec.", { exitCode: EXIT_VALIDATION });
  }
  if (fromStdin) {
    return { source: "nsec-stdin" };
  }
  if (filePath !== undefined) {
    if (filePath.trim() === "") {
      throw new CliError("--nsec-file requires a file path.", { exitCode: EXIT_VALIDATION });
    }
    return { source: "nsec-file", filePath };
  }
  if (flagValue !== undefined) {
    return { source: "nsec-flag", flagValue };
  }
  const envValue = nonEmptyString(ctx.io.env[ENV_NSEC]);
  if (envValue !== undefined) {
    return { source: "env", envValue };
  }
  throw new CliError(
    `Provide a secret key via --nsec-stdin, --nsec-file PATH, --nsec VALUE, or ${ENV_NSEC}.`,
    { exitCode: EXIT_VALIDATION },
  );
}

function normalizeProfile(raw: unknown, label: string): MeProfile {
  if (!isObject(raw)) {
    throw new CliError(`Unexpected ${label} response: "profile" must be an object.`, { exitCode: EXIT_RUNTIME });
  }
  return {
    name: nonEmptyString(raw["name"]) ?? null,
    picture: nonEmptyString(raw["picture"]) ?? null,
  };
}

function validateMeResponse(me: MeResponse): { pubkey: string; profile: MeProfile; communities: MeCommunity[] } {
  const pubkey = nonEmptyString(me.pubkey);
  if (pubkey === undefined || !Array.isArray(me.communities)) {
    throw new CliError('Unexpected /api/me response: "pubkey" or "communities" is missing.', { exitCode: EXIT_RUNTIME });
  }
  const profile = normalizeProfile(me.profile, "/api/me");
  return { pubkey, profile, communities: me.communities };
}

/** `login` / `auth login`: sends `nsec` once to `POST /api/session` and stores only the issued session cookie + unlock key. */
export async function cmdLogin(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const cfg = ctx.config();
  const serverUrl = resolveServer(g.server, cfg, io.env);
  if (g.community?.trim() === "") {
    throw new CliError("--community cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  const requestedCommunity = nonEmptyString(g.community);
  if (isNonLoopbackHttp(serverUrl)) {
    errOut(
      `Warning: logging in over unencrypted HTTP (${serverUrl}); secret keys and session credentials travel in cleartext. Prefer HTTPS.`,
    );
  }

  const chosen = selectNsecSource(ctx);

  if (g.dryRun) {
    if (chosen.source === "nsec-file" && chosen.filePath !== undefined) {
      const content = readSecretFromFile(ctx, chosen.filePath);
      if (content === "") {
        throw new CliError(`Secret key file ${chosen.filePath} is empty.`, { exitCode: EXIT_VALIDATION });
      }
    } else if (chosen.source === "nsec-flag" && (chosen.flagValue ?? "").trim() === "") {
      throw new CliError("--nsec cannot be empty.", { exitCode: EXIT_VALIDATION });
    }
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "login",
      server: serverUrl,
      nsec_source: chosen.source,
      config_path: ctx.configPath,
      ...(requestedCommunity === undefined ? {} : { community: requestedCommunity }),
    };
    if (g.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would log in to ${displayText(serverUrl)} using ${chosen.source}.`);
      out(`Dry run: would save the session in ${displayText(ctx.configPath)}; nothing was sent.`);
    }
    return EXIT_OK;
  }

  let nsec: string;
  switch (chosen.source) {
    case "nsec-stdin":
      nsec = await readSecretFromStdin(io.stdin);
      break;
    case "nsec-file":
      nsec = readSecretFromFile(ctx, chosen.filePath ?? "");
      break;
    case "nsec-flag":
      nsec = (chosen.flagValue ?? "").trim();
      break;
    case "env":
      nsec = chosen.envValue ?? "";
      break;
  }
  if (nsec === "") {
    throw new CliError("Secret key (nsec) cannot be empty.", { exitCode: EXIT_VALIDATION });
  }

  const anonymous = new ApiClient(serverUrl, null, io.clientOptions);
  const { data, cookie } = await anonymous.signIn(nsec);

  if (cookie === null || cookie.cleared || cookie.name === "" || cookie.value === "") {
    throw new CliError("Unexpected login response: session Set-Cookie header is missing.", { exitCode: EXIT_RUNTIME });
  }
  if (!COOKIE_NAME_RE.test(cookie.name) || !isSafeCookieValue(cookie.value)) {
    throw new CliError("Unexpected login response: session cookie contains disallowed HTTP header characters.", {
      exitCode: EXIT_RUNTIME,
    });
  }
  if (typeof data.unlock !== "string" || data.unlock.trim() === "") {
    throw new CliError('Unexpected login response: "unlock" is missing.', { exitCode: EXIT_RUNTIME });
  }
  if (!isSafeHeaderValue(data.unlock)) {
    throw new CliError('Unexpected login response: "unlock" contains disallowed HTTP header characters.', {
      exitCode: EXIT_RUNTIME,
    });
  }
  const unlock = data.unlock;
  const pubkey = nonEmptyString(data.pubkey);
  if (pubkey === undefined) {
    throw new CliError('Unexpected login response: "pubkey" is missing.', { exitCode: EXIT_RUNTIME });
  }
  const profile = normalizeProfile(data.profile, "login");
  if (!Array.isArray(data.communities)) {
    throw new CliError('Unexpected login response: "communities" is missing.', { exitCode: EXIT_RUNTIME });
  }
  const communities = data.communities;

  const rollbackSession: CookieSessionAuth = {
    mode: "cookie",
    source: "config",
    cookieName: cookie.name,
    cookieValue: cookie.value,
    unlock,
  };

  if (requestedCommunity !== undefined && !communities.some((c) => c.id === requestedCommunity)) {
    await new ApiClient(serverUrl, rollbackSession, io.clientOptions).signOut().catch(() => undefined);
    const available = communities.map((c) => c.id).join(", ");
    throw new CliError(
      `Community '${requestedCommunity}' is not in your accessible communities${available !== "" ? ` (${available})` : ""}.`,
      { exitCode: EXIT_VALIDATION },
    );
  }

  let persistedCommunity: string | undefined;
  try {
    const latestCfg = loadConfig(ctx.configPath);
    const oldServer = nonEmptyString(latestCfg["server"]);
    const saved: JsonObject = {
      ...latestCfg,
      server: serverUrl,
      cookie_name: cookie.name,
      cookie_value: cookie.value,
      unlock,
      pubkey,
      profile,
      communities,
      saved_at: utcNowIso(),
    };
    if (requestedCommunity !== undefined) {
      saved["community"] = requestedCommunity;
    } else if (oldServer !== undefined && !sameServerScope(oldServer, serverUrl)) {
      const staleCommunity = nonEmptyString(saved["community"]);
      if (staleCommunity !== undefined && !communities.some((c) => c.id === staleCommunity)) {
        delete saved["community"];
      }
    }
    delete saved["token"];
    delete saved["nsec"];

    saveConfig(ctx.configPath, saved);
    persistedCommunity = nonEmptyString(saved["community"]);
  } catch (err) {
    await new ApiClient(serverUrl, rollbackSession, io.clientOptions).signOut().catch(() => undefined);
    throw err;
  }
  const summary: JsonObject = {
    ok: true,
    server: serverUrl,
    pubkey,
    profile,
    communities,
    config_path: ctx.configPath,
    ...(persistedCommunity === undefined ? {} : { community: persistedCommunity }),
  };
  if (g.json) {
    emitJson(summary);
  } else {
    const displayName = profile.name ?? pubkey.slice(0, 12);
    out(`Logged in as ${displayText(displayName)} (${displayText(pubkey.slice(0, 12))}…) on ${displayText(serverUrl)}`);
    if (communities.length > 0) {
      const list = communities.map((c) => `${displayText(c.id)} (${displayText(c.role)})`).join(", ");
      out(`Communities: ${list}`);
    }
    if (persistedCommunity !== undefined) {
      out(`Default community: ${displayText(persistedCommunity)}`);
    }
    out(`Saved config: ${displayText(ctx.configPath)}`);
    const warning = configPermWarning(ctx.configPath, io.platform);
    if (warning !== null) {
      errOut(`Note: ${stripControls(warning)}`);
    }
  }
  return EXIT_OK;
}

/** `logout` / `auth logout`: signs out on the server (`DELETE /api/session`) and clears saved session fields. */
export async function cmdLogout(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const localOnly = ctx.flag("local");
  const cfg = ctx.config();
  const rawServer = nonEmptyString(g.server) ?? nonEmptyString(io.env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  const serverUrl = rawServer === undefined ? null : normalizeServerUrl(rawServer);
  const envCreds = hasEnvCredentials(io.env);
  const session = serverUrl === null ? null : resolveSession(cfg, serverUrl, io.env);
  const savedServer = nonEmptyString(cfg["server"]);
  const clearsSavedLogin =
    !envCreds && (serverUrl === null || (savedServer !== undefined && isWithinServerScope(serverUrl, savedServer)));
  const hasSavedSessionFields = SESSION_CONFIG_KEYS.some((key) => key in cfg);

  if (g.dryRun) {
    const info = {
      ok: true,
      dry_run: true,
      server: serverUrl,
      would_revoke_server: !localOnly && session !== null && serverUrl !== null,
      would_clear_config: clearsSavedLogin && hasSavedSessionFields,
    };
    if (g.json) {
      emitJson(info);
    } else {
      out(
        `Dry run: would logout on ${serverUrl ?? "local config"} ` +
          `(revoke_server=${String(info.would_revoke_server)}, clear_config=${String(info.would_clear_config)}).`,
      );
    }
    return EXIT_OK;
  }

  let serverRevoked = false;
  let note = "";
  if (localOnly) {
    note =
      session !== null || (clearsSavedLogin && hasSavedSessionFields)
        ? "Skipped server sign-out (--local); the session may remain active on the server until expiry."
        : "No active session configured.";
  } else if (session !== null && serverUrl !== null) {
    const client = new ApiClient(serverUrl, session, io.clientOptions);
    try {
      const { revoked } = await client.signOut();
      if (revoked) {
        serverRevoked = true;
      } else {
        note = "Session was already expired or signed out on the server.";
      }
    } catch (err) {
      if (err instanceof CliError && clearsSavedLogin && hasSavedSessionFields) {
        throw new CliError(`${err.message} Pass --local to clear the saved login locally without contacting the server.`, {
          exitCode: err.exitCode,
          payload: err.payload,
          retryable: err.retryable,
          retryAfter: err.retryAfter,
        });
      }
      throw err;
    }
  } else {
    note = "No active session configured.";
  }

  const expectedUnlock = session?.source === "config" && session.mode === "cookie" ? session.unlock : undefined;
  const expectedToken = session?.source === "config" && session.mode === "bearer" ? session.token : undefined;

  let configCleared = false;
  if (clearsSavedLogin) {
    const latestCfg = loadConfig(ctx.configPath);
    let canClear = localOnly;
    let newerSessionDetected = false;
    if (!canClear) {
      const diskServer = nonEmptyString(latestCfg["server"]);
      const diskUnlock = nonEmptyString(latestCfg["unlock"]);
      const diskToken = nonEmptyString(latestCfg["token"]);
      const serverStillMatches =
        serverUrl === null || diskServer === undefined || isWithinServerScope(serverUrl, diskServer);
      if (!serverStillMatches && hasSavedCredentials(latestCfg)) {
        newerSessionDetected = true;
      } else if (expectedUnlock !== undefined) {
        if (diskUnlock === expectedUnlock) {
          canClear = true;
        } else if (hasSavedCredentials(latestCfg)) {
          newerSessionDetected = true;
        }
      } else if (expectedToken !== undefined) {
        if (diskToken === expectedToken && diskUnlock === undefined) {
          canClear = true;
        } else if (hasSavedCredentials(latestCfg)) {
          newerSessionDetected = true;
        }
      } else if (hasSavedCredentials(latestCfg)) {
        newerSessionDetected = true;
      } else {
        canClear = true;
      }
    }
    if (canClear) {
      const { config, removed } = withoutSessionFields(latestCfg);
      if (removed) {
        saveConfig(ctx.configPath, config);
        configCleared = true;
      }
    } else if (newerSessionDetected) {
      const preservedNote = "A newer session was saved while logging out; local config preserved.";
      note = note === "" ? preservedNote : `${note} ${preservedNote}`;
    }
  }

  const result: JsonObject = { ok: true, server_revoked: serverRevoked, config_cleared: configCleared };
  if (note !== "") {
    result["note"] = note;
  }
  if (g.json) {
    emitJson(result);
  } else if (serverRevoked && configCleared) {
    out("Logged out; server session ended and local config cleared.");
  } else if (serverRevoked) {
    out(
      note !== ""
        ? `Logged out; server session ended. ${note}`
        : "Logged out; server session ended (local config left intact).",
    );
  } else {
    out(`Logged out locally. ${note}`.trim());
  }
  return EXIT_OK;
}

/** `whoami` / `auth whoami`: displays the signed-in profile, pubkey, and communities from `GET /api/me`. */
export async function cmdWhoami(ctx: CommandContext): Promise<number> {
  const client = ctx.client();
  const me = await client.me();
  const validated = validateMeResponse(me);

  if (ctx.global.json) {
    emitJson({ server: client.serverUrl, ...me, profile: validated.profile });
    return EXIT_OK;
  }

  out(`Name: ${displayText(validated.profile.name ?? "(unnamed)")}`);
  out(`Pubkey: ${displayText(validated.pubkey)}`);
  out(`Server: ${displayText(client.serverUrl)}`);
  if (validated.communities.length === 0) {
    out("Communities: (none)");
  } else {
    out("");
    out(
      formatTable(
        ["COMMUNITY", "ROLE", "RELAY"],
        validated.communities.map((community) => [community.id, community.role, community.relay]),
      ),
    );
  }
  return EXIT_OK;
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function printDoctorChecks(checks: readonly DoctorCheck[]): void {
  for (const check of checks) {
    out(`[${check.ok ? "PASS" : "FAIL"}] ${check.name}: ${displayText(check.detail)}`);
  }
}

/** `doctor` / `auth doctor`: checks Node version, config permissions, server URL, session, and community sync status. */
export async function cmdDoctor(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const checks: DoctorCheck[] = [];
  let exitCode = EXIT_OK;

  const major = Number(io.nodeVersion.split(".")[0]);
  const nodeOk = Number.isFinite(major) && major >= MIN_NODE_MAJOR;
  checks.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk ? io.nodeVersion : `${io.nodeVersion} (${PROGRAM} needs Node ${MIN_NODE_MAJOR} or newer)`,
  });
  if (!nodeOk) {
    exitCode = EXIT_RUNTIME;
  }

  const perms = inspectConfigFile(ctx.configPath, io.platform);
  checks.push({ name: "config_perms", ok: perms.ok, detail: perms.detail });
  if (!perms.ok) {
    exitCode = EXIT_RUNTIME;
  }

  let cfg: JsonObject = {};
  try {
    cfg = ctx.config();
  } catch (err) {
    checks.push({ name: "config", ok: false, detail: err instanceof CliError ? err.message : errorMessage(err) });
    exitCode = EXIT_RUNTIME;
  }

  const rawServer = nonEmptyString(g.server) ?? nonEmptyString(io.env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  if (rawServer === undefined) {
    checks.push({ name: "server_url", ok: false, detail: "Not configured" });
    if (g.json) {
      emitJson({ ok: false, checks });
    } else {
      printDoctorChecks(checks);
    }
    return EXIT_AUTH;
  }

  let serverUrl: string;
  try {
    serverUrl = normalizeServerUrl(rawServer);
  } catch (err) {
    checks.push({ name: "server_url", ok: false, detail: err instanceof CliError ? err.message : errorMessage(err) });
    if (g.json) {
      emitJson({ ok: false, checks });
    } else {
      printDoctorChecks(checks);
    }
    return err instanceof CliError ? err.exitCode : EXIT_RUNTIME;
  }

  const cleartext = isNonLoopbackHttp(serverUrl);
  checks.push({
    name: "server_url",
    ok: true,
    detail: cleartext ? `${serverUrl} (warning: cleartext HTTP)` : serverUrl,
  });

  const session = resolveSession(cfg, serverUrl, io.env);
  if (cleartext && session === null) {
    errOut(`Warning: server URL uses unencrypted HTTP (${serverUrl}); credentials travel in cleartext. Prefer HTTPS.`);
  }

  const onCookieRenewed = createCookieRenewalHandler(ctx.configPath, serverUrl, session);
  const clientOpts: ApiClientOptions = {
    ...(io.sleepFn === undefined ? {} : { sleepFn: io.sleepFn }),
    ...io.clientOptions,
    ...(onCookieRenewed === undefined ? {} : { onCookieRenewed }),
  };
  const client = new ApiClient(serverUrl, session, clientOpts);

  let communitiesResult: CommunityView[] | undefined;
  if (session === null) {
    const hint = buildMissingAuthHint(cfg, serverUrl, io.env);
    checks.push({ name: "auth", ok: false, detail: `No session configured${hint === undefined ? "" : ` ${hint}`}` });
    exitCode = EXIT_AUTH;
  } else {
    let authOk = false;
    try {
      const me = await client.me();
      const validated = validateMeResponse(me);
      const who = validated.profile.name ?? validated.pubkey.slice(0, 12);
      checks.push({ name: "auth", ok: true, detail: `${who} (${validated.pubkey.slice(0, 12)}…, mode=${session.mode})` });
      authOk = true;
    } catch (err) {
      if (!(err instanceof CliError)) {
        throw err;
      }
      checks.push({ name: "auth", ok: false, detail: err.message });
      exitCode = err.exitCode === EXIT_AUTH ? EXIT_AUTH : Math.max(exitCode, err.exitCode);
    }

    if (authOk) {
      try {
        if (g.waitLive) {
          const waited = await client.waitUntilLive();
          communitiesResult = waited.communities;
        } else {
          communitiesResult = await client.communities();
        }
        const summary =
          communitiesResult.length === 0
            ? "none (no communities configured)"
            : communitiesResult.map((c) => `${c.id}=${c.status} (lag ${c.lagSeconds}s)`).join(", ");
        const allLive = communitiesResult.length > 0 && communitiesResult.every((c) => c.status === "live");
        checks.push({ name: "communities", ok: allLive, detail: summary });
        if (!allLive) {
          exitCode = Math.max(exitCode, EXIT_RUNTIME);
        }
      } catch (err) {
        if (!(err instanceof CliError)) {
          throw err;
        }
        checks.push({ name: "communities", ok: false, detail: err.message });
        exitCode = Math.max(exitCode, err.exitCode);
      }
    }
  }

  if (client.requiredProtocolVersion !== null) {
    checks.push({
      name: "protocol",
      ok: false,
      detail: `server requires CLI protocol v${client.requiredProtocolVersion} (this ${PROGRAM} implements v${PROTOCOL_VERSION}); upgrade ${PROGRAM}`,
    });
    exitCode = Math.max(exitCode, EXIT_RUNTIME);
  }

  const overallOk = checks.every((check) => check.ok) && exitCode === EXIT_OK;
  if (g.json) {
    emitJson({
      ok: overallOk,
      checks,
      ...(communitiesResult === undefined ? {} : { communities: communitiesResult }),
    });
  } else {
    printDoctorChecks(checks);
  }
  return exitCode;
}

const LOGIN_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  "nsec-stdin": { type: "boolean", description: "Read the Nostr secret key (nsec) from stdin" },
  "nsec-file": { type: "string", placeholder: "PATH", description: "Read the Nostr secret key (nsec) from a file" },
  nsec: { type: "string", placeholder: "VALUE", description: "Nostr secret key (prefer --nsec-stdin or --nsec-file)" },
};

const LOGOUT_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  local: { type: "boolean", description: "Skip server sign-out and clear only the saved local login" },
};

const loginSubcommand: CommandSpec = {
  name: "login",
  summary: "Sign in with an nsec and store the issued session cookie and unlock key",
  usage: "auth login [--nsec-stdin | --nsec-file PATH | --nsec VALUE]",
  options: LOGIN_OPTIONS,
  positionals: { min: 0, max: 0 },
  handler: cmdLogin,
};

const logoutSubcommand: CommandSpec = {
  name: "logout",
  summary: "End the current session on the server and clear the saved login",
  usage: "auth logout [--local]",
  options: LOGOUT_OPTIONS,
  positionals: { min: 0, max: 0 },
  handler: cmdLogout,
};

const whoamiSubcommand: CommandSpec = {
  name: "whoami",
  summary: "Show the signed-in profile, pubkey, and communities",
  usage: "auth whoami",
  positionals: { min: 0, max: 0 },
  handler: cmdWhoami,
};

const doctorSubcommand: CommandSpec = {
  name: "doctor",
  summary: "Check Node, config permissions, server URL, sign-in, and community sync health",
  usage: "auth doctor",
  positionals: { min: 0, max: 0 },
  handler: cmdDoctor,
};

export const authCommands: readonly CommandSpec[] = [
  {
    name: "auth",
    summary: "Manage authentication and diagnostics (login, logout, whoami, doctor)",
    usage: "auth <login|logout|whoami|doctor>",
    subcommands: [loginSubcommand, logoutSubcommand, whoamiSubcommand, doctorSubcommand],
  },
  {
    ...loginSubcommand,
    usage: "login [--nsec-stdin | --nsec-file PATH | --nsec VALUE]",
  },
  {
    ...logoutSubcommand,
    usage: "logout [--local]",
  },
  {
    ...whoamiSubcommand,
    usage: "whoami",
  },
  {
    ...doctorSubcommand,
    usage: "doctor",
  },
];
