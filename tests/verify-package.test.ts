import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_PATHS,
  LIMITS,
  REQUIRED_PATHS,
  findEntrypointProblems,
  findManifestProblems,
  findPackProblems,
  parseArguments,
  quoteWindowsArg,
  resolveSmokeCommand,
  sanitizeNpmEnv,
} from "../scripts/verify-package.mjs";

const GOOD_FILES = [
  "LICENSE",
  "README.md",
  "package.json",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/cli.js",
  "dist/commands/auth.js",
  "dist/commands/auth.d.ts",
  "skills/soltask/SKILL.md",
];

const pack = (
  files: string[] = GOOD_FILES,
  extra: Record<string, number> = {},
): { files: Array<{ path: string }>; size: number; unpackedSize: number } => ({
  files: files.map((path) => ({ path })),
  size: 20_000,
  unpackedSize: 80_000,
  ...extra,
});

describe("findPackProblems", () => {
  it("accepts a package of compiled files, manifest, readme, and license", () => {
    expect(findPackProblems(pack())).toEqual([]);
  });

  it("states the limits and required paths it enforces", () => {
    expect(LIMITS).toEqual({ packedBytes: 512 * 1024, unpackedBytes: 512 * 1024 });
    expect(REQUIRED_PATHS).toEqual(["LICENSE", "README.md", "package.json", "dist/index.js", "skills/soltask/SKILL.md"]);
  });

  it.each([
    "src/cli.ts",
    "tests/cli.test.ts",
    "scripts/check-neutrality.mjs",
    ".env",
    ".npmrc",
    ".github/workflows/ci.yml",
    "package-lock.json",
    "tsconfig.json",
    "dist/index.js.map",
    "dist/data.json",
    "dist/.hidden.js",
    "dist/../escape.js",
    "dist/sub/.hidden/x.js",
    "dist/readme.txt",
    "CONTRIBUTING.md",
    "skills/SKILL.md",
    "skills/other/SKILL.md",
    "skills/soltask/README.md",
    "skills/soltask/extra.txt",
    "skills/soltask/sub/SKILL.md",
  ])("flags %s as something that should not ship", (path) => {
    expect(findPackProblems(pack([...GOOD_FILES, path]))).toEqual([`unexpected file in the package: ${path}`]);
  });

  it("allows nested compiled output, declaration files, and the bundled skill", () => {
    for (const path of ["dist/a/b/c.js", "dist/a-b/c_d.d.ts", "dist/x.test.js", "skills/soltask/SKILL.md"]) {
      expect(ALLOWED_PATHS.some((pattern) => pattern.test(path))).toBe(true);
    }
  });

  it("names every required file that is missing", () => {
    const problems = findPackProblems(pack(["package.json", "dist/cli.js"]));
    expect(problems).toEqual([
      "missing from the package: LICENSE",
      "missing from the package: README.md",
      "missing from the package: dist/index.js",
      "missing from the package: skills/soltask/SKILL.md",
    ]);
    const withoutSkill = GOOD_FILES.filter((path) => path !== "skills/soltask/SKILL.md");
    expect(findPackProblems(pack(withoutSkill))).toEqual(["missing from the package: skills/soltask/SKILL.md"]);
  });

  it("holds packed and unpacked size to their budgets", () => {
    expect(findPackProblems(pack(GOOD_FILES, { size: LIMITS.packedBytes, unpackedSize: LIMITS.unpackedBytes }))).toEqual([]);
    expect(findPackProblems(pack(GOOD_FILES, { size: LIMITS.packedBytes + 1 }))).toEqual([
      `the packed tarball is ${LIMITS.packedBytes + 1} bytes, over the ${LIMITS.packedBytes} byte budget`,
    ]);
    expect(findPackProblems(pack(GOOD_FILES, { unpackedSize: LIMITS.unpackedBytes + 1 }))).toEqual([
      `the unpacked package is ${LIMITS.unpackedBytes + 1} bytes, over the ${LIMITS.unpackedBytes} byte budget`,
    ]);
  });

  it("reports several problems together", () => {
    const problems = findPackProblems(pack(["src/x.ts", "package.json"], { size: LIMITS.packedBytes + 5 }));
    expect(problems).toHaveLength(6);
  });
});

