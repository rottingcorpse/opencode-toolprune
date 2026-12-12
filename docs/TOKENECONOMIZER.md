# TokenEconomizer integration

Status: **opencode tool pruning is not supported by TokenEconomizer upstream.** The latest
`main` (verified 2026-12-12, commit `7993da5`) writes deny lists for Claude Code
(`.claude/settings.local.json`), Codex (`.codex/config.toml`) and Copilot CLI
(`.github/copilot/settings.local.json`) only — `tokeneconomizer/plugin/denylist.py`'s
`_SETTINGS` has no opencode entry, and `plugin/README.md` says "Tool pruning does not apply"
for opencode. What TE does on opencode today: session folding (usage evidence), learned facts in
the system prompt, and the loop guard.

`opencode-toolprune` supplies the missing lever. This document is the contract between the two.

## The lever

TE's pruning needs, per host: a file the agent reads at session start, expressing "do not load
these tools", and removal that takes effect from the next session. opencode 2.x's equivalent is
the plugin hook `session.hook("context")`, whose event carries the mutable `tools` map of every
outgoing request; deleting a key removes the tool from that call (list-level removal, like
Claude Code's `permissions.deny` — not call refusal). Verified against the opencode 2.4.5
binary and `@opencode/plugin` 2.5.1 types; see docs/DESIGN.md.

## Mapping TE settings onto the policy file

`.opencode/toolprune.json` (this package's policy) vs TE's `toolprune_*` config:

| TE setting | Default | Policy equivalent |
|---|---|---|
| `toolprune` (`auto`/`propose`) | `auto` | `mode` (`auto`/`propose`/`off`) |
| `toolprune_evidence` | 10 | `thresholds.evidence` |
| `toolprune_min_sessions` | 2 | `thresholds.minSessions` |
| `toolprune_sessions` | 5 | `thresholds.sessions` |
| `toolprune_quiet_minutes` | 60 | `thresholds.quietMinutes` |
| `toolprune_protect` | `[]` | `protected` (same `*`/`?` pattern semantics) |
| deny rules written to the host settings file | — | `enforce` |

Unit differences: TE's Claude/Copilot unit is a tool and Codex's is a capability package;
opencode's unit is a tool id, exactly as Claude Code's. TE's protected work-surface set maps
onto `BUILTIN_PROTECTED` in `src/evidence.ts` (bash/shell/read/write/edit/glob/grep, question,
skill, subagent/task, webfetch/websearch, execute).

## What a TE-side host adapter would add

For TE's own fold to drive opencode pruning, `denylist.py` would need:

1. an `opencode` entry in `_SETTINGS` pointing at `.opencode/toolprune.json`, unit "tool";
2. a writer that merges deny entries into the file's `enforce` array (JSON, strict schema —
   this package's `toolprune.schema.json`), recording what it added so `restore` removes only
   that, per TE's existing rule;
3. the file added to `.git/info/exclude` when TE creates it, per TE's existing rule;
4. announcement: TE's `SessionStart` already announces "tools the deny list newly left out" —
   on opencode that notice would come from this package's own system-prompt announcement
   instead (no duplication needed if TE stays silent for opencode).

Nothing in this package needs to change for that: `enforce` is enforced whoever wrote it, and
the plugin re-reads the file on mtime change, so a TE-written entry takes effect from the next
session without a restart.

## Evidence: who computes it

Two workable splits; both are compatible with this package:

- **This package computes evidence** (default, standalone): it observes the offered catalog and
  usage directly from opencode's hooks — no transcript parsing, no catalog refresh — and applies
  TE's thresholds. TE stays uninvolved on opencode.
- **TE's fold computes evidence**: TE already folds opencode sessions (the plugin exports them).
  Its `ToolingStage` would need the offered-tool catalog, which session exports do not carry
  today (TE warns "no tool catalog parsed" where it cannot find one). This package's evidence
  store could feed that catalog, or TE could read `enforce` proposals from this package's
  `candidates` output. Until then, TE-side evidence on opencode sees only used tools.

## Recommendation

Ship this package as the opencode pruning host; treat the TE-side adapter (above) as the
follow-up that lets TE's `toolprune apply/restore` commands manage opencode repositories too.
The contract is deliberately one file: when TE grows an opencode entry in `_SETTINGS`, the two
sides meet without a protocol change.