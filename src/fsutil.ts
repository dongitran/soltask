import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError, EXIT_CONFLICT, EXIT_VALIDATION } from "./errors.js";
import { errorCode, errorMessage, oneLine } from "./util.js";

// Some POSIX open(2) flags are undefined at runtime on Windows even when typed as numbers.
const fsConstants: Partial<typeof constants> = constants;
export const O_NOFOLLOW_SAFE = fsConstants.O_NOFOLLOW ?? 0;
export const O_NONBLOCK_SAFE = fsConstants.O_NONBLOCK ?? 0;

/** `lstat` that treats a missing path as `undefined` and rethrows every other failure. */
export function tryLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[ \t]*(?:\.|$))/i;
const WINDOWS_DEVICE_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS_READ_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ \t]*(?:[.:]|$))/i;

/** An explicit absolute destination is allowed. A relative destination stays inside its base directory. */
export function resolveOutputPath(base: string, name: string): string {
  if (name === "" || name.includes("\0") || name.endsWith("/") || name.endsWith("\\")) {
    throw new CliError(`Invalid output file path: ${JSON.stringify(name)}`, { exitCode: EXIT_VALIDATION });
  }
  const target = resolve(base, name);
  if (!isAbsolute(name)) {
    const fromBase = relative(base, target);
    if (fromBase === "" || fromBase === ".." || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
      throw new CliError(`Output path must stay within ${base}: ${JSON.stringify(name)}`, { exitCode: EXIT_VALIDATION });
    }
  }
  return target;
}

function isInside(base: string, target: string): boolean {
  const fromBase = relative(base, target);
  return fromBase !== "" && fromBase !== ".." && !fromBase.startsWith(`..${sep}`) && !isAbsolute(fromBase);
}

