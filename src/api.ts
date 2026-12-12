/**
 * Structural subset of the opencode plugin APIs this package speaks.
 *
 * Two reasons these types live here instead of being imported:
 *
 *  1. A plugin file is loaded by opencode itself (Bun), and an installed single-file plugin
 *     cannot rely on an npm package being resolvable from wherever the user linked it. The
 *     TokenEconomizer opencode plugin makes the same trade for the same reason.
 *  2. The subset is the contract this package is verified against. `test/api-compat.type.ts`
 *     checks each type below for mutual assignability against the official `@opencode/plugin`
 *     (v2) and `@opencode-ai/plugin` (v1) declarations, so a release that moves a field fails
 *     `npm run typecheck` here instead of silently mis-pruning in the field.
 *
 * Pinned against: opencode 2.4.5 (installed binary, hook trigger verified) and
 * @opencode/plugin 2.5.1 (dist/promise declarations). opencode 1.19.6 for the v1 fallback.
 */

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

/** A JSON schema, as carried inside a tool entry. Opaque here; never inspected. */
export type JsonSchema = Record<string, unknown>;

/** One tool as offered to the model in an outgoing request. */
export interface ToolEntry {
  description: string;
  input: JsonSchema;
}

/** A system-prompt part. Only `text` parts are produced by this package. */
export interface SystemPart {
  type: "text";
  text: string;
  [key: string]: unknown;
}

/** A handle on a plugin registration; disposing removes it. */
export interface Registration {
  dispose(): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// opencode 2.x (the pruning API)
// ---------------------------------------------------------------------------

/**
 * The event of `session.hook("context" | "compaction" | "generate")`.
 *
 * `tools` is the mutable map of tool definitions going out in this one model call. Deleting a
 * key prunes that tool from the call -- the schema is never sent, so it is never billed. The
 * change affects only the outgoing request, not persisted history or configuration.
 * Verified in the opencode 2.4.5 binary (`trigger("session", kind, {...event, agent, tools})`)
 * and in the server-plugin docs ("Changes affect only the outgoing model call").
 */
export interface SessionContextEvent {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: { providerID: string; id: string; variant?: string };
  system: SystemPart[];
  messages: unknown[];
  options: Record<string, unknown>;
  tools: Record<string, ToolEntry>;
}

/** The event of `session.hook("prompt")`: one user prompt arriving. */
export interface SessionPromptEvent {
  readonly sessionID: string;
  readonly messageID?: string;
  readonly prompt?: { text?: string; [key: string]: unknown };
}

/** `session.hook` as exposed on the plugin context (`ctx.session.hook`). */
export interface SessionHookApi {
  hook(
    name: "context" | "compaction" | "generate",
    callback: (event: SessionContextEvent) => void | Promise<void>,
  ): Promise<Registration>;
  hook(
    name: "prompt",
    callback: (event: SessionPromptEvent) => void | Promise<void>,
  ): Promise<Registration>;
}

/** The event of `tool.hook("execute.before")`: a call about to run. */
export interface ToolExecuteBeforeEvent {
  tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly id: string;
  readonly codemode: boolean;
  input: unknown;
}

/** The event of `tool.hook("execute.after")`: a call that finished, either way. */
export interface ToolExecuteAfterEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly id: string;
  readonly codemode: boolean;
  readonly status: "completed" | "error";
  readonly result?: { content?: unknown; output?: string; metadata?: Record<string, unknown> };
  readonly error?: { message?: string } | string;
}

/** `tool.hook` as exposed on the plugin context (`ctx.tool.hook`). */
export interface ToolHookApi {
  hook(
    name: "execute.before",
    callback: (event: ToolExecuteBeforeEvent) => void | Promise<void>,
  ): Promise<Registration>;
  hook(
    name: "execute.after",
    callback: (event: ToolExecuteAfterEvent) => void | Promise<void>,
  ): Promise<Registration>;
}

/** One event of the public session event stream (`ctx.event.subscribe`). */
export interface StreamEvent {
  readonly type: string;
  readonly properties?: Record<string, unknown>;
}

/** `ctx.event` as exposed on the plugin context. */
export interface EventStreamApi {
  subscribe(options: { signal?: AbortSignal }): AsyncIterable<StreamEvent>;
}

/** Where this plugin instance is loaded from (`ctx.location`). */
export interface PluginLocation {
  readonly directory?: string;
  readonly project?: {
    readonly id?: string;
    readonly directory?: string;
    readonly canonical?: string;
  };
}

/**
 * The plugin context, reduced to the surface this package uses. Everything else on the real
 * context (storage, permission, mcp, ...) is untouched.
 */
export interface PluginContext {
  readonly app?: { readonly version?: string };
  readonly location?: PluginLocation;
  readonly session: SessionHookApi;
  readonly tool: ToolHookApi;
  readonly event: EventStreamApi;
}

// ---------------------------------------------------------------------------
// opencode 1.x (the enforcement-only fallback)
// ---------------------------------------------------------------------------

/**
 * The v1 hook object a `server()` plugin returns. Only the hooks this package uses are typed;
 * v1 has no hook that removes a tool from an outgoing request, so on 1.x this package can
 * refuse calls to pruned tools but cannot save their schema tokens (see README, "opencode 1.x").
 */
export interface V1Hooks {
  "chat.message"?: (
    input: { sessionID: string },
    output: { parts: Array<{ type: string; text?: string }> },
  ) => void | Promise<void>;
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: unknown },
  ) => void | Promise<void>;
  "tool.execute.after"?: (
    input: { tool: string; sessionID: string; callID: string; args: unknown },
    output: { title: string; output: string; metadata: unknown },
  ) => void | Promise<void>;
  "experimental.chat.system.transform"?: (
    input: { sessionID?: string },
    output: { system: string[] },
  ) => void | Promise<void>;
  "tool.definition"?: (
    input: { toolID: string },
    output: { description: string; parameters: unknown },
  ) => void | Promise<void>;
  event?: (input: { event: StreamEvent }) => void | Promise<void>;
}