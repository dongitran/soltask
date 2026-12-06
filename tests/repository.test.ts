import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GLOBAL_OPTIONS } from "../src/cli.js";
import { buildRegistry } from "../src/commands/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const manifest = JSON.parse(read("package.json")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts: Record<string, string>;
};

describe("package.json", () => {
  it("has no runtime dependencies and pins @types/node to Node 22 matching engines.node", () => {
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.devDependencies?.["@types/node"]).toMatch(/^\^22\./);
  });

  it("installs the git hooks on a developer's machine, wires postinstall, and runs every guard before a release", () => {
    expect(manifest.scripts["prepare"]).toBe("husky");
    expect(manifest.scripts["postinstall"]).toBe("node dist/postinstall.js");
    const release = manifest.scripts["prepublishOnly"] ?? "";
    for (const step of ["typecheck", "lint", "test:ci", "verify:package", "neutrality -- --history", "neutrality -- --tarball"]) {
      expect(release, step).toContain(step);
    }
  });
});

describe("git hooks", () => {
  it.each([
    ["pre-commit", "check-neutrality.mjs --staged"],
    ["commit-msg", 'check-neutrality.mjs --message-file "$1"'],
    ["pre-push", "check-neutrality.mjs --history"],
  ])("%s runs the neutrality guard", (hook, command) => {
    expect(read(`.husky/${hook}`)).toContain(command);
  });

  it.skipIf(process.platform === "win32")("are executable", () => {
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
      expect(statSync(join(root, ".husky", hook)).mode & 0o111, hook).not.toBe(0);
    }
  });

  it("fall back to structural rules loudly when the private denylist is not on the machine", () => {
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
      const text = read(`.husky/${hook}`);
      expect(text, hook).toContain("--structural-only");
      expect(text, hook).toContain(">&2");
      expect(text, hook).toContain("soltask-neutrality");
    }
  });

  it("keeps lint-staged in the pre-commit hook", () => {
    expect(read(".husky/pre-commit")).toContain("npx lint-staged");
  });
});

describe(".gitignore", () => {
  const lines = read(".gitignore").split(/\r?\n/);

  it.each(["node_modules/", "dist/", "coverage/", "*.tgz", ".env", ".soltask-state.json", "*.local.yaml"])("ignores %s", (entry) => {
    expect(lines).toContain(entry);
  });

  it("keeps coding assistant files out of the repository", () => {
    for (const entry of [[".cla", "ude/"], ["CLA", "UDE.md"], [".cur", "sor/"], [".co", "dex/"], [".gem", "ini/"], ["AGE", "NTS.md"]]) {
      expect(lines, entry.join("")).toContain(entry.join(""));
    }
  });
});

describe("workflows", () => {
  const names = ["ci", "neutrality", "audit", "codeql", "dependency-review", "zizmor"];

  it.each(names)("%s pins every action to a full commit SHA and grants no permission by default", (name) => {
    const text = read(`.github/workflows/${name}.yml`);
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) {
      expect(action, action).toMatch(/@[0-9a-f]{40}$/);
    }
    expect(text).toMatch(/^permissions: \{\}$/m);
    expect(text).toContain("persist-credentials: false");
  });

  it("installs dependencies with --ignore-scripts in every workflow that installs", () => {
    for (const name of names) {
      const installs = [...read(`.github/workflows/${name}.yml`).matchAll(/npm (?:ci|install)[^\n]*/g)].map((match) => match[0]);
      for (const install of installs) {
        expect(install, `${name}: ${install}`).toContain("--ignore-scripts");
      }
    }
  });

  it("reads the full history for neutrality, fails closed on upstream non-Dependabot runs, and keeps structural-only for forks and Dependabot", () => {
    for (const name of ["ci", "neutrality"]) {
      const text = read(`.github/workflows/${name}.yml`);
      expect(text, name).toContain("fetch-depth: 0");
      expect(text, name).toContain("--history");
      expect(text, name).toContain("--structural-only --history");
      expect(text, name).toContain("github.repository == 'dongitran/soltask'");
      expect(text, name).toContain("github.event.pull_request.user.id == 49699333");
      expect(text, name).toContain("github.event.pull_request.user.id != 49699333");
      expect(text, name).not.toContain("dependabot[bot]");
      expect(text, name).not.toContain('if [[ -n "$NEUTRALITY_DENYLIST" ]]');
    }
    for (const name of names) {
      const text = read(`.github/workflows/${name}.yml`);
      expect(text, `${name} must not use spoofable github.actor`).not.toContain("github.actor");
    }
  });

  it("gates npm publish strictly on manual workflow_dispatch without an environment override, scans the verified tarball directly, and smoke-tests macOS", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("github.event_name == 'workflow_dispatch'");
    expect(ci).toContain("inputs.publish == true");
    expect(ci).not.toContain("github.event_name == 'push' ||");
    expect(ci).toContain("--tarball-file");
    expect(ci).toContain("windows-latest");
    expect(ci).toContain("macos-latest");
    const publishBlock = ci.slice(ci.indexOf("\n  publish:"), ci.indexOf("\n  release:"));
    expect(publishBlock).not.toMatch(/^\s+environment:/m);
  });

  it("never prints the private denylist secret", () => {
    for (const name of names) {
      const text = read(`.github/workflows/${name}.yml`);
      for (const line of text.split("\n").filter((candidate) => candidate.includes("NEUTRALITY_DENYLIST"))) {
        expect(line, `${name}: ${line}`).toMatch(
          /^\s*(NEUTRALITY_DENYLIST: \$\{\{ secrets\.NEUTRALITY_DENYLIST \}\}|if \[\[ -n "\$NEUTRALITY_DENYLIST" \]\]; then)$/,
        );
      }
    }
  });
});

