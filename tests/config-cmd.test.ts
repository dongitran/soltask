import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_VALIDATION } from "../src/errors.js";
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
    expect((await run(["config", "unset", "server"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["config", "unset", "unlock"], sandbox)).code).toBe(EXIT_VALIDATION);
  });
});
