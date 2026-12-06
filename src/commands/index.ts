import type { CommandSpec } from "../context.js";
import { actionCommands } from "./actions.js";
import { authCommands } from "./auth.js";
import { draftCommands } from "./drafts.js";
import { metaCommands } from "./meta.js";

/** Every top-level command in the order help lists them. */
export function buildRegistry(): readonly CommandSpec[] {
  return [...authCommands, ...draftCommands, ...metaCommands, ...actionCommands];
}
