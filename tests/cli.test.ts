import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMissingAuthHint, createCookieRenewalHandler } from "../src/cli.js";
import { ENV_COOKIE, ENV_UNLOCK_KEY, loadConfig, saveConfig, type SessionAuth } from "../src/config.js";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { withOutputSinks } from "../src/output.js";
import { PROGRAM, VERSION } from "../src/version.js";
import { Sandbox, run } from "./helpers/run-cli.js";

describe("cli argument parsing, help, version, and errors", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = new Sandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it("prints version and help in text and JSON modes", async () => {
    const vText = await run(["--version"], sandbox);
    expect(vText.code).toBe(EXIT_OK);
    expect(vText.stdout.trim()).toBe(`${PROGRAM} ${VERSION}`);

    const vShort = await run(["-V", "--json"], sandbox);
    expect(vShort.code).toBe(EXIT_OK);
    expect(JSON.parse(vShort.stdout)).toEqual({ version: VERSION });

    const rootHelp = await run(["--help"], sandbox);
    expect(rootHelp.code).toBe(EXIT_OK);
    expect(rootHelp.stdout).toContain(`Usage: ${PROGRAM}`);
    expect(rootHelp.stdout).toContain("auth");
    expect(rootHelp.stdout).toContain("login");
    expect(rootHelp.stdout).toContain("--wait-live");
    expect(rootHelp.stdout).toContain("--community");

    const noArgs = await run([], sandbox);
    expect(noArgs.code).toBe(EXIT_OK);
    expect(noArgs.stdout).toContain("Commands:");

    const helpCmd = await run(["help", "auth"], sandbox);
    expect(helpCmd.code).toBe(EXIT_OK);
    expect(helpCmd.stdout).toContain("Subcommands:");
    expect(helpCmd.stdout).toContain("whoami");

    const subHelp = await run(["auth", "login", "-h"], sandbox);
    expect(subHelp.code).toBe(EXIT_OK);
    expect(subHelp.stdout).toContain("--nsec-stdin");
    expect(subHelp.stdout).toContain("--nsec-file");
  });

  it("reports validation errors cleanly for unknown commands, subcommands, options, and positionals", async () => {
    const unknownCmd = await run(["nope"], sandbox);
    expect(unknownCmd.code).toBe(EXIT_VALIDATION);
    expect(unknownCmd.stderr).toContain("Unknown command: nope");

    const unknownSub = await run(["auth", "bogus", "--json"], sandbox);
    expect(unknownSub.code).toBe(EXIT_VALIDATION);
    expect(JSON.parse(unknownSub.stdout)).toMatchObject({ ok: false, exit_code: EXIT_VALIDATION });

    const missingSub = await run(["auth"], sandbox);
    expect(missingSub.code).toBe(EXIT_VALIDATION);
    expect(missingSub.stderr).toContain("needs a subcommand");

    const unknownOpt = await run(["whoami", "--bogus"], sandbox);
    expect(unknownOpt.code).toBe(EXIT_VALIDATION);
    expect(unknownOpt.stderr).toContain("--help");

    const extraPos = await run(["whoami", "extra-arg"], sandbox);
    expect(extraPos.code).toBe(EXIT_VALIDATION);
    expect(extraPos.stderr).toContain("Usage:");
  });

  it("handles corrupted config files and builds accurate missing-auth hints", async () => {
    sandbox.writeConfig("not-an-object");
    const badCfg = await run(["whoami", "--json"], sandbox);
    expect(badCfg.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(badCfg.stdout)).toMatchObject({ ok: false, exit_code: EXIT_RUNTIME });

    expect(buildMissingAuthHint({}, "https://board.example.com", { [ENV_COOKIE]: "a=b" })).toContain(ENV_UNLOCK_KEY);
    expect(
      buildMissingAuthHint({}, "https://board.example.com", { [ENV_COOKIE]: "bad-format", [ENV_UNLOCK_KEY]: "k".repeat(43) }),
    ).toContain("name=value");
    expect(
      buildMissingAuthHint(
        { server: "https://old.example.com", cookie_name: "c", cookie_value: "v", unlock: "u".repeat(43) },
        "https://new.example.com",
        {},
      ),
    ).toContain("different origin");
    expect(buildMissingAuthHint({}, "https://board.example.com", {})).toBeUndefined();

    // Unexpected (non-CliError) runtime error + SOLTASK_DEBUG stack printing
    const unexpected = await run(["whoami", "--config", `${sandbox.dir}/clean.json`, "--server", "https://board.example.com"], sandbox, {
      env: { SOLTASK_TOKEN: "tok_example123", SOLTASK_DEBUG: "1" },
      clientOptions: {
        fetchFn: () => {
          throw new RangeError("boom");
        },
      },
    });
    expect(unexpected.code).toBe(EXIT_RUNTIME);
    expect(unexpected.stderr).toContain("boom");

    // Non-existent --config path overrides env cleanly
    const alt = await run(["--config", `${sandbox.dir}/other.json`, "doctor", "--json"], sandbox);
    expect(alt.code).toBe(3);

    // Option terminator `--` stops positional command scan cleanly
    const term = await run(["--", "--help"], sandbox);
    expect(term.code).toBe(EXIT_OK);
  });

  it("sanitizes stderr errors, respects SOLTASK_DEBUG falsy values, keeps parseArgs one-line, and emits single-line JSONL errors for watch/--jsonl", async () => {
    // SOLTASK_DEBUG="0", "false", "FALSE", "" must NOT print stack traces
    for (const debugVal of ["", "0", "false", "FALSE"]) {
      const res = await run(["whoami", "--config", `${sandbox.dir}/clean.json`, "--server", "https://board.example.com"], sandbox, {
        env: { SOLTASK_TOKEN: "tok_example123", SOLTASK_DEBUG: debugVal },
        clientOptions: {
          fetchFn: () => {
            throw new RangeError("secret-stack-check");
          },
        },
      });
      expect(res.code).toBe(EXIT_RUNTIME);
      expect(res.stderr).toContain("secret-stack-check");
      expect(res.stderr).not.toContain("RangeError: secret-stack-check\n    at ");
    }

    // reportError sanitizes terminal control chars (ESC, CR, Bidi) in stderr output directly (e.g. via CliError from parseCommandLine)
    const dirtyErr = await run(["nope\x1b[31mred\rspoof\u202e"], sandbox);
    expect(dirtyErr.code).toBe(EXIT_VALIDATION);
    expect(dirtyErr.stderr).not.toContain("\x1b");
    expect(dirtyErr.stderr).not.toContain("\r");
    expect(dirtyErr.stderr).not.toContain("\u202e");
    expect(dirtyErr.stderr).toContain("Unknown command: nope[31mredspoof");

    // Bare ambiguous leading-dash option value (e.g. typo `--dryrun` or `-v`) is NOT eaten and preserves Node's actionable hint on one line
    const dashTypo = await run(["create", "--title", "--dryrun"], sandbox);
    expect(dashTypo.code).toBe(EXIT_VALIDATION);
    expect(dashTypo.stderr.trim().split("\n")).toHaveLength(1);
    expect(dashTypo.stderr).toContain("ambiguous");
    expect(dashTypo.stderr).toContain("--title=-");

    const dashShortTypo = await run(["create", "--title", "-v"], sandbox);
    expect(dashShortTypo.code).toBe(EXIT_VALIDATION);
    expect(dashShortTypo.stderr).toContain("--title=-");

    // Unambiguous leading-dash values (whitespace/newline, negative number, or 16-char --id/--draft-id) auto-bind cleanly
    const bulletDry = await run(
      ["draft", "create", "-c", "team", "--id", "-r1AuditDraft001", "--title", "- bullet item", "--body", "-42", "--dry-run", "--json"],
      sandbox,
      { env: { SOLTASK_SERVER: "https://board.example.com", SOLTASK_TOKEN: "tok_example123" } },
    );
    expect(bulletDry.code).toBe(EXIT_OK);
    expect(JSON.parse(bulletDry.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      id: "-r1AuditDraft001",
      title: "- bullet item",
      body: "-42",
    });

    // Single-line JSONL error output for `watch --json`, `watch --jsonl`, and parse errors with `--jsonl`
    for (const args of [
      ["watch", "--until", "bogus", "--jsonl"],
      ["watch", "--until", "bogus", "--json"],
      ["watch", "--bogus", "--json"],
      ["watch", "--bogus", "--jsonl"],
    ]) {
      const res = await run(args, sandbox);
      expect(res.code).toBe(EXIT_VALIDATION);
      expect(res.stderr).toBe("");
      const trimmed = res.stdout.trim();
      expect(trimmed.includes("\n")).toBe(false);
      expect(JSON.parse(trimmed)).toMatchObject({ ok: false, exit_code: EXIT_VALIDATION, retryable: false });
    }

    // Normal non-watch `--json` error stays pretty multi-line JSON with uniform fields
    const prettyErr = await run(["whoami", "--bogus", "--json"], sandbox);
    expect(prettyErr.code).toBe(EXIT_VALIDATION);
    expect(prettyErr.stdout.trim().includes("\n")).toBe(true);
    expect(JSON.parse(prettyErr.stdout)).toMatchObject({ ok: false, exit_code: EXIT_VALIDATION, retryable: false });
  });

  it("createCookieRenewalHandler is gated on config cookie sessions and guards against concurrent logout or account switch", () => {
    const serverUrl = "https://board.example.com";
    const envCookie: SessionAuth = {
      mode: "cookie",
      source: "env",
      cookieName: "task_board_session_80",
      cookieValue: "old",
      unlock: "u1",
    };
    const configBearer: SessionAuth = { mode: "bearer", source: "config", token: "tok_abc" };
    const configCookie: SessionAuth = {
      mode: "cookie",
      source: "config",
      cookieName: "task_board_session_80",
      cookieValue: "old",
      unlock: "u1",
    };

    expect(createCookieRenewalHandler(sandbox.configPath, serverUrl, null)).toBeUndefined();
    expect(createCookieRenewalHandler(sandbox.configPath, serverUrl, envCookie)).toBeUndefined();
    expect(createCookieRenewalHandler(sandbox.configPath, serverUrl, configBearer)).toBeUndefined();

    // Preserves concurrent on-disk edits (e.g. community added after session started)
    saveConfig(sandbox.configPath, {
      server: serverUrl,
      cookie_name: "task_board_session_80",
      cookie_value: "old",
      unlock: "u1",
      community: "ops",
    });
    const updates: Array<Record<string, unknown>> = [];
    const renew = createCookieRenewalHandler(sandbox.configPath, serverUrl, configCookie, (u) => updates.push(u));
    expect(renew).toBeDefined();

    renew?.({ name: "task_board_session_80", value: "fresh_1" });
    expect(loadConfig(sandbox.configPath)).toMatchObject({
      server: serverUrl,
      community: "ops",
      cookie_name: "task_board_session_80",
      cookie_value: "fresh_1",
      unlock: "u1",
    });
    expect(updates).toHaveLength(1);

    // Concurrent logout (unlock removed) -> aborts silently without resurrecting session
    saveConfig(sandbox.configPath, { server: serverUrl });
    renew?.({ name: "task_board_session_80", value: "ghost_sid" });
    expect(loadConfig(sandbox.configPath)).toEqual({ server: serverUrl });

    // Concurrent account switch (different unlock) -> aborts silently
    saveConfig(sandbox.configPath, {
      server: serverUrl,
      cookie_name: "task_board_session_80",
      cookie_value: "other_account_sid",
      unlock: "u2",
    });
    renew?.({ name: "task_board_session_80", value: "stale_u1_sid" });
    expect(loadConfig(sandbox.configPath)["cookie_value"]).toBe("other_account_sid");

    // Concurrent server origin switch -> aborts silently
    saveConfig(sandbox.configPath, {
      server: "https://other.example.com",
      cookie_name: "task_board_session_80",
      cookie_value: "other_origin_sid",
      unlock: "u1",
    });
    renew?.({ name: "task_board_session_80", value: "wrong_origin_sid" });
    expect(loadConfig(sandbox.configPath)["cookie_value"]).toBe("other_origin_sid");

    // Persistence failure warning strips ANSI escape sequences from error message (cross-platform)
    const ansiWarn: string[] = [];
    saveConfig(sandbox.configPath, {
      server: serverUrl,
      cookie_name: "task_board_session_80",
      cookie_value: "c1",
      unlock: "u1",
    });
    const failingRenew = createCookieRenewalHandler(sandbox.configPath, serverUrl, configCookie, () => {
      throw new Error("disk\x1b[31mRED\x1b[0m");
    });
    withOutputSinks(
      { stdout: { write: () => undefined }, stderr: { write: (chunk) => ansiWarn.push(chunk) } },
      () => {
        failingRenew?.({ name: "task_board_session_80", value: "x" });
      },
    );
    expect(ansiWarn.join("")).toContain("could not persist renewed session cookie");
    expect(ansiWarn.join("")).toContain("disk");
    expect(ansiWarn.join("")).not.toContain("\x1b");
  });

  it("parses leading-dash base64url draft IDs (-... and --...) as positionals while keeping strict option parsing", async () => {
    const singleDashId = "-aBcDeFgHiJkLmNo";
    const doubleDashId = "--BcDeFgHiJkLmNo";
    const shortClashId = "-cBcDeFgHiJkLmNo";
    const mockDrafts = [
      { id: singleDashId, community: "team", body: "Single dash title\n\nBody 1", createdAt: 100, updatedAt: 200 },
      {
        id: doubleDashId,
        community: "team",
        body: "Double dash title\n\nBody 2",
        createdAt: 100,
        updatedAt: 200,
        delivery: { channel: "ch-brainstorm", entry: "brainstorm-lead" },
      },
      { id: shortClashId, community: "team", body: "Short clash title\n\nBody 3", createdAt: 100, updatedAt: 200 },
    ];
    const draftsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ drafts: mockDrafts }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const baseOpts = {
      env: { SOLTASK_SERVER: "https://board.example.com", SOLTASK_TOKEN: "tok_example123" },
      clientOptions: { fetchFn: draftsFetch },
    };

    // Single-dash and double-dash draft IDs with --json (before or after ID)
    const showSingle = await run(["draft", "show", singleDashId, "--json"], sandbox, baseOpts);
    expect(showSingle.code).toBe(EXIT_OK);
    expect(JSON.parse(showSingle.stdout)).toMatchObject({ draft: { id: singleDashId }, title: "Single dash title" });

    const showDouble = await run(["draft", "show", "--json", doubleDashId], sandbox, baseOpts);
    expect(showDouble.code).toBe(EXIT_OK);
    expect(JSON.parse(showDouble.stdout)).toMatchObject({ draft: { id: doubleDashId }, title: "Double dash title" });

    // Dash draft ID whose second char matches short flag `-c`, alongside real `-c team`
    const showShortClash = await run(["draft", "show", "-c", "team", shortClashId, "--json"], sandbox, baseOpts);
    expect(showShortClash.code).toBe(EXIT_OK);
    expect(JSON.parse(showShortClash.stdout)).toMatchObject({ draft: { id: shortClashId }, title: "Short clash title" });

    // `--help` still works alongside leading-dash draft IDs
    const helpSingle = await run(["draft", "show", singleDashId, "--help"], sandbox);
    expect(helpSingle.code).toBe(EXIT_OK);
    expect(helpSingle.stdout).toContain("Usage: soltask [global options] draft show <DRAFT_ID>");

    const helpDouble = await run(["draft", "show", doubleDashId, "--help"], sandbox);
    expect(helpDouble.code).toBe(EXIT_OK);
    expect(helpDouble.stdout).toContain("Usage: soltask [global options] draft show <DRAFT_ID>");

    // Other positional draft subcommands (update, delete, retry) accept leading-dash IDs and inline `--opt=val`
    const upd = await run(
      ["draft", "update", singleDashId, `--title=${doubleDashId}`, "--dry-run", "--json"],
      sandbox,
      baseOpts,
    );
    expect(upd.code).toBe(EXIT_OK);
    expect(JSON.parse(upd.stdout)).toMatchObject({ ok: true, id: singleDashId, title: doubleDashId });

    const del = await run(["draft", "delete", singleDashId, "--dry-run", "--json"], sandbox, baseOpts);
    expect(del.code).toBe(EXIT_OK);
    expect(JSON.parse(del.stdout)).toMatchObject({ ok: true, id: singleDashId });

    const retry = await run(["draft", "retry", doubleDashId, "--dry-run", "--json"], sandbox, baseOpts);
    expect(retry.code).toBe(EXIT_OK);
    expect(JSON.parse(retry.stdout)).toMatchObject({ ok: true, draft_id: doubleDashId });

    // Unknown options remain strictly rejected even when paired with a leading-dash draft ID,
    // and 16-char lowercase kebab unknown flags (e.g. --invalid-option) are NEVER hijacked as draft IDs!
    const unknownOpt = await run(["draft", "show", singleDashId, "--bogus"], sandbox, baseOpts);
    expect(unknownOpt.code).toBe(EXIT_VALIDATION);
    expect(unknownOpt.stderr).toContain("--help");

    const kebab16 = await run(["draft", "show", "--invalid-option"], sandbox, baseOpts);
    expect(kebab16.code).toBe(EXIT_VALIDATION);
    expect(kebab16.stderr).toContain("--invalid-option");

    // Unique >=6-char single-dash draft ID prefixes work without `--`
    const shortPrefix = await run(["draft", "show", singleDashId.slice(0, 6), "--json"], sandbox, baseOpts);
    expect(shortPrefix.code).toBe(EXIT_OK);
    expect(JSON.parse(shortPrefix.stdout)).toMatchObject({ draft: { id: singleDashId } });

    // String-taking option values are skipped (not stolen as a positional draft ID)
    const stolenCheck = await run(["draft", "update", "--title", singleDashId, "real_draft_id_01"], sandbox, baseOpts);
    expect(stolenCheck.code).toBe(EXIT_VALIDATION);
    expect(stolenCheck.stderr).toContain("ambiguous");

    // Scanning stops at `--` option terminator
    const afterTerminator = await run(["draft", "show", "--", singleDashId, "--json"], sandbox, baseOpts);
    expect(afterTerminator.code).toBe(EXIT_VALIDATION);
    expect(afterTerminator.stderr).toContain("Usage:");
  });
});
