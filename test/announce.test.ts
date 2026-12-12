import { test } from "node:test";
import assert from "node:assert/strict";
import { prunedNotice, proposalNotice, refusalMessage } from "../src/announce.ts";

test("prunedNotice names the tools and the way back", () => {
  const text = prunedNotice(["webfetch", "generate_image"]);
  assert.match(text, /webfetch, generate_image/);
  assert.match(text, /2 tools/);
  assert.match(text, /opencode-toolprune restore/);
  assert.match(text, /\.opencode\/toolprune\.json/);
});

test("prunedNotice is singular for one tool", () => {
  assert.match(prunedNotice(["webfetch"]), /1 tool not offered/);
});

test("proposalNotice names the tools and the approval command", () => {
  const text = proposalNotice([
    { tool: "webfetch", unusedPrompts: 12, unusedSessions: 3, reason: "evidence" },
  ]);
  assert.match(text, /webfetch/);
  assert.match(text, /opencode-toolprune apply/);
  assert.match(text, /propose/);
});

test("refusalMessage tells the model not to retry and how to undo", () => {
  const text = refusalMessage("webfetch");
  assert.match(text, /webfetch/);
  assert.match(text, /Do not retry/);
  assert.match(text, /opencode-toolprune restore/);
});