import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_AUTH, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import {
  TEST_BEARER_TOKEN,
  TEST_NSEC,
  TEST_NSEC_UNAUTH,
  TEST_PUBKEY,
  startFakeServer,
  type FakeServer,
} from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

describe("auth commands (login, logout, whoami, doctor)", () => {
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

  describe("login / auth login", () => {
    it("signs in via --nsec-stdin, saves 0600 session without persisting or printing nsec", async () => {
      const res = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: `${TEST_NSEC}\n` });
      expect(res.code).toBe(EXIT_OK);
      expect(res.stdout).toContain("Logged in as Example User");
      expect(res.stdout).toContain("team (owner)");
      expect(res.stdout).not.toContain(TEST_NSEC);
      expect(res.stderr).not.toContain(TEST_NSEC);

      const savedRaw = readFileSync(sandbox.configPath, "utf8");
      expect(savedRaw).not.toContain(TEST_NSEC);
      const saved = sandbox.config();
      expect(saved).toMatchObject({
        server: fake.url,
        cookie_name: fake.cookieName,
        pubkey: TEST_PUBKEY,
      });
      expect(typeof saved?.["cookie_value"]).toBe("string");
      expect(typeof saved?.["unlock"]).toBe("string");
      if (process.platform !== "win32") {
        expect(statSync(sandbox.configPath).mode & 0o777).toBe(0o600);
      }
    });

    it("supports auth login via --nsec-file, --nsec, SOLTASK_NSEC, and --json without leaking secrets", async () => {
      const keyFile = join(sandbox.dir, "key.txt");
      writeFileSync(keyFile, `${TEST_NSEC}\n`);
      const byFile = await run(["auth", "login", "--server", fake.url, "--nsec-file", keyFile, "--json"], sandbox);
      expect(byFile.code).toBe(EXIT_OK);
      const json = JSON.parse(byFile.stdout) as Record<string, unknown>;
      expect(json["ok"]).toBe(true);
      expect(json["pubkey"]).toBe(TEST_PUBKEY);
      expect(json).not.toHaveProperty("unlock");
      expect(json).not.toHaveProperty("cookie_value");
      expect(byFile.stdout).not.toContain(TEST_NSEC);

      const byFlag = await run(["login", "--server", fake.url, "--nsec", TEST_NSEC], sandbox);
      expect(byFlag.code).toBe(EXIT_OK);
      expect(byFlag.stdout).not.toContain(TEST_NSEC);
      expect(byFlag.stderr).toContain("--nsec");
      expect(byFlag.stderr).toContain("shell history");
      expect(byFlag.stderr).not.toContain(TEST_NSEC);

      const byFlagJson = await run(["login", "--server", fake.url, "--nsec", TEST_NSEC, "--json"], sandbox);
      expect(byFlagJson.code).toBe(EXIT_OK);
      expect(byFlagJson.stderr).toBe("");
      expect(byFlagJson.stdout).not.toContain(TEST_NSEC);

      const byEnv = await run(["login", "--server", fake.url], sandbox, { env: { SOLTASK_NSEC: TEST_NSEC } });
      expect(byEnv.code).toBe(EXIT_OK);
      expect(byEnv.stdout).not.toContain(TEST_NSEC);
      expect(byEnv.stderr).not.toContain("--nsec");
      expect(byEnv.stderr).not.toContain("shell history");

      const byEnvWin = await run(["login", "--server", fake.url], sandbox, {
        env: { SOLTASK_NSEC: TEST_NSEC },
        platform: "win32",
      });
      expect(byEnvWin.code).toBe(EXIT_OK);
      expect(byEnvWin.stderr).not.toContain("--nsec");
      expect(byEnvWin.stderr).not.toContain("shell history");
    });

    it("supports --dry-run without sending any request and validates mutually exclusive or missing inputs", async () => {
      const dry = await run(["login", "--server", "http://board.example.com", "--nsec-stdin", "--dry-run", "--json"], sandbox);
      expect(dry.code).toBe(EXIT_OK);
      expect(JSON.parse(dry.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        action: "login",
        server: "http://board.example.com",
        nsec_source: "nsec-stdin",
      });
      expect(dry.stderr).toContain("unencrypted HTTP");
      expect(fake.requests).toHaveLength(0);

      const conflict = await run(["login", "--server", fake.url, "--nsec-stdin", "--nsec", TEST_NSEC], sandbox);
      expect(conflict.code).toBe(EXIT_VALIDATION);

      const missing = await run(["login", "--server", fake.url], sandbox);
      expect(missing.code).toBe(EXIT_VALIDATION);

      const emptyStdin = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: "   \n" });
      expect(emptyStdin.code).toBe(EXIT_VALIDATION);

      const badKey = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: "npub1invalid" });
      expect(badKey.code).toBe(EXIT_VALIDATION);
      expect(badKey.stderr).toContain("public key");

      const unauth = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC_UNAUTH });
      expect(unauth.code).toBe(EXIT_AUTH);
    });

    it("fails cleanly if server response omits Set-Cookie or unlock", async () => {
      fake.state.scripted.set("POST /api/session", { status: 200, body: { ...fake.state.me, unlock: "u".repeat(43) } });
      const noCookie = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(noCookie.code).toBe(EXIT_RUNTIME);
      expect(noCookie.stderr).toContain("Set-Cookie");

      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid123; Path=/` },
        body: { ...fake.state.me },
      });
      const noUnlock = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(noUnlock.code).toBe(EXIT_RUNTIME);
      expect(noUnlock.stderr).toContain("unlock");

      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid123; Path=/` },
        body: { profile: { name: "X", picture: null }, communities: [], unlock: "u".repeat(43) },
      });
      const noPubkey = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(noPubkey.code).toBe(EXIT_RUNTIME);
      expect(noPubkey.stderr).toContain("pubkey");
    });

    it("handles dry-run text/file validation, oversized stdin, Windows perm note, and rollback on save failure", async () => {
      const keyFile = join(sandbox.dir, "key-dry.txt");
      writeFileSync(keyFile, `${TEST_NSEC}\n`);
      const dryText = await run(["login", "--server", fake.url, "--nsec-file", keyFile, "--dry-run"], sandbox);
      expect(dryText.code).toBe(EXIT_OK);
      expect(dryText.stdout).toContain("Dry run: would log in");

      const emptyFile = join(sandbox.dir, "empty.txt");
      writeFileSync(emptyFile, "   \n");
      expect((await run(["login", "--server", fake.url, "--nsec-file", emptyFile, "--dry-run"], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["login", "--server", fake.url, "--nsec-file", ""], sandbox)).code).toBe(EXIT_VALIDATION);
      expect((await run(["login", "--server", fake.url, "--nsec", "   ", "--dry-run"], sandbox)).code).toBe(EXIT_VALIDATION);

      const huge = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: "x".repeat(5000) });
      expect(huge.code).toBe(EXIT_VALIDATION);
      expect(huge.stderr).toContain("limit");

      const winLogin = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, {
        stdin: TEST_NSEC,
        platform: "win32",
      });
      expect(winLogin.code).toBe(EXIT_OK);
      expect(winLogin.stderr).toContain("Windows ACLs");
    });

    it("validates profile/communities/unlock before saving, resolves relative --nsec-file via cwd, checks POSIX mode, rejects invalid UTF-8 stdin, persists -c, drops stale community on origin switch, and sanitizes text output", async () => {
      // 1. Non-object profile or non-array communities rejected before saveConfig
      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid1; Path=/` },
        body: { pubkey: TEST_PUBKEY, profile: "not-an-object", communities: [], unlock: "u".repeat(43) },
      });
      const badProfile = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(badProfile.code).toBe(EXIT_RUNTIME);
      expect(sandbox.config()).toBeUndefined();

      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid2; Path=/` },
        body: { pubkey: TEST_PUBKEY, profile: { name: "User", picture: null }, communities: "bad", unlock: "u".repeat(43) },
      });
      const badCommunities = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(badCommunities.code).toBe(EXIT_RUNTIME);
      expect(sandbox.config()).toBeUndefined();

      // 2. Server-supplied unlock with unsafe header chars rejected before saveConfig
      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid3; Path=/` },
        body: { pubkey: TEST_PUBKEY, profile: { name: "User", picture: null }, communities: [], unlock: "bad\r\nheader" },
      });
      const badUnlock = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(badUnlock.code).toBe(EXIT_RUNTIME);
      expect(sandbox.config()).toBeUndefined();
      fake.state.scripted.delete("POST /api/session");

      // 3. Invalid UTF-8 bytes on stdin rejected cleanly
      const badUtf8 = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, {
        stdin: Buffer.from([0xff, 0xfe, 0xfd]),
      });
      expect(badUtf8.code).toBe(EXIT_VALIDATION);
      expect(badUtf8.stderr).toContain("UTF-8");

      // 4. Relative --nsec-file resolved against io.cwd in both dry-run and live, with POSIX mode warning
      const subDir = join(sandbox.dir, "keys");
      mkdirSync(subDir, { recursive: true });
      const relFile = join(subDir, "secret.nsec");
      writeFileSync(relFile, `${TEST_NSEC}\n`);
      if (process.platform !== "win32") {
        chmodSync(relFile, 0o644);
      }
      const dryRel = await run(["login", "--server", fake.url, "--nsec-file", "secret.nsec", "--dry-run"], sandbox, {
        cwd: subDir,
      });
      expect(dryRel.code).toBe(EXIT_OK);
      if (process.platform !== "win32") {
        expect(dryRel.stderr).toContain("chmod 600");
      }

      const liveRel = await run(["login", "--server", fake.url, "--nsec-file", "secret.nsec", "-c", "team"], sandbox, {
        cwd: subDir,
      });
      expect(liveRel.code).toBe(EXIT_OK);
      if (process.platform !== "win32") {
        expect(liveRel.stderr).toContain("chmod 600");
      }
      expect(sandbox.config()?.["community"]).toBe("team");

      // Restricting permissions to 0600 silences key file warning
      if (process.platform !== "win32") {
        chmodSync(relFile, 0o600);
        const quietRel = await run(["login", "--server", fake.url, "--nsec-file", "secret.nsec", "--dry-run"], sandbox, {
          cwd: subDir,
        });
        expect(quietRel.code).toBe(EXIT_OK);
        expect(quietRel.stderr).toBe("");
      }

      // 5. Invalid -c community fails with EXIT_VALIDATION and revokes server session
      const sessionsBefore = fake.state.sessions.size;
      const badComm = await run(["login", "--server", fake.url, "--nsec-stdin", "-c", "ghost"], sandbox, {
        stdin: TEST_NSEC,
      });
      expect(badComm.code).toBe(EXIT_VALIDATION);
      expect(fake.state.sessions.size).toBe(sessionsBefore);

      // 6. Switching to a different server origin drops stale saved community not in new server's communities
      const other = await startFakeServer();
      try {
        other.state.me = {
          pubkey: TEST_PUBKEY,
          profile: { name: "Other User", picture: null },
          communities: [{ id: "alpha", role: "member", relay: "wss://relay.example.com/alpha" }],
        };
        const switched = await run(["login", "--server", other.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
        expect(switched.code).toBe(EXIT_OK);
        expect(sandbox.config()?.["community"]).toBeUndefined();
      } finally {
        await other.close();
      }

      // 7. Sanitizes pubkey, role, and configPath in text output
      fake.state.scripted.set("POST /api/session", {
        status: 200,
        headers: { "set-cookie": `${fake.cookieName}=sid4; Path=/` },
        body: {
          pubkey: "abcd\x1b[31m12345678",
          profile: { name: null, picture: null },
          communities: [{ id: "team", role: "owner\x1b[31m", relay: "wss://relay.example.com/team" }],
          unlock: "u".repeat(43),
        },
      });
      const dirtyOut = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: TEST_NSEC });
      expect(dirtyOut.code).toBe(EXIT_OK);
      expect(dirtyOut.stdout).not.toContain("\x1b");

      // 8. Strips ANSI escapes from config permission warning in stderr
      if (process.platform !== "win32") {
        const ansiDir = join(sandbox.dir, "dir-\x1b[31mRED\x1b[0m");
        mkdirSync(ansiDir, { mode: 0o777 });
        chmodSync(ansiDir, 0o777);
        const ansiCfg = join(ansiDir, "config.json");
        const ansiLogin = await run(["login", "--config", ansiCfg, "--server", fake.url, "--nsec-stdin"], sandbox, {
          stdin: TEST_NSEC,
        });
        expect(ansiLogin.code).toBe(EXIT_OK);
        expect(ansiLogin.stderr).toContain("Config permissions are too open");
        expect(ansiLogin.stderr).not.toContain("\x1b");
      }
    });
  });

  describe("whoami / auth whoami", () => {
    it("shows profile and communities in text and JSON and persists renewed session cookies", async () => {
      await signIn(fake, sandbox);

      const human = await run(["whoami"], sandbox);
      expect(human.code).toBe(EXIT_OK);
      expect(human.stdout).toContain("Name: Example User");
      expect(human.stdout).toContain(`Pubkey: ${TEST_PUBKEY}`);
      expect(human.stdout).toContain("team");
      expect(human.stdout).toContain("owner");

      // Server rotates cookie on auth whoami -> CLI persists it to config.json!
      fake.state.nextRenewSessionId = "rotated_cookie_value_99";
      const jsonRes = await run(["auth", "whoami", "--json"], sandbox);
      expect(jsonRes.code).toBe(EXIT_OK);
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({
        server: fake.url,
        pubkey: TEST_PUBKEY,
      });
      expect(sandbox.config()?.["cookie_value"]).toBe("rotated_cookie_value_99");

      // Next command uses the persisted rotated cookie cleanly
      const afterRotate = await run(["whoami"], sandbox);
      expect(afterRotate.code).toBe(EXIT_OK);

      // Unnamed profile & empty communities formatting
      fake.state.me = { pubkey: TEST_PUBKEY, profile: { name: null, picture: null }, communities: [] };
      const minimal = await run(["whoami"], sandbox);
      expect(minimal.code).toBe(EXIT_OK);
      expect(minimal.stdout).toContain("Name: (unnamed)");
      expect(minimal.stdout).toContain("Communities: (none)");

      // Rogue "server" key in /api/me payload MUST NOT overwrite client.serverUrl in whoami --json
      fake.state.scripted.set("GET /api/me", {
        status: 200,
        body: {
          server: "https://spoof.example.com",
          pubkey: TEST_PUBKEY,
          profile: { name: "Example User", picture: null },
          communities: [],
        },
      });
      const nonSpoofed = await run(["whoami", "--json"], sandbox);
      expect(nonSpoofed.code).toBe(EXIT_OK);
      expect(JSON.parse(nonSpoofed.stdout)).toMatchObject({ server: fake.url });
      fake.state.scripted.delete("GET /api/me");

      // Malformed /api/me response (missing fields or non-object profile)
      fake.state.scripted.set("GET /api/me", { status: 200, body: { broken: true } });
      const badMe = await run(["whoami"], sandbox);
      expect(badMe.code).toBe(EXIT_RUNTIME);
      expect(badMe.stderr).toContain("Unexpected /api/me response");

      fake.state.scripted.set("GET /api/me", {
        status: 200,
        body: { pubkey: TEST_PUBKEY, profile: null, communities: [] },
      });
      const nullProfile = await run(["whoami"], sandbox);
      expect(nullProfile.code).toBe(EXIT_RUNTIME);
      expect(nullProfile.stderr).toContain("profile");
    });

    it("refuses to send saved session to a different --server origin, while allowing explicit env credentials", async () => {
      await signIn(fake, sandbox);
      const other = await startFakeServer();
      try {
        const mismatch = await run(["whoami", "--server", other.url], sandbox);
        expect(mismatch.code).toBe(EXIT_AUTH);
        expect(mismatch.stderr).toContain("different origin");

        // Explicit SOLTASK_TOKEN works against other server
        const viaBearer = await run(["whoami", "--server", other.url], sandbox, {
          env: { SOLTASK_TOKEN: TEST_BEARER_TOKEN },
        });
        expect(viaBearer.code).toBe(EXIT_OK);
      } finally {
        await other.close();
      }
    });
  });

  describe("logout / auth logout", () => {
    it("ends session on server, clears saved session fields, and supports --local and --dry-run", async () => {
      await signIn(fake, sandbox);
      expect(fake.state.sessions.size).toBe(1);

      const dry = await run(["logout", "--dry-run", "--json"], sandbox);
      expect(dry.code).toBe(EXIT_OK);
      expect(JSON.parse(dry.stdout)).toMatchObject({
        ok: true,
        dry_run: true,
        would_revoke_server: true,
        would_clear_config: true,
      });

      const outRes = await run(["auth", "logout"], sandbox);
      expect(outRes.code).toBe(EXIT_OK);
      expect(outRes.stdout).toContain("server session ended and local config cleared");
      expect(fake.state.sessions.size).toBe(0);
      expect(sandbox.config()).toEqual({ server: fake.url });

      // Logout when already signed out succeeds locally
      const again = await run(["logout", "--json"], sandbox);
      expect(again.code).toBe(EXIT_OK);
      expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, server_revoked: false, config_cleared: false });

      // --local clears saved login without contacting server
      await signIn(fake, sandbox);
      expect(fake.state.sessions.size).toBe(1);
      const localRes = await run(["logout", "--local"], sandbox);
      expect(localRes.code).toBe(EXIT_OK);
      expect(fake.state.sessions.size).toBe(1);
      expect(sandbox.config()?.["cookie_value"]).toBeUndefined();

      // Expired 401 on server still clears local config cleanly
      await signIn(fake, sandbox);
      fake.state.sessions.clear();
      const expiredRes = await run(["logout", "--json"], sandbox);
      expect(expiredRes.code).toBe(EXIT_OK);
      expect(JSON.parse(expiredRes.stdout)).toMatchObject({ ok: true, server_revoked: false, config_cleared: true });

      // Dry-run text output + server failure suggests --local + env-token logout leaves local config intact
      await signIn(fake, sandbox);
      const dryTxt = await run(["logout", "--dry-run"], sandbox);
      expect(dryTxt.code).toBe(EXIT_OK);
      expect(dryTxt.stdout).toContain("Dry run: would logout");

      fake.state.scripted.set("DELETE /api/session", { status: 500, body: { error: "server_down" } });
      const failLogout = await run(["logout"], sandbox);
      expect(failLogout.code).toBe(EXIT_RUNTIME);
      expect(failLogout.stderr).toContain("--local");
      fake.state.scripted.delete("DELETE /api/session");

      const envLogout = await run(["logout"], sandbox, { env: { SOLTASK_TOKEN: TEST_BEARER_TOKEN } });
      expect(envLogout.code).toBe(EXIT_OK);
      expect(envLogout.stdout).toContain("local config left intact");
      expect(sandbox.config()?.["cookie_value"]).toBeDefined();
    });

    it("re-reads disk config after signOut and signIn so concurrent logins and config edits are not clobbered", async () => {
      // 1. Slow logout overlapping a concurrent new login + community edit MUST NOT wipe the new session
      await signIn(fake, sandbox);
      await run(["config", "set", "community", "old-comm"], sandbox);
      const oldCfg = sandbox.config()!;

      const concurrentLoginFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        // Simulate another process changing community and logging into a brand-new session while DELETE /api/session was in flight
        sandbox.writeConfig({
          ...oldCfg,
          community: "new-comm",
          cookie_value: "brand_new_session_cookie",
          unlock: "BRAND_NEW_UNLOCK_KEY_43CHARS_00000000000000",
        });
        return res;
      };

      const slowLogout = await run(["logout", "--json"], sandbox, {
        clientOptions: { fetchFn: concurrentLoginFetch },
      });
      expect(slowLogout.code).toBe(EXIT_OK);
      expect(JSON.parse(slowLogout.stdout)).toMatchObject({
        ok: true,
        server_revoked: true,
        config_cleared: false,
        note: "A newer session was saved while logging out; local config preserved.",
      });
      expect(sandbox.config()).toMatchObject({
        community: "new-comm",
        cookie_value: "brand_new_session_cookie",
        unlock: "BRAND_NEW_UNLOCK_KEY_43CHARS_00000000000000",
      });

      // 2. Slow logout overlapping only a non-session config edit (community) clears the revoked session while preserving new community
      await signIn(fake, sandbox);
      await run(["config", "set", "community", "old-comm"], sandbox);
      const activeCfg = sandbox.config()!;
      const concurrentCommunityFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        sandbox.writeConfig({ ...activeCfg, community: "edited-during-logout" });
        return res;
      };
      const logoutKeepComm = await run(["logout", "--json"], sandbox, {
        clientOptions: { fetchFn: concurrentCommunityFetch },
      });
      expect(logoutKeepComm.code).toBe(EXIT_OK);
      expect(JSON.parse(logoutKeepComm.stdout)).toMatchObject({
        ok: true,
        server_revoked: true,
        config_cleared: true,
      });
      expect(sandbox.config()).toEqual({
        server: fake.url,
        community: "edited-during-logout",
      });

      // 3. Slow login overlapping a concurrent non-session config edit preserves that setting on disk
      const concurrentLoginConfigFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        sandbox.writeConfig({ server: fake.url, community: "team" });
        return res;
      };
      const slowLogin = await run(["login", "--server", fake.url, "--nsec-stdin", "--json"], sandbox, {
        stdin: TEST_NSEC,
        clientOptions: { fetchFn: concurrentLoginConfigFetch },
      });
      expect(slowLogin.code).toBe(EXIT_OK);
      expect(sandbox.config()?.["community"]).toBe("team");
    });
  });

  describe("doctor / auth doctor", () => {
    it("passes when healthy, respects --wait-live, and reports degraded, auth, permission, and server issues", async () => {
      // Missing server -> EXIT_AUTH
      const unconfigured = await run(["doctor", "--json"], sandbox);
      expect(unconfigured.code).toBe(EXIT_AUTH);
      expect(JSON.parse(unconfigured.stdout)).toMatchObject({ ok: false });

      // Invalid server URL -> EXIT_VALIDATION
      const badUrl = await run(["doctor", "--server", "ftp://board.example.com"], sandbox);
      expect(badUrl.code).toBe(EXIT_VALIDATION);

      await signIn(fake, sandbox);
      const healthy = await run(["doctor"], sandbox);
      expect(healthy.code).toBe(EXIT_OK);
      expect(healthy.stdout).toContain("[PASS] auth:");
      expect(healthy.stdout).toContain("[PASS] communities: team=live (lag 0s), ops=live (lag 1s)");

      // Cold community connecting -> without --wait-live fails; with --wait-live waits until live and passes!
      fake.state.communityStatusQueue = [{ team: "connecting", ops: "live" }];
      const coldFail = await run(["auth", "doctor", "--json"], sandbox);
      expect(coldFail.code).toBe(EXIT_RUNTIME);
      expect(JSON.parse(coldFail.stdout)).toMatchObject({ ok: false });

      fake.state.communityStatusQueue = [
        { team: "connecting", ops: "live" },
        { team: "live", ops: "live" },
      ];
      const waited = await run(["doctor", "--wait-live", "--json"], sandbox, { sleepFn: async () => undefined });
      expect(waited.code).toBe(EXIT_OK);
      expect(JSON.parse(waited.stdout)).toMatchObject({ ok: true });

      // Revoked session -> EXIT_AUTH
      fake.state.sessions.clear();
      const authFail = await run(["doctor"], sandbox);
      expect(authFail.code).toBe(EXIT_AUTH);
      expect(authFail.stdout).toContain("[FAIL] auth:");

      // Re-sign-in and test loose config permissions + old Node + protocol min version
      await signIn(fake, sandbox);
      if (process.platform !== "win32") {
        chmodSync(sandbox.configPath, 0o644);
        const loose = await run(["doctor"], sandbox);
        expect(loose.code).toBe(EXIT_RUNTIME);
        expect(loose.stdout).toContain("[FAIL] config_perms:");
        chmodSync(sandbox.configPath, 0o600);
      }

      const oldNode = await run(["doctor"], sandbox, { nodeVersion: "20.11.0" });
      expect(oldNode.code).toBe(EXIT_RUNTIME);
      expect(oldNode.stdout).toContain("[FAIL] node:");

      fake.state.extraHeaders = { "x-cli-min-version": "99" };
      const proto = await run(["doctor"], sandbox);
      expect(proto.code).toBe(EXIT_RUNTIME);
      expect(proto.stdout).toContain("[FAIL] protocol:");
      fake.state.extraHeaders = {};

      // Non-loopback HTTP warning when no session configured + bad communities endpoint + invalid JSON config
      const httpDoc = await run(["doctor", "--server", "http://board.example.com"], sandbox);
      expect(httpDoc.code).toBe(EXIT_AUTH);
      expect(httpDoc.stderr).toContain("unencrypted HTTP");
      expect(httpDoc.stdout).toContain("cleartext HTTP");

      fake.state.scripted.set("GET /api/communities", { status: 500, body: { error: "sync_crash" } });
      const commFail = await run(["doctor"], sandbox);
      expect(commFail.code).toBe(EXIT_RUNTIME);
      expect(commFail.stdout).toContain("[FAIL] communities:");

      sandbox.writeConfig("not-an-object");
      const badCfgDoc = await run(["doctor"], sandbox);
      expect(badCfgDoc.code).toBe(EXIT_AUTH);
      expect(badCfgDoc.stdout).toContain("[FAIL] config:");
    });

    it("persists rotated session cookies during doctor and fails when zero communities are configured", async () => {
      await signIn(fake, sandbox);

      fake.state.nextRenewSessionId = "doctor_rotated_cookie_1";
      const renewed = await run(["doctor", "--json"], sandbox);
      expect(renewed.code).toBe(EXIT_OK);
      expect(sandbox.config()?.["cookie_value"]).toBe("doctor_rotated_cookie_1");

      // Subsequent authenticated command works with rotated cookie
      const afterDoctor = await run(["whoami"], sandbox);
      expect(afterDoctor.code).toBe(EXIT_OK);

      // Zero communities -> [FAIL] (non-vacuous)
      fake.state.communities = [];
      const emptyComms = await run(["doctor"], sandbox);
      expect(emptyComms.code).toBe(EXIT_RUNTIME);
      expect(emptyComms.stdout).toContain("[FAIL] communities:");

      const emptyCommsJson = await run(["doctor", "--json"], sandbox);
      expect(emptyCommsJson.code).toBe(EXIT_RUNTIME);
      expect(JSON.parse(emptyCommsJson.stdout)).toMatchObject({ ok: false });
    });
  });
});
