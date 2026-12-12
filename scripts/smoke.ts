/**
 * Live end-to-end smoke test: the real opencode, a mock model, and the real lever.
 *
 *   SMOKE=1 bash scripts/verify.sh     (or: node scripts/smoke.ts)
 *
 * What it proves, end to end, against the installed opencode:
 *
 *  1. the plugin loads from `.opencode/plugins/` without crashing the session;
 *  2. a tool in the policy's `enforce` list is absent from the tools array of every outgoing
 *     model request (the mock model server records what opencode actually sent);
 *  3. an unenforced tool is still offered (pruning is surgical, not a blanket cut);
 *  4. the session-start announcement reaches the model in the system prompt.
 *
 * The model is a mock OpenAI-compatible endpoint on a loopback port, so no API key, no network
 * model calls, and the recorded request bodies are the ground truth. Runs are adaptive: the
 * tool pruned in phase 2 is chosen from what phase 1 observed opencode offering, so the test
 * does not rot when a release adds or removes built-in tools.
 */

import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BUILTIN_PROTECTED } from "../src/evidence.ts";
import { defaultPolicy } from "../src/policy.ts";

const run = promisify(execFile);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 180_000;

interface CapturedRequest {
  tools: string[];
  systemText: string;
}

/** A mock OpenAI-compatible endpoint: records every request, answers with canned text. */
function startMock(): Promise<{ server: Server; port: number; requests: CapturedRequest[]; close: () => void }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* a probe we do not understand */
      }
      const tools = Array.isArray(parsed.tools)
        ? (parsed.tools as Array<{ function?: { name?: string }; name?: string }>)
            .map((t) => t.function?.name ?? t.name ?? "")
            .filter(Boolean)
        : [];
      const systemText = JSON.stringify(parsed.messages ?? []);
      requests.push({ tools, systemText });

      const stream = parsed.stream === true;
      if (stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const chunk = (obj: Record<string, unknown>) => `data: ${JSON.stringify(obj)}\n\n`;
        res.write(chunk({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] }));
        res.write(chunk({ choices: [{ delta: { content: "OK" }, finish_reason: null }] }));
        res.write(chunk({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock-1",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        server,
        port,
        requests,
        close: () => server.close(),
      });
    });
  });
}

async function opencodeRun(project: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  try {
    // opencode 2.4.5 resolves the project's opencode.json from the working directory; a
    // positional directory argument from elsewhere does not pick up custom providers.
    const { stderr } = await run(
      "opencode",
      ["run", "--standalone", "--print-logs", "--auto", "-m", "mock/mock-model", "Reply with exactly: OK"],
      { env, cwd: project, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    return { code: 0, stderr };
  } catch (cause) {
    const err = cause as { code?: number; stderr?: string };
    return { code: err.code ?? 1, stderr: err.stderr ?? "" };
  }
}

/** SMOKE_KEEP_LOGS=1 drops each phase's server log next to the script for inspection. */
function keepLog(phase: string, stderr: string): void {
  if (process.env.SMOKE_KEEP_LOGS === "1") {
    writeFileSync(join("/tmp/opencode", `smoke-keep-${phase}.log`), stderr);
  }
}

function writeProject(dir: string, port: number): void {
  mkdirSync(join(dir, ".opencode", "plugins", "toolprune"), { recursive: true });
  // The plugin directory re-exports the repository's entry; opencode loads it with Bun.
  writeFileSync(
    join(dir, ".opencode", "plugins", "toolprune", "index.ts"),
    `export { default } from ${JSON.stringify(join(REPO, "src", "index.ts"))};\n`,
  );
  // A one-tool MCP server, off Code Mode: its tool is offered individually (prunable), unlike
  // MCP tools reached through the `execute` entry. This gives phase 2 a surgical target, since
  // every built-in tool is builtin-protected.
  writeFileSync(join(dir, ".opencode", "mcp-smoke.mjs"), MCP_SERVER_SRC);
  writeFileSync(
    join(dir, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "mock/mock-model",
        providers: {
          mock: {
            package: "@opencode/ai/providers/openai-compatible",
            name: "Mock",
            settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "mock" },
            models: { "mock-model": { modelID: "mock-model", name: "Mock Model" } },
          },
        },
        mcp: {
          servers: {
            smoke: {
              type: "local",
              command: [process.execPath, join(dir, ".opencode", "mcp-smoke.mjs")],
              codemode: false,
              disabled: false,
            },
          },
        },
      },
      null,
      2,
    ),
  );
}

