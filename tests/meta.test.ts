import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, signIn } from "./helpers/run-cli.js";

describe("meta command", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    fake = await startFakeServer();
    sandbox = new Sandbox();
    await signIn(fake, sandbox);
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  it("shows help and reads current task metadata in text and JSON modes without sending PUT", async () => {
    const help = await run(["meta", "--help"], sandbox);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout).toContain("--priority");
    expect(help.stdout).toContain("--labels");
    expect(help.stdout).toContain("--clear-labels");
    expect(help.stdout).toContain("--add-label");
    expect(help.stdout).toContain("--remove-label");

    // Read by key across all communities (no --community passed)
    const readText = await run(["meta", "TM-1"], sandbox);
    expect(readText.code).toBe(EXIT_OK);
    expect(readText.stdout).toContain("TM-1");
    expect(readText.stdout).toContain("team");
    expect(readText.stdout).toContain("normal");
    expect(readText.stdout).toContain("backend");
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);

    // Read by hex prefix with --community and --json
    const readJson = await run(["meta", "33333333", "--community", "team", "--json"], sandbox);
    expect(readJson.code).toBe(EXIT_OK);
    expect(JSON.parse(readJson.stdout)).toEqual({
      key: "TM-2",
      root: "33".repeat(32),
      community: "team",
      priority: "high",
      labels: [],
    });

    // Text read mode when labels are empty prints (none)
    const emptyLabelsText = await run(["meta", "TM-2", "--community", "team"], sandbox);
    expect(emptyLabelsText.code).toBe(EXIT_OK);
    expect(emptyLabelsText.stdout).toContain("(none)");
  });

  it("updates priority and labels with --priority, --labels, --clear-labels, --add-label, and --remove-label", async () => {
    // Update priority + add labels (preserves existing order and deduplicates)
    const added = await run(
      ["meta", "TM-1", "--priority", "urgent", "--add-label", "api,backend", "--add-label", "security"],
      sandbox,
    );
    expect(added.code).toBe(EXIT_OK);
    expect(added.stdout.trim()).toBe("Updated TM-1 metadata: priority=urgent, labels=backend, api, security");

    // Remove one label and add another in JSON mode
    const swapped = await run(
      ["meta", "TM-1", "--remove-label", "api", "--add-label", "ops", "--json"],
      sandbox,
    );
    expect(swapped.code).toBe(EXIT_OK);
    expect(JSON.parse(swapped.stdout)).toEqual({
      ok: true,
      key: "TM-1",
      root: "11".repeat(32),
      community: "team",
      priority: "urgent",
      labels: ["backend", "security", "ops"],
      previous: {
        priority: "urgent",
        labels: ["backend", "api", "security"],
      },
    });

    // Replace all labels via --labels (repeatable CSV)
    const replaced = await run(
      ["meta", "TM-1", "--labels", "one,two", "--labels", "two,three", "--priority", "low"],
      sandbox,
    );
    expect(replaced.code).toBe(EXIT_OK);
    expect(replaced.stdout.trim()).toBe("Updated TM-1 metadata: priority=low, labels=one, two, three");

    // Clear all labels via --clear-labels
    const cleared = await run(["meta", "TM-1", "--clear-labels"], sandbox);
    expect(cleared.code).toBe(EXIT_OK);
    expect(cleared.stdout.trim()).toBe("Updated TM-1 metadata: priority=low, labels=(none)");

    // Update only priority without label flags preserves existing labels
    await run(["meta", "TM-1", "--labels", "keep-me"], sandbox);
    const prioOnly = await run(["meta", "TM-1", "--priority", "high", "--json"], sandbox);
    expect(prioOnly.code).toBe(EXIT_OK);
    expect(JSON.parse(prioOnly.stdout)).toMatchObject({
      ok: true,
      key: "TM-1",
      priority: "high",
      labels: ["keep-me"],
      previous: { priority: "low", labels: ["keep-me"] },
    });
  });

  it("supports --dry-run (text and JSON) and --wait-live without mutating server state", async () => {
    fake.state.communityStatusQueue = [
      { team: "connecting", ops: "live" },
      { team: "live", ops: "live" },
    ];

    const dryJson = await run(
      ["meta", "TM-1", "--community", "team", "--priority", "high", "--add-label", "urgent-fix", "--wait-live", "--dry-run", "--json"],
      sandbox,
      { sleepFn: async () => undefined },
    );
    expect(dryJson.code).toBe(EXIT_OK);
    expect(JSON.parse(dryJson.stdout)).toEqual({
      ok: true,
      dry_run: true,
      action: "meta.update",
      key: "TM-1",
      root: "11".repeat(32),
      community: "team",
      previous: { priority: "normal", labels: ["backend"] },
      next: { priority: "high", labels: ["backend", "urgent-fix"] },
    });
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);

    const dryText = await run(["meta", "TM-1", "--clear-labels", "--dry-run"], sandbox);
    expect(dryText.code).toBe(EXIT_OK);
    expect(dryText.stdout).toContain("Dry run:");
    expect(dryText.stdout).toContain("backend");
    expect(dryText.stdout).toContain("(none)");
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);

    // Wait-live without explicit --community waits across all communities
    fake.state.communityStatusQueue = [
      { team: "connecting", ops: "connecting" },
      { team: "live", ops: "live" },
    ];
    const readWaitAll = await run(["meta", "TM-1", "--wait-live", "--json"], sandbox, {
      sleepFn: async () => undefined,
    });
    expect(readWaitAll.code).toBe(EXIT_OK);
    expect(JSON.parse(readWaitAll.stdout)).toMatchObject({ key: "TM-1", priority: "normal" });
  });

  it("validates mutually exclusive label flags, label limits, invalid priority, and missing tasks", async () => {
    // --labels + --clear-labels
    expect((await run(["meta", "TM-1", "--labels", "a", "--clear-labels"], sandbox)).code).toBe(EXIT_VALIDATION);
    // --labels + --add-label
    expect((await run(["meta", "TM-1", "--labels", "a", "--add-label", "b"], sandbox)).code).toBe(EXIT_VALIDATION);
    // --labels + --remove-label
    expect((await run(["meta", "TM-1", "--labels", "a", "--remove-label", "b"], sandbox)).code).toBe(EXIT_VALIDATION);
    // --clear-labels + --add-label
    expect((await run(["meta", "TM-1", "--clear-labels", "--add-label", "b"], sandbox)).code).toBe(EXIT_VALIDATION);
    // --clear-labels + --remove-label
    expect((await run(["meta", "TM-1", "--clear-labels", "--remove-label", "b"], sandbox)).code).toBe(EXIT_VALIDATION);

    // Invalid priority choice
    expect((await run(["meta", "TM-1", "--priority", "p0"], sandbox)).code).toBe(EXIT_VALIDATION);

    // Empty --labels / --add-label / --remove-label (including mixed repeatable empty entries)
    expect((await run(["meta", "TM-1", "--labels", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--labels", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--labels", "backend", "--labels", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--add-label", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--add-label", "backend", "--add-label", ""], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--remove-label", "   "], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "TM-1", "--remove-label", "backend", "--remove-label", "   "], sandbox)).code).toBe(
      EXIT_VALIDATION,
    );

    // meta uses resolveTaskTarget (ZERO detail GET /api/tasks/team/<ROOT> for key lookup!)
    fake.requests.length = 0;
    const readNoDetail = await run(["meta", "-c", "team", "TM-1", "--json"], sandbox);
    expect(readNoDetail.code).toBe(EXIT_OK);
    expect(fake.requests.some((r) => r.path === `/api/tasks/team/${"11".repeat(32)}`)).toBe(false);

    // Empty task ref or missing positional
    expect((await run(["meta"], sandbox)).code).toBe(EXIT_VALIDATION);
    expect((await run(["meta", "   "], sandbox)).code).toBe(EXIT_VALIDATION);

    // > 10 labels after merge (TM-1 already has "backend", adding 10 more -> 11)
    const tooMany = await run(
      ["meta", "TM-1", "--add-label", "l1,l2,l3,l4,l5,l6,l7,l8,l9,l10"],
      sandbox,
    );
    expect(tooMany.code).toBe(EXIT_VALIDATION);
    expect(tooMany.stderr).toContain("10");

    // Label > 40 chars
    const tooLong = await run(["meta", "TM-1", "--add-label", "z".repeat(41)], sandbox);
    expect(tooLong.code).toBe(EXIT_VALIDATION);
    expect(tooLong.stderr).toContain("40");

    // Unknown task ref -> EXIT_RUNTIME (404)
    const missing = await run(["meta", "TM-999", "--json"], sandbox);
    expect(missing.code).toBe(EXIT_RUNTIME);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: "not_found", status: 404 });

    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);
  });
});
