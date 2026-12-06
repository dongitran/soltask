import type { CommandSpec } from "../context.js";
import { authCommands } from "./auth.js";

/** Every top-level command in the order help lists them. */
export function buildRegistry(): readonly CommandSpec[] {
  return [...authCommands];
}
