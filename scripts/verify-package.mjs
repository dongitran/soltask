#!/usr/bin/env node
/**
 * Release check for the npm package: builds it, packs it, and proves the tarball is what it should be before
 * anyone installs it.
 *
 *  - only package.json, README.md, LICENSE, skills/soltask/SKILL.md and compiled dist/ files are in the tarball;
 *  - the packed package.json has no runtime dependencies and only the allowed postinstall script;
 *  - the tarball and its unpacked size stay under budget;
 *  - installing the tarball into an empty project (scripts disabled) pulls in nothing but the package itself,
 *    and its `soltask` binary answers --version and --help.
 *
 * Usage:
 *   node scripts/verify-package.mjs
 *   node scripts/verify-package.mjs --out-dir <dir>
 *   node scripts/verify-package.mjs --smoke <tarball>
 *
 * With --out-dir, builds, packs, checks contents/manifest/integrity, writes filename/integrity/name/version
 * to GITHUB_OUTPUT when set, and keeps the verified tarball in <dir>. With --smoke, installs an existing
 * tarball into a temporary scratch project and runs --version and --help.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_PATHS = [
  /^(?:LICENSE|README\.md|package\.json)$/,
  /^dist\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*(?:\.d\.ts|\.js)$/,
  /^skills\/soltask\/SKILL\.md$/,
];
export const ALLOWED_POSTINSTALL = "node dist/postinstall.js";
export const REQUIRED_PATHS = [
  "LICENSE",
  "README.md",
  "package.json",
  "dist/index.js",
  "dist/postinstall.js",
  "skills/soltask/SKILL.md",
];
export const LIMITS = { packedBytes: 512 * 1024, unpackedBytes: 640 * 1024 };

const SMOKE_TIMEOUT_MS = 30_000;
const FORBIDDEN_INSTALL_SCRIPTS = ["preinstall", "install"];
const MODULE_SPECIFIER_RES = [
  /(?:^|;|\r?\n)[ \t]*import[ \t]*["']([^"'\r\n]+)["']/g,
  /\}\s*from\s*["']([^"'\r\n]+)["']/g,
  /(?:^|;|\r?\n)[ \t]*(?:import|export)[ \t]+(?:[A-Za-z0-9_$*]+(?:[ \t]+as[ \t]+[A-Za-z0-9_$]+)?(?:[ \t]*,[ \t]*\*[ \t]+as[ \t]+[A-Za-z0-9_$]+)?)[ \t]+from[ \t]*["']([^"'\r\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\r\n]+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"'\r\n]+)["']\s*\)/g,
];
const NPM_DRY_RUN_ENV_RE = /^npm_config_dry[_-]run$/i;
const isWindows = process.platform === "win32";

/** Parse CLI arguments: `{ mode: "full" }`, `{ mode: "pack", outDir }`, or `{ mode: "smoke", tarball }`. */
export function parseArguments(argv) {
  let outDir = null;
  let smokeTarball = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out-dir" || arg === "--smoke") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(arg === "--out-dir" ? "--out-dir needs a directory" : "--smoke needs a tarball");
      }
      if (arg === "--out-dir") {
        outDir = resolve(value);
      } else {
        smokeTarball = resolve(value);
      }
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (outDir !== null && smokeTarball !== null) {
    throw new Error("use either --out-dir or --smoke, not both");
  }
  if (outDir !== null) {
    return { mode: "pack", outDir };
  }
  if (smokeTarball !== null) {
    return { mode: "smoke", tarball: smokeTarball };
  }
  return { mode: "full" };
}

/** Problems with an `npm pack --json` entry: stray or missing files and blown size budgets. */
export function findPackProblems(pack, limits = LIMITS) {
  const problems = [];
  const present = new Set(pack.files.map((file) => file.path));
  for (const file of present) {
    if (!ALLOWED_PATHS.some((pattern) => pattern.test(file))) {
      problems.push(`unexpected file in the package: ${file}`);
    }
  }
  for (const file of REQUIRED_PATHS) {
    if (!present.has(file)) {
      problems.push(`missing from the package: ${file}`);
    }
  }
  if (pack.size > limits.packedBytes) {
    problems.push(`the packed tarball is ${pack.size} bytes, over the ${limits.packedBytes} byte budget`);
  }
  if (pack.unpackedSize > limits.unpackedBytes) {
    problems.push(`the unpacked package is ${pack.unpackedSize} bytes, over the ${limits.unpackedBytes} byte budget`);
  }
  return problems;
}

