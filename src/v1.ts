/**
 * The opencode 1.x fallback: enforcement without pruning.
 *
 * opencode 1.x has no hook that removes a tool from an outgoing request -- `chat.params`
 * carries generation settings, `tool.definition` can only reshape a definition, never drop
 * one. So on 1.x this package can do the other half of pruning: refuse every call to an
 * enforced tool, with a message that tells the model to route around it. The schemas keep
 * being sent (no token saving -- that needs 2.x's `session.hook("context")`), but the tools
 * stop being usable, which is what a deny list means on hosts without list-level removal.
 *
 * The catalog is best-effort: `tool.definition` fires per tool sent to the model, so offered
 * tools are recorded there; usage is recorded from the execute hooks. Evidence accrues on the
 * same quiet-close rule as v2 (a session quiet for the timeout is closed and accrued), so a
 * project that moves to 2.x keeps what 1.x learned.
 */

import { refusalMessage } from "./announce.ts";
import { accrueSession, candidates, isProtected } from "./evidence.ts";
import { loadPolicy, policyMtime, savePolicy } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { loadState, saveState } from "./state.ts";
import type { ProjectState } from "./state.ts";
import type { StreamEvent, V1Hooks } from "./api.ts";

const DEFAULT_QUIET_MS = 600_000;
const MIN_QUIET_MS = 10_000;

function quietMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.OPENCODE_TOOLPRUNE_QUIET_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(raw, MIN_QUIET_MS) : DEFAULT_QUIET_MS;
}

const log = (...args: unknown[]) => console.error("[opencode-toolprune:v1]", ...args);

interface SessionTrace {
  prompts: number;
  offered: Set<string>;
  used: Set<string>;
  quiet: ReturnType<typeof setTimeout> | undefined;
}

export function setupV1(input: { directory?: string }): V1Hooks {
  const directory = input.directory ?? process.cwd();
  const quiet = quietMs(process.env);

  let policyCache: { mtime: number; policy: Policy } | null = null;
  const currentPolicy = (): Policy => {
    const mtime = policyMtime(directory);
    if (policyCache && policyCache.mtime === mtime) return policyCache.policy;
    try {
      const policy = loadPolicy(directory);
      policyCache = { mtime, policy };
      return policy;
    } catch (cause) {
      log("policy unreadable, failing open:", String(cause));
      if (policyCache) return policyCache.policy;
      return { mode: "off", enforce: [], protected: [], thresholds: { evidence: 10, minSessions: 2, sessions: 5, quietMinutes: 60 } };
    }
  };

  let state: ProjectState = loadState(directory);
  const persist = () => {
    try {
      saveState(state);
    } catch (cause) {
      log("could not persist evidence store:", String(cause));
    }
  };

  const traces = new Map<string, SessionTrace>();
  const subSessions = new Set<string>();
  const announced = new Set<string>();
  // `tool.definition` does not name a session, and the catalog is a project fact: tools seen
  // here are merged into whichever session closes next (the store's catalog only grows).
  const projectOffered = new Set<string>();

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

  const closeSession = (id: string) => {
    if (subSessions.has(id)) return;
    const entry = traces.get(id);
    if (!entry || entry.prompts <= 0) return;
    state = accrueSession(state, {
      prompts: entry.prompts,
      offered: new Set([...entry.offered, ...projectOffered]),
      used: entry.used,
      endedAt: new Date().toISOString(),
    });
    traces.delete(id);
    persist();
    // v1 cannot write its own proposals into effect beyond refusal, and 1.x is where a
    // person may prefer to decide by hand: auto-apply stays a 2.x behaviour, documented.
    void candidates(state, currentPolicy());
  };

  const isEnforced = (tool: string): boolean => {
    const policy = currentPolicy();
    return policy.enforce.includes(tool) && !isProtected(tool, policy);
  };

  return {
    "chat.message": async (input) => {
      try {
        const id = input.sessionID;
        if (!id || subSessions.has(id)) return;
        trace(id).prompts += 1;
        bumpQuiet(id);
        if (!announced.has(id)) {
          announced.add(id);
          const policy = currentPolicy();
          const newly = policy.enforce.filter((t) => !state.announced.includes(t));
          if (newly.length > 0) {
            state = { ...state, announced: [...policy.enforce] };
            persist();
            log(`note: ${newly.length} enforced tool(s) are refused on this host: ${newly.join(", ")}`);
          }
        }
      } catch (cause) {
        log("chat.message failed open:", String(cause));
      }
    },

    "tool.execute.before": async (input) => {
      try {
        const id = input.sessionID;
        if (id) {
          trace(id).used.add(input.tool);
          bumpQuiet(id);
        }
        if (isEnforced(input.tool)) throw new Error(refusalMessage(input.tool));
      } catch (cause) {
        if (cause instanceof Error && cause.message.startsWith("Tool \"")) throw cause;
        log("tool.execute.before failed open:", String(cause));
      }
    },

    "tool.execute.after": async (input) => {
      try {
        const id = input.sessionID;
        if (id && !subSessions.has(id)) {
          trace(id).used.add(input.tool);
          bumpQuiet(id);
        }
      } catch (cause) {
        log("tool.execute.after failed open:", String(cause));
      }
    },

    // Best-effort catalog: every tool definition sent to the model passes through here.
    "tool.definition": async (input) => {
      try {
        projectOffered.add(input.toolID);
      } catch (cause) {
        log("tool.definition failed open:", String(cause));
      }
    },

    event: async (input) => {
      try {
        const ev: StreamEvent = input.event;
        const props = (ev.properties ?? {}) as Record<string, unknown>;
        const id = typeof props.sessionID === "string" ? props.sessionID : undefined;
        if (ev.type === "session.created" && id) {
          const info = props.info as { parentID?: string } | undefined;
          if (info?.parentID) subSessions.add(id);
        }
      } catch (cause) {
        log("event failed open:", String(cause));
      }
    },
  };
}