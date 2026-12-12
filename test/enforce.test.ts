import { test } from "node:test";
import assert from "node:assert/strict";
import { applyToContext, prunedFrom } from "../src/enforce.ts";
import { defaultPolicy } from "../src/policy.ts";
import type { SessionContextEvent } from "../src/api.ts";

const policy = () => defaultPolicy();

function tools(...names: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const n of names) out[n] = { description: `the ${n} tool`, input: { type: "object" } };
  return out;
}

// `generate_image` and `mcp__demo__*` stand for the prunable surface: optional generators and
// MCP servers' tools. `read`/`bash`/`webfetch` are builtin-protected and appear only as
// names that must survive.

test("prunedFrom removes enforce names present in the request", () => {
  const t = tools("read", "generate_image", "mcp__demo__search");
  const r = prunedFrom(t, ["generate_image", "mcp__demo__search"], policy());
  assert.deepEqual(r.removed.sort(), ["generate_image", "mcp__demo__search"]);
  assert.deepEqual(r.absent, []);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(Object.keys(t).sort(), ["read"]);
});

test("prunedFrom reports absent names and never fails on them", () => {
  const t = tools("read");
  const r = prunedFrom(t, ["generate_image", "nonexistent_tool"], policy());
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.absent.sort(), ["generate_image", "nonexistent_tool"]);
});

test("GUARDRAIL: protected tools are refused, never removed", () => {
  const t = tools("read", "bash", "webfetch", "generate_image");
  // Even an enforce list that names protected tools cannot remove them.
  const r = prunedFrom(t, ["read", "bash", "webfetch", "mcp__x__*", "generate_image"], policy());
  assert.deepEqual(r.removed, ["generate_image"]);
  assert.deepEqual(r.refused.sort(), ["bash", "read", "webfetch"]);
  // A glob in `enforce` matches nothing (globs live in `protected`): it is simply absent.
  assert.deepEqual(r.absent, ["mcp__x__*"]);
  assert.deepEqual(Object.keys(t).sort(), ["bash", "read", "webfetch"]); // protected remain
});

test("GUARDRAIL: policy-protected patterns are refused too", () => {
  const t = tools("mcp__internal__a", "mcp__public__b");
  const p = { ...policy(), protected: ["mcp__internal__*"] };
  const r = prunedFrom(t, ["mcp__internal__a", "mcp__public__b"], p);
  assert.deepEqual(r.removed, ["mcp__public__b"]);
  assert.deepEqual(r.refused, ["mcp__internal__a"]);
  assert.ok("mcp__internal__a" in t);
});

test("applyToContext prunes the event's tool map in place", () => {
  const event = {
    sessionID: "s1",
    agent: "build",
    model: { providerID: "p", id: "m" },
    system: [],
    messages: [],
    options: {},
    tools: tools("read", "generate_image"),
  } as SessionContextEvent;
  const result = applyToContext(event, policy(), ["generate_image"]);
  assert.deepEqual(result.removed, ["generate_image"]);
  assert.deepEqual(Object.keys(event.tools), ["read"]);
});

test("applyToContext measures the bytes saved and the bytes carried", () => {
  const event = {
    sessionID: "s1",
    agent: "build",
    model: { providerID: "p", id: "m" },
    system: [],
    messages: [],
    options: {},
    tools: tools("read", "generate_image"),
  } as SessionContextEvent;
  const result = applyToContext(event, policy(), ["generate_image"]);
  // The total is measured before deletion: what the request would have carried.
  assert.ok(result.totalBytes > 0);
  assert.ok(result.removedBytes > 0);
  assert.ok(result.removedBytes < result.totalBytes);
  // read stays, so the saved share is exactly generate_image's serialized entry.
  const prunedBytes = JSON.stringify(tools("generate_image").generate_image).length;
  assert.equal(result.removedBytes, prunedBytes);
});

test("applyToContext fails open on malformed events", () => {
  const broken = [null, undefined, {}, { tools: null }, { tools: "nope" }, { tools: [] }];
  for (const event of broken) {
    const result = applyToContext(event as unknown as SessionContextEvent, policy(), ["generate_image"]);
    assert.deepEqual(result.removed, []);
    assert.equal(result.totalBytes, 0);
  }
});

test("applyToContext leaves the system prompt and messages alone", () => {
  const event = {
    sessionID: "s1",
    agent: "build",
    model: { providerID: "p", id: "m" },
    system: [{ type: "text", text: "keep me" }],
    messages: [{ role: "user" }],
    options: {},
    tools: tools("generate_image"),
  } as SessionContextEvent;
  applyToContext(event, policy(), ["generate_image"]);
  assert.equal(event.system.length, 1);
  assert.equal(event.messages.length, 1);
});