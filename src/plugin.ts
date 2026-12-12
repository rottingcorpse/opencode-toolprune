/**
 * The opencode 2.x plugin: `setup(ctx)`.
 *
 * Wiring, and why each piece is where it is:
 *
 *  - `session.hook("context" | "compaction" | "generate")` -- ONE pruning callback registered
 *    for all three kinds, the way opencode's own internal plugins do it. Each outgoing model
 *    call carries the tool map it will bill for; deleting an `enforce` name from it removes the
 *    schema from the call. The same callback records the offered catalog (the plugin sees
 *    exactly what the model was offered -- no transcript parsing, no catalog refresh command)
 *    and, on a session's first request, announces what changed.
 *  - `session.hook("prompt")` -- counts prompts per session; the prompt count is what grows
 *    the unused streaks (TE's `toolprune_evidence` is counted in prompts).
 *  - `tool.hook("execute.before")` -- records usage, and refuses a call to an enforced tool
 *    with an explanatory error (defence in depth: a hallucinated call, or a resumed session
 *    whose history still names the tool, must not execute a pruned tool).
 *  - `tool.hook("execute.after")` -- records usage for calls the before-hook never saw.
 *  - `event.subscribe` -- session lifecycle: `session.created` marks sub-agent sessions (their
 *    evidence would skew the project's), and turn-end events feed the quiet timer.
 *  - A per-session quiet timer (TE's `fold.STALE_S` rule: a session quiet this long is over,
 *    however it was started) closes the session: its observations accrue into the evidence
 *    store, and the auto-apply gate is checked.
 *
 * Everything fails open: a hook that throws logs and changes nothing. Pruning is an
 * optimisation and must never take a session down with it.
 */

import { applyToContext } from "./enforce.ts";
import type { PruneResult } from "./enforce.ts";
import { candidates, candidatesKey, accrueSession, isProtected } from "./evidence.ts";
import { prunedNotice, proposalNotice, refusalMessage } from "./announce.ts";
import { loadPolicy, policyMtime, savePolicy, DEFAULT_THRESHOLDS } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { loadState, saveState } from "./state.ts";
import type { ProjectState } from "./state.ts";
import type { PluginContext, StreamEvent } from "./api.ts";

/** How long a session must be quiet before it is closed and its evidence accrued. */
const DEFAULT_QUIET_MS = 600_000;
const MIN_QUIET_MS = 10_000;

function quietMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.OPENCODE_TOOLPRUNE_QUIET_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(raw, MIN_QUIET_MS) : DEFAULT_QUIET_MS;
}

/** What the plugin has seen of one session while it runs. */
interface SessionTrace {
  prompts: number;
  offered: Set<string>;
  used: Set<string>;
  quiet: ReturnType<typeof setTimeout> | undefined;
}

const log = (...args: unknown[]) => console.error("[opencode-toolprune]", ...args);

