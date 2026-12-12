import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_PROTECTED,
  accrueSession,
  candidates,
  candidatesKey,
  isProtected,
} from "../src/evidence.ts";
import { defaultPolicy } from "../src/policy.ts";
import { freshState } from "../src/state.ts";
import type { ProjectState } from "../src/state.ts";

/** A store with a catalog of `tools`, `unusedPrompts`/`unusedSessions` per tool. */
function stateWith(
  tools: string[],
  streaks: Record<string, { prompts: number; sessions: number }> = {},
): ProjectState {
  const s = freshState("/proj");
  s.catalog = tools;
  for (const t of tools) {
    s.unusedPrompts[t] = streaks[t]?.prompts ?? 0;
    s.unusedSessions[t] = streaks[t]?.sessions ?? 0;
  }
  return s;
}

const policy = () => defaultPolicy();

test("the builtin protected set covers the work surface and a person's tools", () => {
  for (const tool of ["bash", "shell", "read", "write", "edit", "glob", "grep"]) {
    assert.ok(BUILTIN_PROTECTED.includes(tool), `${tool} must be builtin-protected`);
  }
  for (const tool of ["question", "skill", "subagent", "task", "webfetch", "websearch", "execute"]) {
    assert.ok(BUILTIN_PROTECTED.includes(tool), `${tool} must be builtin-protected`);
  }
});

test("isProtected: builtin, policy patterns, and nothing else", () => {
  assert.ok(isProtected("bash", policy()));
  assert.ok(isProtected("webfetch", policy()));
  assert.ok(!isProtected("generate_image", policy()));
  const p = { ...policy(), protected: ["mcp__internal__*"] };
  assert.ok(isProtected("mcp__internal__search", p));
  assert.ok(!isProtected("mcp__public__search", p));
});

test("a session with no prompts is not accrued", () => {
  const s = freshState("/proj");
  const next = accrueSession(s, { prompts: 0, offered: new Set(["read"]), used: new Set(), endedAt: "t" });
  assert.equal(next.sessions, 0);
  assert.deepEqual(next.catalog, []);
});

test("offered tools enter the catalog; the catalog only grows", () => {
  let s = freshState("/proj");
  s = accrueSession(s, { prompts: 5, offered: new Set(["read", "webfetch"]), used: new Set(["read"]), endedAt: "t1" });
  s = accrueSession(s, { prompts: 5, offered: new Set(["read"]), used: new Set(), endedAt: "t2" });
  assert.deepEqual(s.catalog, ["read", "webfetch"]);
  assert.equal(s.sessions, 2);
  assert.equal(s.prompts, 10);
});

test("use resets streaks and marks the tool used forever", () => {
  let s = stateWith(["webfetch"], { webfetch: { prompts: 50, sessions: 3 } });
  s = accrueSession(s, { prompts: 2, offered: new Set(["webfetch"]), used: new Set(["webfetch"]), endedAt: "t" });
  assert.equal(s.unusedPrompts.webfetch, 0);
  assert.equal(s.unusedSessions.webfetch, 0);
  assert.deepEqual(s.used, ["webfetch"]);
  // Even a later session where it is offered but unused cannot re-streak it into a proposal.
  s = accrueSession(s, { prompts: 100, offered: new Set(["webfetch"]), used: new Set(), endedAt: "t2" });
  assert.equal(candidates(s, policy()).length, 0);
});

test("non-use grows unusedPrompts by the session's prompts and unusedSessions by one", () => {
  let s = freshState("/proj");
  s = accrueSession(s, { prompts: 4, offered: new Set(["webfetch"]), used: new Set(), endedAt: "t1" });
  s = accrueSession(s, { prompts: 6, offered: new Set(["webfetch"]), used: new Set(), endedAt: "t2" });
  assert.equal(s.unusedPrompts.webfetch, 10);
  assert.equal(s.unusedSessions.webfetch, 2);
});

test("a tool not offered in a session neither streaks nor resets", () => {
  let s = stateWith(["webfetch", "generate_image"], {
    webfetch: { prompts: 10, sessions: 1 },
    generate_image: { prompts: 7, sessions: 1 },
  });
  s = accrueSession(s, { prompts: 3, offered: new Set(["webfetch"]), used: new Set(), endedAt: "t" });
  assert.equal(s.unusedPrompts.webfetch, 13);
  assert.equal(s.unusedSessions.webfetch, 2);
  assert.equal(s.unusedPrompts.generate_image, 7); // untouched: not offered, not used
  assert.equal(s.unusedSessions.generate_image, 1);
});

test("proposal path (a): evidence prompts across minSessions sessions", () => {
  const s = stateWith(["generate_image"], { generate_image: { prompts: 10, sessions: 2 } });
  const c = candidates(s, policy());
  assert.equal(c.length, 1);
  assert.equal(c[0]?.tool, "generate_image");
  assert.equal(c[0]?.reason, "evidence");
  // One prompt short, or one session short: no proposal.
  assert.equal(candidates(stateWith(["g"], { g: { prompts: 9, sessions: 2 } }), policy()).length, 0);
  assert.equal(candidates(stateWith(["g"], { g: { prompts: 10, sessions: 1 } }), policy()).length, 0);
});

test("proposal path (b): sessions alone, however short", () => {
  const s = stateWith(["generate_image"], { generate_image: { prompts: 1, sessions: 5 } });
  const c = candidates(s, policy());
  assert.equal(c.length, 1);
  assert.equal(c[0]?.reason, "sessions");
});

test("thresholds are configurable and fall back to TE defaults", () => {
  const s = stateWith(["generate_image"], { generate_image: { prompts: 4, sessions: 2 } });
  assert.equal(candidates(s, policy()).length, 0);
  const c = candidates(s, { ...policy(), thresholds: { evidence: 4, minSessions: 2, sessions: 5, quietMinutes: 60 } });
  assert.equal(c.length, 1);
});

test("protected and used tools are never proposed", () => {
  let s = stateWith(["webfetch", "generate_image"], {
    webfetch: { prompts: 999, sessions: 99 },
    generate_image: { prompts: 999, sessions: 99 },
  });
  s.used = ["webfetch"];
  assert.deepEqual(candidates(s, policy()).map((c) => c.tool), ["generate_image"]);
  const p = { ...policy(), protected: ["generate_image"] };
  assert.deepEqual(candidates(s, p), []);
});

test("candidates are sorted and keyable", () => {
  const s = stateWith(["zeta", "alpha"], {
    zeta: { prompts: 10, sessions: 2 },
    alpha: { prompts: 10, sessions: 2 },
  });
  const c = candidates(s, policy());
  assert.deepEqual(c.map((x) => x.tool), ["alpha", "zeta"]);
  assert.equal(candidatesKey(c), "alpha,zeta");
});