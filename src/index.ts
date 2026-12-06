#!/usr/bin/env node
import { runCli } from "./cli.js";
import { EXIT_RUNTIME } from "./errors.js";
import { stripControls } from "./util.js";

function fail(reason: unknown): never {
  const message = reason instanceof Error ? reason.message : String(reason);
  process.stderr.write(`soltask: unexpected error: ${stripControls(message)}\n`);
  process.exit(EXIT_RUNTIME);
}

// A closed pipe (`soltask whoami | head`) is the reader's choice, not a failure.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") {
    process.exit(0);
  }
  fail(err);
});
process.on("unhandledRejection", fail);
process.on("uncaughtException", fail);

process.exitCode = await runCli(process.argv.slice(2));
