/**
 * Enforcement: turning a policy's `enforce` list into pruned model requests.
 *
 * The pure heart of the plugin is {@link prunedFrom}: given the tool map of one outgoing
 * request and the set of tools to drop, it returns the names actually removed. It is total,
 * side-effect free, and refuses to remove anything protected -- the last line of defence sits
 * here rather than in the callers, so no future caller can bypass the guardrail by forgetting
 * to check.
 *
 * {@link applyToContext} is the one place the hook event is mutated, and it fails open: a
 * malformed event, a missing `tools` map, or anything throwing leaves the request untouched.
 * Pruning is an optimisation; a broken pruner must never break a session.
 */

import { isProtected } from "./evidence.ts";
import type { Policy } from "./policy.ts";
import type { SessionContextEvent } from "./api.ts";

/** The outcome of one pruning pass over a request's tool map. */
export interface PruneResult {
  /** Names removed from the request (protected names are never among them). */
  removed: string[];
  /** Names in `enforce` that were not in the request (nothing to remove). */
  absent: string[];
  /** Enforce names the guardrail refused because they are protected. */
  refused: string[];
  /** Serialized size in bytes of the removed tool entries (the saving). */
  removedBytes: number;
  /** Serialized size in bytes of the whole tool map before pruning. */
  totalBytes: number;
}

/** Serialized size of one tool entry, as the wire would carry it. */
function entryBytes(entry: unknown): number {
  try {
    return JSON.stringify(entry).length;
  } catch {
    return 0;
  }
}

/**
 * Remove every enforceable, unprotected tool from `tools`, in place, and report what happened.
 *
 * Guardrails, in order:
 *  1. A protected name (built-in work surface, person's tools, or a policy `protected`
 *     pattern) is never removed -- it is reported in `refused` instead.
 *  2. A name absent from the request is reported in `absent`; absence is never an error.
 *  3. Only exact keys are removed. There is no wildcard expansion here: a `*` in `enforce`
 *     would have to be a literal tool id to match anything, and globs belong to `protected`,
 *     where over-matching can only mean *more* safety.
 *
 * Byte counts are measured before any deletion, so `removedBytes` is the true size of what the
 * request would have carried otherwise -- the number the `stats` command reports.
 */
export function prunedFrom(
  tools: Record<string, unknown>,
  enforce: readonly string[],
  policy: Pick<Policy, "protected">,
): PruneResult {
  const removed: string[] = [];
  const absent: string[] = [];
  const refused: string[] = [];
  let totalBytes = 0;
  let removedBytes = 0;
  for (const [name, entry] of Object.entries(tools)) {
    const bytes = entryBytes(entry);
    totalBytes += bytes;
    if (enforce.includes(name) && !isProtected(name, policy)) removedBytes += bytes;
  }
  for (const name of enforce) {
    if (isProtected(name, policy)) {
      refused.push(name);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(tools, name)) {
      delete tools[name];
      removed.push(name);
    } else {
      absent.push(name);
    }
  }
  return { removed, absent, refused, removedBytes, totalBytes };
}

/**
 * Apply the policy's enforce list to one outgoing model call, in place.
 *
 * Fails open: a malformed event, a missing `tools` map, or anything throwing leaves the
 * request untouched and reports nothing removed. Pruning is an optimisation; a broken pruner
 * must never break a session.
 */
export function applyToContext(
  event: SessionContextEvent,
  policy: Pick<Policy, "protected">,
  enforce: readonly string[],
): PruneResult {
  const empty: PruneResult = {
    removed: [],
    absent: [],
    refused: [],
    removedBytes: 0,
    totalBytes: 0,
  };
  try {
    if (!event || typeof event !== "object") return empty;
    const tools = (event as { tools?: unknown }).tools;
    if (!tools || typeof tools !== "object" || Array.isArray(tools)) return empty;
    return prunedFrom(tools as Record<string, unknown>, enforce, policy);
  } catch {
    return empty;
  }
}