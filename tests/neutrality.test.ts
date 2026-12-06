import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALLOWED_EMAIL_DOMAINS,
  ALLOWED_EMAILS,
  ALLOWED_HOSTS,
  SKILL_TARGET_REGISTRY_PATHS,
  decodeText,
  fold,
  isAiToolPath,
  loadDenylist,
  main,
  maskPath,
  parseDenylist,
  quoteWindowsArg,
  readTarball,
  sanitizeNpmEnv,
  scanDenylist,
  scanGitLog,
  scanLockfile,
  scanPath,
  scanText,
  tarballFiles,
} from "../scripts/check-neutrality.mjs";

// Every string the guard must flag is constructed dynamically so this test file itself stays clean.
const url = (host: string, path = "/x"): string => `${"https:"}//${host}${path}`;
const plainUrl = (host: string): string => `${"http:"}//${host}`;
const ip = (...octets: number[]): string => octets.join(".");
const email = (user: string, domain: string): string => `${user}${"@"}${domain}`;
const homePath = (...parts: string[]): string => ["", "home", ...parts].join("/");
const ai = (...parts: string[]): string => parts.join("");
const foreignHost = (): string => ["intranet", "test-host", "net"].join(".");
const foreignMail = (): string => ["mail", "test-corp", "net"].join(".");
const rules = (text: string): string[] => scanText(text, "f.txt").map((item) => String(item.rule));

