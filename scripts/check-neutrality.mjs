#!/usr/bin/env node
/**
 * Neutrality guard for a public repository.
 *
 * Two kinds of rules run over every file the repository would publish, over its git history and over the
 * npm package it would produce:
 *
 *  - Structural rules live in this file and name no private term: non-loopback IP addresses, URLs and email
 *    addresses outside a small allowlist, absolute home directories, private keys, token-looking strings
 *    (including Nostr nsec secret keys), lockfile entries that do not come from the public registry,
 *    attribution trailers and names of AI tools, the configuration files and folders those tools leave behind,
 *    symbolic links and unexpected binary files.
 *  - The denylist of private terms is never committed. It is read from the NEUTRALITY_DENYLIST environment
 *    variable (newline-separated, for CI secrets) or from ~/.config/soltask-neutrality/denylist.txt, and the
 *    run FAILS CLOSED when neither provides an entry. A match is reported by file and line only: the matched
 *    word is never printed, because a failing CI log of a public repository is itself public.
 *
 * Usage: node scripts/check-neutrality.mjs [--structural-only] [--staged] [--history] [--tarball] [--show]
 *        node scripts/check-neutrality.mjs --message-file PATH [--structural-only]
 *   --structural-only  skip the denylist (for forks and contributors without it)
 *   --staged           check what is staged for commit instead of the working tree (pre-commit hook)
 *   --history          also read every version of every file on every branch and tag (pre-push hook, CI)
 *   --tarball          also pack the package for real and check the files inside the tarball
 *   --message-file     check one commit message and the committer's name and address (commit-msg hook)
 *   --show             print offending structural values locally (refused when CI is set)
 */
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const ALLOWED_HOSTS = [
  "example.com",
  "example.org",
  "example.invalid",
  "localhost",
  "127.0.0.1",
  "[::1]",
  "registry.npmjs.org",
  "www.npmjs.com",
];

export const ALLOWED_EMAIL_DOMAINS = ["example.com", "example.org", "example.invalid", "users.noreply.github.com"];

/** Addresses permitted in commits and package metadata (hosting service bots and repository maintainer). */
export const ALLOWED_EMAILS = ["noreply@github.com", "support@github.com", "thiendong.iuh@gmail.com"];