/** The deepest existing ancestor of `path` (the path itself when it exists), or undefined when nothing on the way exists. */
function nearestExisting(path: string): string | undefined {
  let current = path;
  for (;;) {
    if (tryLstat(current) !== undefined) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Checks the destination before a write and reports the existing regular file there, if any.
 *
 * `baseDir` is the directory the person is working in (default: the target's own directory). It and everything above
 * it is trusted as the system resolved it. Every component below it, down to the target itself, must be a plain name
 * (no `..`, reserved device name, trailing dot or space, or characters Windows refuses) and must not be a symlink.
 */
export function checkOutputPath(path: string, baseDir?: string): Stats | undefined {
  const unsafe = (): CliError => new CliError(`Unsafe output path: ${JSON.stringify(path)}`, { exitCode: EXIT_VALIDATION });
  if (path.split(/[\\/]/).includes("..")) {
    throw unsafe();
  }
  const target = resolve(path);
  let base = baseDir === undefined ? dirname(target) : resolve(baseDir);
  if (!isInside(base, target)) {
    base = dirname(target);
  }
  try {
    const anchor = nearestExisting(base);
    if (anchor === undefined) {
      throw new CliError(`Could not inspect output path ${path}: no existing parent directory`);
    }
    const trusted = realpathSync(anchor);
    if (!tryLstat(trusted)?.isDirectory()) {
      throw new CliError(`Output parent is not a directory: ${anchor}`, { exitCode: EXIT_VALIDATION });
    }
    const components = relative(anchor, target).split(sep);
    let current = trusted;
    for (const [index, name] of components.entries()) {
      if (name === "" || WINDOWS_DEVICE_NAME.test(name) || /[<>:"|?*\\]/.test(name) || /[. ]$/.test(name) || oneLine(name) !== name) {
        throw unsafe();
      }
      current = join(current, name);
      const stat = tryLstat(current);
      if (stat?.isSymbolicLink()) {
        throw new CliError(`Refusing to write through a symbolic link: ${join(anchor, ...components.slice(0, index + 1))}`, {
          exitCode: EXIT_VALIDATION,
        });
      }
      if (index === components.length - 1) {
        if (stat === undefined || stat.isFile()) {
          return stat;
        }
        throw new CliError(`Output path is not a regular file: ${target}`, { exitCode: EXIT_VALIDATION });
      }
      if (stat !== undefined && !stat.isDirectory()) {
        throw new CliError(`Output parent is not a directory: ${join(anchor, ...components.slice(0, index + 1))}`, {
          exitCode: EXIT_VALIDATION,
        });
      }
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not inspect output path ${path}: ${errorMessage(err)}`);
  }
  return undefined;
}

/** Reads at most `maxBytes` of UTF-8 text, accepting a byte order mark and normalizing line endings. */
export function readUtf8File(path: string, maxBytes: number, platform: NodeJS.Platform = process.platform): string {
  if (
    platform === "win32" &&
    (WINDOWS_DEVICE_PREFIX.test(path) || path.split(/[\\/]/).some((part) => WINDOWS_READ_DEVICE_NAME.test(part)))
  ) {
    throw new CliError(`Refusing to read Windows device path: ${path}`, { exitCode: EXIT_VALIDATION });
  }
  const tooLarge = (): CliError => new CliError(`${path} exceeds the ${maxBytes}-byte limit.`, { exitCode: EXIT_VALIDATION });
  let content: Buffer;
  try {
    const fd = openSync(path, constants.O_RDONLY | O_NONBLOCK_SAFE);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new CliError(`Expected a regular file: ${path}`, { exitCode: EXIT_VALIDATION });
      }
      if (stat.size > maxBytes) {
        throw tooLarge();
      }
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      if (offset > maxBytes) {
        throw tooLarge();
      }
      content = buffer.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read ${path}: ${errorMessage(err)}`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content).replace(/\r\n?/g, "\n");
  } catch {
    throw new CliError(`${path} is not valid UTF-8.`, { exitCode: EXIT_VALIDATION });
  }
}

export interface AtomicWriteOptions {
  /** Permission bits of the new file (ignored on Windows, which has ACLs instead). */
  fileMode: number;
  /** Permission bits for directories this call has to create. */
  dirMode?: number;
  /** Refuse when `path` already is a symbolic link. */
  refuseSymlink?: boolean;
  /** Install the finished file only when the destination is still absent. */
  exclusive?: boolean;
  /** What the file is called in error messages, e.g. "config file". */
  label: string;
}

/** Error codes that mean "this filesystem cannot make hard links" (FAT, exFAT, some network and FUSE mounts). */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

function writeAll(fd: number, bytes: Buffer, fileMode: number): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset);
  }
  if (process.platform !== "win32") {
    fchmodSync(fd, fileMode);
  }
  fsyncSync(fd);
}

/**
 * Creates `path` only if nothing is there: it is installed with a hard link when the filesystem has them, else by
 * creating it directly with `wx` (which also refuses a planted symbolic link). Either way an existing file is never replaced.
 */
function installExclusive(tmp: string, path: string, bytes: Buffer, fileMode: number): void {
  try {
    linkSync(tmp, path);
    return;
  } catch (err) {
    const code = errorCode(err);
    if (code === undefined || !NO_HARD_LINKS.has(code)) {
      throw err;
    }
  }
  const fd = openSync(path, "wx", fileMode);
  try {
    writeAll(fd, bytes, fileMode);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `content` to a sibling temp file created exclusively with `fileMode`, then renames it over `path`.
 * A reader never sees a half-written file, and a symlink planted at `path` is refused when requested.
 */
export function writeFileAtomic(path: string, content: string, options: AtomicWriteOptions): void {
  const dir = dirname(path);
  let tmp: string | undefined;
  try {
    if (options.refuseSymlink === true && tryLstat(path)?.isSymbolicLink() === true) {
      throw new CliError(`Refusing to write through a symbolic link: ${path}`);
    }
    mkdirSync(dir, options.dirMode === undefined ? { recursive: true } : { recursive: true, mode: options.dirMode });
    tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    const bytes = Buffer.from(content, "utf8");
    const fd = openSync(tmp, "wx", options.fileMode);
    try {
      writeAll(fd, bytes, options.fileMode);
    } finally {
      closeSync(fd);
    }
    if (options.exclusive === true) {
      installExclusive(tmp, path, bytes, options.fileMode);
    } else {
      renameSync(tmp, path);
      tmp = undefined;
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    if (options.exclusive === true && errorCode(err) === "EEXIST") {
      throw new CliError(`File ${path} already exists; pass --force to overwrite.`, { exitCode: EXIT_CONFLICT });
    }
    throw new CliError(`Could not save ${options.label} ${path}: ${errorMessage(err)}`);
  } finally {
    if (tmp !== undefined) {
      try {
        unlinkSync(tmp);
      } catch {
        // The temp file is already gone; nothing is left to clean up.
      }
    }
  }
}