/** Problems with the manifest that ships inside the tarball. */
export function findManifestProblems(manifest) {
  const problems = [];
  if (manifest.dependencies !== undefined && Object.keys(manifest.dependencies).length > 0) {
    problems.push(`the package declares runtime dependencies: ${Object.keys(manifest.dependencies).join(", ")}`);
  }
  for (const field of ["optionalDependencies", "peerDependencies"]) {
    const value = manifest[field];
    if (value !== undefined && value !== null && typeof value === "object" && Object.keys(value).length > 0) {
      problems.push(`the package declares ${field}: ${Object.keys(value).join(", ")}`);
    }
  }
  for (const field of ["bundleDependencies", "bundledDependencies"]) {
    const value = manifest[field];
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) {
      problems.push(`the package declares ${field}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
    }
  }
  for (const name of FORBIDDEN_INSTALL_SCRIPTS) {
    if (manifest.scripts?.[name] !== undefined) {
      problems.push(`the package runs a ${name} script on install`);
    }
  }
  if (manifest.scripts?.postinstall !== undefined && manifest.scripts.postinstall !== ALLOWED_POSTINSTALL) {
    problems.push(
      `manifest.scripts.postinstall must be ${JSON.stringify(ALLOWED_POSTINSTALL)}, found ${JSON.stringify(manifest.scripts.postinstall)}`,
    );
  }
  if (manifest.bin?.soltask !== "dist/index.js") {
    problems.push(`bin.soltask must be dist/index.js, found ${JSON.stringify(manifest.bin?.soltask)}`);
  }
  return problems;
}

/** Problems with the unpacked `dist/index.js` entrypoint: missing or non-LF shebang. */
export function findEntrypointProblems(content) {
  const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
  const firstNewline = text.indexOf("\n");
  const firstLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  if (firstLine.includes("\r")) {
    return ["dist/index.js has a CRLF shebang line (must use LF: #!/usr/bin/env node\\n)"];
  }
  if (firstLine !== "#!/usr/bin/env node" || firstNewline === -1) {
    return [`dist/index.js must start with an LF shebang (#!/usr/bin/env node\\n), found ${JSON.stringify(firstLine)}`];
  }
  return [];
}

/** Extracts static ESM import/export, dynamic `import()`, and `require()` module specifiers in source order. */
export function extractModuleSpecifiers(source) {
  const hits = [];
  for (const pattern of MODULE_SPECIFIER_RES) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) {
        hits.push([match.index ?? 0, match[1]]);
      }
    }
  }
  hits.sort((left, right) => left[0] - right[0]);
  return hits.map(([, specifier]) => specifier);
}

function readRegularUtf8NoFollow(absPath) {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
    if (code === "ELOOP") {
      return { kind: "symlink" };
    }
    if (noFollow === 0) {
      try {
        if (lstatSync(absPath).isSymbolicLink()) {
          return { kind: "symlink" };
        }
      } catch {
        // Fall through to error classification below.
      }
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    return { kind: "not-file" };
  }

  let content;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { kind: "not-file" };
    }
    content = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  if (noFollow === 0) {
    try {
      if (lstatSync(absPath).isSymbolicLink()) {
        return { kind: "symlink" };
      }
    } catch {
      // Ignore post-read lstat errors when O_NOFOLLOW is unavailable.
    }
  }
  return { kind: "ok", content };
}

