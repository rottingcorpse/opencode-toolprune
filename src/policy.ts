/**
 * The per-project policy file: `.opencode/toolprune.json`.
 *
 * One file per repository, in the directory opencode already reads project configuration from.
 * It holds three things, in the order of trust:
 *
 *   - `mode`       when the plugin may act on its own evidence (`auto`), only when a person
 *                  approves (`propose`), or not at all (`off`, evidence still accrues);
 *   - `enforce`    the tools pruned from every outgoing model call -- written by the plugin's
 *                  auto-apply or by `opencode-toolprune apply`, and enforced whoever wrote it
 *                  (that is the contract TokenEconomizer drives against, see
 *                  docs/TOKENECONOMIZER.md);
 *   - `protected`  names or `*` globs that are never pruned, on top of the built-in work-surface
 *                  set in evidence.ts.
 *
 * Writes are atomic (temporary file + rename) and validation is strict: an unrecognised key is
 * an error, not a silent default, because a misspelled `enforce` that silently does nothing is
 * exactly the failure a guardrail exists for.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { matchesAny } from "./match.ts";

/** The policy file's location inside a project. */
export const POLICY_REL = join(".opencode", "toolprune.json");

/** When the plugin acts on its own evidence: `auto`; only on a person's `apply`: `propose`; never: `off`. */
export type PolicyMode = "auto" | "propose" | "off";

/** Pruning thresholds, mirroring TokenEconomizer's `toolprune_*` settings. */
export interface Thresholds {
  /** Unused prompts a tool must stay unused through (TE `toolprune_evidence`, default 10). */
  evidence: number;
  /** ...across at least this many sessions (TE `toolprune_min_sessions`, default 2). */
  minSessions: number;
  /** ...or, however short, through this many sessions (TE `toolprune_sessions`, default 5). */
  sessions: number;
  /** How long a project must be idle before auto-apply writes (TE `toolprune_quiet_minutes`, default 60). */
  quietMinutes: number;
}

/** A validated policy. */
export interface Policy {
  mode: PolicyMode;
  /** Tools pruned from outgoing requests, deduplicated and sorted. */
  enforce: string[];
  /** Names or `*` globs that are never pruned, on top of the built-in protected set. */
  protected: string[];
  thresholds: Thresholds;
}

/** The TokenEconomizer-compatible defaults, verbatim from its `plugin/config.py`. */
export const DEFAULT_THRESHOLDS: Thresholds = Object.freeze({
  evidence: 10,
  minSessions: 2,
  sessions: 5,
  quietMinutes: 60,
});

/** The policy as it is when no file exists: pruning on, nothing pruned, nothing extra protected. */
export function defaultPolicy(): Policy {
  return {
    mode: "auto",
    enforce: [],
    protected: [],
    thresholds: { ...DEFAULT_THRESHOLDS },
  };
}

/** A policy field that failed validation. */
export class PolicyError extends Error {
  /** Dotted path to the offending field, e.g. `thresholds.evidance`. */
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${message} (at ${path})`);
    this.name = "PolicyError";
    this.path = path;
  }
}

const MODES: readonly string[] = ["auto", "propose", "off"];
const TOP_KEYS = ["$schema", "mode", "enforce", "protected", "thresholds"] as const;
const THRESHOLD_KEYS = ["evidence", "minSessions", "sessions", "quietMinutes"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) {
      throw new PolicyError(`unrecognised key "${key}"`, path);
    }
  }
}

function stringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new PolicyError("expected an array of strings", path);
  const out: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new PolicyError(`entry ${index} is not a non-empty string`, `${path}[${index}]`);
    }
    out.push(entry.trim());
  });
  return [...new Set(out)].sort();
}

function positiveInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new PolicyError("expected a positive integer", path);
  }
  return value;
}

/** Validate an untrusted parsed-JSON object into a {@link Policy}. Strict about everything. */
export function validatePolicy(raw: unknown): Policy {
  if (!isPlainObject(raw)) throw new PolicyError("the policy file must contain a JSON object", "$");
  requireKeys(raw, TOP_KEYS, "$");

  const policy = defaultPolicy();

  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !MODES.includes(raw.mode)) {
      throw new PolicyError(`mode must be one of ${MODES.join(", ")}`, "$.mode");
    }
    policy.mode = raw.mode as PolicyMode;
  }
  if (raw.enforce !== undefined) policy.enforce = stringList(raw.enforce, "$.enforce");
  if (raw.protected !== undefined) policy.protected = stringList(raw.protected, "$.protected");
  if (raw.thresholds !== undefined) {
    if (!isPlainObject(raw.thresholds)) {
      throw new PolicyError("thresholds must be an object", "$.thresholds");
    }
    requireKeys(raw.thresholds, THRESHOLD_KEYS, "$.thresholds");
    for (const key of THRESHOLD_KEYS) {
      const value = raw.thresholds[key];
      if (value !== undefined) {
        policy.thresholds[key] = positiveInt(value, `$.thresholds.${key}`);
      }
    }
  }
  return policy;
}

/** Read and validate the project's policy file. A missing file is the default policy, not an error. */
export function loadPolicy(projectDir: string): Policy {
  const file = join(projectDir, POLICY_REL);
  if (!existsSync(file)) return defaultPolicy();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    throw new PolicyError(`unreadable policy file: ${String(cause)}`, file);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new PolicyError(`invalid JSON: ${String(cause)}`, file);
  }
  try {
    return validatePolicy(raw);
  } catch (cause) {
    if (cause instanceof PolicyError) throw new PolicyError(cause.message, file);
    throw cause;
  }
}

/** Serialise a policy deterministically (key order and trailing newline fixed). */
export function serializePolicy(policy: Policy): string {
  const doc: Record<string, unknown> = {
    $schema: "./toolprune.schema.json",
    mode: policy.mode,
    // Sorted on write: the file is a committed decision artifact, deterministic bytes make its
    // diffs reviewable and its re-saves idempotent.
    enforce: [...policy.enforce].sort(),
    protected: [...policy.protected].sort(),
    thresholds: policy.thresholds,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Write the policy atomically: a sibling temporary file, fsynced by rename's ordering, into
 * place. Never leaves a half-written policy behind, even on a crash mid-write.
 */
export function savePolicy(projectDir: string, policy: Policy): string {
  const file = join(projectDir, POLICY_REL);
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, serializePolicy(policy), { mode: 0o644 });
  renameSync(tmp, file);
  return file;
}

/** True when `name` is protected by the policy's own `protected` list. */
export function isPolicyProtected(name: string, policy: Policy): boolean {
  return matchesAny(name, policy.protected);
}

/** The policy file's mtime in milliseconds, or 0 when absent -- used to cache loads cheaply. */
export function policyMtime(projectDir: string): number {
  try {
    return statSync(join(projectDir, POLICY_REL)).mtimeMs;
  } catch {
    return 0;
  }
}