describe("documentation", () => {
  it("documents wire vocabulary and neutrality guard in CONTRIBUTING.md", () => {
    const text = read("CONTRIBUTING.md");
    expect(text).toContain("Wire vocabulary and neutrality");
    expect(text).toContain("never the matched text");
    expect(text).toContain("soltask-neutrality");
  });

  it("documents session custody, origin binding, zero nsec persistence, automatic updates, and skill synchronization in SECURITY.md", () => {
    const text = read("SECURITY.md");
    expect(text).toContain("SOLTASK_COOKIE");
    expect(text).toContain("SOLTASK_UNLOCK_KEY");
    expect(text).toContain("SOLTASK_TOKEN");
    expect(text).toContain("Origin binding");
    expect(text).toContain("Zero `nsec` persistence");
    expect(text).toContain("No-redirect policy");
    expect(text).toContain("Automatic updates");
    expect(text).toContain("--ignore-scripts");
    expect(text).toContain("Agent skill synchronization");
    expect(text).toContain("postinstall");
    expect(text).toContain("SOLTASK_SKILL_SYNC");
    expect(text).toContain("skill-sync.json");
  });

  it("documents every top-level command and subcommand from buildRegistry() in README.md", () => {
    const readme = read("README.md");
    const registry = buildRegistry();
    expect(registry.length).toBeGreaterThan(0);

    for (const command of registry) {
      const pattern = new RegExp(`(?:\`${command.name}\`|soltask ${command.name}\\b)`);
      expect(readme, `README.md must document top-level command '${command.name}'`).toMatch(pattern);

      if (command.subcommands !== undefined) {
        expect(command.subcommands.length, `${command.name} subcommands`).toBeGreaterThan(0);
        for (const sub of command.subcommands) {
          expect(readme, `README.md must document subcommand '${command.name} ${sub.name}'`).toContain(
            `${command.name} ${sub.name}`,
          );
        }
      }
    }

    const configCmd = registry.find((command) => command.name === "config");
    expect(configCmd?.subcommands?.map((sub) => sub.name)).toEqual(["show", "set", "unset"]);

    const draftCmd = registry.find((command) => command.name === "draft");
    expect(draftCmd?.subcommands?.map((sub) => sub.name)).toEqual([
      "list",
      "show",
      "create",
      "update",
      "delete",
      "send",
      "retry",
    ]);

    const skillCmd = registry.find((command) => command.name === "skill");
    expect(skillCmd?.subcommands?.map((sub) => sub.name)).toEqual(["sync"]);
  });

  it("documents all exit codes, global options, credential env vars, and doc links in README.md", () => {
    const readme = read("README.md");

    for (const code of [0, 1, 2, 3, 4, 5]) {
      expect(readme, `README.md must document exit code ${code}`).toContain(`| \`${code}\` |`);
    }

    for (const option of Object.keys(GLOBAL_OPTIONS)) {
      expect(readme, `README.md must document global option --${option}`).toContain(`--${option}`);
    }
    expect(readme).toContain("--dry-run");
    expect(readme).toContain("--wait-live");
    expect(readme).toContain("--json");

    for (const envVar of [
      "SOLTASK_SERVER",
      "SOLTASK_CONFIG",
      "SOLTASK_COMMUNITY",
      "SOLTASK_COOKIE",
      "SOLTASK_UNLOCK_KEY",
      "SOLTASK_TOKEN",
      "SOLTASK_NSEC",
      "SOLTASK_SSE_IDLE_MS",
      "SOLTASK_DEBUG",
      "SOLTASK_AUTO_UPDATE",
      "SOLTASK_UPDATE_INTERVAL_MINUTES",
      "SOLTASK_NPM_REGISTRY",
      "SOLTASK_UPDATE_DEBUG",
      "SOLTASK_SELF_UPDATE_REEXEC",
      "SOLTASK_SKILL_SYNC",
      "SOLTASK_SKILL_SYNC_DEBUG",
    ]) {
      expect(readme, `README.md must document env var ${envVar}`).toContain(envVar);
    }

    expect(readme).toContain("self-update");
    expect(readme).toContain("self-update --check");
    expect(readme).toContain("skill sync");
    expect(readme).toContain("skill sync --dir");
    expect(readme).toContain("postinstall");
    expect(readme).toContain("CONTRIBUTING.md");
    expect(readme).toContain("SECURITY.md");
  });
});