describe("findManifestProblems", () => {
  const manifest = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: "soltask",
    bin: { soltask: "dist/index.js" },
    scripts: { build: "tsc", prepack: "npm run build" },
    ...extra,
  });

  it("accepts a manifest with no runtime dependencies and no install scripts", () => {
    expect(findManifestProblems(manifest())).toEqual([]);
    expect(findManifestProblems(manifest({ dependencies: {}, devDependencies: { typescript: "~5.9.0" } }))).toEqual([]);
  });

  it("flags runtime dependencies by name", () => {
    expect(findManifestProblems(manifest({ dependencies: { left: "1.0.0", right: "2.0.0" } }))).toEqual([
      "the package declares runtime dependencies: left, right",
    ]);
  });

  it("flags non-empty optionalDependencies, peerDependencies, bundleDependencies, and bundledDependencies", () => {
    expect(
      findManifestProblems(
        manifest({
          optionalDependencies: {},
          peerDependencies: {},
          bundleDependencies: [],
          bundledDependencies: false,
        }),
      ),
    ).toEqual([]);

    expect(findManifestProblems(manifest({ optionalDependencies: { opt: "1.0.0" } }))).toEqual([
      "the package declares optionalDependencies: opt",
    ]);
    expect(findManifestProblems(manifest({ peerDependencies: { peer: "^1.0.0" } }))).toEqual([
      "the package declares peerDependencies: peer",
    ]);
    expect(findManifestProblems(manifest({ bundleDependencies: ["bundled-pkg"] }))).toEqual([
      "the package declares bundleDependencies: bundled-pkg",
    ]);
    expect(findManifestProblems(manifest({ bundleDependencies: true }))).toEqual([
      "the package declares bundleDependencies: true",
    ]);
    expect(findManifestProblems(manifest({ bundledDependencies: ["bundled-pkg"] }))).toEqual([
      "the package declares bundledDependencies: bundled-pkg",
    ]);
    expect(findManifestProblems(manifest({ bundledDependencies: true }))).toEqual([
      "the package declares bundledDependencies: true",
    ]);
  });

  it.each(["preinstall", "install", "postinstall"])("flags a %s script", (name) => {
    expect(findManifestProblems(manifest({ scripts: { [name]: "node x.js" } }))).toEqual([`the package runs a ${name} script on install`]);
  });

  it("insists that bin.soltask is dist/index.js", () => {
    expect(findManifestProblems(manifest({ bin: { soltask: "src/index.ts" } }))).toEqual([
      'bin.soltask must be dist/index.js, found "src/index.ts"',
    ]);
    expect(findManifestProblems(manifest({ bin: undefined }))).toEqual(["bin.soltask must be dist/index.js, found undefined"]);
  });
});

describe("this package's own manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<string, unknown>;

  it("passes manifest rules and has zero runtime dependencies", () => {
    expect(findManifestProblems(manifest)).toEqual([]);
    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
    expect(manifest).not.toHaveProperty("peerDependencies");
    expect(manifest).not.toHaveProperty("bundledDependencies");
    expect(manifest["files"]).toEqual(["dist", "skills", "README.md", "LICENSE"]);
    expect(manifest["type"]).toBe("module");
    expect(manifest["engines"]).toEqual({ node: ">=22" });
  });
});

describe("parseArguments", () => {
  it("parses full, pack, and smoke modes and rejects invalid combinations", () => {
    expect(parseArguments([])).toEqual({ mode: "full" });
    expect(parseArguments(["--out-dir", "dist-pack"])).toEqual({ mode: "pack", outDir: resolve("dist-pack") });
    expect(parseArguments(["--smoke", "soltask-0.1.0.tgz"])).toEqual({ mode: "smoke", tarball: resolve("soltask-0.1.0.tgz") });
    expect(() => parseArguments(["--out-dir"])).toThrow("--out-dir needs a directory");
    expect(() => parseArguments(["--smoke", "--out-dir"])).toThrow("--smoke needs a tarball");
    expect(() => parseArguments(["--unknown"])).toThrow("unknown argument: --unknown");
    expect(() => parseArguments(["--out-dir", "a", "--smoke", "b.tgz"])).toThrow("use either --out-dir or --smoke, not both");
  });
});

describe("sanitizeNpmEnv", () => {
  it("strips npm_config_dry_run case-insensitively unless --dry-run is explicitly requested", () => {
    const dirty = {
      PATH: "/usr/bin",
      npm_config_dry_run: "true",
      NPM_CONFIG_DRY_RUN: "true",
      Npm_Config_Dry_Run: "true",
      "npm_config_dry-run": "true",
      npm_config_loglevel: "warn",
    };
    expect(sanitizeNpmEnv(["pack", "--json"], dirty)).toEqual({
      PATH: "/usr/bin",
      npm_config_loglevel: "warn",
    });
    expect(sanitizeNpmEnv(["pack", "--dry-run", "--json"], dirty)).toEqual(dirty);
  });
});