/** The one repository on the hosting service that may be linked. */
const REPOSITORY_PATH_RE = /^\/dongitran\/soltask(?:\.git)?(?:[/?#]|$)/i;

const REGISTRY_PREFIX = "https://registry.npmjs.org/";
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const LOOPBACK_OR_BROADCAST = new Set(["0.0.0.0", "255.255.255.255"]);
const BOT_AUTHOR_RE = /^dependabot\[bot\]$/i;

// Pure-data runtime registry of global coding-agent skill directory names (source and compiled output only).
// Attribution trailers, generated-by notices, home paths, path rules, and private denylist terms remain strictly enforced.
export const SKILL_TARGET_REGISTRY_PATHS = new Set(["src/skills/targets.ts", "dist/skills/targets.js"]);

function normalizeRegistryPath(path) {
  return String(path).replaceAll("\\", "/").replace(/^\.\//, "");
}

// Names of AI tools and the co-author trailer are assembled from fragments so that this file does not contain
// the very words it forbids everywhere else.
const joined = (parts) => parts.join("");
const AI_NAMES = [
  ["cla", "ude"], ["anthro", "pic"], ["co", "dex"], ["anti", "gravity"], ["gem", "ini"], ["co", "pilot"],
  ["chat", "gpt"], ["open", "ai"], ["deep", "seek"], ["wind", "surf"], ["a", "gy"],
].map(joined);
const AI_NAME_SET = new Set(AI_NAMES);
const AI_NAME_RE = new RegExp(`\\b(?:${AI_NAMES.join("|")})\\b`, "i");
const AI_TRAILER_RE = new RegExp(`${["co", "authored", "by"].join("-")}\\s*:`, "i");
const AI_GENERATED_RE = /\bgenerated\s+(?:with|by)\s+(?:\[|<|(?:an?\s+)?(?:ai|llm)\b)/i;

// What AI tools leave in a project folder: their folders, and the instruction files they read.
const AI_DIRS = [["cla", "ude"], ["cur", "sor"], ["co", "dex"], ["or", "ca"], ["wind", "surf"], ["gem", "ini"]].map(joined);
const AI_FILES = [["CLA", "UDE"], ["AGE", "NTS"], ["GEM", "INI"]].map(joined);
const AI_PATH_SEGMENT_RE = new RegExp(
  `^(?:\\.(?:${AI_DIRS.join("|")})|\\.${joined(["cur", "sor"])}rules|(?:${AI_FILES.join("|")})\\.md|${joined(["co", "pilot"])}-instructions\\.md)$`,
  "i",
);
// The lines `.gitignore` may hold to keep those files out of the repository: naming them there is the point.
const IGNORE_LINES = new Set([
  ...AI_DIRS.flatMap((name) => [`.${name}/`, `.${name}`]),
  ...AI_FILES.map((name) => `${name}.md`),
  `.${joined(["cur", "sor"])}rules`,
]);

const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d)(?!\.\d)/g;
// Bracketed IPv6 literals (with optional RFC 6874 zone ID) keep hex address chars separate from zone ID chars to
// avoid overlapping character ranges and backtracking; the negative lookbehind keeps scheme matching linear-time.
const URL_RE =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]+:\/\/((?:[^\s"'`<>()[\]{}\\^|/?#@]+@)?\[[0-9a-f.]*:[0-9a-f:.]*(?:%[0-9a-z._~%-]+)?\][^\s"'`<>(){}\\^|]*|[^\s"'`<>()[\]{}\\^|]+)/gi;
// A link that leaves out the scheme (`//host/path` or `//[ipv6]/path`): only with a dotted or bracketed IPv6 host
// and not glued to a word or an escape, so `a//b`, comments and the end of a regular expression (`\//i.test`) stay clear.
const SCHEMELESS_URL_RE =
  /(?<![\w:/.\\])\/\/((?:[^\s"'`<>()[\]{}\\^|/?#@]+@)?\[[0-9a-f.]*:[0-9a-f:.]*(?:%[0-9a-z._~%-]+)?\][^\s"'`<>(){}\\^|]*|[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s"'`<>()[\]{}\\^|]*)/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const UNIX_HOME_RE = /(?<![\w.~-])\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const WINDOWS_HOME_RE = /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[A-Za-z0-9._-]+/g;
const WSL_HOME_RE = /\/mnt\/[a-z]\/Users\/[^/\s"'`]+/gi;
const ROOT_HOME_RE = /(?<![\w.~-])\/root\//g;
// A per-user temporary folder on macOS names the account it belongs to.
const TEMP_USER_RE = /(?<![\w.~-])\/(?:var|private\/var)\/folders\/[A-Za-z0-9_]{2}\/[A-Za-z0-9_]+/g;
const TILDE_HOME_RE = /(?<![\w.~/-])~\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?/g;
const RUN_SECRETS_RE = /(?<![\w.~/-])\/run\/[\w./-]*secrets?[\w./-]*/gi;
// The only home-relative paths this repository may name: its own configuration and the standard folder it lives in.
const OWN_CONFIG_PREFIX = "~/.config/soltask";
const GENERIC_CONFIG_DIR = "~/.config";
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const TOKEN_RE = /\b[a-z]{2,8}_([A-Za-z0-9_-]{32,})\b/g;
// Credentials with a recognisable shape of their own: cloud access keys, forge and chat tokens, signed web tokens, Nostr secret keys.
const KNOWN_TOKEN_RES = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bnsec1[02-9ac-hj-np-z]{58}\b/,
];

/** One structural problem: which rule, where, and the offending value (only printed with --show). */
function finding(rule, path, line, value) {
  return { rule, path, line, value };
}

// Text is compared the way a person reads it: compatibility forms (full-width letters) become plain letters, and
// combining marks and invisible format characters (zero-width joiners, soft hyphens, accents) disappear.
const INVISIBLE_RE = /[\p{Cf}\p{Mn}]/gu;

/** `text` reduced to plain letters for matching a word that must not appear in any spelling. */
export function fold(text) {
  return String(text).normalize("NFKD").replace(INVISIBLE_RE, "").normalize("NFKC");
}

// Template/glob placeholders (such as `${host}`, `*.example`, `<host>`, `%s`, `%HOST%`) cannot be judged as hosts;
// IPv6 zone IDs (`[fe80::1%eth0]`) and percent-encoded hostnames (`host%2etest`) do not match and are checked.
const PLACEHOLDER_HOST_RE = /[${}*<>]|^%[a-z_][a-z0-9_]*%?$/i;

function trimTrailingChars(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stripTrailingPort(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] >= "0" && text[end - 1] <= "9") {
    end -= 1;
  }
  return end > 0 && text[end - 1] === ":" ? text.slice(0, end - 1) : text;
}

function hostOf(rest) {
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  const withoutUser = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  const trimmed = trimTrailingChars(withoutUser, ".,;:!?)");
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close !== -1) {
      const after = trimmed.slice(close + 1);
      if (after === "" || /^:\d*$/.test(after)) {
        return trimmed.slice(0, close + 1).toLowerCase();
      }
    }
    return trimmed.toLowerCase();
  }
  return trimTrailingChars(stripTrailingPort(trimmed), ".,;:!?)]").toLowerCase();
}

function urlAllowed(host, rest) {
  if (host === "github.com") {
    const authority = rest.split(/[/?#]/, 1)[0] ?? "";
    const pathPart = rest.slice(authority.length);
    return REPOSITORY_PATH_RE.test(pathPart) && !/\/\.\.(?:[/?#]|$)/.test(pathPart);
  }
  return ALLOWED_HOSTS.some((allowed) => host === allowed || (!/^[\d[]/.test(allowed) && host.endsWith(`.${allowed}`)));
}

function emailAllowed(address, domain) {
  const lower = domain.toLowerCase();
  return (
    ALLOWED_EMAILS.includes(address.toLowerCase()) ||
    ALLOWED_EMAIL_DOMAINS.some((allowed) => lower === allowed || lower.endsWith(`.${allowed}`))
  );
}

function hasLetterAndDigit(text) {
  return /[A-Za-z]/.test(text) && /\d/.test(text);
}

function aiMentioned(content, { allowAiToolNames = false } = {}) {
  // Once with invisible characters removed (a name split by a zero-width joiner) and once with them as spaces
  // (a name glued to a word before it by one).
  const dropped = fold(content);
  const spaced = content.normalize("NFKC").replace(INVISIBLE_RE, " ");
  return [dropped, spaced].some(
    (text) => (!allowAiToolNames && AI_NAME_RE.test(text)) || AI_TRAILER_RE.test(text) || AI_GENERATED_RE.test(text),
  );
}

function inside(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** Structural rules over one text; `path` and line numbers are for reporting only. */
export function scanText(text, path, { allowAiToolNames = false } = {}) {
  const findings = [];
  const lines = text.split(/\r\n|\n|\r/);
  lines.forEach((content, index) => {
    const line = index + 1;
    for (const match of content.matchAll(IPV4_RE)) {
      const octets = match.slice(1, 5).map(Number);
      const literal = match[0];
      if (octets.some((octet) => octet > 255)) {
        continue;
      }
      if (octets[0] === 127 || LOOPBACK_OR_BROADCAST.has(literal)) {
        continue;
      }
      // A version with four parts (`v1.2.3.4`) is not an address.
      if (/[vV]$/.test(content.slice(0, match.index ?? 0))) {
        continue;
      }
      findings.push(finding("ipv4", path, line, literal));
    }
    for (const match of content.matchAll(URL_RE)) {
      const rest = match[1] ?? "";
      const host = hostOf(rest);
      // A placeholder such as `${host}`, a glob or `%HOST%` cannot be judged; real hosts (including IPv6 zone IDs and
      // percent-encoded hostnames) are checked against the allowlist.
      if (host === "" || PLACEHOLDER_HOST_RE.test(host) || urlAllowed(host, rest)) {
        continue;
      }
      findings.push(finding("url-host", path, line, match[0]));
    }
    for (const match of content.matchAll(SCHEMELESS_URL_RE)) {
      const rest = match[1] ?? "";
      if (!urlAllowed(hostOf(rest), rest)) {
        findings.push(finding("url-host", path, line, match[0]));
      }
    }
    for (const match of content.matchAll(EMAIL_RE)) {
      if (!emailAllowed(match[0], match[1] ?? "")) {
        findings.push(finding("email", path, line, match[0]));
      }
    }
    const profiles = [...content.matchAll(WINDOWS_HOME_RE), ...content.matchAll(WSL_HOME_RE)];
    const reported = profiles.map((profile) => [profile.index ?? 0, (profile.index ?? 0) + profile[0].length]);
    for (const match of profiles) {
      findings.push(finding("home-path", path, line, match[0]));
    }
    for (const match of content.matchAll(UNIX_HOME_RE)) {
      // A drive-letter profile path with forward slashes is one path: the rules above have reported it already.
      if (!inside(match.index ?? 0, reported)) {
        findings.push(finding("home-path", path, line, match[0]));
      }
    }
    for (const match of content.matchAll(ROOT_HOME_RE)) {
      findings.push(finding("home-path", path, line, match[0]));
    }
    for (const match of content.matchAll(TEMP_USER_RE)) {
      findings.push(finding("home-path", path, line, match[0]));
    }
    for (const match of content.matchAll(TILDE_HOME_RE)) {
      if (match[0] !== GENERIC_CONFIG_DIR && !match[0].startsWith(OWN_CONFIG_PREFIX)) {
        findings.push(finding("home-path", path, line, match[0]));
      }
    }
    for (const match of content.matchAll(RUN_SECRETS_RE)) {
      findings.push(finding("home-path", path, line, match[0]));
    }
    if (PRIVATE_KEY_RE.test(content)) {
      findings.push(finding("private-key", path, line, "private key block"));
    }
    const tokens = [];
    for (const match of content.matchAll(TOKEN_RE)) {
      // Random credentials mix letters and digits; a long snake_case identifier does not.
      if (hasLetterAndDigit(match[1] ?? "")) {
        tokens.push(match[0]);
      }
    }
    for (const pattern of KNOWN_TOKEN_RES) {
      const match = pattern.exec(content);
      if (match !== null && !tokens.some((found) => found.includes(match[0]) || match[0].includes(found))) {
        tokens.push(match[0]);
      }
    }
    for (const token of tokens) {
      findings.push(finding("token-like", path, line, token));
    }
    if (aiMentioned(content, { allowAiToolNames })) {
      findings.push(
        finding(
          "ai-attribution",
          path,
          line,
          allowAiToolNames ? "AI co-author trailer or generated-by notice" : "AI tool name or co-author trailer",
        ),
      );
    }
  });
  return findings;
}

/** True when a path has a segment that only an AI tool would create (its folder or its instruction file). */
export function isAiToolPath(path) {
  return String(path)
    .split(/[\\/]/)
    .some((segment) => AI_PATH_SEGMENT_RE.test(segment));
}

/** Rules about where a file lives, whatever it holds. */
export function scanPath(path, reportedAs = path) {
  return isAiToolPath(path) ? [finding("path-ai-tool", reportedAs, 0, "AI tool configuration path")] : [];
}

const LOCK_SKIPPED_KEYS = new Set(["integrity", "resolved", "version", "funding"]);

function stripLockMetadata(node) {
  if (Array.isArray(node)) {
    return node.map(stripLockMetadata);
  }
  if (node !== null && typeof node === "object") {
    return Object.fromEntries(Object.entries(node).filter(([key]) => !LOCK_SKIPPED_KEYS.has(key)).map(([key, value]) => [key, stripLockMetadata(value)]));
  }
  return node;
}

function collectResolved(node, out = []) {
  if (Array.isArray(node)) {
    node.forEach((item) => collectResolved(item, out));
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "resolved" && typeof value === "string") {
        out.push(value);
      } else {
        collectResolved(value, out);
      }
    }
  }
  return out;
}

/**
 * Lockfile rules: every `resolved` URL comes from the public registry, and the rest of the file (without hashes,
 * versions and third-party funding links, which are not ours to police) passes the structural rules.
 */
export function scanLockfile(text, path = "package-lock.json") {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [finding("lock-registry", path, 1, "unparseable lockfile")];
  }
  const findings = [];
  for (const resolved of collectResolved(data)) {
    if (!resolved.startsWith(REGISTRY_PREFIX)) {
      findings.push(finding("lock-registry", path, 1, resolved));
    }
  }
  findings.push(...scanText(JSON.stringify(stripLockMetadata(data), null, 2), path));
  return findings;
}

/**
 * Structural rules over `git log` records (author and committer names and emails, then the message).
 * A dependency bot's message quotes the release notes of other projects, so links in it are not judged.
 */
export function scanGitLog(records) {
  return records.flatMap((record) => {
    const bot = BOT_AUTHOR_RE.test(record.text.split("\n")[1] ?? "");
    return scanText(record.text, `git history (commit ${record.id})`)
      .filter((item) => !(bot && item.rule === "url-host"))
      .map((item) => ({ ...item, line: 0 }));
  });
}

/** Newline-separated denylist text to a list of lower-cased patterns; blank lines and `#` comments are skipped. */
export function parseDenylist(text) {
  return String(text ?? "")
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.toLowerCase());
}

/** The denylist from the environment, else from the user's config file. `patterns` is empty when there is none. */
export function loadDenylist({ env = process.env, home = homedir() } = {}) {
  const fromEnv = env.NEUTRALITY_DENYLIST;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return { patterns: parseDenylist(fromEnv), source: "NEUTRALITY_DENYLIST" };
  }
  const file = join(home, ".config", "soltask-neutrality", "denylist.txt");
  let fd;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return { patterns: [], source: null };
    }
    throw err;
  }
  try {
    const mode = fstatSync(fd).mode & 0o077;
    return { patterns: parseDenylist(readFileSync(fd, "utf8")), source: file, looseMode: process.platform !== "win32" && mode !== 0 };
  } finally {
    closeSync(fd);
  }
}

const foldLower = (text) => fold(text).toLowerCase();

/**
 * Denylist matches in one text: the entry's number (never its words) and the line. Each entry is reported once.
 * Matching ignores case, accents, invisible characters and full-width forms, on both sides.
 */
export function scanDenylist(text, patterns, path, { skipAiToolNames = false } = {}) {
  const findings = [];
  const lines = String(text).split(/\r\n|\n|\r/).map(foldLower);
  patterns.forEach((pattern, entry) => {
    const folded = foldLower(pattern);
    if (folded === "" || (skipAiToolNames && AI_NAME_SET.has(folded))) {
      return;
    }
    const index = lines.findIndex((line) => line.includes(folded));
    if (index !== -1) {
      findings.push({ rule: "denylist", path, line: index + 1, entry: entry + 1 });
    }
  });
  return findings;
}

/** A path with every denylisted word replaced, safe to print in a public log. */
export function maskPath(path, patterns) {
  let masked = path;
  for (const pattern of patterns) {
    const lower = masked.toLowerCase();
    let at = lower.indexOf(pattern);
    while (at !== -1) {
      masked = `${masked.slice(0, at)}***${masked.slice(at + pattern.length)}`;
      at = masked.toLowerCase().indexOf(pattern, at + 3);
    }
  }
  // A spelling the plain search above cannot see (accents, zero-width characters) hides a whole segment instead.
  const folded = patterns.map(foldLower).filter((pattern) => pattern !== "");
  return masked
    .split("/")
    .map((segment) => (folded.some((pattern) => foldLower(segment).includes(pattern)) ? "***" : segment))
    .join("/");
}

const isWindows = process.platform === "win32";
const NPM_DRY_RUN_ENV_RE = /^npm_config_dry[_-]run$/i;

/** Return a child environment for `npm` with inherited dry-run flags removed unless `--dry-run` is explicitly passed. */
export function sanitizeNpmEnv(args = [], env = process.env) {
  const allowDryRun = args.some((arg) => arg === "--dry-run" || arg === "--dry-run=true");
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (!allowDryRun && NPM_DRY_RUN_ENV_RE.test(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function git(root, args, options = {}) {
  return execFileSync("git", ["-C", root, ...args], {
    ...(options.buffer ? {} : { encoding: "utf8" }),
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    maxBuffer: 512 * 1024 * 1024,
    ...(options.input === undefined ? {} : { input: Buffer.from(options.input, "utf8") }),
    ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
  });
}

/** Quotes an argument for `cmd.exe` when `shell: true` is required, escaping `%` outside quotes to block env expansion. */
export function quoteWindowsArg(arg) {
  if (!/[\s&()^|<>%]/.test(arg)) {
    return arg;
  }
  if (!/[\s&()^|<>]/.test(arg)) {
    return arg.replace(/%/g, "^%");
  }
  return arg
    .split("%")
    .map((part) => (part === "" ? "" : `"${part}"`))
    .join("^%");
}

/** `npm` runs through its `.cmd` shim on Windows, which needs a shell; every argument here is ours, not a person's. */
function npm(args, options = {}) {
  const quoted = isWindows ? args.map(quoteWindowsArg) : args;
  const env = sanitizeNpmEnv(args, { ...process.env, ...(options.env ?? {}) });
  return execFileSync(isWindows ? "npm.cmd" : "npm", quoted, { encoding: "utf8", shell: isWindows, ...options, env });
}

function canonicalPath(path) {
  const real = typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
  return isWindows ? real.toLowerCase() : real;
}

function isGitRoot(root) {
  try {
    return canonicalPath(git(root, ["rev-parse", "--show-toplevel"]).trim()) === canonicalPath(root);
  } catch {
    return false;
  }
}

function hasAnyCommit(root) {
  try {
    return git(root, ["rev-list", "--all", "--max-count=1"]).trim() !== "";
  } catch {
    return false;
  }
}

function walk(root, skipDirs = SKIP_DIRS, dir = root, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, skipDirs, full, found);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      found.push(relative(root, full).split(sep).join("/"));
    }
  }
  return found;
}

/** The staged entries with their modes: `[{ path, mode }]`. */
function stagedEntries(root) {
  const tokens = git(root, ["diff", "--cached", "--raw", "-z", "--no-renames", "--diff-filter=ACMR"]).split("\0").filter(Boolean);
  const entries = [];
  for (let at = 0; at + 1 < tokens.length; at += 2) {
    entries.push({ path: tokens[at + 1], mode: (tokens[at].split(" ")[1] ?? "").trim() });
  }
  return entries;
}

/**
 * What to scan: `[{ path, read(), symlink? }]`, from the index (--staged), the git working tree, or a plain directory walk.
 * A symbolic link is listed as such, never followed: its target is whatever it names.
 */
function collectFiles(root, { staged, git: inGit }) {
  if (inGit && staged) {
    return stagedEntries(root).map(({ path, mode }) => ({
      path,
      ...(mode === "120000" ? { symlink: true } : {}),
      read: () => git(root, ["show", `:${path}`], { buffer: true }),
    }));
  }
  const names = inGit ? git(root, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0").filter(Boolean) : walk(root);
  const files = [];
  for (const path of [...new Set(names)]) {
    let stat;
    try {
      stat = lstatSync(join(root, path));
    } catch {
      continue; // listed but already deleted from the working tree
    }
    if (stat.isSymbolicLink()) {
      files.push({ path, symlink: true, read: () => Buffer.from(readlinkSync(join(root, path)), "utf8") });
    } else if (stat.isFile()) {
      files.push({ path, read: () => readFileSync(join(root, path)) });
    }
  }
  return files;
}

/** The file as text: UTF-8, or UTF-16 with a byte order mark; `null` for anything else that holds a NUL byte. */
export function decodeText(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return Buffer.from(buffer.subarray(2)).swap16().toString("utf16le");
  }
  return buffer.includes(0) ? null : buffer.toString("utf8");
}

/** `.gitignore` lines that merely ignore an AI tool's files are blanked (keeping line numbers): they name what must stay out. */
function withoutIgnoreLines(path, text) {
  if (path.split("/").pop() !== ".gitignore") {
    return text;
  }
  return text
    .split(/\r\n|\n|\r/)
    .map((line) => (IGNORE_LINES.has(line.trim()) ? "" : line))
    .join("\n");
}

function scanFileSet(files, { patterns, structural }) {
  const findings = [];
  for (const file of files) {
    const shown = file.shownAs ?? file.path;
    if (patterns.length > 0) {
      findings.push(...scanDenylist(file.path, patterns, shown).map((item) => ({ ...item, rule: "denylist-name", line: 0 })));
    }
    if (structural) {
      findings.push(...scanPath(file.path, shown));
    }
    const buffer = file.read();
    if (file.symlink) {
      // Whatever it points at is outside what was reviewed, so a link itself is the finding.
      findings.push(finding("symlink", shown, 0, "symbolic link"));
      const target = buffer.toString("utf8");
      if (structural) {
        findings.push(...scanText(target, shown));
      }
      if (patterns.length > 0) {
        findings.push(...scanDenylist(target, patterns, shown));
      }
      continue;
    }
    const decoded = decodeText(buffer);
    if (decoded === null) {
      // Nothing here is expected to be binary, and a picture or a document is not something these rules can read.
      findings.push(finding("binary-file", shown, 0, "binary file"));
      continue;
    }
    const text = withoutIgnoreLines(file.path, decoded);
    const allowAiToolNames = !file.unsafe && SKILL_TARGET_REGISTRY_PATHS.has(normalizeRegistryPath(file.path));
    if (structural) {
      findings.push(
        ...(file.path.split("/").pop() === "package-lock.json"
          ? scanLockfile(text, shown)
          : scanText(text, shown, { allowAiToolNames })),
      );
    }
    if (patterns.length > 0) {
      findings.push(...scanDenylist(text, patterns, shown, { skipAiToolNames: allowAiToolNames }));
    }
  }
  return findings;
}

function readGitLog(root) {
  const raw = git(root, ["log", "--all", "-z", "--format=%h%n%an%n%ae%n%cn%n%ce%n%B"]);
  return raw
    .split("\0")
    .filter((record) => record.trim() !== "")
    .map((record) => ({ id: record.split("\n", 1)[0].trim(), text: record }));
}

/**
 * Every version of every file in history: the paths and modes of all changes on every ref, and each distinct file
 * content once, labelled with the path it first appeared at.
 */
function historyFiles(root) {
  const changes = git(root, ["log", "--all", "-m", "--no-renames", "--raw", "--no-abbrev", "--format=", "-z"]).split("\0").filter(Boolean);
  const pathOf = new Map();
  const links = new Set();
  const names = new Set();
  for (let at = 0; at + 1 < changes.length; at += 2) {
    const [, newMode, , newSha, status] = changes[at].split(/[ \t]/);
    const path = changes[at + 1];
    if (status === "D") {
      names.add(path);
      continue;
    }
    names.add(path);
    const isRegistry = SKILL_TARGET_REGISTRY_PATHS.has(normalizeRegistryPath(path));
    if (!pathOf.has(newSha) || (!isRegistry && SKILL_TARGET_REGISTRY_PATHS.has(normalizeRegistryPath(pathOf.get(newSha))))) {
      pathOf.set(newSha, path);
    }
    if (newMode === "120000") {
      links.add(newSha);
    }
  }
  const shas = [...new Set(git(root, ["rev-list", "--all", "--objects"]).split("\n").map((line) => line.split(" ", 1)[0]).filter(Boolean))];
  const kinds = git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${shas.join("\n")}\n` })
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));
  const blobs = kinds.filter(([, type]) => type === "blob").map(([sha]) => sha);
  const files = [];
  if (blobs.length > 0) {
    const batch = git(root, ["cat-file", "--batch"], { input: `${blobs.join("\n")}\n`, buffer: true });
    let offset = 0;
    while (offset < batch.length) {
      const end = batch.indexOf(10, offset);
      const [sha, , size] = batch.toString("utf8", offset, end).split(" ");
      const start = end + 1;
      const content = batch.subarray(start, start + Number(size));
      offset = start + Number(size) + 1;
      const path = pathOf.get(sha) ?? `blob ${sha.slice(0, 7)}`;
      files.push({
        path,
        shownAs: `git history ${path} (blob ${sha.slice(0, 7)})`,
        ...(links.has(sha) ? { symlink: true } : {}),
        read: () => content,
      });
    }
  }
  return { files, names: [...names] };
}

function npmPackList(root, env) {
  const output = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], env });
  const [pack] = JSON.parse(output);
  return pack.files.map((file) => file.path);
}

/** The entries of a gzip-compressed tar archive, read in memory: `[{ name, type, body, linkname }]`. Nothing is extracted to disk. */
export function readTarball(bytes) {
  const buffer = gunzipSync(bytes);
  const entries = [];
  const text = (header, start, length) => header.toString("utf8", start, start + length).replace(/\0[\s\S]*$/, "");
  let offset = 0;
  let longName = null;
  let paxName = null;
  let longLinkName = null;
  let paxLinkName = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    let name = text(header, 0, 100);
    const prefix = text(header, 345, 155);
    if (prefix !== "") {
      name = `${prefix}/${name}`;
    }
    const linkname = text(header, 157, 100);
    const sizeText = text(header, 124, 12).trim();
    const size = sizeText === "" ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0 || (sizeText !== "" && !/^[0-7]+$/.test(sizeText))) {
      throw new Error(`Invalid tar entry size for ${name || "(unnamed)"}`);
    }
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const body = buffer.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      for (const record of body.toString("utf8").split("\n")) {
        const match = /^\d+ path=(.*)$/.exec(record);
        if (match !== null) {
          paxName = match[1];
        }
        const linkMatch = /^\d+ linkpath=(.*)$/.exec(record);
        if (linkMatch !== null) {
          paxLinkName = linkMatch[1];
        }
      }
      continue;
    }
    if (type === "g") {
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
      continue;
    }
    if (type === "K") {
      longLinkName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
      continue;
    }
    entries.push({
      name: paxName ?? longName ?? name,
      type,
      body,
      linkname: paxLinkName ?? longLinkName ?? linkname,
    });
    longName = null;
    paxName = null;
    longLinkName = null;
    paxLinkName = null;
  }
  return entries;
}

/** What the published package holds, as scannable files. A link or a path outside `package/` is a finding of its own. */
export function tarballFiles(bytes) {
  const files = [];
  for (const { name, type, body, linkname } of readTarball(bytes)) {
    const rel = name.replace(/^package\//, "");
    if (type === "5") {
      continue;
    }
    const shownAs = `tarball:${rel}`;
    if (type === "1" || type === "2") {
      const target = linkname !== "" ? Buffer.from(linkname, "utf8") : Buffer.from(body);
      files.push({ path: rel, shownAs, symlink: true, read: () => target });
    } else if (name.split("/").includes("..") || !name.startsWith("package/")) {
      files.push({ path: rel, shownAs, unsafe: true, read: () => body });
    } else {
      files.push({ path: rel, shownAs, read: () => body });
    }
  }
  return files;
}

function describeFinding(item, patterns, show) {
  // Once a denylist is loaded, any path may carry a word that must not reach a public log.
  const where = patterns.length > 0 ? maskPath(item.path, patterns) : item.path;
  const at = item.line > 0 ? `${where}:${item.line}` : where;
  if (item.rule === "denylist") {
    return `${at}  denylist entry #${item.entry} matched`;
  }
  if (item.rule === "denylist-name") {
    return `${at}  denylist entry #${item.entry} matched in the file name`;
  }
  const value = show ? `: ${String(item.value).slice(0, 120)}` : " (value hidden; rerun locally with --show)";
  return `${at}  ${item.rule}${value}`;
}

const BOOLEAN_FLAGS = ["--structural-only", "--staged", "--history", "--tarball", "--show"];

/** `{ flags, messageFile, tarballFile }` from the command line, or `{ unknown }` with the first argument that is not understood. */
function parseArguments(argv) {
  const flags = new Set();
  let messageFile = null;
  let tarballFile = null;
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (BOOLEAN_FLAGS.includes(arg)) {
      flags.add(arg);
    } else if (arg === "--message-file" && at + 1 < argv.length) {
      messageFile = argv[(at += 1)];
    } else if (arg.startsWith("--message-file=") && arg.length > "--message-file=".length) {
      messageFile = arg.slice("--message-file=".length);
    } else if (arg === "--tarball-file" && at + 1 < argv.length) {
      tarballFile = argv[(at += 1)];
    } else if (arg.startsWith("--tarball-file=") && arg.length > "--tarball-file=".length) {
      tarballFile = arg.slice("--tarball-file=".length);
    } else {
      return { unknown: arg };
    }
  }
  return { flags, messageFile, tarballFile };
}

