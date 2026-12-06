import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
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
import { readUpdateState, updateLockPath, updateStatePath } from "../src/self-update/state.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const IS_WIN = process.platform === "win32";

interface TarEntry {
  readonly name: string;
  readonly content: Buffer;
  readonly mode?: number;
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

function buildSoltaskTarball(builtDistDir: string, version: string): { tgz: Buffer; integrity: string; shasum: string } {
  const pkgJson = Buffer.from(
    JSON.stringify(
      {
        name: "soltask",
        version,
        type: "module",
        bin: { soltask: "dist/index.js" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  const entries: TarEntry[] = [{ name: "package/package.json", content: pkgJson, mode: 0o644 }];
  for (const file of collectFiles(builtDistDir)) {
    const rel = relative(builtDistDir, file).replaceAll("\\", "/");
    let content = readFileSync(file);
    if (rel === "index.js") {
      const text = content.toString("utf8");
      const markerSnippet =
        'import { writeFileSync as __wfs } from "node:fs";\n' +
        'if (process.env.E2E_REEXEC_MARKER_FILE) {\n' +
        '  __wfs(process.env.E2E_REEXEC_MARKER_FILE, JSON.stringify({ version: ' +
        JSON.stringify(version) +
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
  setLatest(version: string): void;
  close(): Promise<void>;
}

async function startMockRegistry(builtDistDir: string, initialVersion: string): Promise<MockRegistry> {
  let latest = initialVersion;
  let pkg = buildSoltaskTarball(builtDistDir, initialVersion);
  const requests: string[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(urlPath);
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    if (urlPath === "/-/package/soltask/dist-tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ latest }));
      return;
    }
    if (urlPath === "/soltask") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "soltask",
          "dist-tags": { latest },
          versions: {
            [latest]: {
              name: "soltask",
              version: latest,
              type: "module",
              bin: { soltask: "dist/index.js" },
              dist: {
                tarball: `${baseUrl}/soltask/-/soltask-${latest}.tgz`,
                integrity: pkg.integrity,
                shasum: pkg.shasum,
              },
            },
          },
        }),
      );
      return;
    }
    if (urlPath === `/soltask/-/soltask-${latest}.tgz`) {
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
    setLatest(version: string): void {
      latest = version;
      pkg = buildSoltaskTarball(builtDistDir, version);
    },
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

function runSubprocess(file: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<SubprocessResult> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(file, [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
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

function cleanSubprocessEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const keep = [
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return { ...env, ...extra };
}

interface InstalledPrefix {
  readonly root: string;
  readonly prefix: string;
  readonly pkgDir: string;
  readonly binPath: string;
  readonly homeDir: string;
  readonly npmCacheDir: string;
  readonly fakeNpmDir?: string;
  readonly fakeNpmLog?: string;
}

function createInstalledPrefix(builtDistDir: string, initialVersion: string, useFakePosixNpm: boolean): InstalledPrefix {
  const root = mkdtempSync(join(tmpdir(), "soltask-e2e-"));
  const homeDir = join(root, "home");
  const npmCacheDir = join(root, "npm-cache");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(npmCacheDir, { recursive: true });

  const prefix = IS_WIN ? join(root, "npm") : join(root, "prefix");
  const pkgDir = IS_WIN
    ? join(prefix, "node_modules", "soltask")
    : join(prefix, "lib", "node_modules", "soltask");
  const distDir = join(pkgDir, "dist");
  mkdirSync(distDir, { recursive: true });
  cpSync(builtDistDir, distDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "soltask", version: initialVersion, type: "module", bin: { soltask: "dist/index.js" } }, null, 2) + "\n",
  );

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

  if (!IS_WIN && useFakePosixNpm) {
    const fakeNpmDir = join(root, "fake-bin");
    const fakeNpmLog = join(root, "fake-npm-log.json");
    const fakeNpmScript = join(fakeNpmDir, "npm");
    mkdirSync(fakeNpmDir, { recursive: true });
    writeFileSync(
      fakeNpmScript,
      `#!/usr/bin/env node
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const args = process.argv.slice(2);
writeFileSync(
  ${JSON.stringify(fakeNpmLog)},
  JSON.stringify({
    args,
    env: {
      SOLTASK_AUTO_UPDATE: process.env.SOLTASK_AUTO_UPDATE ?? null,
      SOLTASK_NSEC: process.env.SOLTASK_NSEC ?? null,
      SOLTASK_TOKEN: process.env.SOLTASK_TOKEN ?? null,
      SOLTASK_COOKIE: process.env.SOLTASK_COOKIE ?? null,
      SOLTASK_UNLOCK_KEY: process.env.SOLTASK_UNLOCK_KEY ?? null,
      npm_config_ignore_scripts: process.env.npm_config_ignore_scripts ?? null,
      npm_config_registry: process.env.npm_config_registry ?? null,
    },
  }),
);

const prefixIdx = args.indexOf("--prefix");
const regIdx = args.indexOf("--registry");
const spec = args.find((a) => a.startsWith("soltask@"));
if (prefixIdx === -1 || regIdx === -1 || !spec) {
  process.stderr.write("missing expected install flags\\n");
  process.exit(1);
}
const prefix = args[prefixIdx + 1];
const registry = args[regIdx + 1];
const version = spec.slice("soltask@".length);

const resp = await fetch(\`\${registry}/soltask/-/soltask-\${version}.tgz\`);
if (!resp.ok) {
  process.stderr.write(\`tarball HTTP \${resp.status}\\n\`);
  process.exit(1);
}
const tar = gunzipSync(Buffer.from(await resp.arrayBuffer()));
const pkgRoot = join(prefix, "lib", "node_modules", "soltask");
let offset = 0;
while (offset + 512 <= tar.length) {
  const hdr = tar.subarray(offset, offset + 512);
  if (hdr.every((b) => b === 0)) break;
  const name = hdr.toString("utf8", 0, 100).replace(/\\0.*$/, "");
  const size = parseInt(hdr.toString("utf8", 124, 136).replace(/\\0.*$/, "").trim() || "0", 8);
  const body = tar.subarray(offset + 512, offset + 512 + size);
  offset += 512 + Math.ceil(size / 512) * 512;
  const rel = name.replace(/^package\\//, "");
  const dest = join(pkgRoot, rel);
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, body);
  if (rel === "dist/index.js") chmodSync(dest, 0o755);
}
`,
      { mode: 0o755 },
    );
    return { root, prefix, pkgDir, binPath, homeDir, npmCacheDir, fakeNpmDir, fakeNpmLog };
  }

  return { root, prefix, pkgDir, binPath, homeDir, npmCacheDir };
}

describe("self-update real subprocess E2E", () => {
  let buildRoot = "";
  let builtDistDir = "";
  const tempRoots: string[] = [];

  beforeAll(() => {
    buildRoot = mkdtempSync(join(tmpdir(), "soltask-e2e-build-"));
    builtDistDir = join(buildRoot, "dist");
    execFileSync(process.execPath, [TSC_BIN, "-p", join(REPO_ROOT, "tsconfig.json"), "--outDir", builtDistDir], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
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

  it("checks, upgrades, scrubs env, re-execs new version cleanly, hits cache on next run, and answers self-update --check --json", async () => {
    const registry = await startMockRegistry(builtDistDir, "9.9.9");
    const installed = createInstalledPrefix(builtDistDir, "0.2.1", !IS_WIN);
    tempRoots.push(installed.root);

    try {
      const configPath = join(installed.root, "cfg", "config.json");
      const markerPath = join(installed.root, "reexec-marker.json");
      const pathParts = [
        ...(installed.fakeNpmDir ? [installed.fakeNpmDir] : []),
        dirname(process.execPath),
        process.env["PATH"] ?? process.env["Path"] ?? "",
      ].filter(Boolean);
      const baseEnv = cleanSubprocessEnv({
        PATH: pathParts.join(delimiter),
        HOME: installed.homeDir,
        USERPROFILE: installed.homeDir,
        npm_config_cache: installed.npmCacheDir,
        SOLTASK_CONFIG: configPath,
        SOLTASK_NPM_REGISTRY: registry.url,
        SOLTASK_NSEC: "test-secret-nsec",
        SOLTASK_TOKEN: "tok_example123",
        SOLTASK_COOKIE: "sid=secret-cookie",
        SOLTASK_UNLOCK_KEY: "test-unlock-key",
        E2E_REEXEC_MARKER_FILE: markerPath,
      });

      // 1. Ordinary CLI command triggers check -> install -> re-exec of NEW version 9.9.9.
      const first = await runSubprocess(process.execPath, [installed.binPath, "templates", "--json"], baseEnv, installed.root);
      expect(first.code).toBe(0);
      expect(first.stderr).toContain("updating soltask 0.2.1 -> 9.9.9");
      expect(first.stderr).toContain("updated soltask 0.2.1 -> 9.9.9");
      const firstJson = JSON.parse(first.stdout) as { templates: unknown[] };
      expect(Array.isArray(firstJson.templates)).toBe(true);

      // Re-exec ran the upgraded 9.9.9 process with loop-prevention marker set.
      expect(existsSync(markerPath)).toBe(true);
      expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({ version: "9.9.9", reexec: "1" });

      // Lockfile released and state persisted.
      const statePath = updateStatePath(configPath, installed.root);
      expect(existsSync(updateLockPath(statePath))).toBe(false);
      expect(readUpdateState(statePath)).toMatchObject({
        version: 1,
        latest: "9.9.9",
        lastInstall: { version: "9.9.9", ok: true },
      });

      // On POSIX fake-npm, verify --ignore-scripts and secret env scrubbing.
      if (installed.fakeNpmLog !== undefined) {
        const log = JSON.parse(readFileSync(installed.fakeNpmLog, "utf8")) as {
          args: string[];
          env: Record<string, string | null>;
        };
        expect(log.args).toContain("--ignore-scripts");
        expect(log.args).toContain("--registry");
        expect(log.args).toContain(registry.url);
        expect(log.env["SOLTASK_AUTO_UPDATE"]).toBe("off");
        expect(log.env["SOLTASK_NSEC"]).toBeNull();
        expect(log.env["SOLTASK_TOKEN"]).toBeNull();
        expect(log.env["SOLTASK_COOKIE"]).toBeNull();
        expect(log.env["SOLTASK_UNLOCK_KEY"]).toBeNull();
        expect(log.env["npm_config_ignore_scripts"]).toBe("true");
        expect(log.env["npm_config_registry"]).toBe(registry.url);
      }

      // 2. Subsequent invocation within interval hits fresh cache with ZERO network requests.
      const reqCountBeforeCacheHit = registry.requests.length;
      const second = await runSubprocess(process.execPath, [installed.binPath, "templates", "--json"], baseEnv, installed.root);
      expect(second.code).toBe(0);
      expect(second.stderr).toBe("");
      expect(Array.isArray((JSON.parse(second.stdout) as { templates: unknown[] }).templates)).toBe(true);
      expect(registry.requests.length).toBe(reqCountBeforeCacheHit);

      // 3. `soltask self-update --check --json` sends exactly 1 lookup and leaves lock released.
      const reqCountBeforeCheck = registry.requests.length;
      const checkRes = await runSubprocess(
        process.execPath,
        [installed.binPath, "self-update", "--check", "--json"],
        baseEnv,
        installed.root,
      );
      expect(checkRes.code).toBe(0);
      expect(registry.requests.length - reqCountBeforeCheck).toBe(1);
      expect(existsSync(updateLockPath(statePath))).toBe(false);
      expect(JSON.parse(checkRes.stdout)).toMatchObject({
        ok: true,
        action: "self-update",
        mode: "check",
        installed: "9.9.9",
        latest: "9.9.9",
        update_available: false,
        result: "current",
      });
    } finally {
      await registry.close();
    }
  }, 60_000);

  it("handles --dry-run with zero network/disk writes and completes manual self-update --json using real npm and tarball", async () => {
    const registry = await startMockRegistry(builtDistDir, "9.9.9");
    const installed = createInstalledPrefix(builtDistDir, "0.2.1", false);
    tempRoots.push(installed.root);

    try {
      const dryCfg = join(installed.root, "dry-cfg", "config.json");
      const liveCfg = join(installed.root, "live-cfg", "config.json");
      const pathParts = [
        ...(installed.fakeNpmDir ? [installed.fakeNpmDir] : []),
        dirname(process.execPath),
        process.env["PATH"] ?? process.env["Path"] ?? "",
      ].filter(Boolean);
      const envFor = (cfg: string): NodeJS.ProcessEnv =>
        cleanSubprocessEnv({
          PATH: pathParts.join(delimiter),
          HOME: installed.homeDir,
          USERPROFILE: installed.homeDir,
          npm_config_cache: installed.npmCacheDir,
          SOLTASK_CONFIG: cfg,
          SOLTASK_NPM_REGISTRY: registry.url,
        });

      // 1. Ordinary command with --dry-run makes 0 HTTP calls and writes no updates/ dir.
      const dryCmd = await runSubprocess(
        process.execPath,
        [installed.binPath, "templates", "--dry-run", "--json"],
        envFor(dryCfg),
        installed.root,
      );
      expect(dryCmd.code).toBe(0);
      expect(registry.requests.length).toBe(0);
      expect(existsSync(join(installed.root, "dry-cfg", "updates"))).toBe(false);
      expect(Array.isArray((JSON.parse(dryCmd.stdout) as { templates: unknown[] }).templates)).toBe(true);

      // 2. Manual `self-update --json` sends exactly 1 dist-tags check and installs 9.9.9.
      const upd = await runSubprocess(
        process.execPath,
        [installed.binPath, "self-update", "--json"],
        envFor(liveCfg),
        installed.root,
      );
      expect(upd.code).toBe(0);
      expect(registry.requests.filter((r) => r === "/-/package/soltask/dist-tags")).toHaveLength(1);
      expect(JSON.parse(upd.stdout)).toMatchObject({
        ok: true,
        mode: "install",
        installed: "0.2.1",
        latest: "9.9.9",
        result: "updated",
        from: "0.2.1",
        to: "9.9.9",
      });
      expect(existsSync(updateLockPath(updateStatePath(liveCfg, installed.root)))).toBe(false);

      // 3. Running `self-update --json` again reports current in 1 request.
      const reqsBeforeSecond = registry.requests.length;
      const cur = await runSubprocess(
        process.execPath,
        [installed.binPath, "self-update", "--json"],
        envFor(liveCfg),
        installed.root,
      );
      expect(cur.code).toBe(0);
      expect(registry.requests.length - reqsBeforeSecond).toBe(1);
      expect(JSON.parse(cur.stdout)).toMatchObject({
        ok: true,
        installed: "9.9.9",
        latest: "9.9.9",
        result: "current",
      });
    } finally {
      await registry.close();
    }
  }, 60_000);
});
