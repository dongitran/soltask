import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMissingAuthHint } from "../src/cli.js";
import { ENV_COOKIE, ENV_UNLOCK_KEY } from "../src/config.js";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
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
});