/** The committer's and author's name and address as git would record them now, or nothing where git cannot say. */
function committerIdentities(cwd, env) {
  const found = [];
  for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    try {
      found.push(git(cwd, ["var", variable], { env }).trim().replace(/\s+\d+\s+[+-]\d{4}$/, ""));
    } catch {
      // No identity configured: git will refuse the commit itself.
    }
  }
  return found;
}

/** Message rules for the commit-msg hook: git's comment lines are not part of the message. */
function checkMessage(file, { patterns, structural }, root, env) {
  const message = readFileSync(file, "utf8")
    .split(/\r\n|\n|\r/)
    .filter((line) => !line.startsWith("#"))
    .join("\n");
  const identity = committerIdentities(root, env).join("\n");
  const findings = [];
  for (const [label, text] of [["commit message", message], ["commit author", identity]]) {
    if (structural) {
      findings.push(...scanText(text, label).map((item) => ({ ...item, line: 0 })));
    }
    if (patterns.length > 0) {
      findings.push(...scanDenylist(text, patterns, label).map((item) => ({ ...item, line: 0 })));
    }
  }
  return findings;
}

/** Runs the check and returns the process exit code: 0 clean, 1 findings or no denylist, 2 usage or environment error. */
export function main(argv = process.argv.slice(2), env = process.env, cwd = process.cwd()) {
  const parsed = parseArguments(argv);
  if (parsed.unknown !== undefined) {
    console.error(`check-neutrality: unknown argument ${parsed.unknown}`);
    return 2;
  }
  const { flags, messageFile, tarballFile } = parsed;
  if (flags.has("--history") && flags.has("--staged")) {
    console.error("check-neutrality: --history reads what is committed, so it cannot be combined with --staged");
    return 2;
  }
  if (flags.has("--tarball") && tarballFile !== null) {
    console.error("check-neutrality: use either --tarball or --tarball-file, not both");
    return 2;
  }
  const structuralOnly = flags.has("--structural-only");
  const show = flags.has("--show") && !env.CI;
  if (flags.has("--show") && env.CI) {
    console.error("check-neutrality: --show is ignored when CI is set, so a public log never carries the values");
  }

  let patterns = [];
  if (!structuralOnly) {
    const loaded = loadDenylist({ env, home: env.HOME || homedir() });
    if (loaded.patterns.length === 0) {
      console.error(
        "check-neutrality: no denylist available. Set NEUTRALITY_DENYLIST or create ~/.config/soltask-neutrality/denylist.txt " +
          "(or pass --structural-only). Failing closed.",
      );
      return 1;
    }
    if (loaded.looseMode) {
      console.error(`check-neutrality: warning: ${loaded.source} is readable by other users; run chmod 600 on it`);
    }
    patterns = loaded.patterns;
  }
  const mode = structuralOnly ? "structural rules" : `structural rules + ${patterns.length} denylist entries`;
  const root = resolve(cwd);

  if (messageFile !== null) {
    let findings;
    try {
      findings = checkMessage(resolve(cwd, messageFile), { patterns, structural: true }, root, env);
    } catch (err) {
      console.error(`check-neutrality: cannot read the commit message ${messageFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    for (const item of findings) {
      console.error(`check-neutrality: ${describeFinding(item, patterns, show)}`);
    }
    if (findings.length > 0) {
      console.error(`check-neutrality: FAIL, ${findings.length} finding(s) in the commit message or author (${mode})`);
      return 1;
    }
    console.log(`check-neutrality: ok, commit message (${mode})`);
    return 0;
  }

  const inGit = isGitRoot(root);
  const scratch = flags.has("--tarball") ? mkdtempSync(join(tmpdir(), "neutrality-")) : null;
  const findings = [];
  let scanned;
  let commits = 0;
  let versions = 0;
  try {
    const files = collectFiles(root, { staged: flags.has("--staged"), git: inGit });
    scanned = files.length;
    findings.push(...scanFileSet(files, { patterns, structural: true }));

    if (inGit && !flags.has("--staged") && hasAnyCommit(root)) {
      const records = readGitLog(root);
      commits = records.length;
      findings.push(...scanGitLog(records));
      if (patterns.length > 0) {
        for (const record of records) {
          findings.push(...scanDenylist(record.text, patterns, `git history (commit ${record.id})`).map((item) => ({ ...item, line: 0 })));
        }
        const refs = git(root, ["for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean);
        for (const ref of refs) {
          findings.push(...scanDenylist(ref, patterns, "git ref").map((item) => ({ ...item, line: 0 })));
        }
      }
      if (flags.has("--history")) {
        const history = historyFiles(root);
        versions = history.files.length;
        findings.push(...scanFileSet(history.files, { patterns, structural: true }));
        // Paths that only ever existed in older commits: the file contents above carry no names for them.
        for (const name of history.names) {
          const shown = `git history ${name}`;
          findings.push(...scanPath(name, shown));
          if (patterns.length > 0) {
            findings.push(...scanDenylist(name, patterns, shown).map((item) => ({ ...item, rule: "denylist-name", line: 0 })));
          }
        }
      }
    }

    if (patterns.length > 0 && tarballFile === null) {
      for (const packed of npmPackList(root, env)) {
        findings.push(...scanDenylist(packed, patterns, `npm package file ${packed}`).map((item) => ({ ...item, rule: "denylist-name", line: 0 })));
      }
    }

    if (tarballFile !== null) {
      let bytes;
      try {
        bytes = readFileSync(resolve(cwd, tarballFile));
      } catch (err) {
        console.error(`check-neutrality: cannot read tarball ${tarballFile}: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
      let inside;
      try {
        inside = tarballFiles(bytes);
      } catch (err) {
        console.error(`check-neutrality: invalid tarball ${tarballFile}: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
      scanned += inside.length;
      findings.push(...scanFileSet(inside, { patterns, structural: true }));
      for (const file of inside.filter((entry) => entry.unsafe)) {
        findings.push(finding("tarball-path", file.shownAs, 0, "path outside package/"));
      }
    } else if (scratch !== null) {
      if (!existsSync(join(root, "dist", "index.js"))) {
        console.error("check-neutrality: --tarball needs a built dist/ (run npm run build first)");
        return 2;
      }
      const [pack] = JSON.parse(
        npm(["pack", "--dry-run=false", "--json", "--ignore-scripts", "--pack-destination", scratch], {
          cwd: root,
          stdio: ["ignore", "pipe", "ignore"],
          env,
        }),
      );
      const inside = tarballFiles(readFileSync(join(scratch, pack.filename)));
      scanned += inside.length;
      findings.push(...scanFileSet(inside, { patterns, structural: true }));
      for (const file of inside.filter((entry) => entry.unsafe)) {
        findings.push(finding("tarball-path", file.shownAs, 0, "path outside package/"));
      }
    }
  } finally {
    if (scratch !== null) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  for (const item of findings) {
    console.error(`check-neutrality: ${describeFinding(item, patterns, show)}`);
  }
  const history = flags.has("--history") ? `, ${versions} historical file version(s)` : "";
  if (findings.length > 0) {
    console.error(`check-neutrality: FAIL, ${findings.length} finding(s) in ${scanned} file(s), ${commits} commit(s)${history} (${mode})`);
    return 1;
  }
  console.log(`check-neutrality: ok, ${scanned} file(s), ${commits} commit(s)${history} (${mode})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
