# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-12

Initial release: evidence-based tool pruning for opencode.

### Added

- Tool pruning for opencode 2.x: enforced tool schemas are removed from every outgoing model
  request via `session.hook("context" | "compaction" | "generate")`. Token saving is measured,
  not assumed (`stats`).
- Evidence engine with TokenEconomizer's rules: catalog of offered tools, tools ever used
  protected forever, per-closed-session streaks, default thresholds (10 unused prompts across
  at least 2 sessions, or 5 sessions), all configurable per project.
- Policy file `.opencode/toolprune.json` with a strict JSON schema (`toolprune.schema.json`):
  modes `auto` / `propose` / `off`, `enforce` and `protected` lists, threshold overrides.
  `enforce` is enforced whoever wrote it — the integration point for external tooling.
- Hard guardrails as executable specs (`test/guardrails.test.ts`): builtin-protected work
  surface and person's tools, protected tools never proposed or removed, exact-key enforcement
  (globs live in `protected` only), fail-open hooks, `restore` removes only plugin-written
  entries, prompt-less sessions never accrue.
- CLI `opencode-toolprune`: `status`, `stats`, `candidates`, `apply`, `restore`,
  `protect` / `unprotect`, `mode`, `reset`; `--project`, `--json`; exit codes 0/2/3/4.
- Verification: one line per pruned request in the server log; `stats` reports requests seen,
  tools removed and schema bytes saved; opt-in live smoke test (`SMOKE=1`) against the
  installed opencode with a mock model server and a one-tool MCP server.
- opencode 1.x fallback: the same policy enforces by refusing calls to pruned tools (no
  token saving; 1.x has no lever that removes a tool from an outgoing request).
- Per-project evidence store in the XDG state directory (atomic writes, corrupt-is-fresh),
  sub-agent sessions excluded from accrual, quiet-timer session closing.

[0.1.0]: https://github.com/rottingcorpse/opencode-toolprune/releases/tag/v0.1.0