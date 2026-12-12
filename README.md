# opencode-toolprune

Evidence-based tool pruning for [opencode](https://opencode.ai).

Tool definitions are re-sent, and billed, on every model request. In a project where most of the
work happens through a handful of tools, the rest of the catalog is dead weight in every request.
This plugin tracks which tools each project actually loads and uses, and removes the
loaded-but-unused ones from every outgoing model call — the same evidence rules
[TokenEconomizer](https://github.com/microsoft/TokenEconomizer) applies on Claude Code and Codex,
implemented on the lever opencode 2.x exposes for it (`session.hook("context")`).

- [Install](#install)
- [Configure](#configure)
- [What it does](#what-it-does)
- [CLI](#cli)
- [Verify it works](#verify-it-works)
- [Guardrails](#guardrails)
- [Limitations](#limitations)
- [TokenEconomizer](#tokeneconomizer)
- [Development](#development)

## Install

The plugin is a directory of TypeScript files; opencode loads it directly, no build step, no
runtime dependencies.

**Global** (every project on this machine):

```bash
mkdir -p ~/.config/opencode/plugins
ln -s /path/to/opencode-toolprune ~/.config/opencode/plugins/toolprune
```

**Per project** (only this repository):

```bash
mkdir -p .opencode/plugins
ln -s /path/to/opencode-toolprune .opencode/plugins/toolprune
```

The linked directory must contain `src/index.ts` beside the rest of `src/` — that is the plugin
entry. Restart the server so it loads:

```bash
opencode service restart
```

Check it loaded: run any session, then

```bash
npx opencode-toolprune status   # or: node /path/to/opencode-toolprune/src/cli.ts status
```

`status` reads the project's policy and evidence store; after a session with activity it reports
sessions and prompts counted. The plugin logs one line per pruned request to the server log
(`opencode run --standalone --print-logs` shows it).

### opencode 1.x

The same directory installs the same way. On 1.x the plugin can only **refuse** calls to pruned
tools — 1.x has no hook that removes a tool from an outgoing request, so the schemas keep being
sent and no tokens are saved. Upgrading to 2.x is the fix; see [Limitations](#limitations).

## Configure

`.opencode/toolprune.json` in the project root (created by `apply`/`protect`/`mode`, or by hand):

```jsonc
{
  "$schema": "./toolprune.schema.json",
  "mode": "auto",
  "enforce": [],
  "protected": [],
  "thresholds": {
    "evidence": 10,
    "minSessions": 2,
    "sessions": 5,
    "quietMinutes": 60
  }
}
```

| Key | Meaning |
|---|---|
| `mode` | `auto`: the plugin writes its own proposals into `enforce` once the evidence forms and the project has been idle `quietMinutes`. `propose`: proposals wait for `opencode-toolprune apply`. `off`: nothing is enforced; evidence still accrues. |
| `enforce` | Tools removed from every outgoing model call. Written by auto-apply or `apply`; enforced whoever wrote it. |
| `protected` | Extra never-prune entries: exact tool ids or `*`/`?` globs (e.g. `"mcp__github__*"`), on top of the builtin set. |
| `thresholds` | Evidence thresholds; omitted keys keep the defaults shown (TokenEconomizer's values). |

Validation is strict: an unrecognised key is an error, not a silent default. The plugin fails
open on an unreadable policy — it enforces nothing rather than guessing.

## What it does

Per project, the plugin observes (from opencode's own hooks, no transcript parsing):

- **catalog** — every tool offered in any request of the project;
- **usage** — every tool seen in a call, attempted or completed. A tool used once is used forever.

A session ends when it has been quiet for 10 minutes (or the server exits); its observations
accrue into the evidence store (`$XDG_STATE_HOME/opencode-toolprune/`, default
`~/.local/state/opencode-toolprune/`). A tool is **proposed** when, per session:

- it is catalogued, never used, and not protected, and
- unused over `evidence` prompts (10) across at least `minSessions` sessions (2), **or**
- unused over `sessions` sessions (5), however short.

Proposals are applied per `mode`. Enforcement takes effect from the **next** session — a running
session keeps the tools it started with, and the change is announced to the model once, in the
system prompt of the first request.

**Protected by builtin** (never proposed, never removed): `bash`, `shell`, `read`, `write`,
`edit`, `glob`, `grep` (the work surface), `question`, `skill`, `subagent`, `task`, `webfetch`,
`websearch` (a person's tools), and `execute` (the single Code Mode entry point every MCP tool is
reached through). Everything else — optional generators, MCP servers' tools — is fair game.

## CLI

```
opencode-toolprune <command> [--project <dir>] [--json]
```

| Command | |
|---|---|
| `status` | What is pruned (and who wrote each entry), what is proposed, what was learned. |
| `stats` | Measured effect: requests seen, tools removed, schema bytes saved. |
| `candidates` | Pending proposals with their evidence numbers. |
| `apply` | Approve the proposals into `enforce` (the `propose` mode's lever). |
| `restore` | Give back the tools the plugin pruned. Entries a person wrote are never touched. |
| `protect <tool>...` / `unprotect <tool>...` | Manage the `protected` list (names or globs). |
| `mode <auto\|propose\|off>` | Set the mode. |
| `reset` | Forget the evidence. The policy stays; `restore` first if you want the tools back. |

Exit codes: `0` ok, `2` usage/validation error, `3` guardrail refusal, `4` I/O error. `--json`
makes every command machine-readable for scripts.

## Verify it works

Two surfaces, no guessing:

**`stats`** reports what the plugin has measured for this project:

```
$ opencode-toolprune stats
requests observed:  42
pruned requests:    17 of 42
tools removed:      23
schema bytes:       1,234,567 carried unpruned, 234,567 saved (19.0%)
```

The plugin counts every request it sees, enforced or not — so `stats` distinguishes the three
states cleanly: no store / `requests: 0` means the plugin is not loaded; `requests` rising with
`saved: 0` means it is loaded but nothing is in `enforce`; `saved` rising with `enforce` entries
is the pruning working. Run `stats`, add a tool to `enforce`, run a session, run `stats` again.

**The server log** carries one line per pruned request:

```
[opencode-toolprune] request ses_...: pruned 2 tool(s) (generate_image, webfetch), saved ~1840 schema bytes (14% of the request's tool schemas)
```

In TUI mode the log is at `~/.local/share/opencode/log/opencode.log`; `opencode run
--standalone --print-logs` prints it to the terminal.

For an end-to-end proof against the real opencode (a mock model server records what opencode
actually sends): `SMOKE=1 bash scripts/verify.sh`.

## Guardrails

Invariants the package holds regardless of how it is driven (plugin, CLI, or another program
writing the policy file). Each is an executable spec in `test/guardrails.test.ts`, run by
`npm run verify`:

1. The builtin protected set covers the work surface and a person's tools.
2. No enforcement path removes a protected tool — `prunedFrom` refuses protected names even when
   they appear in `enforce`.
3. Evidence never proposes a protected tool, whatever its streaks.
4. A tool ever used is never proposed again.
5. Invalid policies are rejected; the plugin's fallback enforces nothing.
6. `enforce` entries are exact tool ids — globs in `enforce` match nothing (globs live in
   `protected`, where over-matching means more safety).
7. Protection is consistent across the engine and the enforcement layer.
8. Prompt-less sessions never enter the evidence.
9. `restore` removes only entries the plugin recorded writing.
10. Every hook fails open: a broken pruner never breaks a session.

## Limitations

- **opencode 1.x**: enforcement only, no token saving (see above).
- **Code Mode MCP servers**: pruning matches tool ids exactly against the tool map opencode puts
  in each request. Tools that are not offered individually — an MCP server's tools reached
  through a single `execute` entry under Code Mode — cannot be pruned one by one this way.
  `codemode: false` on the server lists its tools directly and makes them prunable.
- **Evidence is per project directory**: two checkouts of one repository do not share it.
- **Announcements go to the model**, in the system prompt; there is no TUI toast on 2.x.

## TokenEconomizer

TokenEconomizer's tool pruning does not support opencode: its deny-list writer knows Claude
Code, Codex and Copilot CLI settings files, and opencode had no equivalent lever. This plugin
is that lever, and the two are designed to meet: the policy file is the contract — anything
written into `enforce` is enforced, whoever wrote it. See
[docs/TOKENECONOMIZER.md](docs/TOKENECONOMIZER.md) for the mapping and what a TE-side host
adapter would add.

## Development

```bash
npm install
npm test          # unit tests + guardrail specs (node --test)
npm run typecheck # tsc --noEmit, includes the API compatibility check
npm run verify    # both, plus the schema/default drift check
SMOKE=1 npm run smoke  # live end-to-end test against the installed opencode + a mock model
```

Layout:

```
src/api.ts       structural subset of the opencode plugin APIs (compat-checked, see test/api-compat.type.ts)
src/policy.ts    .opencode/toolprune.json: strict validation, atomic writes
src/state.ts     per-project evidence store (XDG state dir, atomic, fail-safe)
src/evidence.ts  the evidence engine: catalog, usage, streaks, proposals (pure)
src/enforce.ts   pruning of one outgoing request (pure, guardrailed, fail-open)
src/announce.ts  the notices and the refusal message
src/plugin.ts    opencode 2.x wiring (setup)
src/v1.ts        opencode 1.x fallback (enforcement only)
src/cli.ts       the command line
scripts/         verify.sh (hard guardrails), check-schema.ts (drift), smoke.ts (live E2E)
docs/            DESIGN.md (how it works), TOKENECONOMIZER.md (integration contract)
```

## License

MIT — see [LICENSE](LICENSE). Versioning follows [semver](https://semver.org/); release notes
in [CHANGELOG.md](CHANGELOG.md).