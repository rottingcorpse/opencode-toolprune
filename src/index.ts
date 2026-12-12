/**
 * The plugin entry point: one default export for both opencode generations.
 *
 * opencode 2.x reads the export's `id` and `setup()`; 1.x calls `server()` and uses the hook
 * object it returns. The two implementations speak their own API and share nothing but the
 * policy file, the evidence store and the guardrails -- which is the point: the decision
 * ("these tools are pruned here") is the same decision on both hosts, only the lever differs.
 *
 * Install (2.x, the pruning host):
 *   ln -s /path/to/opencode-toolprune ~/.config/opencode/plugins/toolprune
 * or per project:
 *   mkdir -p .opencode/plugins && ln -s /path/to/opencode-toolprune .opencode/plugins/toolprune
 *
 * The directory must contain this file (`index.ts`) beside the rest of `src/`; opencode loads
 * it with Bun, which runs the TypeScript as-is. No build step, no runtime dependencies.
 */

import { setupToolprune } from "./plugin.ts";
import { setupV1 } from "./v1.ts";
import type { PluginContext, V1Hooks } from "./api.ts";

export default {
  id: "opencode-toolprune",

  /** opencode 2.x: true pruning -- enforced tools leave every outgoing model call. */
  setup: async (ctx: PluginContext) => setupToolprune(ctx),

  /** opencode 1.x: enforcement only -- calls to enforced tools are refused, schemas still sent. */
  server: async (input: { directory?: string }): Promise<V1Hooks> =>
    setupV1({ directory: input?.directory }),
};