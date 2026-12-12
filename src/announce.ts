/**
 * The one-line notices the plugin shows a session, and what it refuses to run.
 *
 * TokenEconomizer announces, once per session start, what the deny list newly left out and
 * what is still waiting for approval; the same two notices live here, phrased for opencode and
 * pointing at the commands that undo or approve them. Keeping the strings in one module makes
 * them testable and keeps the plugin's voice consistent.
 */

import type { Candidate } from "./evidence.ts";

/** The policy path shown in notices, relative to the project. */
const POLICY_PATH = ".opencode/toolprune.json";

/** The CLI invocation shown in notices. */
const CLI = "opencode-toolprune";

/** Notice: tools this project no longer offers, because they went unused. */
export function prunedNotice(tools: readonly string[]): string {
  const list = tools.join(", ");
  return (
    `opencode-toolprune: ${tools.length} tool${tools.length === 1 ? "" : "s"} not offered in ` +
    `this project (loaded-but-unused): ${list}. Policy: ${POLICY_PATH}. ` +
    `Undo with \`${CLI} restore\`.`
  );
}

/** Notice: tools waiting for a person's approval under `propose` mode. */
export function proposalNotice(candidates: readonly Candidate[]): string {
  const list = candidates.map((c) => c.tool).join(", ");
  return (
    `opencode-toolprune: ${candidates.length} tool${candidates.length === 1 ? "" : "s"} ` +
    `proposed for pruning (loaded-but-unused): ${list}. ` +
    `Approve with \`${CLI} apply\`, or ignore; mode is "propose".`
  );
}

/** The error a pruned tool's call is refused with, so the model can route around it. */
export function refusalMessage(tool: string): string {
  return (
    `Tool "${tool}" is pruned for this project: it has been loaded but unused across sessions, ` +
    `and its schema is no longer sent to the model. If this tool is genuinely needed, run ` +
    `"${CLI} restore" (undo all pruning) or remove it from "enforce" in ${POLICY_PATH}. ` +
    `Do not retry this tool.`
  );
}