import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_THRESHOLDS,
  POLICY_REL,
  PolicyError,
  defaultPolicy,
  loadPolicy,
  savePolicy,
  serializePolicy,
  validatePolicy,
  isPolicyProtected,
} from "../src/policy.ts";

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), "toolprune-policy-"));
}

test("a missing policy file is the default policy", () => {
  const policy = loadPolicy(tempProject());
  assert.equal(policy.mode, "auto");
  assert.deepEqual(policy.enforce, []);
  assert.deepEqual(policy.protected, []);
  assert.deepEqual(policy.thresholds, DEFAULT_THRESHOLDS);
});

test("thresholds default to TokenEconomizer's values", () => {
  assert.equal(DEFAULT_THRESHOLDS.evidence, 10);
  assert.equal(DEFAULT_THRESHOLDS.minSessions, 2);
  assert.equal(DEFAULT_THRESHOLDS.sessions, 5);
  assert.equal(DEFAULT_THRESHOLDS.quietMinutes, 60);
});

test("a partial policy keeps defaults for omitted keys", () => {
  const policy = validatePolicy({ mode: "propose", enforce: ["webfetch"] });
  assert.equal(policy.mode, "propose");
  assert.deepEqual(policy.enforce, ["webfetch"]);
  assert.deepEqual(policy.thresholds, DEFAULT_THRESHOLDS);
});

test("enforce and protected are deduplicated and sorted", () => {
  const policy = validatePolicy({ enforce: ["b", "a", "b"], protected: ["z", "y", "z"] });
  assert.deepEqual(policy.enforce, ["a", "b"]);
  assert.deepEqual(policy.protected, ["y", "z"]);
});

test("unrecognised keys are errors, not silent defaults", () => {
  assert.throws(() => validatePolicy({ enforces: ["x"] }), PolicyError);
  assert.throws(() => validatePolicy({ thresholds: { evidance: 5 } }), PolicyError);
  assert.throws(() => validatePolicy({ mode: "yes" }), PolicyError);
});

test("malformed values are errors", () => {
  assert.throws(() => validatePolicy("nope"), PolicyError);
  assert.throws(() => validatePolicy([]), PolicyError);
  assert.throws(() => validatePolicy({ enforce: "webfetch" }), PolicyError);
  assert.throws(() => validatePolicy({ enforce: [""] }), PolicyError);
  assert.throws(() => validatePolicy({ enforce: [1] }), PolicyError);
  assert.throws(() => validatePolicy({ thresholds: { evidence: 0 } }), PolicyError);
  assert.throws(() => validatePolicy({ thresholds: { evidence: 1.5 } }), PolicyError);
  assert.throws(() => validatePolicy({ thresholds: { evidence: "10" } }), PolicyError);
});

test("save then load round-trips, atomically written", () => {
  const dir = tempProject();
  const policy: Parameters<typeof savePolicy>[1] = {
    mode: "propose",
    enforce: ["generate_image", "webfetch"],
    protected: ["mcp__internal__*"],
    thresholds: { ...DEFAULT_THRESHOLDS, evidence: 4 },
  };
  const file = savePolicy(dir, policy);
  assert.equal(file, join(dir, POLICY_REL));
  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(onDisk.enforce, ["generate_image", "webfetch"]);
  assert.equal(onDisk.thresholds.evidence, 4);
  // No temporary files left behind.
  assert.deepEqual(readdirSync(join(dir, ".opencode")).filter((f) => f.includes("tmp")), []);
  assert.deepEqual(loadPolicy(dir), policy);
});

test("a corrupt policy file is an error naming the file", () => {
  const dir = tempProject();
  mkdirSync(join(dir, ".opencode"), { recursive: true });
  writeFileSync(join(dir, POLICY_REL), "{ not json");
  assert.throws(() => loadPolicy(dir), (err: unknown) => {
    assert.ok(err instanceof PolicyError);
    assert.match(err.message, /invalid JSON/);
    assert.match(err.message, new RegExp("\\.opencode"));
    return true;
  });
});

test("isPolicyProtected honours patterns and exact names", () => {
  const policy = { ...defaultPolicy(), protected: ["mcp__internal__*", "legacy"] };
  assert.ok(isPolicyProtected("mcp__internal__search", policy));
  assert.ok(isPolicyProtected("legacy", policy));
  assert.ok(!isPolicyProtected("webfetch", policy));
});

test("serializePolicy is deterministic", () => {
  const policy = defaultPolicy();
  assert.equal(serializePolicy(policy), serializePolicy({ ...policy }));
  assert.ok(serializePolicy(policy).endsWith("\n"));
});