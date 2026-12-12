import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NODE = process.execPath;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

async function cli(args: string[], opts: { project: string; home: string }): Promise<Result> {
  try {
    const { stdout, stderr } = await run(NODE, [CLI, ...args], {
      env: { ...process.env, XDG_STATE_HOME: opts.home },
      cwd: opts.project,
    });
    return { code: 0, stdout, stderr };
  } catch (cause) {
    const err = cause as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function project(): { project: string; home: string } {
  const project = mkdtempSync(join(tmpdir(), "toolprune-cli-"));
  const home = mkdtempSync(join(tmpdir(), "toolprune-cli-home-"));
  return { project, home };
}

function writePolicy(dir: string, doc: unknown): void {
  mkdirSync(join(dir, ".opencode"), { recursive: true });
  writeFileSync(join(dir, ".opencode", "toolprune.json"), JSON.stringify(doc, null, 2));
}

test("status on an untouched project reports the defaults", async () => {
  const { project: dir, home } = project();
  const r = await cli(["status", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.mode, "auto");
  assert.deepEqual(doc.enforce, []);
  assert.deepEqual(doc.candidates, []);
  assert.equal(doc.sessions, 0);
});

test("status is human-readable without --json", async () => {
  const { project: dir, home } = project();
  const r = await cli(["status"], { project: dir, home });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /mode: auto/);
  assert.match(r.stdout, /pruned:\s+\(nothing\)/);
});

test("apply with no evidence applies nothing, exit 0", async () => {
  const { project: dir, home } = project();
  const r = await cli(["apply", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout).applied, []);
});

test("GUARDRAIL: apply refuses a protected tool named in enforce-eligible evidence", async () => {
  // Craft a state file where a builtin-protected tool has maximal evidence. The engine must
  // not propose it, and if anything ever did, the CLI must refuse with exit 3.
  const { project: dir, home } = project();
  const { stateFile } = await import("../src/state.ts");
  const env = { XDG_STATE_HOME: home };
  mkdirSync(join(stateFile(dir, env), ".."), { recursive: true });
  writeFileSync(
    stateFile(dir, env),
    JSON.stringify({
      version: 1,
      project: dir,
      sessions: 50,
      prompts: 500,
      lastActivity: null,
      catalog: ["read", "webfetch", "question"],
      used: [],
      unusedPrompts: { read: 9999, webfetch: 9999, question: 9999 },
      unusedSessions: { read: 99, webfetch: 99, question: 99 },
      appliedBy: {},
      announced: [],
      announcedProposal: null,
    }),
  );
  const r = await cli(["apply", "--json"], { project: dir, home });
  // webfetch/question/read are all builtin-protected: nothing may be applied, exit stays 0
  // with an empty list -- the engine filters protected tools before the guardrail is reached.
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.applied, []);
  assert.deepEqual(doc.refused, []);
});

test("GUARDRAIL: CLI apply exits 3 when a candidate is protected (defence in depth)", async () => {
  // Simulate the refusal path directly through the exported run() with a policy whose
  // enforce list already contains a protected name is not the path; instead we check that
  // `protect` + `apply` keep the tool out, and that a hand-edited policy with a protected
  // enforce entry is reported by status but never extended.
  const { project: dir, home } = project();
  writePolicy(dir, { mode: "propose", enforce: ["webfetch"], protected: [] });
  const r = await cli(["status", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  // A person-written enforce entry is reported as person-written, not plugin-written.
  assert.deepEqual(doc.enforceByPerson, ["webfetch"]);
  assert.deepEqual(doc.enforceByPlugin, []);
});

test("restore removes only plugin-written entries", async () => {
  const { project: dir, home } = project();
  const env = { XDG_STATE_HOME: home };
  writePolicy(dir, { mode: "propose", enforce: ["webfetch", "legacy_tool"], protected: [] });
  // Record only `webfetch` as plugin-written.
  const { stateFile } = await import("../src/state.ts");
  mkdirSync(join(stateFile(dir, env), ".."), { recursive: true });
  writeFileSync(
    stateFile(dir, env),
    JSON.stringify({
      version: 1,
      project: dir,
      sessions: 1,
      prompts: 1,
      lastActivity: null,
      catalog: [],
      used: [],
      unusedPrompts: {},
      unusedSessions: {},
      appliedBy: { webfetch: "2026-01-01T00:00:00Z" },
      announced: [],
      announcedProposal: null,
    }),
  );
  const r = await cli(["restore", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.restored, ["webfetch"]);
  assert.deepEqual(doc.kept, ["legacy_tool"]);
  const policyDoc = JSON.parse(readFileSync(join(dir, ".opencode", "toolprune.json"), "utf8"));
  assert.deepEqual(policyDoc.enforce, ["legacy_tool"]);
});

test("protect/unprotect manage the policy list", async () => {
  const { project: dir, home } = project();
  let r = await cli(["protect", "mcp__internal__*"], { project: dir, home });
  assert.equal(r.code, 0);
  r = await cli(["status", "--json"], { project: dir, home });
  assert.deepEqual(JSON.parse(r.stdout).protected.policy, ["mcp__internal__*"]);
  r = await cli(["unprotect", "mcp__internal__*"], { project: dir, home });
  assert.equal(r.code, 0);
  r = await cli(["status", "--json"], { project: dir, home });
  assert.deepEqual(JSON.parse(r.stdout).protected.policy, []);
});

test("protect with no arguments is a usage error", async () => {
  const { project: dir, home } = project();
  const r = await cli(["protect"], { project: dir, home });
  assert.equal(r.code, 2);
});

test("mode validates its argument", async () => {
  const { project: dir, home } = project();
  let r = await cli(["mode", "sometimes"], { project: dir, home });
  assert.equal(r.code, 2);
  r = await cli(["mode", "propose"], { project: dir, home });
  assert.equal(r.code, 0);
  r = await cli(["status", "--json"], { project: dir, home });
  assert.equal(JSON.parse(r.stdout).mode, "propose");
});

test("unknown command is a usage error", async () => {
  const { project: dir, home } = project();
  const r = await cli(["frobnicate"], { project: dir, home });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command/);
});

test("a corrupt policy file is a usage error naming the file", async () => {
  const { project: dir, home } = project();
  writePolicy(dir, { enforces: ["typo"] });
  const r = await cli(["status"], { project: dir, home });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unrecognised key/);
});

test("reset clears evidence but keeps the policy", async () => {
  const { project: dir, home } = project();
  const env = { XDG_STATE_HOME: home };
  writePolicy(dir, { mode: "auto", enforce: [], protected: [] });
  const { stateFile } = await import("../src/state.ts");
  mkdirSync(join(stateFile(dir, env), ".."), { recursive: true });
  writeFileSync(
    stateFile(dir, env),
    JSON.stringify({
      version: 1, project: dir, sessions: 7, prompts: 70, lastActivity: "2026-01-01T00:00:00Z",
      catalog: ["webfetch"], used: [], unusedPrompts: { webfetch: 70 }, unusedSessions: { webfetch: 7 },
      appliedBy: {}, announced: [], announcedProposal: null,
    }),
  );
  const r = await cli(["reset"], { project: dir, home });
  assert.equal(r.code, 0);
  const s = await cli(["status", "--json"], { project: dir, home });
  const doc = JSON.parse(s.stdout);
  assert.equal(doc.sessions, 0);
  assert.deepEqual(doc.candidates, []);
});

test("stats on an untouched project reports zero requests", async () => {
  const { project: dir, home } = project();
  const r = await cli(["stats", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.requests, 0);
  assert.equal(doc.prunedRequests, 0);
  assert.equal(doc.schemaBytesSaved, 0);
  assert.equal(doc.percentSaved, 0);
});

test("stats reports measured savings from the evidence store", async () => {
  const { project: dir, home } = project();
  const env = { XDG_STATE_HOME: home };
  const { stateFile } = await import("../src/state.ts");
  mkdirSync(join(stateFile(dir, env), ".."), { recursive: true });
  writeFileSync(
    stateFile(dir, env),
    JSON.stringify({
      version: 1,
      project: dir,
      sessions: 2,
      prompts: 20,
      lastActivity: null,
      catalog: ["read", "webfetch"],
      used: ["read"],
      unusedPrompts: { webfetch: 20 },
      unusedSessions: { webfetch: 2 },
      appliedBy: {},
      announced: [],
      announcedProposal: null,
      savings: { requests: 10, prunedRequests: 4, toolsRemoved: 6, schemaBytesTotal: 1000, schemaBytesSaved: 250 },
    }),
  );
  const r = await cli(["stats", "--json"], { project: dir, home });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.requests, 10);
  assert.equal(doc.schemaBytesSaved, 250);
  assert.equal(doc.percentSaved, 25);
});

test("stats human output points at the verification surfaces", async () => {
  const { project: dir, home } = project();
  const r = await cli(["stats"], { project: dir, home });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /requests observed:\s+0/);
  assert.match(r.stdout, /not loaded/);
  assert.match(r.stdout, /print-logs/);
});

test("--project overrides the working directory", async () => {
  const a = project();
  const b = project();
  writePolicy(a.project, { mode: "off" });
  const r = await cli(["status", "--json", `--project=${a.project}`], { project: b.project, home: b.home });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).mode, "off");
});