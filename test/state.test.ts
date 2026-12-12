import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STATE_VERSION,
  coerceState,
  freshState,
  loadState,
  saveState,
  stateFile,
  stateRoot,
} from "../src/state.ts";

function envWith(home: string): NodeJS.ProcessEnv {
  return { XDG_STATE_HOME: home };
}

test("state root honours XDG_STATE_HOME, falls back to ~/.local/state", () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: "/x" }), "/x/opencode-toolprune");
  assert.equal(stateRoot({ XDG_STATE_HOME: "" }).includes(".local/state"), true);
});

test("state files are per project directory, collision-resistant", () => {
  const env = envWith("/x");
  const a = stateFile("/proj/a", env);
  const b = stateFile("/proj/b", env);
  assert.notEqual(a, b);
  assert.match(a, /projects\/[0-9a-f]{16}\.json$/);
});

test("fresh state is empty and versioned", () => {
  const s = freshState("/proj");
  assert.equal(s.version, STATE_VERSION);
  assert.equal(s.sessions, 0);
  assert.deepEqual(s.catalog, []);
  assert.deepEqual(s.unusedPrompts, {});
});

test("loadState on a missing file yields a fresh store", () => {
  const home = mkdtempSync(join(tmpdir(), "toolprune-state-"));
  const s = loadState("/proj", envWith(home));
  assert.equal(s.project, "/proj");
  assert.equal(s.sessions, 0);
});

test("saveState then loadState round-trips", () => {
  const home = mkdtempSync(join(tmpdir(), "toolprune-state-"));
  const env = envWith(home);
  const s = freshState("/proj");
  s.sessions = 3;
  s.catalog = ["read", "webfetch"];
  s.unusedPrompts = { webfetch: 42 };
  const file = saveState(s, env);
  const loaded = loadState("/proj", env);
  assert.equal(loaded.sessions, 3);
  assert.deepEqual(loaded.catalog, ["read", "webfetch"]);
  assert.equal(loaded.unusedPrompts.webfetch, 42);
  assert.ok(file.endsWith(".json"));
});

test("a corrupt store is discarded, not fatal", () => {
  const home = mkdtempSync(join(tmpdir(), "toolprune-state-"));
  const env = envWith(home);
  const file = stateFile("/proj", env);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "{ broken");
  const s = loadState("/proj", env);
  assert.equal(s.sessions, 0);
  assert.equal(s.project, "/proj");
});

test("a store from another schema version is discarded whole", () => {
  const s = coerceState({ version: STATE_VERSION + 1, sessions: 99 }, "/proj");
  assert.equal(s.sessions, 0);
});

test("coerceState repairs malformed fields", () => {
  const s = coerceState(
    {
      version: STATE_VERSION,
      project: "/proj",
      sessions: -5,
      catalog: ["ok", 42, null],
      unusedPrompts: { ok: 3, bad: "x" },
      appliedBy: { ok: "2026-01-01T00:00:00Z", bad: 7 },
    },
    "/proj",
  );
  assert.equal(s.sessions, 0);
  assert.deepEqual(s.catalog, ["ok"]);
  assert.deepEqual(s.unusedPrompts, { ok: 3 });
  assert.deepEqual(s.appliedBy, { ok: "2026-01-01T00:00:00Z" });
});

test("savings coerce field by field and default to zero", () => {
  const s = coerceState(
    {
      version: STATE_VERSION,
      savings: { requests: 10, prunedRequests: -1, schemaBytesTotal: "x", schemaBytesSaved: 250 },
    },
    "/proj",
  );
  assert.deepEqual(s.savings, {
    requests: 10,
    prunedRequests: 0,
    toolsRemoved: 0,
    schemaBytesTotal: 0,
    schemaBytesSaved: 250,
  });
  // A missing savings record is all zeros, never a crash.
  assert.deepEqual(coerceState({ version: STATE_VERSION }, "/proj").savings.requests, 0);
});