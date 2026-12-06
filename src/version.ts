import { readFileSync } from "node:fs";

// package.json ships in the tarball next to dist/, so one file stays the single source of the version.
function readVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string") {
    return parsed.version;
  }
  throw new Error("package.json has no version");
}

export const VERSION: string = readVersion();
export const PROGRAM = "soltask";
export const PROTOCOL_VERSION = 1;
