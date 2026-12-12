/**
 * The per-project evidence store: what has been loaded, what has been used, and for how long
 * each tool has stayed loaded-but-unused.
 *
 * Location follows TokenEconomizer's split: the *policy* lives in the repository (it is a
 * decision about the project), the *evidence* lives in the user's state directory (it is a
 * fact about how the project has been used, and must never be committed). The state directory
 * honours `XDG_STATE_HOME`, falling back to `~/.local/state`, and each project gets one file
 * named after a hash of its canonical directory -- two checkouts of one repository keep their
 * evidence apart, which is the honest reading: a checkout's tool usage says nothing about
 * another's.
 *
 * Writes are atomic (temporary file + rename) and the store fails safe: an unreadable or
 * corrupt file starts a fresh store rather than crashing the session, because pruning evidence
 * is an optimisation and must never be a availability risk.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** On-disk schema version. Bumping it invalidates older stores (evidence is re-learned). */
export const STATE_VERSION = 1;

/** Measured savings: what pruning kept out of the requests, as observed by the plugin. */
export interface Savings {
  /** Model requests whose tool map the plugin saw. */
  requests: number;
  /** Requests something was removed from. */
  prunedRequests: number;
  /** Total tool removals across those requests. */
  toolsRemoved: number;
  /** Serialized bytes of tool schemas the requests carried (what they would cost unpruned). */
  schemaBytesTotal: number;
  /** Serialized bytes of the pruned schemas -- the saving. */
  schemaBytesSaved: number;
}

/** The evidence a project has accumulated. */
export interface ProjectState {
  version: number;
  /** The canonical project directory this state belongs to (informational). */
  project: string;
  /** Sessions seen to completion (a session with at least one prompt). */
  sessions: number;
  /** Prompts seen across those sessions. */
  prompts: number;
  /** Last activity timestamp (ISO-8601), for the quiet gate. */
  lastActivity: string | null;
  /** Every tool ever offered in a request of this project. */
  catalog: string[];
  /** Every tool ever seen in use. A tool here is never proposed again, ever. */
  used: string[];
  /** tool -> consecutive unused prompts since it was last used (or forever, if never). */
  unusedPrompts: Record<string, number>;
  /** tool -> consecutive loaded-but-unused sessions since it was last used (or forever). */
  unusedSessions: Record<string, number>;
  /** tool -> ISO timestamp when the plugin wrote that tool into the policy's `enforce`. */
  appliedBy: Record<string, string>;
  /** The `enforce` list last announced to a session, for change detection. */
  announced: string[];
  /** Key of the pending proposal last announced in `propose` mode, for change detection. */
  announcedProposal: string | null;
  /** Measured savings, as observed by the plugin's request hooks. */
  savings: Savings;
}

/** An empty savings record. */
export function freshSavings(): Savings {
  return {
    requests: 0,
    prunedRequests: 0,
    toolsRemoved: 0,
    schemaBytesTotal: 0,
    schemaBytesSaved: 0,
  };
}

/** A fresh store for a project. */
export function freshState(project: string): ProjectState {
  return {
    version: STATE_VERSION,
    project,
    sessions: 0,
    prompts: 0,
    lastActivity: null,
    catalog: [],
    used: [],
    unusedPrompts: {},
    unusedSessions: {},
    appliedBy: {},
    announced: [],
    announcedProposal: null,
    savings: freshSavings(),
  };
}

/** The state directory root: `$XDG_STATE_HOME/opencode-toolprune`, else `~/.local/state/...`. */
export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && xdg.trim() !== "" ? xdg : join(homedir(), ".local", "state");
  return join(base, "opencode-toolprune");
}

/** A stable, filesystem-safe file name for a project directory. */
export function stateFile(projectDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const hash = createHash("sha256").update(projectDir).digest("hex").slice(0, 16);
  return join(stateRoot(env), "projects", `${hash}.json`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function numberMap(value: unknown): Record<string, number> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
  }
  return out;
}

function stringMap(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

/**
 * Rebuild a store from untrusted JSON. Anything missing or malformed falls back to its empty
 * value; a store from another schema version is discarded whole (evidence is cheap to re-learn,
 * a wrong merge is not).
 */
export function coerceState(raw: unknown, project: string): ProjectState {
  const fresh = freshState(project);
  if (!isPlainObject(raw)) return fresh;
  if (raw.version !== STATE_VERSION) return fresh;
  return {
    version: STATE_VERSION,
    project: typeof raw.project === "string" ? raw.project : project,
    sessions: typeof raw.sessions === "number" && raw.sessions >= 0 ? raw.sessions : 0,
    prompts: typeof raw.prompts === "number" && raw.prompts >= 0 ? raw.prompts : 0,
    lastActivity: typeof raw.lastActivity === "string" ? raw.lastActivity : null,
    catalog: stringArray(raw.catalog),
    used: stringArray(raw.used),
    unusedPrompts: numberMap(raw.unusedPrompts),
    unusedSessions: numberMap(raw.unusedSessions),
    appliedBy: stringMap(raw.appliedBy),
    announced: stringArray(raw.announced),
    announcedProposal:
      typeof raw.announcedProposal === "string" ? raw.announcedProposal : null,
    savings: coerceSavings(raw.savings),
  };
}

/** Repair an untrusted savings record field by field; anything malformed is zero. */
function coerceSavings(value: unknown): Savings {
  const fresh = freshSavings();
  if (!isPlainObject(value)) return fresh;
  for (const key of Object.keys(fresh) as Array<keyof Savings>) {
    const entry = value[key];
    if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
      fresh[key] = entry;
    }
  }
  return fresh;
}

/** Read a project's store. Missing, unreadable or corrupt files yield a fresh store. */
export function loadState(projectDir: string, env: NodeJS.ProcessEnv = process.env): ProjectState {
  const file = stateFile(projectDir, env);
  if (!existsSync(file)) return freshState(projectDir);
  try {
    return coerceState(JSON.parse(readFileSync(file, "utf8")), projectDir);
  } catch {
    return freshState(projectDir);
  }
}

/** Write a project's store atomically, with private permissions. Returns the file path. */
export function saveState(
  state: ProjectState,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = stateFile(state.project, env);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}