/** Verifies `dist/postinstall.js` and its transitive relative import graph use only `node:*` built-ins and files inside `dist/`. */
export function findPostinstallProblems(packageRoot) {
  const problems = [];
  const distRoot = resolve(packageRoot, "dist");
  const entryRel = "dist/postinstall.js";
  const entryAbs = resolve(packageRoot, entryRel);
  const entry = readRegularUtf8NoFollow(entryAbs);
  if (entry.kind === "missing") {
    return [`missing postinstall entrypoint: ${entryRel}`];
  }
  if (entry.kind === "symlink" || entry.kind === "not-file") {
    return [`postinstall entrypoint must be a regular file: ${entryRel}`];
  }
  if (entry.content.trim() === "") {
    return [`postinstall entrypoint is empty: ${entryRel}`];
  }

  const visited = new Set([entryAbs]);
  const sourcesByPath = new Map([[entryAbs, entry.content]]);
  const queue = [entryAbs];
  while (queue.length > 0) {
    const current = queue.shift();
    const relFromPkg = relative(packageRoot, current).split(sep).join("/");
    const source = sourcesByPath.get(current) ?? "";
    for (const specifier of extractModuleSpecifiers(source)) {
      if (specifier.startsWith("node:")) {
        continue;
      }
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        problems.push(`postinstall graph (${relFromPkg}) imports disallowed non-node specifier: ${JSON.stringify(specifier)}`);
        continue;
      }
      const targetAbs = resolve(dirname(current), specifier);
      const relToDist = relative(distRoot, targetAbs);
      if (relToDist === "" || relToDist === ".." || relToDist.startsWith(`..${sep}`) || isAbsolute(relToDist)) {
        problems.push(`postinstall graph (${relFromPkg}) imports outside dist/: ${JSON.stringify(specifier)}`);
        continue;
      }
      if (visited.has(targetAbs)) {
        continue;
      }
      const target = readRegularUtf8NoFollow(targetAbs);
      if (target.kind === "missing" || target.kind === "not-file") {
        problems.push(`postinstall graph (${relFromPkg}) references missing relative module: ${JSON.stringify(specifier)}`);
        continue;
      }
      if (target.kind === "symlink") {
        problems.push(`postinstall graph (${relFromPkg}) imports symlinked module: ${JSON.stringify(specifier)}`);
        continue;
      }
      visited.add(targetAbs);
      sourcesByPath.set(targetAbs, target.content);
      queue.push(targetAbs);
    }
  }
  return problems;
}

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

/** `npm` runs through its `.cmd` shim on Windows, which needs a shell: quote what the shell would otherwise split or run. */
function npm(args, options = {}) {
  const quoted = isWindows ? args.map(quoteWindowsArg) : args;
  const env = sanitizeNpmEnv(args, { ...process.env, ...(options.env ?? {}) });
  return execFileSync(isWindows ? "npm.cmd" : "npm", quoted, { encoding: "utf8", shell: isWindows, ...options, env });
}

function tarCommand() {
  if (isWindows && process.env.SystemRoot) {
    const systemTar = join(process.env.SystemRoot, "System32", "tar.exe");
    if (existsSync(systemTar)) {
      return systemTar;
    }
  }
  return "tar";
}

function smokeEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("SOLTASK_") && name !== "NODE_OPTIONS") {
      env[name] = value;
    }
  }
  return env;
}

/**
 * Resolves the smoke-test binary invocation, avoiding `shell: true` on Windows when `dist/index.js` is present.
 * @param {string} projectDir
 * @param {string[]} args
 * @param {{ isWin?: boolean, execPath?: string, hasEntry?: boolean }} [options]
 */
export function resolveSmokeCommand(
  projectDir,
  args,
  { isWin = isWindows, execPath = process.execPath, hasEntry = undefined } = {},
) {
  const entryScript = join(projectDir, "node_modules", "soltask", "dist", "index.js");
  const entryAvailable = hasEntry ?? existsSync(entryScript);
  if (isWin && entryAvailable) {
    return { file: execPath, args: [entryScript, ...args], shell: false };
  }
  const bin = join(projectDir, "node_modules", ".bin", isWin ? "soltask.cmd" : "soltask");
  if (isWin) {
    return { file: quoteWindowsArg(bin), args: args.map(quoteWindowsArg), shell: true };
  }
  return { file: bin, args, shell: false };
}

