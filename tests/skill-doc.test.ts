import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GLOBAL_OPTIONS } from "../src/cli.js";
import { buildRegistry } from "../src/commands/index.js";
import {
  ENV_COMMUNITY,
  ENV_CONFIG,
  ENV_COOKIE,
  ENV_NSEC,
  ENV_SERVER,
  ENV_SSE_IDLE_MS,
  ENV_TOKEN,
  ENV_UNLOCK_KEY,
} from "../src/config.js";
import {
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_VALIDATION,
  EXIT_WATCH_STOPPED,
} from "../src/errors.js";
import {
  ENV_AUTO_UPDATE,
  ENV_REEXEC_MARKER,
  ENV_UPDATE_DEBUG,
  ENV_UPDATE_INTERVAL_MINUTES,
} from "../src/self-update/policy.js";
import { ENV_NPM_REGISTRY } from "../src/self-update/registry.js";
import { ENV_SKILL_SYNC, ENV_SKILL_SYNC_DEBUG } from "../src/skills/policy.js";
import { scanPath, scanText } from "../scripts/check-neutrality.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_REL_PATH = "skills/soltask/SKILL.md";
const SKILL_PATH = join(root, SKILL_REL_PATH);
const MAX_SKILL_BYTES = 11_000;

const EXPECTED_ENV_VARS = [
  ENV_SERVER,
  ENV_CONFIG,
  ENV_COMMUNITY,
  ENV_COOKIE,
  ENV_UNLOCK_KEY,
  ENV_TOKEN,
  ENV_NSEC,
  ENV_SSE_IDLE_MS,
  "SOLTASK_DEBUG",
  ENV_AUTO_UPDATE,
  ENV_UPDATE_INTERVAL_MINUTES,
  ENV_NPM_REGISTRY,
  ENV_UPDATE_DEBUG,
  ENV_REEXEC_MARKER,
  ENV_SKILL_SYNC,
  ENV_SKILL_SYNC_DEBUG,
] as const;

interface ParsedFrontmatter {
  readonly raw: string;
  readonly fields: Record<string, string>;
  readonly body: string;
}

function parseFrontmatter(content: string): ParsedFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(content);
  if (match === null) {
    throw new Error(`${SKILL_REL_PATH} must start with YAML frontmatter delimited by ---`);
  }
  const raw = match[1] ?? "";
  const body = match[2] ?? "";
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const kv = /^([a-z][a-z0-9_-]*):\s*(.+)$/.exec(line);
    if (kv === null) {
      throw new Error(`Unexpected frontmatter line (must be single-line key: value): ${JSON.stringify(line)}`);
    }
    const key = kv[1] ?? "";
    if (Object.hasOwn(fields, key)) {
      throw new Error(`Duplicate frontmatter key: ${key}`);
    }
    const value = (kv[2] ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
    fields[key] = value;
  }
  return { raw, fields, body };
}

function readSkill(): string {
  expect(existsSync(SKILL_PATH), `${SKILL_REL_PATH} must exist`).toBe(true);
  return readFileSync(SKILL_PATH, "utf8");
}

function readReadme(): string {
  return readFileSync(join(root, "README.md"), "utf8");
}

describe("bundled soltask skill (skills/soltask/SKILL.md)", () => {
  it("has valid YAML frontmatter with name=soltask and concise triggering-only description", () => {
    const content = readSkill();
    const { raw, fields } = parseFrontmatter(content);

    expect(Object.keys(fields).sort()).toEqual(["description", "name"]);
    expect(raw.length).toBeLessThanOrEqual(1024);
    expect(fields["name"]).toBe("soltask");

    const description = fields["description"] ?? "";
    expect(description.startsWith("Use when ")).toBe(true);
    expect(description.length).toBeLessThanOrEqual(500);
    // Description must list triggering conditions only, never summarize workflows or use first-person voice.
    expect(description).not.toMatch(/\b(?:first run|then run|step \d|workflow:|steps:)\b/i);
    expect(description).not.toMatch(/\bI\b|\b(?:my|we|our)\b/i);
    expect(description).not.toContain("->");
    expect(() => parseFrontmatter("---\nname: soltask\nname: duplicate\n---\nbody\n")).toThrow(/Duplicate frontmatter key/);
  });

  it("stays within the lean byte budget for npm package headroom", () => {
    const content = readSkill();
    const byteLength = Buffer.byteLength(content, "utf8");
    expect(byteLength).toBeGreaterThan(0);
    expect(byteLength).toBeLessThanOrEqual(MAX_SKILL_BYTES);
  });

  it("documents every top-level command, subcommand, help command, and global option from source", () => {
    const content = readSkill();
    const registry = buildRegistry();
    expect(registry.length).toBeGreaterThan(0);

    expect(content).toMatch(/(?:`help\b|soltask help\b)/);

    for (const command of registry) {
      const cmdPattern = new RegExp(`(?:\`${command.name}(?:\\b| )|soltask ${command.name}\\b)`);
      expect(content, `${SKILL_REL_PATH} must document top-level command '${command.name}'`).toMatch(cmdPattern);

      if (command.subcommands !== undefined) {
        expect(command.subcommands.length, `${command.name} subcommands`).toBeGreaterThan(0);
        for (const sub of command.subcommands) {
          const subPattern = new RegExp(`\\b${command.name} ${sub.name}\\b`);
          expect(content, `${SKILL_REL_PATH} must document subcommand '${command.name} ${sub.name}'`).toMatch(subPattern);
        }
      }
    }

    for (const option of Object.keys(GLOBAL_OPTIONS)) {
      expect(content, `${SKILL_REL_PATH} must document global option --${option}`).toContain(`--${option}`);
    }
  });

  it("documents every exit code (0..5) and every SOLTASK_* environment variable from README.md", () => {
    const content = readSkill();
    const readme = readReadme();

    const exitCodes = [EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION, EXIT_AUTH, EXIT_CONFLICT, EXIT_WATCH_STOPPED];
    expect(exitCodes).toEqual([0, 1, 2, 3, 4, 5]);
    for (const code of exitCodes) {
      expect(content, `${SKILL_REL_PATH} must document exit code ${code}`).toContain(`| \`${code}\` |`);
    }

    const readmeEnvVars = [...new Set([...readme.matchAll(/\bSOLTASK_[A-Z0-9_]+\b/g)].map((m) => m[0]))].sort();
    expect(readmeEnvVars).toEqual([...EXPECTED_ENV_VARS].sort());

    for (const envVar of readmeEnvVars) {
      expect(content, `${SKILL_REL_PATH} must document env var ${envVar}`).toContain(envVar);
    }
  });

  it("stays strictly tool-agnostic, structurally neutral, documents skill sync, and stays free of nonexistent commands", () => {
    const content = readSkill();
    expect(scanPath(SKILL_REL_PATH)).toEqual([]);
    expect(scanText(content, SKILL_REL_PATH)).toEqual([]);
    expect(content).toMatch(/\bskill sync\b/);
    expect(content).toMatch(/\bSOLTASK_SKILL_SYNC\b/);
    expect(content).not.toMatch(/`reopen\b|soltask reopen\b/);
    expect(content).not.toMatch(/--if-status|--if-last/);
  });

  it("is documented in README.md", () => {
    const readme = readReadme();
    expect(readme).toContain(SKILL_REL_PATH);
  });
});
