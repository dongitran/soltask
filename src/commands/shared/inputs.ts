import { resolve } from "node:path";
import type { CommandContext, InputStream } from "../../context.js";
import { CliError, EXIT_VALIDATION } from "../../errors.js";
import { readUtf8File } from "../../fsutil.js";
import { HEX64 } from "./constants.js";

export function validateHex64(flagName: string, raw: string): string {
  const trimmed = raw.trim();
  if (!HEX64.test(trimmed)) {
    throw new CliError(`--${flagName} must be a 64-character hex ID.`, { exitCode: EXIT_VALIDATION });
  }
  return trimmed.toLowerCase();
}

export function requireTaskRef(ctx: CommandContext): string {
  const ref = (ctx.positionals[0] ?? "").trim();
  if (ref === "") {
    throw new CliError("Task reference cannot be empty.", { exitCode: EXIT_VALIDATION });
  }
  return ref;
}

export async function readStdinText(stream: InputStream, maxBytes: number, label: string): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CliError(`Stdin ${label} exceeds the ${maxBytes}-byte limit.`, { exitCode: EXIT_VALIDATION });
    }
    chunks.push(buf);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r\n?/g, "\n");
  } catch {
    throw new CliError(`Stdin ${label} is not valid UTF-8.`, { exitCode: EXIT_VALIDATION });
  }
}

export interface RawTextInput {
  source: "flag" | "file" | "stdin" | null;
  raw: string | undefined;
}

/** Reads an inline `--<base>`, `--<base>-file PATH`, or `--<base>-stdin` source with mutual-exclusion and platform checks. */
export async function readRawTextSource(ctx: CommandContext, base: string, maxBytes: number): Promise<RawTextInput> {
  const inline = ctx.opt(base);
  const filePath = ctx.opt(`${base}-file`);
  const fromStdin = ctx.flag(`${base}-stdin`);
  const count = (inline !== undefined ? 1 : 0) + (filePath !== undefined ? 1 : 0) + (fromStdin ? 1 : 0);
  if (count > 1) {
    throw new CliError(`Pass only one of --${base}, --${base}-file, or --${base}-stdin.`, { exitCode: EXIT_VALIDATION });
  }
  if (inline !== undefined) {
    return { source: "flag", raw: inline.replace(/\r\n?/g, "\n") };
  }
  if (filePath !== undefined) {
    const trimmedPath = filePath.trim();
    if (trimmedPath === "") {
      throw new CliError(`--${base}-file requires a file path.`, { exitCode: EXIT_VALIDATION });
    }
    return { source: "file", raw: readUtf8File(resolve(ctx.io.cwd, trimmedPath), maxBytes, ctx.io.platform) };
  }
  if (fromStdin) {
    return { source: "stdin", raw: await readStdinText(ctx.io.stdin, maxBytes, base) };
  }
  return { source: null, raw: undefined };
}

export async function readRequiredText(ctx: CommandContext, base: string, maxChars: number): Promise<string> {
  const { raw } = await readRawTextSource(ctx, base, maxChars * 4);
  if (raw === undefined) {
    throw new CliError(`Provide text via --${base}, --${base}-file PATH, or --${base}-stdin.`, { exitCode: EXIT_VALIDATION });
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CliError(`--${base} cannot be empty.`, { exitCode: EXIT_VALIDATION });
  }
  if (trimmed.length > maxChars) {
    throw new CliError(`--${base} must be at most ${maxChars.toLocaleString("en-US")} characters.`, { exitCode: EXIT_VALIDATION });
  }
  return trimmed;
}

export async function readOptionalText(
  ctx: CommandContext,
  base: string,
  maxChars: number,
  options: { allowEmpty?: boolean } = {},
): Promise<string | undefined> {
  const { source, raw } = await readRawTextSource(ctx, base, maxChars * 4);
  if (raw === undefined || source === null) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    if (options.allowEmpty === false) {
      throw new CliError(`--${base} cannot be empty.`, { exitCode: EXIT_VALIDATION });
    }
    return undefined;
  }
  if (trimmed.length > maxChars) {
    throw new CliError(`--${base} must be at most ${maxChars.toLocaleString("en-US")} characters.`, { exitCode: EXIT_VALIDATION });
  }
  return trimmed;
}
