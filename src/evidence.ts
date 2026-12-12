/**
 * The evidence engine: which loaded tools have gone unused long enough to be proposed.
 *
 * The rules are TokenEconomizer's, translated from `tokeneconomizer/toolprune/stage.py` and
 * `plugin/README.md` to what an opencode plugin can observe directly:
 *
 *  - A tool's *catalog* membership is what it was offered in at least one request of this
 *    project. opencode tells the plugin exactly that on every `session.hook("context")` call,
 *    so unlike the transcript-parsing folds on other hosts, the catalog here is observed, not
 *    reconstructed.
 *  - A tool seen in use is used, forever. Usage resets its streaks and protects it from every
 *    later proposal (`used` in the store).
 *  - While a tool stays loaded-but-unused, `unusedPrompts` grows by the session's prompt count
 *    and `unusedSessions` by one, per completed session (TE: streaks accrue per session/task,
 *    reset on use).
 *  - A tool is *proposed* when it is not protected, never used, and either
 *      (a) unused over `thresholds.evidence` prompts across at least `thresholds.minSessions`
 *          sessions -- TE's `toolprune_evidence` / `toolprune_min_sessions`, or
      (b) unused over `thresholds.sessions` sessions, however short -- TE's `toolprune_sessions`.
 *
 * The engine is pure: {@link accrueSession} takes a store and one session's observations and
 * returns a new store; {@link candidates} reads a store and a policy and returns the proposals.
 * Nothing here touches the filesystem or opencode, which is what makes the guardrails
 * testable.
 */

import { matchesAny } from "./match.ts";
import type { Policy, Thresholds } from "./policy.ts";
import { DEFAULT_THRESHOLDS } from "./policy.ts";
import type { ProjectState } from "./state.ts";
import { freshState } from "./state.ts";

/**
 * The built-in protected set: opencode's work surface plus the tools a person drives.
 *
 * Mirrors the two protect classes of TokenEconomizer's `toolprune/tools.py` -- the work surface
 * (`shell`, `apply_patch`, `Bash`, `Read`, ...) and "a person's tools" (AskUserQuestion, plan
 * mode, sub-agents, the web) -- mapped onto opencode 2.x's built-in tool ids:
 *
 *  - work surface: `bash`/`shell` (the same tool under its alias), `read`, `write`, `edit`,
 *    `glob`, `grep`;
 *  - a person's tools: `question` (asks the user), `skill` (loads the user's skills),
 *    `subagent`/`task` (delegation a person configures), `webfetch`/`websearch` (the web).
 *
 * `execute` is protected too: under Code Mode it is the single entry point every MCP tool is
 * reached through, so pruning it would take down tools that were never proposed.
 *
 * Everything else -- optional generators, todo helpers, MCP servers' tools -- is fair game,
 * which is where the token mass actually is.
 */
export const BUILTIN_PROTECTED: readonly string[] = Object.freeze([
  "bash",
  "shell",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "question",
  "skill",
  "subagent",
  "task",
  "webfetch",
  "websearch",
  "execute",
]);

/** True when `name` may never be proposed, by any rule in this package. */
export function isProtected(name: string, policy: Pick<Policy, "protected">): boolean {
  if (BUILTIN_PROTECTED.includes(name)) return true;
  return matchesAny(name, policy.protected);
}

/** One session's observations, as the plugin collects them while the session runs. */
export interface SessionObservation {
  /** Prompts in the session (a session with none is not accrued). */
  prompts: number;
  /** Tool ids offered in at least one request of the session. */
  offered: ReadonlySet<string>;
  /** Tool ids seen in use (attempted or completed) in the session. */
  used: ReadonlySet<string>;
  /** When the session ended (ISO-8601); becomes the store's `lastActivity`. */
  endedAt: string;
}

/**
 * Accrue one completed session into a copy of `state`. Pure: the input store is not mutated.
 *
 * Per TE's `ToolingStage.after_task`: for every catalogued tool, use resets its streaks, and
 * non-use grows them -- `unusedPrompts` by the session's prompt count, `unusedSessions` by one.
 * The catalog itself only ever grows (a tool offered once stays in the catalog, exactly as
 * TE's fold only ever adds to `catalog_tools`).
 */
export function accrueSession(state: ProjectState, observation: SessionObservation): ProjectState {
  if (observation.prompts <= 0) return state;

  const next: ProjectState = {
    ...state,
    sessions: state.sessions + 1,
    prompts: state.prompts + observation.prompts,
    lastActivity: observation.endedAt,
    catalog: [...new Set([...state.catalog, ...observation.offered])].sort(),
    used: [...new Set([...state.used, ...observation.used])].sort(),
    unusedPrompts: { ...state.unusedPrompts },
    unusedSessions: { ...state.unusedSessions },
  };

  for (const tool of next.catalog) {
    if (observation.used.has(tool)) {
      next.unusedPrompts[tool] = 0;
      next.unusedSessions[tool] = 0;
    } else if (observation.offered.has(tool)) {
      next.unusedPrompts[tool] = (next.unusedPrompts[tool] ?? 0) + observation.prompts;
      next.unusedSessions[tool] = (next.unusedSessions[tool] ?? 0) + 1;
    }
  }
  return next;
}

/** A tool proposed for pruning, with the evidence behind it. */
export interface Candidate {
  tool: string;
  /** Consecutive unused prompts since last use (or forever, if never used). */
  unusedPrompts: number;
  /** Consecutive loaded-but-unused sessions since last use. */
  unusedSessions: number;
  /** Which threshold path qualified it. */
  reason: "evidence" | "sessions";
}

/**
 * The tools a store's evidence proposes, sorted by tool id.
 *
 * A tool is proposed only when it is catalogued, never used, not protected, and meets one of
 * the two TE threshold paths ({@link SessionObservation} above). `thresholds` may be partial;
 * missing keys fall back to the TokenEconomizer defaults.
 */
export function candidates(
  state: ProjectState,
  policy: Pick<Policy, "protected"> & { thresholds?: Partial<Thresholds> },
): Candidate[] {
  const thresholds: Thresholds = { ...DEFAULT_THRESHOLDS, ...policy.thresholds };
  const used = new Set(state.used);
  const out: Candidate[] = [];
  for (const tool of state.catalog) {
    if (used.has(tool)) continue;
    if (isProtected(tool, policy)) continue;
    const unusedPrompts = state.unusedPrompts[tool] ?? 0;
    const unusedSessions = state.unusedSessions[tool] ?? 0;
    if (
      unusedPrompts >= thresholds.evidence &&
      unusedSessions >= thresholds.minSessions
    ) {
      out.push({ tool, unusedPrompts, unusedSessions, reason: "evidence" });
    } else if (unusedSessions >= thresholds.sessions) {
      out.push({ tool, unusedPrompts, unusedSessions, reason: "sessions" });
    }
  }
  return out.sort((a, b) => a.tool.localeCompare(b.tool));
}

/** The key of a candidate list, for announcement change detection. */
export function candidatesKey(list: readonly Candidate[]): string {
  return list.map((c) => c.tool).join(",");
}

/**
 * Merge a freshly loaded store over an empty one, keeping the project identity of the caller.
 * Exported for the plugin's lazy-init path; trivial enough to test directly.
 */
export function emptyStateFor(project: string): ProjectState {
  return freshState(project);
}