/** A minimal MCP stdio server: newline-delimited JSON-RPC, one tool, no dependencies. */
const MCP_SERVER_SRC = `// Generated by scripts/smoke.ts -- a minimal MCP server for the smoke test.
import { createInterface } from "node:readline";

const TOOL = {
  name: "demo_tool",
  description: "A demo tool used only by the opencode-toolprune smoke test.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "smoke-mcp", version: "1.0.0" },
      },
    });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
  } else if (method === "tools/call") {
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } });
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method: " + method } });
  }
  // Notifications carry no id and need no reply.
});
`;

function writePolicy(dir: string, enforce: string[]): void {
  mkdirSync(join(dir, ".opencode"), { recursive: true });
  writeFileSync(
    join(dir, ".opencode", "toolprune.json"),
    JSON.stringify({ ...defaultPolicy(), enforce }, null, 2),
  );
}

async function main(): Promise<number> {
  const failures: string[] = [];
  const project = mkdtempSync(join(tmpdir(), "toolprune-smoke-"));
  const stateHome = mkdtempSync(join(tmpdir(), "toolprune-smoke-state-"));
  // An isolated config dir keeps the machine's global plugins and instructions out of the run:
  // the smoke test must observe only this package's plugin.
  const configDir = mkdtempSync(join(tmpdir(), "toolprune-smoke-config-"));
  const env = {
    ...process.env,
    XDG_STATE_HOME: stateHome,
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_TOOLPRUNE_QUIET_MS: "10000",
  };
  const mock = await startMock();

  try {
    writeProject(project, mock.port);

    // Phase 1: no policy -- observe what opencode offers.
    const first = await opencodeRun(project, env);
    keepLog("phase1", first.stderr);
    if (first.code !== 0) {
      console.error(`phase 1: opencode run failed (exit ${first.code}):\n${first.stderr.slice(-2000)}`);
      return 1;
    }
    const offered = [...new Set(mock.requests.flatMap((r) => r.tools))].sort();
    console.log(`phase 1: opencode offered ${offered.length} tools: ${offered.join(", ") || "(none)"}`);
    if (offered.length === 0) {
      failures.push("phase 1: the model request carried no tools array at all");
    }

    // Choose the pruning target: something offered and not protected. The smoke project always
    // ships a one-tool MCP server (off Code Mode), so a missing target means the setup broke.
    const target = offered.find((tool) => !BUILTIN_PROTECTED.includes(tool));
    if (!target) {
      failures.push(
        `phase 2: no unprotected tool offered (the smoke MCP server did not load?): ${offered.join(", ") || "(none)"}`,
      );
    } else {
      // Phase 2: enforce the target; it must vanish from every request, the rest must stay.
      writePolicy(project, [target]);
      const before = mock.requests.length;
      const second = await opencodeRun(project, env);
      keepLog("phase2", second.stderr);
      if (second.code !== 0) {
        failures.push(`phase 2: opencode run failed (exit ${second.code}):\n${second.stderr.slice(-2000)}`);
      } else {
        const phase2 = mock.requests.slice(before);
        const offeredPhase2 = new Set(phase2.flatMap((r) => r.tools));
        if (offeredPhase2.has(target)) {
          failures.push(`phase 2: pruned tool "${target}" is still in the outgoing tools`);
        } else {
          console.log(`phase 2: pruned tool "${target}" is absent from ${phase2.length} requests`);
        }
        // Surgical pruning: every other tool offered in phase 1 must still be offered.
        const expected = offered.filter((tool) => tool !== target);
        const missing = expected.filter((tool) => !offeredPhase2.has(tool));
        if (missing.length > 0) {
          failures.push(`phase 2: pruning removed tools it should not have: ${missing.join(", ")}`);
        } else {
          console.log(`phase 2: the other ${expected.length} offered tools are untouched`);
        }
        // The announcement must reach the system prompt.
        const announced = phase2.some((r) => r.systemText.includes("opencode-toolprune"));
        if (!announced) {
          failures.push("phase 2: the session-start announcement is not in the system prompt");
        } else {
          console.log("phase 2: announcement reached the system prompt");
        }
      }
    }
  } finally {
    mock.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("SMOKE FAILED:");
    for (const failure of failures) console.error(`  - ${failure}`);
    return 1;
  }
  console.log("SMOKE OK");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (cause) => {
    console.error("SMOKE ERRORED:", cause);
    process.exit(1);
  },
);