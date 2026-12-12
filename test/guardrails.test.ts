/**
 * The hard guardrails, as executable specs.
 *
 * These are the invariants the package must never break, regardless of how it is driven --
 * by the plugin, by the CLI, or by another program writing the policy file (TokenEconomizer's
 * integration path). Each test below corresponds to a claim in README "Guardrails"; if one
 * fails, the claim is false and the release must not ship. `scripts/verify.sh` runs this file
 * as part of every check.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PROTECTED, accrueSession, candidates, isProtected } from "../src/evidence.ts";
import { applyToContext, prunedFrom } from "../src/enforce.ts";
import { defaultPolicy, validatePolicy } from "../src/policy.ts";
import type { Policy } from "../src/policy.ts";
import { freshState } from "../src/state.ts";
import type { SessionContextEvent } from "../src/api.ts";

const policy = (): Policy => defaultPolicy();

/** G1. The builtin protected set is a superset of opencode's work surface. */
test("G1: work surface is builtin-protected", () => {
  const required = ["bash", "shell", "read", "write", "edit", "glob", "grep"];
  for (const tool of required) {
    assert.ok(BUILTIN_PROTECTED.includes(tool), `${tool} missing from BUILTIN_PROTECTED`);
  }
});

/** G2. No enforcement path can remove a protected tool, whatever the input. */
test("G2: protected tools survive every enforce list", () => {
  const adversarial = [
    ...BUILTIN_PROTECTED,
    "*",
    "**",
    "?",
    "mcp__*",
    "",
    "READ", // case differs: not protected by name, but must not crash
  ];
  const tools: Record<string, unknown> = {};
  for (const name of [...BUILTIN_PROTECTED, "generate_image", "READ"]) {
    tools[name] = { description: name, input: {} };
  }
  const r = prunedFrom(tools, adversarial, policy());
  for (const tool of BUILTIN_PROTECTED) {
    assert.ok(tool in tools, `${tool} was removed despite being protected`);
    assert.ok(!r.removed.includes(tool), `${tool} reported as removed`);
  }
  // Only the unprotected, present exact-key entries went. generate_image is in the tool map
  // but not in the adversarial enforce list, so it stays; READ is a literal enforce entry
  // differing in case from the protected `read` -- enforcement is exact-key, so it goes.
  assert.deepEqual(r.removed, ["READ"]);
  assert.ok("generate_image" in tools);
});

/** G3. A protected tool is never proposed, no matter the evidence. */
test("G3: evidence never proposes a protected tool", () => {
  const s = freshState("/proj");
  s.catalog = [...BUILTIN_PROTECTED, "generate_image"];
  for (const t of s.catalog) {
    s.unusedPrompts[t] = 10_000;
    s.unusedSessions[t] = 100;
  }
  const proposed = candidates(s, policy()).map((c) => c.tool);
  assert.deepEqual(proposed, ["generate_image"]);
});

/** G4. A tool ever used is never proposed again. */
test("G4: used tools are permanently immune", () => {
  let s = freshState("/proj");
  s = accrueSession(s, { prompts: 1, offered: new Set(["generate_image"]), used: new Set(["generate_image"]), endedAt: "t1" });
  for (let i = 0; i < 50; i++) {
    s = accrueSession(s, { prompts: 10, offered: new Set(["generate_image"]), used: new Set(), endedAt: `t${i}` });
  }
  assert.deepEqual(candidates(s, policy()), []);
});

/** G5. A malformed policy fails validation; the plugin's fallback enforces nothing. */
test("G5: invalid policies are rejected, not guessed", () => {
  assert.throws(() => validatePolicy({ mode: "auto", enforces: [] }));
  // The plugin's fail-open shape (used when the file is unreadable) enforces nothing:
  const inert: Policy = { mode: "off", enforce: [], protected: [], thresholds: defaultPolicy().thresholds };
  assert.deepEqual(inert.enforce, []);
  const event = {
    sessionID: "s", agent: "a", model: { providerID: "p", id: "m" },
    system: [], messages: [], options: {},
    tools: { webfetch: { description: "x", input: {} }, read: { description: "y", input: {} } },
  } as SessionContextEvent;
  assert.deepEqual(applyToContext(event, inert, inert.enforce).removed, []);
  assert.ok("webfetch" in event.tools);
});

/** G6. Enforcement is exact-key only: globs in `enforce` match nothing by themselves. */
test("G6: enforce entries are exact tool ids, never wildcard-expanded", () => {
  const tools: Record<string, unknown> = { "mcp__a__x": {}, "mcp__a__y": {} };
  const r = prunedFrom(tools, ["mcp__a__*"], policy());
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.absent, ["mcp__a__*"]);
  assert.ok("mcp__a__x" in tools && "mcp__a__y" in tools);
});

/** G7. isProtected agrees with the enforcement layer on every builtin. */
test("G7: protection is consistent across engine and enforcement", () => {
  for (const tool of BUILTIN_PROTECTED) {
    assert.ok(isProtected(tool, policy()));
    const tools: Record<string, unknown> = { [tool]: {} };
    const r = prunedFrom(tools, [tool], policy());
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.refused, [tool]);
  }
});

/** G8. Sessions with no prompts never enter the evidence (no phantom sessions). */
test("G8: prompt-less sessions do not accrue", () => {
  const s = freshState("/proj");
  const next = accrueSession(s, { prompts: 0, offered: new Set(["generate_image"]), used: new Set(), endedAt: "t" });
  assert.equal(next.sessions, 0);
  assert.equal(next.prompts, 0);
  assert.deepEqual(next.catalog, []);
});