/**
 * The command line: the person's view of the same policy and evidence the plugin enforces.
 *
 *   opencode-toolprune status                 what is pruned, what is proposed, what was learned
 *   opencode-toolprune stats                  measured effect: requests seen, tools removed, bytes saved
 *   opencode-toolprune candidates             the pending proposals with their evidence
 *   opencode-toolprune apply                 approve the proposals (the `propose` mode's lever)
 *   opencode-toolprune restore               give back the tools the plugin pruned
 *   opencode-toolprune protect <tool>...     never prune these again (names or `*` globs)
 *   opencode-toolprune unprotect <tool>...   lift those protections
 *   opencode-toolprune mode <auto|propose|off>
 *   opencode-toolprune reset                 forget the evidence (the policy stays)
 *
 * Every command takes `--project <dir>` (default: the working directory) and `--json` for
 * scripts. Exit codes are part of the contract: 0 ok, 2 usage or validation error, 3 a
 * guardrail refused, 4 an I/O error. `restore` removes only the entries the plugin recorded
 * writing -- a person's own `enforce` lines are never touched, the same rule TokenEconomizer's
 * deny-list writer keeps.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { candidates as computeCandidates, isProtected, BUILTIN_PROTECTED } from "./evidence.ts";
import type { Candidate } from "./evidence.ts";
import { loadPolicy, savePolicy, PolicyError, POLICY_REL } from "./policy.ts";
import type { Policy, PolicyMode } from "./policy.ts";
import { loadState, saveState, stateFile } from "./state.ts";
import type { ProjectState } from "./state.ts";

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_GUARDRAIL = 3;
export const EXIT_IO = 4;

interface ParsedArgs {
  command: string;
  project: string;
  json: boolean;
  rest: string[];
}

class UsageError extends Error {}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const args = [...argv];
  let project = process.cwd();
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--json") json = true;
    else if (arg === "--project") {
      const value = args[++i];
      if (!value) throw new UsageError("--project needs a directory");
      project = value;
    } else if (arg.startsWith("--project=")) project = arg.slice("--project=".length);
    else if (arg === "--help" || arg === "-h") positional.push("help");
    else positional.push(arg);
  }
  const [command = "status", ...rest] = positional;
  return { command, project, json, rest };
}

function out(text: string, json: boolean, payload: unknown): void {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else console.log(text);
}

/** Tools in `enforce` that the plugin itself wrote (restorable) vs a person wrote (kept). */
function enforceSources(state: ProjectState, policy: Policy) {
  const pluginWritten: string[] = [];
  const personWritten: string[] = [];
  for (const tool of policy.enforce) {
    (state.appliedBy[tool] ? pluginWritten : personWritten).push(tool);
  }
  return { pluginWritten, personWritten };
}

