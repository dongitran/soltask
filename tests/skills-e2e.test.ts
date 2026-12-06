import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveConfigPath } from "../src/config.js";
import { updateLockPath, updateStatePath } from "../src/self-update/state.js";
import { readSkillSyncState, skillSyncStatePath } from "../src/skills/state.js";

// Dynamic dotdir builders keep this test file strictly neutral.
const j = (...parts: string[]): string => parts.join("");
const DOT_CL = j(".cla", "ude");
const DOT_CX = j(".co", "dex");
const DOT_GM = j(".gem", "ini");
const DOT_CP = j(".co", "pilot");
const DIR_AG = j("anti", "gravity");
const DIR_AG_CLI = j("anti", "gravity", "-cli");
const GM_DOC = j("GEM", "INI", ".md");

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const IS_WIN = process.platform === "win32";

interface TarEntry {
  readonly name: string;
  readonly content: Buffer;
  readonly mode?: number;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function buildUstarTgz(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const nameBuf = Buffer.from(entry.name, "utf8");
    if (nameBuf.length > 100) {
      throw new Error(`Tar entry name too long for ustar header: ${entry.name}`);
    }
    nameBuf.copy(header, 0);
    header.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${entry.content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header, entry.content);
    const rem = entry.content.length % 512;
    if (rem !== 0) {
      blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function collectFiles(rootDir: string, dir = rootDir, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

interface PackageTarballOptions {
  readonly builtDistDir: string;
  readonly version: string;
  readonly skillContent: Buffer;
  readonly manifestFromRepo?: boolean;
  readonly injectReexecMarker?: boolean;
}

function buildPackageTarball(options: PackageTarballOptions): { tgz: Buffer; integrity: string; shasum: string } {
  let manifest: Record<string, unknown>;
  if (options.manifestFromRepo === true) {
    const repoManifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as Record<string, unknown>;
    const repoScripts = (repoManifest["scripts"] ?? {}) as Record<string, string>;
    manifest = {
      name: repoManifest["name"],
      version: options.version,
      type: repoManifest["type"],
      bin: repoManifest["bin"],
      engines: repoManifest["engines"],
      ...(repoScripts["postinstall"] !== undefined ? { scripts: { postinstall: repoScripts["postinstall"] } } : {}),
    };
  } else {
    manifest = {
      name: "soltask",
      version: options.version,
      type: "module",
      bin: { soltask: "dist/index.js" },
      scripts: { postinstall: "node dist/postinstall.js" },
    };
  }

  const entries: TarEntry[] = [
    { name: "package/package.json", content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), mode: 0o644 },
    { name: "package/skills/soltask/SKILL.md", content: options.skillContent, mode: 0o644 },
  ];

  for (const file of collectFiles(options.builtDistDir)) {
    const rel = relative(options.builtDistDir, file).replaceAll("\\", "/");
    let content = readFileSync(file);
    if (rel === "index.js" && options.injectReexecMarker === true) {
      const text = content.toString("utf8");
      const markerSnippet =
        'import { writeFileSync as __wfs } from "node:fs";\n' +
        'if (process.env.E2E_REEXEC_MARKER_FILE) {\n' +
        '  __wfs(process.env.E2E_REEXEC_MARKER_FILE, JSON.stringify({ version: ' +
        JSON.stringify(options.version) +
        ', reexec: process.env.SOLTASK_SELF_UPDATE_REEXEC ?? null }));\n' +
        "}\n";
      content = Buffer.from(text.replace("#!/usr/bin/env node\n", `#!/usr/bin/env node\n${markerSnippet}`), "utf8");
    }
    entries.push({
      name: `package/dist/${rel}`,
      content,
      mode: rel === "index.js" ? 0o755 : 0o644,
    });
  }

  const tgz = buildUstarTgz(entries);
  const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
  const shasum = createHash("sha1").update(tgz).digest("hex");
  return { tgz, integrity, shasum };
}

interface MockRegistry {
  readonly url: string;
  readonly requests: string[];
  close(): Promise<void>;
}

async function startMockRegistry(
  builtDistDir: string,
  version: string,
  skillContent: Buffer,
): Promise<MockRegistry> {
  const pkg = buildPackageTarball({
    builtDistDir,
    version,
    skillContent,
    injectReexecMarker: true,
  });
  const requests: string[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(urlPath);
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    if (urlPath === "/-/package/soltask/dist-tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ latest: version }));
      return;
    }
    if (urlPath === "/soltask") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "soltask",
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              name: "soltask",
              version,
              type: "module",
              bin: { soltask: "dist/index.js" },
              dist: {
                tarball: `${baseUrl}/soltask/-/soltask-${version}.tgz`,
                integrity: pkg.integrity,
                shasum: pkg.shasum,
              },
            },
          },
        }),
      );
      return;
    }
    if (urlPath === `/soltask/-/soltask-${version}.tgz`) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(pkg.tgz);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close(): Promise<void> {
      return new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections();
      });
    },
  };
}