function smokeTest(tarballPath, projectDir, expectedVersion) {
  const problems = [];
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "verify-package-scratch", private: true }));
  try {
    npm(["install", "--dry-run=false", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", tarballPath], {
      cwd: projectDir,
      stdio: "ignore",
    });
  } catch (error) {
    return [`installing the tarball failed: ${error instanceof Error ? error.message : String(error)}`];
  }

  const installed = readdirSync(join(projectDir, "node_modules")).filter((name) => !name.startsWith("."));
  if (installed.length !== 1 || installed[0] !== "soltask") {
    problems.push(`installing the tarball pulled in more than the package itself: ${installed.join(", ")}`);
  }
  for (const rel of ["skills/soltask/SKILL.md", "dist/postinstall.js"]) {
    if (!existsSync(join(projectDir, "node_modules", "soltask", ...rel.split("/")))) {
      problems.push(`installed package is missing ${rel}`);
    }
  }

  let version = expectedVersion;
  if (version === undefined) {
    try {
      const manifest = JSON.parse(readFileSync(join(projectDir, "node_modules", "soltask", "package.json"), "utf8"));
      if (typeof manifest.version !== "string" || manifest.version.length === 0) {
        problems.push("installed package.json has no version");
      } else {
        version = manifest.version;
      }
    } catch (error) {
      problems.push(`reading installed package.json failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const env = smokeEnv();
  const run = (args) => {
    const cmd = resolveSmokeCommand(projectDir, args);
    return execFileSync(cmd.file, cmd.args, {
      cwd: projectDir,
      env,
      encoding: "utf8",
      timeout: SMOKE_TIMEOUT_MS,
      ...(cmd.shell ? { shell: true } : {}),
    });
  };
  try {
    const out = run(["--version"]);
    if (version !== undefined && !out.includes(version)) {
      problems.push(`--version printed ${JSON.stringify(out.trim())}, which does not contain ${version}`);
    }
  } catch (error) {
    problems.push(`running soltask --version failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const out = run(["--help"]);
    if (!out.includes("Usage: soltask") || !out.includes("login") || !out.includes("skill")) {
      problems.push("soltask --help did not print the expected usage text");
    }
  } catch (error) {
    problems.push(`running soltask --help failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return problems;
}

function reportProblems(problems) {
  for (const problem of problems) {
    console.error(`verify-package: ${problem}`);
  }
  return problems.length > 0;
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const scratch = mkdtempSync(join(tmpdir(), "verify-package-"));
  try {
    if (options.mode === "smoke") {
      const problems = smokeTest(options.tarball, join(scratch, "project"));
      if (reportProblems(problems)) {
        return 1;
      }
      console.log(`verify-package: ${basename(options.tarball)} installs cleanly and answers --version and --help`);
      return 0;
    }

    const packDir = options.mode === "pack" ? options.outDir : scratch;
    mkdirSync(packDir, { recursive: true });
    npm(["run", "build"], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });

    const [pack] = JSON.parse(
      npm(["pack", "--dry-run=false", "--json", "--ignore-scripts", "--pack-destination", packDir], { cwd: root, stdio: ["ignore", "pipe", "inherit"] }),
    );
    const tarballPath = join(packDir, pack.filename);
    const problems = findPackProblems(pack);

    const bytes = readFileSync(tarballPath);
    const sha512 = createHash("sha512").update(bytes);
    const sha512Hex = createHash("sha512").update(bytes).digest("hex");
    const integrity = `sha512-${sha512.digest("base64")}`;
    if (pack.integrity && pack.integrity !== integrity) {
      problems.push(`tarball integrity mismatch: npm reported ${pack.integrity}, computed ${integrity}`);
    }

    if (problems.length === 0) {
      const unpacked = join(scratch, "unpacked");
      mkdirSync(unpacked);
      execFileSync(tarCommand(), ["-xzf", tarballPath, "-C", unpacked], { stdio: "ignore" });
      const unpackedPkg = join(unpacked, "package");
      problems.push(...findManifestProblems(JSON.parse(readFileSync(join(unpackedPkg, "package.json"), "utf8"))));
      const entryPath = join(unpackedPkg, "dist", "index.js");
      let entryContent;
      let entryMode;
      const entryFd = openSync(entryPath, fsConstants.O_RDONLY);
      try {
        entryContent = readFileSync(entryFd);
        entryMode = fstatSync(entryFd).mode;
      } finally {
        closeSync(entryFd);
      }
      problems.push(...findEntrypointProblems(entryContent));
      problems.push(...findPostinstallProblems(unpackedPkg));
      if (!isWindows && (entryMode & 0o111) === 0) {
        problems.push("dist/index.js is not executable in the tarball");
      }
    }

    if (options.mode === "full" && problems.length === 0) {
      problems.push(...smokeTest(tarballPath, join(scratch, "project"), pack.version));
    }
    if (reportProblems(problems)) {
      if (options.mode === "pack") {
        rmSync(tarballPath, { force: true });
      }
      return 1;
    }

    if (options.mode === "pack" && process.env.GITHUB_OUTPUT) {
      const outputs = { filename: pack.filename, integrity, name: pack.name, version: pack.version };
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `${Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n")}\n`,
      );
    }
    console.log(
      `verify-package: ${pack.name}@${pack.version} ok (${pack.entryCount} files, ${pack.size} bytes packed, ${pack.unpackedSize} unpacked)`,
    );
    console.log(`verify-package: ${integrity}`);
    console.log(`verify-package: sha512 ${sha512Hex}`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`verify-package: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  }
}
