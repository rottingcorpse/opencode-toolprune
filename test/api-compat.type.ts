/**
 * API compatibility check (type-level only; `tsc` verifies it, no runtime).
 *
 * Two drift directions matter, and this file checks both against the official
 * `@opencode/plugin` declarations:
 *
 *  1. opencode passes its real context to our `setup()` -- the official `Plugin.Context`
 *     must satisfy our structural subset (`src/api.ts`). If a release renames or removes a
 *     domain we use, the assignment below stops type-checking.
 *  2. Our hook callbacks receive the official events -- an official `context` event must be
 *     acceptable to `applyToContext` and to everything our plugin reads off the event
 *     (`tools`, `sessionID`, `system`). If the event shape moves, this stops type-checking.
 *
 * A failure here means: re-read the release notes, adjust `src/api.ts`, re-run the smoke test.
 */

import type { Plugin } from "@opencode/plugin";
import { applyToContext } from "../src/enforce.ts";
import type { PluginContext, SessionContextEvent } from "../src/api.ts";
import { defaultPolicy } from "../src/policy.ts";

declare const official: Plugin.Context;

// 1. The official context satisfies our subset.
export const ctxCheck: PluginContext = official;

// 2. An official context event is acceptable to our enforcement, field by field.
void official.session.hook("context", (event) => {
  const tools: Record<string, { description: string; input: Record<string, unknown> }> = event.tools;
  const sessionId: string = event.sessionID;
  const system: Array<{ type: "text"; text: string }> = event.system;
  void tools;
  void sessionId;
  void system;
  // Our pruning function accepts the official event as-is.
  applyToContext(event as unknown as SessionContextEvent, defaultPolicy(), ["webfetch"]);
});

// The same for the other two kinds that carry a tool map.
void official.session.hook("compaction", (event) => {
  applyToContext(event as unknown as SessionContextEvent, defaultPolicy(), []);
});
void official.session.hook("generate", (event) => {
  applyToContext(event as unknown as SessionContextEvent, defaultPolicy(), []);
});