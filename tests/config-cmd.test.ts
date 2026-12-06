import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_AUTH, EXIT_OK, EXIT_VALIDATION } from "../src/errors.js";
import { TEST_PUBKEY, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

describe("config command (show, set, unset)", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    fake = await startFakeServer();
    sandbox = new Sandbox();
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  it("shows help and displays sanitized config via config show without leaking secrets", async () => {
    const help = await run(["config", "--help"], sandbox);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout).toContain("show");
    expect(help.stdout).toContain("set");
    expect(help.stdout).toContain("unset");

    // Empty config
    const emptyText = await run(["config", "show"], sandbox);
    expect(emptyText.code).toBe(EXIT_OK);
    expect(emptyText.stdout).toContain("Community: (not set)");
    expect(emptyText.stdout).toContain("Auth mode: none");

    const emptyJson = await run(["config", "show", "--json"], sandbox);
    expect(emptyJson.code).toBe(EXIT_OK);
    expect(JSON.parse(emptyJson.stdout)).toEqual({
      config_path: sandbox.configPath,
      server: null,
      community: null,
      pubkey: null,
      auth_mode: "none",
      saved_at: null,
    });

    // Signed-in cookie config: secrets MUST never appear in text or JSON
    await signIn(fake, sandbox);
    const saved = sandbox.config()!;
    const cookieVal = String(saved["cookie_value"]);
    const unlockVal = String(saved["unlock"]);

    const showText = await run(["config", "show"], sandbox);
    expect(showText.code).toBe(EXIT_OK);
    expect(showText.stdout).toContain(`Server: ${fake.url}`);
    expect(showText.stdout).toContain(`Pubkey: ${TEST_PUBKEY}`);
    expect(showText.stdout).toContain("Auth mode: cookie");
    expect(showText.stdout).not.toContain(cookieVal);
    expect(showText.stdout).not.toContain(unlockVal);

    const showJson = await run(["config", "show", "--json"], sandbox);
    expect(showJson.code).toBe(EXIT_OK);
    const parsed = JSON.parse(showJson.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      config_path: sandbox.configPath,
      server: fake.url,
      community: null,
      pubkey: TEST_PUBKEY,
      auth_mode: "cookie",
    });
    expect(typeof parsed["saved_at"]).toBe("string");
    expect(parsed).not.toHaveProperty("cookie_value");
    expect(parsed).not.toHaveProperty("unlock");
    expect(parsed).not.toHaveProperty("token");
    expect(showJson.stdout).not.toContain(cookieVal);
    expect(showJson.stdout).not.toContain(unlockVal);

    // Bearer token config never leaks token
    sandbox.writeConfig({ server: "https://board.example.com", token: "tok_secret_value_12345" });
    const bearerJson = await run(["config", "show", "--json"], sandbox);
    expect(bearerJson.code).toBe(EXIT_OK);
    expect(JSON.parse(bearerJson.stdout)).toMatchObject({ auth_mode: "bearer" });
    expect(bearerJson.stdout).not.toContain("tok_secret_value_12345");
  });

  it("sets and unsets community and server with validation, --dry-run, and --json", async () => {
    // Dry-run set community
    const drySet = await run(["config", "set", "community", "team", "--dry-run", "--json"], sandbox);
    expect(drySet.code).toBe(EXIT_OK);
    expect(JSON.parse(drySet.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      action: "config.set",
      key: "community",
      value: "team",
      previous: null,
    });
    expect(sandbox.config()).toBeUndefined();

    // Live set community (text)
    const setComm = await run(["config", "set", "community", "team"], sandbox);
    expect(setComm.code).toBe(EXIT_OK);
    expect(setComm.stdout).toContain("community=team");
    expect(sandbox.config()?.["community"]).toBe("team");

    // Live set server normalizes trailing slash (JSON)
    const setSrv = await run(["config", "set", "server", "https://board.example.com/sub/", "--json"], sandbox);
    expect(setSrv.code).toBe(EXIT_OK);
    expect(JSON.parse(setSrv.stdout)).toMatchObject({
      ok: true,
      key: "server",
      value: "https://board.example.com/sub",
      previous: null,
    });
    expect(sandbox.config()).toMatchObject({
      community: "team",
      server: "https://board.example.com/sub",
    });

    // Dry-run unset community
    const dryUnset = await run(["config", "unset", "community", "--dry-run", "--json"], sandbox);
    expect(dryUnset.code).toBe(EXIT_OK);
    expect(JSON.parse(dryUnset.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      action: "config.unset",
      key: "community",
      removed: true,
      previous: "team",
    });
    expect(sandbox.config()?.["community"]).toBe("team");

    // Live unset community removes only community
    const unsetComm = await run(["config", "unset", "community", "--json"], sandbox);
    expect(unsetComm.code).toBe(EXIT_OK);
    expect(JSON.parse(unsetComm.stdout)).toMatchObject({
      ok: true,
      key: "community",
      removed: true,
      previous: "team",
    });
    expect(sandbox.config()).toEqual({ server: "https://board.example.com/sub" });

    // Unset when already absent
    const unsetAgain = await run(["config", "unset", "community"], sandbox);
    expect(unsetAgain.code).toBe(EXIT_OK);
    expect(unsetAgain.stdout).toContain("was not set");

    // Validation errors
    expect((await run(["config", "set", "unlock", "secret"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "set", "community", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "set", "community", "bad id"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "set", "server", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "set", "server", "ftp://board.example.com"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "unset", "unlock"], sandbox)).code).toBe(EXIT_VALIDATION);
  });

  it("clears saved session and community on server scope change or unset server, while preserving session on same scope", async () => {
    await signIn(fake, sandbox);
    await run(["config", "set", "community", "team"], sandbox);
    const originalCookie = String(sandbox.config()?.["cookie_value"]);
    const originalUnlock = String(sandbox.config()?.["unlock"]);

    // Same origin + same base path (trailing slash normalization) preserves session and community
    const sameScope = await run(["config", "set", "server", `${fake.url}/`, "--json"], sandbox);
    expect(sameScope.code).toBe(EXIT_OK);
    expect(JSON.parse(sameScope.stdout)).toMatchObject({
      ok: true,
      key: "server",
      value: fake.url,
      previous: fake.url,
      session_cleared: false,
      community_cleared: false,
    });
    expect(sandbox.config()?.["cookie_value"]).toBe(originalCookie);
    expect(sandbox.config()?.["unlock"]).toBe(originalUnlock);
    expect(sandbox.config()?.["community"]).toBe("team");

    // Different origin dry-run reports session_cleared and community_cleared without mutating config
    const other = await startFakeServer();
    try {
      const drySwitch = await run(["config", "set", "server", other.url, "--dry-run", "--json"], sandbox);
      expect(drySwitch.code).toBe(EXIT_OK);
      expect(JSON.parse(drySwitch.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "config.set",
        key: "server",
        value: other.url,
        previous: fake.url,
        session_cleared: true,
        community_cleared: true,
      });
      expect(sandbox.config()?.["cookie_value"]).toBe(originalCookie);

      const drySwitchText = await run(["config", "set", "server", other.url, "--dry-run"], sandbox);
      expect(drySwitchText.code).toBe(EXIT_OK);
      expect(drySwitchText.stdout).toContain(`Dry run: would clear saved session for ${fake.url}`);
      expect(drySwitchText.stdout).toContain("Dry run: would clear saved community 'team'");

      // Live switch to different origin strips ALL session fields + community and never leaks creds to other server
      const switched = await run(["config", "set", "server", other.url], sandbox);
      expect(switched.code).toBe(EXIT_OK);
      expect(switched.stdout).toContain(`Cleared saved session for ${fake.url}`);
      expect(switched.stdout).toContain("soltask login");
      expect(sandbox.config()).toEqual({ server: other.url });

      const whoamiOther = await run(["whoami"], sandbox);
      expect(whoamiOther.code).toBe(EXIT_AUTH);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }

    // Same origin but different normalized base path also clears saved session and community
    sandbox.writeConfig({
      server: "https://board.example.com/app-a",
      community: "alpha",
      cookie_name: "task_board_session",
      cookie_value: "sid_app_a",
      unlock: "u".repeat(43),
      pubkey: TEST_PUBKEY,
      saved_at: "2026-01-01T00:00:00Z",
    });
    const pathSwitch = await run(["config", "set", "server", "https://board.example.com/app-b", "--json"], sandbox);
    expect(pathSwitch.code).toBe(EXIT_OK);
    expect(JSON.parse(pathSwitch.stdout)).toMatchObject({
      ok: true,
      key: "server",
      value: "https://board.example.com/app-b",
      previous: "https://board.example.com/app-a",
      session_cleared: true,
      community_cleared: true,
    });
    expect(sandbox.config()).toEqual({ server: "https://board.example.com/app-b" });

    // config unset server dry-run and live clear server, all session fields, and community
    await signIn(fake, sandbox);
    await run(["config", "set", "community", "team"], sandbox);
    const dryUnsetSrv = await run(["config", "unset", "server", "--dry-run", "--json"], sandbox);
    expect(dryUnsetSrv.code).toBe(EXIT_OK);
    expect(JSON.parse(dryUnsetSrv.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      action: "config.unset",
      key: "server",
      removed: true,
      previous: fake.url,
      session_cleared: true,
      community_cleared: true,
    });
    expect(sandbox.config()?.["server"]).toBe(fake.url);

    const dryUnsetSrvText = await run(["config", "unset", "server", "--dry-run"], sandbox);
    expect(dryUnsetSrvText.code).toBe(EXIT_OK);
    expect(dryUnsetSrvText.stdout).toContain("Dry run: would clear saved session");
    expect(dryUnsetSrvText.stdout).toContain("Dry run: would clear saved community 'team'");

    const unsetSrv = await run(["config", "unset", "server"], sandbox);
    expect(unsetSrv.code).toBe(EXIT_OK);
    expect(unsetSrv.stdout).toContain("Unset server");
    expect(unsetSrv.stdout).toContain("Cleared saved session");
    expect(sandbox.config()).toEqual({});

    const unsetSrvAgain = await run(["config", "unset", "server", "--json"], sandbox);
    expect(unsetSrvAgain.code).toBe(EXIT_OK);
    expect(JSON.parse(unsetSrvAgain.stdout)).toMatchObject({
      ok: true,
      key: "server",
      removed: false,
      previous: null,
      session_cleared: false,
      community_cleared: false,
    });
  });

  it("clears orphaned session keys on first config set server while preserving pre-set community", async () => {
    sandbox.writeConfig({
      community: "team",
      cookie_name: "task_board_session",
      cookie_value: "orphaned_sid",
      unlock: "u".repeat(43),
      token: "orphaned_token",
      pubkey: TEST_PUBKEY,
      saved_at: "2026-01-01T00:00:00Z",
    });

    // Dry-run JSON reports session_cleared without mutating config or clearing community
    const dryJson = await run(["config", "set", "server", "https://board.example.com", "--dry-run", "--json"], sandbox);
    expect(dryJson.code).toBe(EXIT_OK);
    expect(JSON.parse(dryJson.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      action: "config.set",
      key: "server",
      value: "https://board.example.com",
      previous: null,
      session_cleared: true,
      community_cleared: false,
    });
    expect(sandbox.config()?.["cookie_value"]).toBe("orphaned_sid");

    // Dry-run text reports clearing saved session without an undefined/null previous server
    const dryText = await run(["config", "set", "server", "https://board.example.com", "--dry-run"], sandbox);
    expect(dryText.code).toBe(EXIT_OK);
    expect(dryText.stdout).toContain("Dry run: would clear saved session; run 'soltask login' for https://board.example.com.");
    expect(dryText.stdout).not.toContain("would clear saved community");

    // Live set strips all orphaned session keys and preserves pre-set community
    const live = await run(["config", "set", "server", "https://board.example.com"], sandbox);
    expect(live.code).toBe(EXIT_OK);
    expect(live.stdout).toContain("Cleared saved session; run 'soltask login' for https://board.example.com.");
    expect(live.stdout).not.toContain("Cleared saved community");
    expect(sandbox.config()).toEqual({
      server: "https://board.example.com",
      community: "team",
    });
  });

  it("warns offline when config set community does not match saved communities without making any HTTP calls", async () => {
    await signIn(fake, sandbox);
    fake.requests.length = 0;

    // Known community -> no warning
    const known = await run(["config", "set", "community", "team", "--json"], sandbox);
    expect(known.code).toBe(EXIT_OK);
    expect(JSON.parse(known.stdout)).not.toHaveProperty("warning");
    expect(fake.requests).toHaveLength(0);

    // Unknown community in human mode -> stderr warning, still exits 0, zero network calls
    const unknownText = await run(["config", "set", "community", "ghost"], sandbox);
    expect(unknownText.code).toBe(EXIT_OK);
    expect(unknownText.stderr).toContain("ghost");
    expect(unknownText.stderr).toContain("team");
    expect(fake.requests).toHaveLength(0);

    // Unknown community in JSON mode (live + dry-run) -> includes warning and known_communities
    const unknownJson = await run(["config", "set", "community", "phantom", "--json"], sandbox);
    expect(unknownJson.code).toBe(EXIT_OK);
    expect(JSON.parse(unknownJson.stdout)).toMatchObject({
      ok: true,
      key: "community",
      value: "phantom",
      warning: expect.stringContaining("phantom"),
      known_communities: ["team", "ops"],
    });
    expect(fake.requests).toHaveLength(0);

    const unknownDry = await run(["config", "set", "community", "phantom", "--dry-run", "--json"], sandbox);
    expect(unknownDry.code).toBe(EXIT_OK);
    expect(JSON.parse(unknownDry.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      warning: expect.stringContaining("phantom"),
      known_communities: ["team", "ops"],
    });
  });
});