function tarEntry(name: string, body: string | Buffer, type = "0", linkname = ""): Buffer {
  const header = Buffer.alloc(512);
  const content = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  header.write(name, 0, Math.min(100, name.length), "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  header.write(type, 156, 1, "utf8");
  if (linkname !== "") {
    header.write(linkname, 157, Math.min(100, linkname.length), "utf8");
  }
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(padded);
  return Buffer.concat([header, padded]);
}

function makeTarGz(entries: Array<[string, string | Buffer, string?, string?]>): Buffer {
  return gzipSync(
    Buffer.concat([...entries.map(([name, body, type, linkname]) => tarEntry(name, body, type, linkname)), Buffer.alloc(1024)]),
  );
}

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-neutrality-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("scanText", () => {
  it("flags non-loopback IPv4 addresses while allowing loopback and version strings", () => {
    expect(rules(`host ${ip(10, 1, 2, 3)}:8080`)).toEqual(["ipv4"]);
    expect(rules(`host ${ip(192, 168, 1, 10)}`)).toEqual(["ipv4"]);
    expect(rules("127.0.0.1 127.1.2.3 0.0.0.0 255.255.255.255")).toEqual([]);
    expect(rules("v10.1.2.3 version 1.2.3 999.1.1.1")).toEqual([]);
  });

  it("allows only soltask repository on github.com and allowed hosts", () => {
    for (const host of ALLOWED_HOSTS) {
      expect(rules(url(host))).toEqual([]);
    }
    expect(rules(url("github.com", "/dongitran/soltask"))).toEqual([]);
    expect(rules(url("github.com", "/dongitran/soltask/issues"))).toEqual([]);
    expect(rules(url("github.com", "/dongitran/other-repo"))).toEqual(["url-host"]);
    expect(rules(url("github.com", "/dongitran/soltask/../../other/repo"))).toEqual(["url-host"]);
    expect(rules(url(foreignHost()))).toEqual(["url-host"]);
    expect(rules(plainUrl("[::1]:8080/"))).toEqual([]);
    expect(rules(`//${foreignHost()}/x`)).toEqual(["url-host"]);
  });

  it("allows permitted maintainer/example emails and flags foreign emails", () => {
    for (const domain of ALLOWED_EMAIL_DOMAINS) {
      expect(rules(email("dev", domain))).toEqual([]);
    }
    for (const allowed of ALLOWED_EMAILS) {
      expect(rules(`Author <${allowed}>`)).toEqual([]);
    }
    expect(rules(`contact ${email("someone", foreignMail())}`)).toEqual(["email"]);
  });

  it("flags home paths except soltask own config dir and generic ~/.config", () => {
    expect(rules(`cd ${homePath("someone", "project")}`)).toEqual(["home-path"]);
    expect(rules(["~", ".config", "other-tool"].join("/"))).toEqual(["home-path"]);
    expect(rules(["~", ".config", "soltask", "config.json"].join("/"))).toEqual([]);
    expect(rules(["~", ".config", "soltask-neutrality", "denylist.txt"].join("/"))).toEqual([]);
    expect(rules(["~", ".config"].join("/"))).toEqual([]);
    expect(rules(`cat ${["", "run", "secrets", "db_pass"].join("/")}`)).toEqual(["home-path"]);

    // Linear-time ReDoS guards for RUN_SECRETS_RE and hostOf trailing punctuation
    const start = performance.now();
    expect(rules(["", "run", ""].join("/").repeat(50_000))).toEqual([]);
    expect(rules(`${url("example.com", "")}${".".repeat(50_000)}`)).toEqual([]);
    expect(rules(`${url(foreignHost(), "")})))`)).toEqual(["url-host"]);
    expect(performance.now() - start).toBeLessThan(300);
  });

  it("flags private key blocks, generic tokens, and Nostr nsec secret keys", () => {
    expect(rules(["-----BEGIN", "PRIVATE", "KEY-----"].join(" "))).toEqual(["private-key"]);
    expect(rules(`key = tok_${"a1".repeat(20)}`)).toEqual(["token-like"]);
    const syntheticNsec = `${"nsec"}1${"q".repeat(58)}`;
    expect(rules(`secret=${syntheticNsec}`)).toEqual(["token-like"]);
    expect(rules("tok_example123 nsec1short")).toEqual([]);
  });

  it("flags AI tool names, invisible-char evasions, and co-author trailers", () => {
    const name = ai("cla", "ude");
    expect(rules(`made with ${name}`)).toEqual(["ai-attribution"]);
    expect(rules(`${name.slice(0, 2)}\u200b${name.slice(2)}`)).toEqual(["ai-attribution"]);
    expect(rules(`${["Co", "Authored", "By"].join("-")}: Someone`)).toEqual(["ai-attribution"]);
    expect(rules(`${["Gener", "ated"].join("")} by an AI assistant`)).toEqual(["ai-attribution"]);
  });
});

describe("paths, denylist, lockfile, git log, and tarball scanning", () => {
  it("flags AI tool paths and normalizes text folding", () => {
    expect(isAiToolPath(`${[".cla", "ude"].join("")}/settings.json`)).toBe(true);
    expect(scanPath(["AGE", "NTS.md"].join(""))).toHaveLength(1);
    expect(scanPath("src/cli.ts")).toEqual([]);
    expect(fold("c\u0301la\u200bude")).toBe(ai("cla", "ude"));
  });

  it("parses, loads, scans, and masks denylist patterns", () => {
    expect(parseDenylist("# comment\n\n SecretWord \n")).toEqual(["secretword"]);
    expect(scanDenylist("line 1\nhas s\u200becretword here", ["secretword"], "a.txt")).toEqual([
      { rule: "denylist", path: "a.txt", line: 2, entry: 1 },
    ]);
    expect(maskPath("dir/SecretWord/file.ts", ["secretword"])).toBe("dir/***/file.ts");

    const home = mkTempDir();
    const denyDir = join(home, ".config", "soltask-neutrality");
    mkdirSync(denyDir, { recursive: true });
    const denyFile = join(denyDir, "denylist.txt");
    writeFileSync(denyFile, "forbidden-term\n");
    if (process.platform !== "win32") {
      chmodSync(denyFile, 0o600);
    }
    expect(loadDenylist({ env: {}, home })).toMatchObject({ patterns: ["forbidden-term"], source: denyFile });
    expect(loadDenylist({ env: { NEUTRALITY_DENYLIST: "envterm\n" }, home })).toEqual({
      patterns: ["envterm"],
      source: "NEUTRALITY_DENYLIST",
    });
  });

  it("validates lockfile resolved registry URLs and decodes UTF-16/binary buffers", () => {
    const cleanLock = JSON.stringify({
      packages: { "node_modules/x": { version: "1.0.0", resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz" } },
    });
    expect(scanLockfile(cleanLock)).toEqual([]);
    const badLock = JSON.stringify({
      packages: { "node_modules/x": { version: "1.0.0", resolved: url(foreignHost(), "/x.tgz") } },
    });
    expect(scanLockfile(badLock).map((f) => f.rule)).toContain("lock-registry");
    expect(scanLockfile("{bad json").map((f) => f.rule)).toEqual(["lock-registry"]);

    expect(decodeText(Buffer.from([0xff, 0xfe, 0x61, 0x00]))).toBe("a");
    expect(decodeText(Buffer.from([0xfe, 0xff, 0x00, 0x61]))).toBe("a");
    expect(decodeText(Buffer.from([0x00, 0x01, 0x02]))).toBeNull();
  });

  it("scans git log records and ignores bot release-note links", () => {
    const bot = { id: "abc1234", text: ["abc1234", "dependabot[bot]", "noreply@github.com", "", `See ${url(foreignHost())}`].join("\n") };
    expect(scanGitLog([bot])).toEqual([]);
    const human = { id: "def5678", text: ["def5678", "Dev", "dev@example.com", "", `See ${url(foreignHost())}`].join("\n") };
    expect(scanGitLog([human]).map((f: { rule: string }) => f.rule)).toEqual(["url-host"]);
  });

  it("reads tarballs in memory, extracts USTAR linkname targets, rejects malformed sizes, and flags symlinks or unsafe paths", () => {
    const secretTarget = homePath("someone", "secret.key");
    const gz = makeTarGz([
      ["package/README.md", "# soltask\n"],
      ["package/link", "", "2", secretTarget],
      ["package/hardlink", "", "1", "package/README.md"],
      ["outside.txt", "escape"],
    ]);
    const rawEntries = readTarball(gz);
    expect(rawEntries).toHaveLength(4);
    expect(rawEntries[1]).toMatchObject({ name: "package/link", type: "2", linkname: secretTarget });
    const files = tarballFiles(gz);
    const symEntry = files.find((f) => f.path === "link");
    expect(symEntry?.symlink).toBe(true);
    expect(symEntry?.read().toString("utf8")).toBe(secretTarget);
    expect(scanText(symEntry?.read().toString("utf8") ?? "", "tarball:link").map((i) => i.rule)).toEqual(["home-path"]);
    expect(files.some((f) => f.unsafe)).toBe(true);

    // Malformed negative or non-octal tar size fails closed without infinite loop
    for (const badSize of ["-0000001000\0", "notoctal   \0"]) {
      const badHeader = Buffer.alloc(1024);
      badHeader.write("package/bad.txt", 0, "utf8");
      badHeader.write(badSize, 124, "utf8");
      badHeader.write("0", 156, 1, "utf8");
      expect(() => readTarball(gzipSync(badHeader))).toThrow(/size/i);
    }
  });

  it("runs main() cleanly in structural-only mode, fails closed without denylist, and checks message files", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = mkTempDir();
    writeFileSync(join(dir, "clean.txt"), "hello world\n");

    expect(main(["--unknown"], {}, dir)).toBe(2);
    expect(main(["--history", "--staged"], {}, dir)).toBe(2);
    expect(main([], { HOME: dir }, dir)).toBe(1);
    expect(main(["--structural-only"], {}, dir)).toBe(0);

    const cleanGitEnv = {
      GIT_AUTHOR_NAME: "dongitran",
      GIT_AUTHOR_EMAIL: "thiendong.iuh@gmail.com",
      GIT_COMMITTER_NAME: "dongitran",
      GIT_COMMITTER_EMAIL: "thiendong.iuh@gmail.com",
    };
    const msgFile = join(dir, "COMMIT_EDITMSG");
    writeFileSync(msgFile, "feat(auth): add session login\n");
    expect(main(["--message-file", msgFile, "--structural-only"], cleanGitEnv, dir)).toBe(0);

    writeFileSync(msgFile, `feat: add ${"nsec"}1${"q".repeat(58)}\n`);
    expect(main(["--message-file", msgFile, "--structural-only"], cleanGitEnv, dir)).toBe(1);

    // Symlink in working dir is caught.
    symlinkSync(join(dir, "clean.txt"), join(dir, "sym.txt"));
    expect(main(["--structural-only"], {}, dir)).toBe(1);

    // Git history mode inside a tiny temp repo.
    const repo = mkTempDir();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "dongitran"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "thiendong.iuh@gmail.com"], { cwd: repo });
    writeFileSync(join(repo, "ok.txt"), "neutral\n");
    execFileSync("git", ["add", "ok.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "chore: init"], { cwd: repo });
    expect(main(["--structural-only", "--history"], {}, repo)).toBe(0);
    expect(logSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
  });

  it("strips inherited npm_config_dry_run case-insensitively unless --dry-run is explicitly requested", () => {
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

  it("packs and scans a real tarball cleanly even when npm_config_dry_run=true is inherited", () => {
    const pkgDir = mkTempDir();
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "soltask-fixture", version: "0.0.1", files: ["dist", "README.md", "LICENSE"] }),
    );
    writeFileSync(join(pkgDir, "LICENSE"), "MIT\n");
    writeFileSync(join(pkgDir, "README.md"), "# fixture\n");
    writeFileSync(join(pkgDir, "dist", "index.js"), "export const ok = true;\n");

    const scriptPath = fileURLToPath(new URL("../scripts/check-neutrality.mjs", import.meta.url));
    const out = execFileSync(process.execPath, [scriptPath, "--tarball", "--structural-only"], {
      cwd: pkgDir,
      env: { ...process.env, npm_config_dry_run: "true" },
      encoding: "utf8",
    });
    expect(out).toContain("check-neutrality: ok");
    expect(readdirSync(pkgDir).filter((name) => name.endsWith(".tgz"))).toEqual([]);
  }, 60_000);

  it("keeps npm pack --dry-run working without writing a tarball during denylist checks", () => {
    const pkgDir = mkTempDir();
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "soltask-fixture", version: "0.0.1", files: ["dist", "README.md", "LICENSE"] }),
    );
    writeFileSync(join(pkgDir, "LICENSE"), "MIT\n");
    writeFileSync(join(pkgDir, "README.md"), "# fixture\n");
    writeFileSync(join(pkgDir, "dist", "index.js"), "export const ok = true;\n");

    const scriptPath = fileURLToPath(new URL("../scripts/check-neutrality.mjs", import.meta.url));
    const out = execFileSync(process.execPath, [scriptPath], {
      cwd: pkgDir,
      env: { ...process.env, NEUTRALITY_DENYLIST: "forbidden-word\n" },
      encoding: "utf8",
    });
    expect(out).toContain("check-neutrality: ok");
    expect(readdirSync(pkgDir).filter((name) => name.endsWith(".tgz"))).toEqual([]);
  }, 60_000);

  it("scans an existing tarball via --tarball-file without running npm pack and validates errors", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = mkTempDir();
    const tarDir = mkTempDir();
    // Deliberately no package.json or dist/index.js — proves npm pack is never invoked.
    writeFileSync(join(dir, "ok.txt"), "clean\n");
    const cleanTgz = join(tarDir, "clean.tgz");
    writeFileSync(
      cleanTgz,
      makeTarGz([
        ["package/README.md", "# soltask\n"],
        ["package/dist/index.js", "#!/usr/bin/env node\nexport const ok = true;\n"],
      ]),
    );
    expect(main(["--tarball-file", cleanTgz], { NEUTRALITY_DENYLIST: "forbidden-secret\n" }, dir)).toBe(0);
    expect(main([`--tarball-file=${cleanTgz}`, "--structural-only"], {}, dir)).toBe(0);

    // Denylist violation inside tarball is caught by --tarball-file
    const dirtyTgz = join(tarDir, "dirty.tgz");
    writeFileSync(
      dirtyTgz,
      makeTarGz([["package/dist/index.js", "export const leak = 'forbidden-secret';\n"]]),
    );
    expect(main(["--tarball-file", dirtyTgz], { NEUTRALITY_DENYLIST: "forbidden-secret\n" }, dir)).toBe(1);

    // Unsafe path outside package/ inside tarball is caught
    const unsafeTgz = join(tarDir, "unsafe.tgz");
    writeFileSync(unsafeTgz, makeTarGz([["outside.txt", "escape\n"]]));
    expect(main(["--tarball-file", unsafeTgz, "--structural-only"], {}, dir)).toBe(1);

    // Mutually exclusive with --tarball, missing file, and corrupt gzip fail with exit 2
    expect(main(["--tarball", "--tarball-file", cleanTgz, "--structural-only"], {}, dir)).toBe(2);
    expect(main(["--tarball-file", join(tarDir, "missing.tgz"), "--structural-only"], {}, dir)).toBe(2);
    const corruptTgz = join(tarDir, "corrupt.tgz");
    writeFileSync(corruptTgz, "not-a-gzip");
    expect(main(["--tarball-file", corruptTgz, "--structural-only"], {}, dir)).toBe(2);
    expect(logSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
  });

  it("escapes % in quoteWindowsArg alongside spaces and cmd.exe metacharacters", () => {
    expect(quoteWindowsArg("--json")).toBe("--json");
    expect(quoteWindowsArg("C:\\dir with spaces\\pack")).toBe('"C:\\dir with spaces\\pack"');
    expect(quoteWindowsArg("C:\\Users\\%USER%\\pack")).toBe("C:\\Users\\^%USER^%\\pack");
    expect(quoteWindowsArg("C:\\my %TEMP%\\pack")).toBe('"C:\\my "^%"TEMP"^%"\\pack"');
  });

  it("exempts ONLY AI_NAME_RE for exact SKILL_TARGET_REGISTRY_PATHS across working tree, git history, and tarballs", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect([...SKILL_TARGET_REGISTRY_PATHS].sort()).toEqual(["dist/skills/targets.js", "src/skills/targets.ts"]);

    const toolWord = ai("cla", "ude");
    const trailer = `${["Co", "Authored", "By"].join("-")}: Someone`;
    const generated = `${["Gener", "ated"].join("")} by an AI assistant`;
    const tildePath = ["~", `.${toolWord}`].join("/");

    // scanText with allowAiToolNames permits tool words ONLY, still flagging trailers, generated notices, and tilde home paths
    expect(scanText(`const dir = ".${toolWord}";\n`, "src/skills/targets.ts", { allowAiToolNames: true })).toEqual([]);
    expect(scanText(trailer, "src/skills/targets.ts", { allowAiToolNames: true }).map((f) => f.rule)).toEqual(["ai-attribution"]);
    expect(scanText(generated, "src/skills/targets.ts", { allowAiToolNames: true }).map((f) => f.rule)).toEqual(["ai-attribution"]);
    expect(scanText(tildePath, "src/skills/targets.ts", { allowAiToolNames: true }).map((f) => f.rule)).toEqual(["home-path"]);

    // Working tree + git history: src/skills/targets.ts passes AI_NAME_RE, sibling src/skills/sync.ts STILL fails
    const repo = mkTempDir();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "dongitran"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "thiendong.iuh@gmail.com"], { cwd: repo });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "soltask-fixture", version: "0.0.1" }));
    mkdirSync(join(repo, "src", "skills"), { recursive: true });
    writeFileSync(join(repo, "src", "skills", "targets.ts"), `export const DIR = ".${toolWord}";\n`);
    writeFileSync(join(repo, "src", "skills", "sync.ts"), "export const ok = true;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "feat: add target registry"], { cwd: repo });
    expect(main(["--structural-only", "--history"], {}, repo)).toBe(0);

    // Denylist STILL enforced for non-AI_NAMES terms on src/skills/targets.ts, while exact AI_NAMES denylist entries
    // pass ONLY on SKILL_TARGET_REGISTRY_PATHS and STILL fail on sibling files (src/skills/sync.ts, README.md, dist/cli.js)
    const combinedDenylist = `${toolWord}\nforbidden-secret\n`;
    expect(main(["--history"], { NEUTRALITY_DENYLIST: combinedDenylist }, repo)).toBe(0);
    writeFileSync(join(repo, "src", "skills", "targets.ts"), `export const DIR = ".${toolWord}"; // forbidden-secret\n`);
    expect(main([], { NEUTRALITY_DENYLIST: combinedDenylist }, repo)).toBe(1);
    expect(scanDenylist(`.${toolWord}\nforbidden-secret\n`, [toolWord, "forbidden-secret"], "src/skills/targets.ts", { skipAiToolNames: true })).toEqual([
      { rule: "denylist", path: "src/skills/targets.ts", line: 2, entry: 2 },
    ]);

    // Sibling README.md fails on AI_NAMES denylist entry even with structural rules disabled or enabled
    writeFileSync(join(repo, "src", "skills", "targets.ts"), `export const DIR = ".${toolWord}";\n`);
    writeFileSync(join(repo, "README.md"), `uses ${toolWord}\n`);
    expect(main([], { NEUTRALITY_DENYLIST: `${toolWord}\n` }, repo)).toBe(1);
    rmSync(join(repo, "README.md"));

    // Attribution trailer STILL rejected inside src/skills/targets.ts
    writeFileSync(join(repo, "src", "skills", "targets.ts"), `// ${trailer}\nexport const DIR = ".${toolWord}";\n`);
    expect(main(["--structural-only"], {}, repo)).toBe(1);

    // Restore clean targets.ts, verify --staged allows targets.ts while rejecting sibling sync.ts
    writeFileSync(join(repo, "src", "skills", "targets.ts"), `export const DIR = ".${toolWord}";\nexport const V = 2;\n`);
    execFileSync("git", ["add", "src/skills/targets.ts"], { cwd: repo });
    expect(main(["--staged", "--structural-only"], {}, repo)).toBe(0);
    expect(main(["--staged"], { NEUTRALITY_DENYLIST: combinedDenylist }, repo)).toBe(0);

    // Add AI tool name to sibling src/skills/sync.ts -> MUST fail in working tree AND --staged (structural + denylist)
    writeFileSync(join(repo, "src", "skills", "sync.ts"), `export const bad = ".${toolWord}";\n`);
    expect(main(["--structural-only"], {}, repo)).toBe(1);
    expect(main([], { NEUTRALITY_DENYLIST: `${toolWord}\n` }, repo)).toBe(1);
    execFileSync("git", ["add", "src/skills/sync.ts"], { cwd: repo });
    expect(main(["--staged", "--structural-only"], {}, repo)).toBe(1);
    expect(main(["--staged"], { NEUTRALITY_DENYLIST: `${toolWord}\n` }, repo)).toBe(1);

    // Identical blob copied outside registry in git history MUST NOT inherit the registry exemption
    writeFileSync(join(repo, "src", "skills", "sync.ts"), `export const DIR = ".${toolWord}";\n`);
    execFileSync("git", ["add", "src/skills/sync.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "chore: copy blob"], { cwd: repo });
    writeFileSync(join(repo, "src", "skills", "sync.ts"), "export const ok = true;\n");
    execFileSync("git", ["add", "src/skills/sync.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "chore: clean working tree"], { cwd: repo });
    expect(main(["--structural-only"], {}, repo)).toBe(0);
    expect(main(["--structural-only", "--history"], {}, repo)).toBe(1);
    expect(main(["--history"], { NEUTRALITY_DENYLIST: `${toolWord}\n` }, repo)).toBe(1);

    // Tarball scan: package/dist/skills/targets.js passes AI_NAME_RE & exact AI_NAMES denylist,
    // still fails non-AI denylist, sibling dist/cli.js fails both, trailer in targets.js fails
    const dir = mkTempDir();
    writeFileSync(join(dir, "clean.txt"), "ok\n");
    const tarDir = mkTempDir();

    const okTgz = join(tarDir, "ok.tgz");
    writeFileSync(
      okTgz,
      makeTarGz([
        ["package/dist/skills/targets.js", `export const DIR = ".${toolWord}";\n`],
        ["package/dist/cli.js", "export const ok = true;\n"],
      ]),
    );
    expect(main(["--tarball-file", okTgz, "--structural-only"], {}, dir)).toBe(0);
    expect(main(["--tarball-file", okTgz], { NEUTRALITY_DENYLIST: combinedDenylist }, dir)).toBe(0);

    const denyBadTgz = join(tarDir, "deny-bad.tgz");
    writeFileSync(
      denyBadTgz,
      makeTarGz([["package/dist/skills/targets.js", `export const DIR = ".${toolWord}"; // forbidden-secret\n`]]),
    );
    expect(main(["--tarball-file", denyBadTgz], { NEUTRALITY_DENYLIST: combinedDenylist }, dir)).toBe(1);

    const siblingBadTgz = join(tarDir, "sibling-bad.tgz");
    writeFileSync(
      siblingBadTgz,
      makeTarGz([
        ["package/dist/skills/targets.js", `export const DIR = ".${toolWord}";\n`],
        ["package/dist/cli.js", `export const bad = ".${toolWord}";\n`],
      ]),
    );
    expect(main(["--tarball-file", siblingBadTgz, "--structural-only"], {}, dir)).toBe(1);
    expect(main(["--tarball-file", siblingBadTgz], { NEUTRALITY_DENYLIST: `${toolWord}\n` }, dir)).toBe(1);

    const trailerBadTgz = join(tarDir, "trailer-bad.tgz");
    writeFileSync(
      trailerBadTgz,
      makeTarGz([["package/dist/skills/targets.js", `// ${trailer}\nexport const DIR = ".${toolWord}";\n`]]),
    );
    expect(main(["--tarball-file", trailerBadTgz, "--structural-only"], {}, dir)).toBe(1);

    expect(logSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
  }, 60_000);
});
