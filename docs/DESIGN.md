# Design

## The problem

Every model request carries the full tool catalog: each loaded tool's name, description and
input schema, re-sent and billed on every turn whether or not the project's work ever calls it.
On a real opencode install the built-in catalog plus MCP servers is dozens of schemas; a project
that works through `read`/`edit`/`bash` pays for all of them, every turn.

TokenEconomizer solves this on hosts whose settings can express "do not load this tool": Claude
Code (`permissions.deny` removes the tool from the session's tool list), Codex (capability
toggles in `.codex/config.toml`), Copilot CLI (`disabledMcpServers`). Its deny-list writer
(`tokeneconomizer/plugin/denylist.py`) supports exactly those three hosts, and its README says
so for opencode: "Tool pruning does not apply."

## The lever opencode 2.x exposes

opencode 2.x runs plugins inside its server. A plugin can register

```ts
await ctx.session.hook("context", (event) => { ... })
```

and the `context` event (also `compaction` and `generate`, the kinds that carry a tool map) has

```ts
tools: Record<string, { description: string; input: JsonSchema }>
```

Deleting a key removes that tool from the outgoing model call. The docs are explicit: "Changes
affect only the outgoing model call, not persisted history or configuration." That is exactly
Claude Code's `permissions.deny` semantics — list-level removal, not call refusal — so the
TokenEconomizer evidence model transfers unchanged.

Verified two ways before building on it:

- the installed opencode 2.4.5 binary triggers the hook as
  `trigger("session", kind, {...event, agent, tools})` for `context`/`compaction`/`generate`,
  and its own internal plugins register one callback for all three kinds;
- `@opencode/plugin` 2.5.1 declares `SessionContext.tools` as a mutable record
  (`dist/promise/session.d.ts`), and `test/api-compat.type.ts` keeps that declaration and
  `src/api.ts` in lockstep at every `tsc` run.

opencode 1.x has no equivalent: `chat.params` carries generation settings, `tool.definition`
reshapes a definition but cannot drop one. Hence the 1.x fallback is refusal-only.

## Architecture

```
                 .opencode/toolprune.json          $XDG_STATE_HOME/opencode-toolprune/
                (policy: mode, enforce,           (evidence: catalog, used,
                 protected, thresholds)            streaks, appliedBy)
                        ▲       ▲                        ▲       ▲
        CLI writes ─────┘       └───── plugin reads ─────┘       │
                                                               plugin writes
                                                                 │
  opencode 2.x                                                    │
  ┌───────────────────────────────────────────────────────────────┼─────────────┐
  │ session.hook("context"/"compaction"/"generate")               │             │
  │   → delete event.tools[name] for enforce names   ← enforcement │             │
  │   → record offered catalog                                 ───┼────────────▶│
  │ session.hook("prompt")               → count prompts          │             │
  │ tool.hook("execute.before"/"after")  → record usage,          │             │
  │                                        refuse enforced calls   │             │
  │ event.subscribe                      → mark sub-agent sessions │             │
  │ quiet timer (10 min)                → close session: accrue ──┘             │
  │                                       evidence, check auto-apply gate        │
  └──────────────────────────────────────────────────────────────────────────────┘
```

Modules (all under `src/`):

| Module | Role | Purity |
|---|---|---|
| `api.ts` | structural subset of the plugin APIs, compat-checked against the official types | types |
| `policy.ts` | policy file: strict validation, atomic writes | I/O at the edges only |
| `state.ts` | evidence store: per-project file, atomic writes, corrupt-is-fresh | I/O at the edges only |
| `evidence.ts` | catalog/usage/streaks → proposals (TokenEconomizer's rules) | pure |
| `enforce.ts` | one request's tool map + enforce list → pruned map | pure, fail-open |
| `announce.ts` | notice and refusal strings | pure |
| `plugin.ts` | 2.x wiring: hooks, quiet timer, auto-apply gate | I/O |
| `v1.ts` | 1.x fallback: refusal, best-effort catalog | I/O |
| `cli.ts` | status/candidates/apply/restore/protect/mode/reset | I/O |

The decision logic (`evidence.ts`, `enforce.ts`, `policy.ts` validation) is pure and carries the
guardrails; everything that touches the filesystem or opencode is a thin shell around it. That is
what makes the guardrails testable without opencode, and the smoke test the only place the whole
system meets reality.

## Evidence rules (TokenEconomizer compatibility)

Translated from `tokeneconomizer/toolprune/stage.py` and the plugin README:

- TE accrues per folded session: for every catalogued tool, use resets the streaks, non-use grows
  them. Here: `unusedPrompts` grows by the session's prompt count, `unusedSessions` by one, per
  session closed by the quiet timer. TE's plugin-side contract counts prompts
  (`toolprune_evidence` = 10 prompts across ≥ 2 sessions, or ≥ 5 sessions); the defaults match.
- A tool used once is used forever (`used` in the store); TE's `used_tools` is the same set.
- The catalog only grows; TE's fold only ever adds to `catalog_tools`. Difference: opencode tells
  the plugin exactly what was offered on every request, so no `refresh-catalog` command and no
  transcript parsing are needed.
- Protected: TE's `PROTECTED_TOOLS` (work surface) plus "a person's tools" plus
  `toolprune_protect` patterns → `BUILTIN_PROTECTED` plus policy `protected` globs.

## Auto-apply and the quiet gate

TE writes a deny list once the evidence forms *and* the repository's sessions have been idle for
`toolprune_quiet_minutes`, so a running session is never surprised mid-conversation and the
prompt-cache rewrite lands when the repository is quiet. Same here:

- at a session's close, the gate is checked against the *previous* last-activity timestamp;
- at a new session's first request, the gate is checked again (an idle window that elapsed while
  the project was unused prunes the session that starts);
- enforcement always takes effect from the next request at the earliest, and is announced once.

## Why the policy file is the contract

`enforce` is enforced whoever wrote it. That gives TokenEconomizer a path without touching this
package: its `denylist.py` could grow an `opencode` entry writing `.opencode/toolprune.json`
(see docs/TOKENECONOMIZER.md), and this plugin would enforce it from the next session. It also
means a person can prune by hand, and that the CLI and the plugin can never disagree about what
"is enforced" means.

## Failure posture

Fail open, everywhere: a hook that throws logs and changes nothing; an unreadable policy enforces
nothing; a corrupt evidence store starts fresh; an atomic write never leaves a half file. The
only hard failures are the guardrail refusals (exit 3 from the CLI) and policy validation errors
(exit 2) — both loud, both at the person's command line, never inside a session.