describe("findEntrypointProblems", () => {
  it("requires an LF #!/usr/bin/env node shebang and rejects CRLF or missing shebangs", () => {
    expect(findEntrypointProblems("#!/usr/bin/env node\nimport './cli.js';\n")).toEqual([]);
    expect(findEntrypointProblems(Buffer.from("#!/usr/bin/env node\nconsole.log('ok');\n", "utf8"))).toEqual([]);
    expect(findEntrypointProblems("#!/usr/bin/env node\r\nimport './cli.js';\r\n")).toEqual([
      expect.stringContaining("CRLF"),
    ]);
    expect(findEntrypointProblems("import './cli.js';\n")).toEqual([expect.stringContaining("shebang")]);
    expect(findEntrypointProblems("#!/usr/bin/env node")).toEqual([expect.stringContaining("shebang")]);
  });
});

describe("quoteWindowsArg", () => {
  it("escapes % to prevent cmd.exe environment variable expansion alongside spaces and shell metacharacters", () => {
    expect(quoteWindowsArg("plain-arg")).toBe("plain-arg");
    expect(quoteWindowsArg("C:\\my proj\\soltask.cmd")).toBe('"C:\\my proj\\soltask.cmd"');
    expect(quoteWindowsArg("C:\\Users\\%USERNAME%\\soltask.cmd")).toBe("C:\\Users\\^%USERNAME^%\\soltask.cmd");
    expect(quoteWindowsArg("C:\\my %PATH% dir\\soltask.cmd")).toBe('"C:\\my "^%"PATH"^%" dir\\soltask.cmd"');
    expect(quoteWindowsArg("%PATH% dir")).toBe('^%"PATH"^%" dir"');
    expect(quoteWindowsArg("dir %PATH%")).toBe('"dir "^%"PATH"^%');
  });
});

describe("resolveSmokeCommand", () => {
  it("runs process.execPath directly on dist/index.js on Windows without shell:true when available", () => {
    const winDirect = resolveSmokeCommand("C:\\tmp\\proj", ["--version"], {
      isWin: true,
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      hasEntry: true,
    });
    expect(winDirect.shell).toBe(false);
    expect(winDirect.file).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(winDirect.args[0]).toContain("soltask");
    expect(winDirect.args[0]).toContain("index.js");
    expect(winDirect.args[1]).toBe("--version");

    // Fallback when entry script is absent quotes .cmd path safely and escapes %
    const winFallback = resolveSmokeCommand("C:\\my proj\\app", ["--help"], {
      isWin: true,
      execPath: "node.exe",
      hasEntry: false,
    });
    expect(winFallback.shell).toBe(true);
    expect(winFallback.file.startsWith('"')).toBe(true);
    expect(winFallback.file.endsWith('"')).toBe(true);

    const winPctFallback = resolveSmokeCommand("C:\\my %PATH%\\app", ["%TEMP%"], {
      isWin: true,
      execPath: "node.exe",
      hasEntry: false,
    });
    expect(winPctFallback.shell).toBe(true);
    expect(winPctFallback.file).toContain('^%"PATH"^%');
    expect(winPctFallback.args).toEqual(["^%TEMP^%"]);

    // POSIX executes .bin/soltask directly without shell
    const posix = resolveSmokeCommand("/tmp/proj", ["--version"], {
      isWin: false,
      execPath: "/usr/bin/node",
      hasEntry: true,
    });
    expect(posix.shell).toBe(false);
    expect(posix.file).toContain(".bin");
    expect(posix.args).toEqual(["--version"]);
  });
});

describe("verify-package CLI under inherited dry-run env", () => {
  it("packs, verifies, and smoke-tests cleanly when npm_config_dry_run=true is set", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const scriptPath = fileURLToPath(new URL("../scripts/verify-package.mjs", import.meta.url));
    const out = execFileSync(process.execPath, [scriptPath], {
      env: { ...process.env, npm_config_dry_run: "true" },
      encoding: "utf8",
    });
    expect(out).toContain(`verify-package: soltask@${manifest.version} ok`);
  }, 60_000);
});
