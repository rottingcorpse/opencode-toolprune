import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePattern, matchesAny } from "../src/match.ts";

test("exact names match only themselves", () => {
  const m = compilePattern("webfetch");
  assert.ok(m("webfetch"));
  assert.ok(!m("webfetchx"));
  assert.ok(!m("xwebfetch"));
  assert.ok(!m("WebFetch"));
});

test("* matches zero or more characters, including slashes", () => {
  const m = compilePattern("mcp__*");
  assert.ok(m("mcp__"));
  assert.ok(m("mcp__github"));
  assert.ok(m("mcp__github__create_issue"));
  assert.ok(!m("github__create_issue"));
  assert.ok(!m("xmcp__github"));
});

test("? matches exactly one character", () => {
  const m = compilePattern("tool?");
  assert.ok(m("tool1"));
  assert.ok(!m("tool"));
  assert.ok(!m("tool12"));
});

test("regex metacharacters in patterns are literal", () => {
  const m = compilePattern("a.b");
  assert.ok(m("a.b"));
  assert.ok(!m("axb"));
  const g = compilePattern("a.*b");
  assert.ok(g("a.anything b"));
  assert.ok(!g("axb")); // the `.` stays literal: a, then ".", then anything, then b
});

test("matchesAny over a list", () => {
  const patterns = ["bash", "mcp__internal__*"];
  assert.ok(matchesAny("bash", patterns));
  assert.ok(matchesAny("mcp__internal__x", patterns));
  assert.ok(!matchesAny("mcp__public__x", patterns));
});