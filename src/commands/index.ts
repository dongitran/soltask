import type { CommandSpec } from "../context.js";
import { actionCommands } from "./actions.js";
import { authCommands } from "./auth.js";
import { configCommands } from "./config.js";
import { draftCommands } from "./drafts.js";
import { metaCommands } from "./meta.js";
import { readCommands } from "./read.js";
import { selfUpdateCommands } from "./self-update.js";
import { skillCommands } from "./skill.js";
import { watchCommands } from "./watch.js";

/** Every top-level command in the order help lists them. */
export function buildRegistry(): readonly CommandSpec[] {
  return [
    ...authCommands,
    ...configCommands,
    ...readCommands,
    ...watchCommands,
    ...draftCommands,
    ...metaCommands,
    ...actionCommands,
    ...selfUpdateCommands,
    ...skillCommands,
  ];
}
