import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED_PATHS,
  ALLOWED_POSTINSTALL,
  LIMITS,
  REQUIRED_PATHS,
  extractModuleSpecifiers,
  findEntrypointProblems,
  findManifestProblems,
  findPackProblems,
  findPostinstallProblems,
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
  "dist/postinstall.js",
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
    expect(ALLOWED_POSTINSTALL).toBe("node dist/postinstall.js");
    expect(LIMITS).toEqual({ packedBytes: 512 * 1024, unpackedBytes: 640 * 1024 });
    expect(REQUIRED_PATHS).toEqual([
      "LICENSE",
      "README.md",
      "package.json",
      "dist/index.js",
      "dist/postinstall.js",
      "skills/soltask/SKILL.md",
    ]);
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
      "missing from the package: dist/postinstall.js",
      "missing from the package: skills/soltask/SKILL.md",
    ]);
    const withoutSkill = GOOD_FILES.filter((path) => path !== "skills/soltask/SKILL.md");
    expect(findPackProblems(pack(withoutSkill))).toEqual(["missing from the package: skills/soltask/SKILL.md"]);
    const withoutPostinstall = GOOD_FILES.filter((path) => path !== "dist/postinstall.js");
    expect(findPackProblems(pack(withoutPostinstall))).toEqual(["missing from the package: dist/postinstall.js"]);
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
    expect(problems).toHaveLength(7);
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

  it.each(["preinstall", "install"])("flags a %s script unconditionally", (name) => {
    expect(findManifestProblems(manifest({ scripts: { [name]: "node x.js" } }))).toEqual([`the package runs a ${name} script on install`]);
  });

  it("allows ONLY the exact node dist/postinstall.js postinstall script", () => {
    expect(findManifestProblems(manifest({ scripts: { postinstall: ALLOWED_POSTINSTALL } }))).toEqual([]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "node x.js" } }))).toEqual([
      `manifest.scripts.postinstall must be ${JSON.stringify(ALLOWED_POSTINSTALL)}, found "node x.js"`,
    ]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "" } }))).toEqual([
      `manifest.scripts.postinstall must be ${JSON.stringify(ALLOWED_POSTINSTALL)}, found ""`,
    ]);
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

describe("extractModuleSpecifiers and findPostinstallProblems", () => {
  const scratchDirs: string[] = [];
  const mkPkg = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "soltask-verify-postinstall-"));
    scratchDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("extracts static, multi-line, side-effect, dynamic import, and require specifiers", () => {
    const src = [
      'import { a,\n  b } from "./local.js";',
      'import fs from "node:fs";',
      'export { x } from "../shared.js";',
      'export * from "./reexport.js";',
      'import "./side.js";',
      'const m = await import("external-dyn");',
      'const c = require("external-cjs");',
    ].join("\n");
    expect(extractModuleSpecifiers(src)).toEqual([
      "./local.js",
      "node:fs",
      "../shared.js",
      "./reexport.js",
      "./side.js",
      "external-dyn",
      "external-cjs",
    ]);
  });

  it("validates the postinstall import graph and rejects missing entrypoints, bare packages, escapes, and broken relative links", () => {
    // Missing entrypoint
    const emptyPkg = mkPkg();
    expect(findPostinstallProblems(emptyPkg)).toEqual(["missing postinstall entrypoint: dist/postinstall.js"]);

    // Empty entrypoint
    const blankPkg = mkPkg();
    mkdirSync(join(blankPkg, "dist"), { recursive: true });
    writeFileSync(join(blankPkg, "dist", "postinstall.js"), "   \n");
    expect(findPostinstallProblems(blankPkg)).toEqual(["postinstall entrypoint is empty: dist/postinstall.js"]);

    // Clean pure node:* + relative graph passes
    const cleanPkg = mkPkg();
    mkdirSync(join(cleanPkg, "dist", "skills"), { recursive: true });
    writeFileSync(join(cleanPkg, "dist", "postinstall.js"), 'import { run } from "./skills/sync.js";\nrun();\n');
    writeFileSync(join(cleanPkg, "dist", "skills", "sync.js"), 'import { readFileSync } from "node:fs";\nimport { ok } from "../util.js";\nexport const run = () => [readFileSync, ok];\n');
    writeFileSync(join(cleanPkg, "dist", "util.js"), "export const ok = true;\n");
    expect(findPostinstallProblems(cleanPkg)).toEqual([]);

    // Transitive bare external import is caught
    const barePkg = mkPkg();
    mkdirSync(join(barePkg, "dist", "skills"), { recursive: true });
    writeFileSync(join(barePkg, "dist", "postinstall.js"), 'import "./skills/sync.js";\n');
    writeFileSync(join(barePkg, "dist", "skills", "sync.js"), 'import chalk from "chalk";\nexport default chalk;\n');
    expect(findPostinstallProblems(barePkg)).toEqual([
      'postinstall graph (dist/skills/sync.js) imports disallowed non-node specifier: "chalk"',
    ]);

    // Missing relative target and dist/ escape are caught
    const brokenPkg = mkPkg();
    mkdirSync(join(brokenPkg, "dist"), { recursive: true });
    writeFileSync(join(brokenPkg, "package.json"), "{}");
    writeFileSync(
      join(brokenPkg, "dist", "postinstall.js"),
      'import "./missing.js";\nimport "../package.json";\n',
    );
    expect(findPostinstallProblems(brokenPkg)).toEqual([
      'postinstall graph (dist/postinstall.js) references missing relative module: "./missing.js"',
      'postinstall graph (dist/postinstall.js) imports outside dist/: "../package.json"',
    ]);

    // Symlinked relative module inside dist/ is rejected via O_NOFOLLOW/no-follow read verification
    const symPkg = mkPkg();
    const externalJs = join(mkPkg(), "external.js");
    writeFileSync(externalJs, "export const x = 1;\n");
    mkdirSync(join(symPkg, "dist", "skills"), { recursive: true });
    writeFileSync(join(symPkg, "dist", "postinstall.js"), 'import "./skills/sync.js";\n');
    symlinkSync(externalJs, join(symPkg, "dist", "skills", "sync.js"));
    expect(findPostinstallProblems(symPkg)).toEqual([
      'postinstall graph (dist/postinstall.js) imports symlinked module: "./skills/sync.js"',
    ]);

    // Symlinked dist/postinstall.js entrypoint itself is rejected as non-regular file
    const symEntryPkg = mkPkg();
    mkdirSync(join(symEntryPkg, "dist"), { recursive: true });
    symlinkSync(externalJs, join(symEntryPkg, "dist", "postinstall.js"));
    expect(findPostinstallProblems(symEntryPkg)).toEqual([
      "postinstall entrypoint must be a regular file: dist/postinstall.js",
    ]);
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
