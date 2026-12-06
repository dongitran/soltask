import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ApiClientOptions } from "../../src/client.js";
import { runCli } from "../../src/cli.js";
import type { InputStream } from "../../src/context.js";
import type { SelfUpdateRuntime } from "../../src/self-update/run.js";
import type { SkillSyncRuntime } from "../../src/skills/sync.js";
import { TEST_NSEC, type FakeServer } from "./fake-server.js";

export class CaptureStream extends Writable {
  private readonly chunks: string[] = [];

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

export class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "soltask-test-"));
  readonly configPath = join(this.dir, "cfg", "config.json");

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** The saved config as an object, or undefined when none was written. */
  config(): Record<string, unknown> | undefined {
    return existsSync(this.configPath) ? (JSON.parse(readFileSync(this.configPath, "utf8")) as Record<string, unknown>) : undefined;
  }

  writeConfig(data: unknown, mode = 0o600): void {
    mkdirSync(join(this.dir, "cfg"), { recursive: true, mode: 0o700 });
    writeFileSync(this.configPath, `${JSON.stringify(data, null, 2)}\n`);
    if (process.platform !== "win32") {
      chmodSync(this.configPath, mode);
    }
  }
}

export interface RunOptions {
  /** Text or raw bytes piped to stdin. */
  stdin?: string | Buffer;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  clientOptions?: ApiClientOptions;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  selfUpdate?: Partial<SelfUpdateRuntime>;
  skillSync?: Partial<SkillSyncRuntime>;
  cwd?: string;
}

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in-process with isolated streams, environment, and config location. */
export async function run(argv: string[], sandbox: Sandbox, options: RunOptions = {}): Promise<Captured> {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.end(options.stdin ?? "");
  const code = await runCli(argv, {
    stdout,
    stderr,
    stdin: stdin as InputStream,
    env: { SOLTASK_CONFIG: sandbox.configPath, ...options.env },
    cwd: options.cwd ?? sandbox.dir,
    platform: options.platform ?? process.platform,
    hostname: () => "testhost",
    nodeVersion: options.nodeVersion ?? process.versions.node,
    ...(options.clientOptions === undefined ? {} : { clientOptions: options.clientOptions }),
    ...(options.sleepFn === undefined ? {} : { sleepFn: options.sleepFn }),
    ...(options.selfUpdate === undefined ? {} : { selfUpdate: options.selfUpdate }),
    ...(options.skillSync === undefined ? {} : { skillSync: options.skillSync }),
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

/** Signs in via `--nsec-stdin` against the given fake server and asserts exit 0. */
export async function signIn(fake: FakeServer, sandbox: Sandbox, nsec: string = TEST_NSEC): Promise<void> {
  const result = await run(["login", "--server", fake.url, "--nsec-stdin"], sandbox, { stdin: `${nsec}\n` });
  if (result.code !== 0) {
    throw new Error(`signIn failed (exit ${result.code}): ${result.stderr}`);
  }
}