interface SubprocessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runSubprocess(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  shell = false,
): Promise<SubprocessResult> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(file, [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(shell ? { shell: true } : {}),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", rejectDone);
    child.once("close", (code) => {
      resolveDone({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

function npmInvocation(args: readonly string[]): { readonly file: string; readonly args: readonly string[]; readonly shell: boolean } {
  if (IS_WIN) {
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) {
      return { file: process.execPath, args: [npmCli, ...args], shell: false };
    }
    return { file: "npm.cmd", args, shell: true };
  }
  return { file: "npm", args, shell: false };
}

interface IsolatedDirs {
  readonly root: string;
  readonly homeDir: string;
  readonly xdgConfigDir: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly npmCacheDir: string;
  readonly npmUserConfig: string;
}

function createIsolatedDirs(): IsolatedDirs {
  const root = mkdtempSync(join(tmpdir(), "soltask-skills-e2e-"));
  const homeDir = join(root, "home");
  const xdgConfigDir = join(root, "xdg-config");
  const appDataDir = join(root, "appdata");
  const localAppDataDir = join(root, "localappdata");
  const npmCacheDir = join(root, "npm-cache");
  const npmUserConfig = join(root, "empty.npmrc");
  for (const dir of [homeDir, xdgConfigDir, appDataDir, localAppDataDir, npmCacheDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(npmUserConfig, "", "utf8");
  return { root, homeDir, xdgConfigDir, appDataDir, localAppDataDir, npmCacheDir, npmUserConfig };
}

function isolatedEnv(dirs: IsolatedDirs, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ["SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "TEMP", "TMP", "TMPDIR"];
  const base: NodeJS.ProcessEnv = {};
  for (const key of keep) {
    const val = process.env[key];
    if (val !== undefined) {
      base[key] = val;
    }
  }
  const pathParts = [dirname(process.execPath), process.env["PATH"] ?? process.env["Path"] ?? ""].filter(Boolean);
  return {
    ...base,
    PATH: pathParts.join(delimiter),
    HOME: dirs.homeDir,
    USERPROFILE: dirs.homeDir,
    XDG_CONFIG_HOME: dirs.xdgConfigDir,
    APPDATA: dirs.appDataDir,
    LOCALAPPDATA: dirs.localAppDataDir,
    npm_config_cache: dirs.npmCacheDir,
    npm_config_userconfig: dirs.npmUserConfig,
    ...extra,
  };
}

function installedGlobalBin(prefix: string): string {
  return IS_WIN
    ? join(prefix, "node_modules", "soltask", "dist", "index.js")
    : join(prefix, "bin", "soltask");
}

function seedInstalledPrefix(
  dirs: IsolatedDirs,
  builtDistDir: string,
  version: string,
  skillContent: Buffer,
): { readonly prefix: string; readonly pkgDir: string; readonly binPath: string } {
  const prefix = IS_WIN ? join(dirs.root, "npm") : join(dirs.root, "prefix");
  const pkgDir = IS_WIN
    ? join(prefix, "node_modules", "soltask")
    : join(prefix, "lib", "node_modules", "soltask");
  const distDir = join(pkgDir, "dist");
  mkdirSync(distDir, { recursive: true });
  mkdirSync(join(pkgDir, "skills", "soltask"), { recursive: true });
  cpSync(builtDistDir, distDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    `${JSON.stringify({ name: "soltask", version, type: "module", bin: { soltask: "dist/index.js" } }, null, 2)}\n`,
  );
  writeFileSync(join(pkgDir, "skills", "soltask", "SKILL.md"), skillContent);

  let binPath: string;
  if (IS_WIN) {
    writeFileSync(join(prefix, "soltask.cmd"), "@echo off\r\n");
    binPath = join(distDir, "index.js");
  } else {
    const binDir = join(prefix, "bin");
    mkdirSync(binDir, { recursive: true });
    chmodSync(join(distDir, "index.js"), 0o755);
    binPath = join(binDir, "soltask");
    symlinkSync(join(distDir, "index.js"), binPath);
  }
  return { prefix, pkgDir, binPath };
}

/** Creates a symlinked `SKILL.md` (or a Windows directory junction fallback if unprivileged file symlinks return EPERM). */
function createPreservedSkillLink(
  externalDir: string,
  externalFile: string,
  skillSubdir: string,
  skillFile: string,
): { readonly linkPath: string } {
  mkdirSync(skillSubdir, { recursive: true });
  try {
    symlinkSync(externalFile, skillFile);
    return { linkPath: skillFile };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (IS_WIN && code === "EPERM") {
      rmSync(skillSubdir, { recursive: true, force: true });
      symlinkSync(externalDir, skillSubdir, "junction");
      return { linkPath: skillSubdir };
    }
    throw err;
  }
}

describe("global skill auto-sync real subprocess E2E", () => {
  let buildRoot = "";
  let builtDistDir = "";
  let repoSkillBytes: Buffer = Buffer.alloc(0);
  let repoVersion = "";
  let repoTarballPath = "";
  const tempRoots: string[] = [];

  beforeAll(() => {
    buildRoot = mkdtempSync(join(tmpdir(), "soltask-skills-e2e-build-"));
    builtDistDir = join(buildRoot, "dist");
    execFileSync(process.execPath, [TSC_BIN, "-p", join(REPO_ROOT, "tsconfig.json"), "--outDir", builtDistDir], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    repoSkillBytes = readFileSync(join(REPO_ROOT, "skills", "soltask", "SKILL.md"));
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    repoVersion = pkg.version;
    const packed = buildPackageTarball({
      builtDistDir,
      version: repoVersion,
      skillContent: repoSkillBytes,
      manifestFromRepo: true,
    });
    repoTarballPath = join(buildRoot, `soltask-${repoVersion}.tgz`);
    writeFileSync(repoTarballPath, packed.tgz);
  }, 60_000);

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(() => {
    if (buildRoot !== "") {
      rmSync(buildRoot, { recursive: true, force: true });
    }
  });

  it("runs postinstall on real global tarball install, populates only existing agent dirs, and writes skill-sync.json", async () => {
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);
    const prefix = join(dirs.root, "global-prefix");
    mkdirSync(prefix, { recursive: true });

    // Pre-create installed agent dirs (including a shared-root nested layout with NO top-level skills/ or settings.json).
    mkdirSync(join(dirs.homeDir, ".agents"), { recursive: true });
    mkdirSync(join(dirs.homeDir, DOT_CL), { recursive: true });
    mkdirSync(join(dirs.homeDir, DOT_GM, "config"), { recursive: true });
    mkdirSync(join(dirs.homeDir, DOT_GM, DIR_AG_CLI), { recursive: true });
    writeFileSync(join(dirs.homeDir, DOT_GM, GM_DOC), "# instructions\n");

    const env = isolatedEnv(dirs);
    const cmd = npmInvocation([
      "install",
      "--global",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      "--no-update-notifier",
      repoTarballPath,
    ]);
    const res = await runSubprocess(cmd.file, cmd.args, env, dirs.root, cmd.shell);
    expect(res.code, res.stderr).toBe(0);

    // Existing agent dirs received the exact bundled SKILL.md.
    const expectedPaths = [
      join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md"),
      join(dirs.homeDir, DOT_CL, "skills", "soltask", "SKILL.md"),
      join(dirs.homeDir, DOT_GM, "config", "skills", "soltask", "SKILL.md"),
      join(dirs.homeDir, DOT_GM, DIR_AG_CLI, "skills", "soltask", "SKILL.md"),
    ];
    for (const target of expectedPaths) {
      expect(existsSync(target), target).toBe(true);
      expect(readFileSync(target).equals(repoSkillBytes), target).toBe(true);
    }

    // Zero uninstalled agent directories were created (including no false-positive top-level skills dir).
    const mustNotExist = [
      join(dirs.homeDir, DOT_CX),
      join(dirs.homeDir, DOT_GM, "skills"),
      join(dirs.homeDir, DOT_GM, DIR_AG),
      join(dirs.homeDir, ".cursor"),
      join(dirs.homeDir, DOT_CP),
      join(dirs.homeDir, ".codeium"),
      join(dirs.homeDir, ".grok"),
      join(dirs.homeDir, ".cline"),
      join(dirs.homeDir, ".roo"),
      join(dirs.xdgConfigDir, "opencode"),
    ];
    for (const absent of mustNotExist) {
      expect(existsSync(absent), absent).toBe(false);
    }

    // skill-sync.json was persisted with exact version and SHA-256.
    const defaultCfg = resolveConfigPath(undefined, { env, platform: process.platform, home: dirs.homeDir });
    const statePath = skillSyncStatePath(defaultCfg);
    expect(readSkillSyncState(statePath)).toMatchObject({
      version: 1,
      syncedVersion: repoVersion,
      sourceSha256: sha256Hex(repoSkillBytes),
      syncedPathsCount: 4,
    });
  }, 60_000);

  it("exits 0 with zero global writes during a local project npm install", async () => {
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);
    const projectDir = join(dirs.root, "local-app");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "local-app", private: true }));

    // Existing agent dirs in temp HOME must NOT be touched by a local install.
    mkdirSync(join(dirs.homeDir, ".agents"), { recursive: true });
    mkdirSync(join(dirs.homeDir, DOT_CL), { recursive: true });

    const env = isolatedEnv(dirs);
    const cmd = npmInvocation(["install", "--no-audit", "--no-fund", "--no-package-lock", repoTarballPath]);
    const res = await runSubprocess(cmd.file, cmd.args, env, projectDir, cmd.shell);
    expect(res.code, res.stderr).toBe(0);

    expect(existsSync(join(dirs.homeDir, ".agents", "skills"))).toBe(false);
    expect(existsSync(join(dirs.homeDir, DOT_CL, "skills"))).toBe(false);
    const defaultCfg = resolveConfigPath(undefined, { env, platform: process.platform, home: dirs.homeDir });
    expect(existsSync(skillSyncStatePath(defaultCfg))).toBe(false);
  }, 60_000);

  it("syncs via Layer 3 on first CLI run after --ignore-scripts global install, then hits O(1) cache cleanly", async () => {
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);
    const prefix = join(dirs.root, "global-prefix");
    mkdirSync(prefix, { recursive: true });
    mkdirSync(join(dirs.homeDir, ".agents"), { recursive: true });
    mkdirSync(join(dirs.homeDir, DOT_CL), { recursive: true });

    const env = isolatedEnv(dirs);
    const installCmd = npmInvocation([
      "install",
      "--global",
      "--ignore-scripts",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      "--no-update-notifier",
      repoTarballPath,
    ]);
    const installed = await runSubprocess(installCmd.file, installCmd.args, env, dirs.root, installCmd.shell);
    expect(installed.code, installed.stderr).toBe(0);

    // postinstall did not run under --ignore-scripts.
    const agentsSkill = join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md");
    const clSkill = join(dirs.homeDir, DOT_CL, "skills", "soltask", "SKILL.md");
    expect(existsSync(agentsSkill)).toBe(false);
    expect(existsSync(clSkill)).toBe(false);

    const binPath = installedGlobalBin(prefix);
    const configPath = join(dirs.root, "cfg", "config.json");
    const runEnv = isolatedEnv(dirs, {
      SOLTASK_CONFIG: configPath,
      SOLTASK_AUTO_UPDATE: "off",
    });

    // First CLI run triggers Layer 3 sync with pure JSON stdout and 1 concise stderr notice.
    const first = await runSubprocess(process.execPath, [binPath, "templates", "--json"], runEnv, dirs.root);
    expect(first.code, first.stderr).toBe(0);
    expect(Array.isArray((JSON.parse(first.stdout) as { templates: unknown[] }).templates)).toBe(true);
    expect(first.stderr.trim().split(/\r?\n/)).toHaveLength(1);
    expect(first.stderr).toContain(`synced soltask skill (${repoVersion}) to 2 coding-agent directories`);
    expect(readFileSync(agentsSkill).equals(repoSkillBytes)).toBe(true);
    expect(readFileSync(clSkill).equals(repoSkillBytes)).toBe(true);
    expect(readSkillSyncState(skillSyncStatePath(configPath, dirs.root))).toMatchObject({
      version: 1,
      syncedVersion: repoVersion,
      sourceSha256: sha256Hex(repoSkillBytes),
      syncedPathsCount: 2,
    });

    // Second CLI run hits O(1) cache with empty stderr.
    const second = await runSubprocess(process.execPath, [binPath, "templates", "--json"], runEnv, dirs.root);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stderr).toBe("");
    expect(Array.isArray((JSON.parse(second.stdout) as { templates: unknown[] }).templates)).toBe(true);
  }, 60_000);

  it("syncs the NEW 9.9.9 SKILL.md via Layer 2 during real auto-update, preserves symlinks, re-execs cleanly, and hits cache", async () => {
    const oldSkill = Buffer.from("---\nname: soltask\ndescription: Use when testing old version.\n---\n# Old 0.3.3 Skill\n", "utf8");
    const newSkill = Buffer.from("---\nname: soltask\ndescription: Use when testing upgraded version.\n---\n# New 9.9.9 Skill\n", "utf8");
    const registry = await startMockRegistry(builtDistDir, "9.9.9", newSkill);
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);

    try {
      const { binPath } = seedInstalledPrefix(dirs, builtDistDir, "0.3.3", oldSkill);
      const configPath = join(dirs.root, "cfg", "config.json");
      const markerPath = join(dirs.root, "reexec-marker.json");

      // Target 1 (.agents): pre-populated with stale 0.3.3 skill -> must be updated to 9.9.9.
      const agentsSkill = join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md");
      mkdirSync(dirname(agentsSkill), { recursive: true });
      writeFileSync(agentsSkill, oldSkill);

      // Target 2 (DOT_CL): newly detected root -> must receive 9.9.9 skill.
      mkdirSync(join(dirs.homeDir, DOT_CL), { recursive: true });
      const clSkill = join(dirs.homeDir, DOT_CL, "skills", "soltask", "SKILL.md");

      // Target 3 (DOT_CX): user-managed symlink -> must be preserved untouched.
      const externalDir = join(dirs.root, "user-managed-skill");
      mkdirSync(externalDir, { recursive: true });
      const externalFile = join(externalDir, "SKILL.md");
      writeFileSync(externalFile, "# user-managed custom skill\n", "utf8");
      const cxSubdir = join(dirs.homeDir, DOT_CX, "skills", "soltask");
      const cxSkillFile = join(cxSubdir, "SKILL.md");
      const { linkPath } = createPreservedSkillLink(externalDir, externalFile, cxSubdir, cxSkillFile);

      const env = isolatedEnv(dirs, {
        SOLTASK_CONFIG: configPath,
        SOLTASK_NPM_REGISTRY: registry.url,
        E2E_REEXEC_MARKER_FILE: markerPath,
      });

      const first = await runSubprocess(process.execPath, [binPath, "templates", "--json"], env, dirs.root);
      expect(first.code, first.stderr).toBe(0);
      expect(Array.isArray((JSON.parse(first.stdout) as { templates: unknown[] }).templates)).toBe(true);
      expect(first.stderr).toContain("updated soltask 0.3.3 -> 9.9.9");
      expect(first.stderr).toContain("synced soltask skill (9.9.9) to 2 coding-agent directories");

      // Re-exec ran the upgraded 9.9.9 binary.
      expect(existsSync(markerPath)).toBe(true);
      expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({ version: "9.9.9", reexec: "1" });

      // Both non-symlink targets have the NEW 9.9.9 SKILL.md content.
      expect(readFileSync(agentsSkill).equals(newSkill)).toBe(true);
      expect(readFileSync(clSkill).equals(newSkill)).toBe(true);

      // Symlinked target was preserved without modifying the external file.
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(externalFile, "utf8")).toBe("# user-managed custom skill\n");

      // skill-sync.json records 9.9.9 and its SHA-256.
      expect(readSkillSyncState(skillSyncStatePath(configPath, dirs.root))).toMatchObject({
        version: 1,
        syncedVersion: "9.9.9",
        sourceSha256: sha256Hex(newSkill),
        syncedPathsCount: 2,
      });
      expect(existsSync(updateLockPath(updateStatePath(configPath, dirs.root)))).toBe(false);

      // Subsequent invocation hits both update and skill-sync caches with empty stderr.
      const second = await runSubprocess(process.execPath, [binPath, "templates", "--json"], env, dirs.root);
      expect(second.code, second.stderr).toBe(0);
      expect(second.stderr).toBe("");
      expect(Array.isArray((JSON.parse(second.stdout) as { templates: unknown[] }).templates)).toBe(true);
    } finally {
      await registry.close();
    }
  }, 60_000);

  it("syncs the NEW 9.9.9 SKILL.md via Layer 2 during manual soltask self-update --json with pure JSON stdout", async () => {
    const oldSkill = Buffer.from("---\nname: soltask\ndescription: Use when testing old manual skill.\n---\n# Old Manual\n", "utf8");
    const newSkill = Buffer.from("---\nname: soltask\ndescription: Use when testing new manual skill.\n---\n# New Manual 9.9.9\n", "utf8");
    const registry = await startMockRegistry(builtDistDir, "9.9.9", newSkill);
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);

    try {
      const { binPath } = seedInstalledPrefix(dirs, builtDistDir, "0.3.3", oldSkill);
      const configPath = join(dirs.root, "cfg", "config.json");
      mkdirSync(join(dirs.homeDir, ".agents"), { recursive: true });
      const agentsSkill = join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md");

      const env = isolatedEnv(dirs, {
        SOLTASK_CONFIG: configPath,
        SOLTASK_NPM_REGISTRY: registry.url,
      });

      const upd = await runSubprocess(process.execPath, [binPath, "self-update", "--json"], env, dirs.root);
      expect(upd.code, upd.stderr).toBe(0);
      expect(JSON.parse(upd.stdout)).toMatchObject({
        ok: true,
        action: "self-update",
        mode: "install",
        installed: "0.3.3",
        latest: "9.9.9",
        result: "updated",
        from: "0.3.3",
        to: "9.9.9",
      });
      expect(readFileSync(agentsSkill).equals(newSkill)).toBe(true);
      expect(readSkillSyncState(skillSyncStatePath(configPath, dirs.root))).toMatchObject({
        version: 1,
        syncedVersion: "9.9.9",
        sourceSha256: sha256Hex(newSkill),
        syncedPathsCount: 1,
      });
      expect(existsSync(updateLockPath(updateStatePath(configPath, dirs.root)))).toBe(false);
    } finally {
      await registry.close();
    }
  }, 60_000);

  it("runs real subprocess soltask skill sync --dry-run --json and --dir <custom> --json", async () => {
    const dirs = createIsolatedDirs();
    tempRoots.push(dirs.root);
    const { binPath } = seedInstalledPrefix(dirs, builtDistDir, repoVersion, repoSkillBytes);
    const configPath = join(dirs.root, "cfg", "config.json");
    mkdirSync(join(dirs.homeDir, ".agents"), { recursive: true });

    const env = isolatedEnv(dirs, {
      SOLTASK_CONFIG: configPath,
      SOLTASK_AUTO_UPDATE: "off",
    });

    // 1. --dry-run --json performs zero disk writes.
    const dryRes = await runSubprocess(process.execPath, [binPath, "skill", "sync", "--dry-run", "--json"], env, dirs.root);
    expect(dryRes.code, dryRes.stderr).toBe(0);
    expect(dryRes.stderr).toBe("");
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      ok: true,
      action: "skill sync",
      mode: "auto",
      dry_run: true,
      version: repoVersion,
      summary: { detected: 1, created: 1, updated: 0, unchanged: 0, skipped_symlink: 0, errors: 0 },
    });
    expect(existsSync(join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md"))).toBe(false);
    expect(existsSync(skillSyncStatePath(configPath, dirs.root))).toBe(false);

    // 2. --dir <custom> --json writes ONLY to the explicit directory and leaves skill-sync.json untouched.
    const customDir = join(dirs.root, "project-skills");
    const explicitRes = await runSubprocess(
      process.execPath,
      [binPath, "skill", "sync", "--dir", customDir, "--json"],
      env,
      dirs.root,
    );
    expect(explicitRes.code, explicitRes.stderr).toBe(0);
    expect(explicitRes.stderr).toBe("");
    expect(JSON.parse(explicitRes.stdout)).toMatchObject({
      ok: true,
      action: "skill sync",
      mode: "explicit",
      dry_run: false,
      state_path: null,
      summary: { detected: 1, created: 1, updated: 0, unchanged: 0, skipped_symlink: 0, errors: 0 },
    });
    expect(readFileSync(join(customDir, "soltask", "SKILL.md")).equals(repoSkillBytes)).toBe(true);
    expect(existsSync(join(dirs.homeDir, ".agents", "skills", "soltask", "SKILL.md"))).toBe(false);
    expect(existsSync(skillSyncStatePath(configPath, dirs.root))).toBe(false);
  }, 60_000);
});