function run(argv: readonly string[]): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (cause) {
    if (cause instanceof UsageError) {
      console.error(`opencode-toolprune: ${cause.message}`);
      return EXIT_USAGE;
    }
    throw cause;
  }
  const { command, project, json, rest } = parsed;

  let policy: Policy;
  let state: ProjectState;
  try {
    policy = loadPolicy(project);
    state = loadState(project);
  } catch (cause) {
    if (cause instanceof PolicyError) {
      console.error(`opencode-toolprune: ${cause.message}`);
      return EXIT_USAGE;
    }
    console.error(`opencode-toolprune: cannot read project state: ${String(cause)}`);
    return EXIT_IO;
  }

  const pending: Candidate[] = computeCandidates(state, policy);

  switch (command) {
    case "help":
    case "--help": {
      console.log(`opencode-toolprune -- evidence-based tool pruning for opencode

usage: opencode-toolprune <command> [--project <dir>] [--json]

  status                 what is pruned, what is proposed, what was learned
  stats                  measured effect: requests seen, tools removed, bytes saved
  candidates             pending proposals with their evidence
  apply                  approve the proposals into the policy's enforce list
  restore                give back the tools the plugin pruned (person-written entries stay)
  protect <tool>...      never prune these again (names or * globs)
  unprotect <tool>...    lift those protections
  mode <auto|propose|off>  when the plugin may act on its evidence
  reset                  forget the evidence (the policy stays)

exit codes: 0 ok, 2 usage/validation, 3 guardrail refusal, 4 I/O error`);
      return EXIT_OK;
    }

    case "status": {
      const { pluginWritten, personWritten } = enforceSources(state, policy);
      out(
        [
          `project:        ${state.project}`,
          `policy:         ${project}/${POLICY_REL} (mode: ${policy.mode})`,
          `evidence store: ${stateFile(project)}`,
          `sessions:       ${state.sessions} (${state.prompts} prompts, last activity ${state.lastActivity ?? "never"})`,
          `pruned:         ${policy.enforce.length ? policy.enforce.join(", ") : "(nothing)"}`,
          `  written by plugin:   ${pluginWritten.length ? pluginWritten.join(", ") : "(none)"}`,
          `  written by person:   ${personWritten.length ? personWritten.join(", ") : "(none)"}`,
          `candidates:     ${pending.length ? pending.map((c) => `${c.tool} (${c.unusedSessions} sessions, ${c.unusedPrompts} unused prompts)`).join("; ") : "(none)"}`,
          `protected:      builtin: ${BUILTIN_PROTECTED.join(", ")}${policy.protected.length ? `; policy: ${policy.protected.join(", ")}` : ""}`,
        ].join("\n"),
        json,
        {
          project: state.project,
          policyFile: `${project}/${POLICY_REL}`,
          stateFile: stateFile(project),
          mode: policy.mode,
          sessions: state.sessions,
          prompts: state.prompts,
          lastActivity: state.lastActivity,
          enforce: policy.enforce,
          enforceByPlugin: pluginWritten,
          enforceByPerson: personWritten,
          candidates: pending,
          protected: { builtin: [...BUILTIN_PROTECTED], policy: policy.protected },
          thresholds: policy.thresholds,
        },
      );
      return EXIT_OK;
    }

    case "stats": {
      const s = state.savings;
      const pct = s.schemaBytesTotal > 0 ? ((s.schemaBytesSaved / s.schemaBytesTotal) * 100).toFixed(1) : "0.0";
      out(
        [
          `requests observed:  ${s.requests}${s.requests === 0 ? "  (the plugin has not seen a request yet: not loaded, or no session run since install)" : ""}`,
          `pruned requests:    ${s.prunedRequests} of ${s.requests}`,
          `tools removed:      ${s.toolsRemoved}`,
          `schema bytes:       ${s.schemaBytesTotal.toLocaleString("en-US")} carried unpruned, ${s.schemaBytesSaved.toLocaleString("en-US")} saved (${pct}%)`,
          ``,
          `To verify pruning works: run a session, then \`stats\` again -- requests must rise and,`,
          `with tools in \`enforce\`, bytes saved must rise too. The server log carries one line per`,
          `pruned request (opencode run --standalone --print-logs, or`,
          `~/.local/share/opencode/log/opencode.log).`,
        ].join("\n"),
        json,
        { ...s, percentSaved: Number(pct) },
      );
      return EXIT_OK;
    }

    case "candidates": {
      out(
        pending.length
          ? pending
              .map((c) => `${c.tool}\t${c.unusedSessions} sessions\t${c.unusedPrompts} unused prompts\tvia ${c.reason}`)
              .join("\n")
          : "no proposals: no catalogued tool meets the evidence thresholds",
        json,
        { candidates: pending },
      );
      return EXIT_OK;
    }

    case "apply": {
      if (pending.length === 0) {
        out("nothing to apply: no proposal meets the evidence thresholds", json, {
          applied: [],
          refused: [],
        });
        return EXIT_OK;
      }
      // Guardrail, at the write site: a protected tool is refused, never written.
      const refused = pending.map((c) => c.tool).filter((tool) => isProtected(tool, policy));
      const writable = pending.map((c) => c.tool).filter((tool) => !isProtected(tool, policy));
      if (refused.length > 0) {
        console.error(
          `opencode-toolprune: refused to enforce protected tool(s): ${refused.join(", ")}`,
        );
        return EXIT_GUARDRAIL;
      }
      try {
        const next: Policy = {
          ...policy,
          enforce: [...new Set([...policy.enforce, ...writable])].sort(),
        };
        savePolicy(project, next);
        const at = new Date().toISOString();
        state = {
          ...state,
          appliedBy: { ...state.appliedBy, ...Object.fromEntries(writable.map((t) => [t, at])) },
        };
        saveState(state);
      } catch (cause) {
        console.error(`opencode-toolprune: cannot write: ${String(cause)}`);
        return EXIT_IO;
      }
      out(`applied: ${writable.join(", ")} (effective from the next session)`, json, {
        applied: writable,
        refused: [],
      });
      return EXIT_OK;
    }

    case "restore": {
      const { pluginWritten, personWritten } = enforceSources(state, policy);
      if (pluginWritten.length === 0) {
        out(
          personWritten.length
            ? `nothing to restore: ${personWritten.length} enforce entr${personWritten.length === 1 ? "y was" : "ies were"} written by a person and ${personWritten.length === 1 ? "is" : "are"} never touched`
            : "nothing to restore: no tools are pruned",
          json,
          { restored: [], kept: personWritten },
        );
        return EXIT_OK;
      }
      try {
        const next: Policy = {
          ...policy,
          enforce: policy.enforce.filter((tool) => !pluginWritten.includes(tool)),
        };
        savePolicy(project, next);
        const appliedBy = { ...state.appliedBy };
        for (const tool of pluginWritten) delete appliedBy[tool];
        state = { ...state, appliedBy, announced: [] };
        saveState(state);
      } catch (cause) {
        console.error(`opencode-toolprune: cannot write: ${String(cause)}`);
        return EXIT_IO;
      }
      out(
        `restored: ${pluginWritten.join(", ")} (effective from the next session)` +
          (personWritten.length ? `; kept (person-written): ${personWritten.join(", ")}` : ""),
        json,
        { restored: pluginWritten, kept: personWritten },
      );
      return EXIT_OK;
    }

    case "protect":
    case "unprotect": {
      if (rest.length === 0) {
        console.error(`opencode-toolprune: ${command} needs at least one tool name or pattern`);
        return EXIT_USAGE;
      }
      const set = new Set(policy.protected);
      for (const entry of rest) set.add(entry);
      if (command === "unprotect") {
        for (const entry of rest) set.delete(entry);
        // An unprotect that leaves a builtin untouched is a no-op the person should see.
        const stillBuiltin = rest.filter((tool) => BUILTIN_PROTECTED.includes(tool));
        if (stillBuiltin.length > 0) {
          console.error(
            `opencode-toolprune: note: ${stillBuiltin.join(", ")} ${stillBuiltin.length === 1 ? "is" : "are"} builtin-protected and stay protected`,
          );
        }
      }
      try {
        savePolicy(project, { ...policy, protected: [...set].sort() });
      } catch (cause) {
        console.error(`opencode-toolprune: cannot write: ${String(cause)}`);
        return EXIT_IO;
      }
      out(`${command === "protect" ? "protected" : "unprotected"}: ${rest.join(", ")}`, json, {
        protected: [...set].sort(),
      });
      return EXIT_OK;
    }

    case "mode": {
      const [value] = rest;
      if (value !== "auto" && value !== "propose" && value !== "off") {
        console.error('opencode-toolprune: mode must be one of "auto", "propose", "off"');
        return EXIT_USAGE;
      }
      try {
        savePolicy(project, { ...policy, mode: value as PolicyMode });
      } catch (cause) {
        console.error(`opencode-toolprune: cannot write: ${String(cause)}`);
        return EXIT_IO;
      }
      out(`mode: ${value}`, json, { mode: value });
      return EXIT_OK;
    }

    case "reset": {
      try {
        saveState({
          ...state,
          sessions: 0,
          prompts: 0,
          lastActivity: null,
          catalog: [],
          used: [],
          unusedPrompts: {},
          unusedSessions: {},
          announced: [],
          announcedProposal: null,
        });
      } catch (cause) {
        console.error(`opencode-toolprune: cannot write: ${String(cause)}`);
        return EXIT_IO;
      }
      out(
        "evidence reset (policy and appliedBy kept; run `restore` first if you want the tools back)",
        json,
        { reset: true },
      );
      return EXIT_OK;
    }

    default: {
      console.error(`opencode-toolprune: unknown command "${command}" (try --help)`);
      return EXIT_USAGE;
    }
  }
}

// Run when executed directly (`node src/cli.ts ...` or via bin/), not when imported by tests:
// the entry script's own path must BE this file, whatever the test runner's argv looks like.
const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === thisFile) {
  process.exitCode = run(process.argv.slice(2));
}

export { run };