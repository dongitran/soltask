import type { CommandSpec } from "../context.js";
import { actionCommands } from "./actions.js";
import { authCommands } from "./auth.js";
import { draftCommands } from "./drafts.js";
import { metaCommands } from "./meta.js";
import { readCommands } from "./read.js";
import { watchCommands } from "./watch.js";

/** Every top-level command in the order help lists them. */
export function buildRegistry(): readonly CommandSpec[] {
  return [...authCommands, ...readCommands, ...watchCommands, ...draftCommands, ...metaCommands, ...actionCommands];
}