export async function setupToolprune(ctx: PluginContext): Promise<() => void> {
  const directory = ctx.location?.project?.canonical ?? ctx.location?.directory ?? process.cwd();
  const quiet = quietMs(process.env);

  // -- cached policy, re-read when the file changes (the CLI writes it from outside) --------
  let policyCache: { mtime: number; policy: Policy } | null = null;
  const currentPolicy = (): Policy => {
    const mtime = policyMtime(directory);
    if (policyCache && policyCache.mtime === mtime) return policyCache.policy;
    try {
      const policy = loadPolicy(directory);
      policyCache = { mtime, policy };
      return policy;
    } catch (cause) {
      // A broken policy must not take the session down, and must not be silently overwritten
      // (the person's `protected` list may be in the unreadable bytes). Fail open: keep the
      // last good policy if there is one, else enforce nothing and auto-apply nothing.
      log("policy unreadable, failing open:", String(cause));
      if (policyCache) return policyCache.policy;
      const inert: Policy = { mode: "off", enforce: [], protected: [], thresholds: { ...DEFAULT_THRESHOLDS } };
      policyCache = { mtime, policy: inert };
      return inert;
    }
  };

  // -- cached evidence store ------------------------------------------------------------------
  let state: ProjectState = loadState(directory);
  const persist = () => {
    try {
      saveState(state);
    } catch (cause) {
      log("could not persist evidence store:", String(cause));
    }
  };

  // -- measured savings ------------------------------------------------------------------------
  // Accumulated in memory per request (writing the store on every model call would be far too
  // much I/O) and flushed at most every SAVINGS_FLUSH_MS, and always at session close and exit.
  const SAVINGS_FLUSH_MS = 5_000;
  let savingsDirty = false;
  let savingsFlush: ReturnType<typeof setTimeout> | undefined;
  const recordSavings = (result: PruneResult): void => {
    state = {
      ...state,
      savings: {
        requests: state.savings.requests + 1,
        prunedRequests: state.savings.prunedRequests + (result.removed.length > 0 ? 1 : 0),
        toolsRemoved: state.savings.toolsRemoved + result.removed.length,
        schemaBytesTotal: state.savings.schemaBytesTotal + result.totalBytes,
        schemaBytesSaved: state.savings.schemaBytesSaved + result.removedBytes,
      },
    };
    savingsDirty = true;
    if (savingsFlush) return;
    savingsFlush = setTimeout(() => {
      savingsFlush = undefined;
      if (!savingsDirty) return;
      savingsDirty = false;
      persist();
    }, SAVINGS_FLUSH_MS);
    (savingsFlush as unknown as { unref?: () => void }).unref?.();
  };
  /** Stop the flush timer; the caller persists whatever it still needs. */
  const stopSavingsTimer = (): void => {
    if (savingsFlush) clearTimeout(savingsFlush);
    savingsFlush = undefined;
    savingsDirty = false;
  };

  // -- per-session tracking ------------------------------------------------------------------
  const traces = new Map<string, SessionTrace>();
  const subSessions = new Set<string>();
  const announcedSessions = new Set<string>();

  const trace = (id: string): SessionTrace => {
    let entry = traces.get(id);
    if (!entry) {
      entry = { prompts: 0, offered: new Set(), used: new Set(), quiet: undefined };
      traces.set(id, entry);
    }
    return entry;
  };

  const settleQuiet = (id: string) => {
    const entry = traces.get(id);
    if (entry?.quiet) clearTimeout(entry.quiet);
  };

  const bumpQuiet = (id: string) => {
    const entry = trace(id);
    settleQuiet(id);
    const timer = setTimeout(() => {
      traces.delete(id);
      closeSession(id);
    }, quiet);
    (timer as unknown as { unref?: () => void }).unref?.();
    entry.quiet = timer;
  };

  /** Write the auto-apply, if the gate passes. Returns the tools newly enforced. */
  const maybeAutoApply = (previousLastActivity: string | null, now: Date): string[] => {
    const policy = currentPolicy();
    if (policy.mode !== "auto") return [];
    const pending = candidates(state, policy);
    if (pending.length === 0) return [];
    if (!previousLastActivity) return [];
    const idleMs = now.getTime() - Date.parse(previousLastActivity);
    if (!Number.isFinite(idleMs) || idleMs < policy.thresholds.quietMinutes * 60_000) return [];

    const additions = pending.map((c) => c.tool).filter((tool) => !policy.enforce.includes(tool));
    if (additions.length === 0) return [];
    // Guardrail, again at the write site: a protected tool is never written to `enforce`.
    const writable = additions.filter((tool) => !isProtected(tool, policy));
    if (writable.length !== additions.length) {
      log("refusing to enforce protected tools:", additions.filter((t) => !writable.includes(t)).join(", "));
    }
    if (writable.length === 0) return [];

    const next: Policy = {
      ...policy,
      enforce: [...new Set([...policy.enforce, ...writable])].sort(),
    };
    try {
      savePolicy(directory, next);
    } catch (cause) {
      log("could not write policy:", String(cause));
      return [];
    }
    const at = now.toISOString();
    state = {
      ...state,
      appliedBy: { ...state.appliedBy, ...Object.fromEntries(writable.map((t) => [t, at])) },
    };
    persist();
    policyCache = { mtime: policyMtime(directory), policy: next };
    return writable;
  };

  /** Accrue one closed session's observations and check the auto-apply gate. */
  const closeSession = (id: string) => {
    if (subSessions.has(id)) {
      traces.delete(id);
      return;
    }
    const entry = traces.get(id);
    if (!entry || entry.prompts <= 0) {
      traces.delete(id);
      return;
    }
    const previousLastActivity = state.lastActivity;
    const now = new Date();
    state = accrueSession(state, {
      prompts: entry.prompts,
      offered: entry.offered,
      used: entry.used,
      endedAt: now.toISOString(),
    });
    traces.delete(id);
    stopSavingsTimer();
    persist();
    const applied = maybeAutoApply(previousLastActivity, now);
    if (applied.length > 0) log("auto-applied pruning:", applied.join(", "));
  };

  // -- hooks ---------------------------------------------------------------------------------
  const registrations: Array<{ dispose(): void | Promise<void> }> = [];

  const onContext = (event: Parameters<typeof applyToContext>[0]) => {
    try {
      const id = event.sessionID;
      if (!id) return;
      const policy = currentPolicy();
      const entry = trace(id);
      for (const name of Object.keys(event.tools ?? {})) entry.offered.add(name);
      bumpQuiet(id);

      if (!announcedSessions.has(id)) {
        announcedSessions.add(id);
        // A new session: the auto-apply gate from a previous idle window may now pass, and
        // whatever is enforced must be announced before the first request goes out.
        maybeAutoApply(state.lastActivity, new Date());
        const fresh = currentPolicy();
        const newly = fresh.enforce.filter((t) => !state.announced.includes(t));
        if (newly.length > 0) {
          event.system.push({ type: "text", text: prunedNotice(newly) });
          state = { ...state, announced: [...fresh.enforce] };
          persist();
        }
        if (fresh.mode === "propose") {
          const pending = candidates(state, fresh);
          const key = candidatesKey(pending);
          if (pending.length > 0 && key !== state.announcedProposal) {
            event.system.push({ type: "text", text: proposalNotice(pending) });
            state = { ...state, announcedProposal: key };
            persist();
          }
        }
      }

      const result = applyToContext(event, policy, policy.enforce);
      recordSavings(result);
      if (result.removed.length > 0) {
        const pct = result.totalBytes > 0
          ? Math.round((result.removedBytes / result.totalBytes) * 100)
          : 0;
        log(
          `request ${id}: pruned ${result.removed.length} tool(s) ` +
            `(${result.removed.join(", ")}), saved ~${result.removedBytes} schema bytes (${pct}% of the request's tool schemas)`,
        );
      }
    } catch (cause) {
      log("context hook failed open:", String(cause));
    }
  };

  try {
    registrations.push(await ctx.session.hook("context", onContext));
  } catch { /* release without the context hook: pruning degrades to refusal-only */ }
  try {
    registrations.push(await ctx.session.hook("compaction", onContext));
  } catch { /* as above */ }
  try {
    registrations.push(await ctx.session.hook("generate", onContext));
  } catch { /* as above */ }

  try {
    registrations.push(
      await ctx.session.hook("prompt", (event) => {
        try {
          const id = event.sessionID;
          if (!id || subSessions.has(id)) return;
          trace(id).prompts += 1;
          bumpQuiet(id);
        } catch (cause) {
          log("prompt hook failed open:", String(cause));
        }
      }),
    );
  } catch { /* release without the prompt hook */ }

  try {
    registrations.push(
      await ctx.tool.hook("execute.before", (event) => {
        try {
          const id = event.sessionID;
          if (id) {
            trace(id).used.add(event.tool);
            bumpQuiet(id);
          }
          const policy = currentPolicy();
          if (policy.enforce.includes(event.tool) && !isProtected(event.tool, policy)) {
            throw new Error(refusalMessage(event.tool));
          }
        } catch (cause) {
          if (cause instanceof Error && cause.message.startsWith("Tool \"")) throw cause;
          log("execute.before hook failed open:", String(cause));
        }
      }),
    );
  } catch { /* release without tool hooks */ }

  try {
    registrations.push(
      await ctx.tool.hook("execute.after", (event) => {
        try {
          const id = event.sessionID;
          if (id && !subSessions.has(id)) {
            trace(id).used.add(event.tool);
            bumpQuiet(id);
          }
        } catch (cause) {
          log("execute.after hook failed open:", String(cause));
        }
      }),
    );
  } catch { /* as above */ }

  // -- session lifecycle events --------------------------------------------------------------
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({ signal: controller.signal }) as AsyncIterable<StreamEvent>) {
        const type = ev?.type ?? "";
        const props = (ev?.properties ?? {}) as Record<string, unknown>;
        const id = typeof props.sessionID === "string" ? props.sessionID : undefined;
        if (type === "session.created" && id) {
          const info = props.info as { parentID?: string } | undefined;
          if (info?.parentID) subSessions.add(id);
        }
      }
    } catch {
      /* the stream ending ends the subscription; nothing else depends on it */
    }
  })();

  // -- exit: flush whatever is still open, synchronously --------------------------------------
  const onExit = () => {
    for (const [id, entry] of traces) {
      settleQuiet(id);
      if (entry.prompts > 0 && !subSessions.has(id)) {
        state = accrueSession(state, {
          prompts: entry.prompts,
          offered: entry.offered,
          used: entry.used,
          endedAt: new Date().toISOString(),
        });
      }
    }
    traces.clear();
    stopSavingsTimer();
    try {
      saveState(state);
    } catch {
      /* the process is going away */
    }
  };
  process.once("exit", onExit);

  return () => {
    controller.abort();
    process.off("exit", onExit);
    stopSavingsTimer();
    for (const id of [...traces.keys()]) settleQuiet(id);
    for (const registration of registrations) {
      try {
        void registration.dispose();
      } catch {
        /* a registration that cannot be disposed is already gone */
      }
    }
    traces.clear();
    announcedSessions.clear();
  };
}