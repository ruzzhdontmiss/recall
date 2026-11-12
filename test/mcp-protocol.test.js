// MCP protocol surface: initialize, discovery, schema rejection, stdout purity
// and clean shutdown. Uses the real stdio server and SDK client.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("node:child_process");
const { mkTmp, rm, createKey, sleep } = require("./_support");
const { REPO, MCP_SERVER, startBackend, startMcp, callTool, textOf } = require("./_mcp");

const EXPECTED_TOOLS = [
  "recall_search",
  "recall_remember",
  "recall_forget",
  "recall_list_projects",
  "recall_get_memory",
  "recall_update_memory",
  "recall_add_document",
];

let dir;
let backend;
let key;
let mcp;

before(async () => {
  dir = mkTmp("recall-mcp-protocol-");
  key = createKey(dir, { tenant: "protocol", container: "proto" });
  backend = await startBackend({ dir });
  mcp = await startMcp({ port: backend.port, key, project: "proto", name: "protocol-client" });
});

after(async () => {
  if (mcp) await mcp.close();
  if (backend) await backend.stop();
  rm(dir);
});

test("initializes and exposes the documented tools with descriptions and schemas", async () => {
  const { tools } = await mcp.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...EXPECTED_TOOLS].sort());
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 20, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, "object", `${tool.name} must have an object input schema`);
  }
  const byName = new Map(tools.map((t) => [t.name, t]));

  assert.ok(byName.get("recall_search").inputSchema.required.includes("query"));
  assert.ok(byName.get("recall_remember").inputSchema.required.includes("content"));
  assert.ok(byName.get("recall_forget").inputSchema.required.includes("id"));
  assert.deepEqual(byName.get("recall_list_projects").inputSchema.required || [], []);

  // Annotations drive client approval policy. Codex's headless "auto" mode in
  // particular distinguishes read-only from write tools, so keep them accurate.
  assert.equal(byName.get("recall_search").annotations.readOnlyHint, true);
  assert.equal(byName.get("recall_list_projects").annotations.readOnlyHint, true);
  assert.equal(byName.get("recall_remember").annotations.readOnlyHint, false);
  assert.equal(byName.get("recall_remember").annotations.destructiveHint, false);
  assert.equal(byName.get("recall_forget").annotations.destructiveHint, true);
});

test("invalid input is rejected with a protocol error and the server stays usable", async () => {
  const missing = await callTool(mcp.client, "recall_search", {});
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /query/i);

  const badId = await callTool(mcp.client, "recall_get_memory", { id: "not/a/real/id" });
  assert.equal(badId.isError, true);
  assert.match(textOf(badId), /memory id/i);

  const badCategory = await callTool(mcp.client, "recall_remember", {
    content: "A decision",
    category: "not_a_category",
  });
  assert.equal(badCategory.isError, true);
  assert.match(textOf(badCategory), /category/i);

  // A validation error must not take the server down.
  const list = await callTool(mcp.client, "recall_list_projects", {});
  assert.notEqual(list.isError, true);
});

test("unknown ids return actionable errors, never a crash", async () => {
  const result = await callTool(mcp.client, "recall_get_memory", { id: "doesnotexist" });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /not found/i);
});

test("stdout carries only JSON-RPC protocol lines", async () => {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd: REPO,
    env: {
      ...process.env,
      RECALL_URL: backend.base,
      RECALL_API_KEY: key,
      RECALL_PROJECT: "proto",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c.toString();
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString();
  });

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "raw-protocol-test", version: "1.0.0" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

  const parsedIds = () =>
    stdout
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l).id;
        } catch {
          return null;
        }
      });
  for (let i = 0; i < 200 && !parsedIds().includes(2); i++) await sleep(25);
  child.stdin.end();
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 10000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const lines = stdout.split("\n").filter((l) => l.trim());
  assert.ok(lines.length >= 2, "expected at least the initialize and tools/list responses");
  const messages = [];
  for (const line of lines) {
    let parsed;
    assert.doesNotThrow(() => {
      parsed = JSON.parse(line);
    }, `stdout line is not JSON: ${line.slice(0, 200)}`);
    assert.equal(parsed.jsonrpc, "2.0", "every stdout line must be a JSON-RPC message");
    messages.push(parsed);
  }
  assert.ok(messages.some((m) => m.id === 1));
  assert.ok(messages.some((m) => m.id === 2));
  assert.ok(!stdout.includes("[recall-mcp]"), "diagnostics must never reach stdout");
  assert.match(stderr, /\[recall-mcp\] ready/);
  assert.ok(!stderr.includes(key), "stderr must never contain the API key");
});

test("client close terminates the server process cleanly", async () => {
  const extra = await startMcp({
    port: backend.port,
    key,
    project: "proto",
    name: "close-test-client",
  });
  const pid = extra.transport.pid;
  assert.ok(pid);
  await extra.client.listTools();
  await extra.close();
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(25);
  }
  assert.fail(`MCP server pid ${pid} did not exit after client close`);
});

test("a missing API key produces an actionable tool error, not a stdout crash", async () => {
  const noKey = await startMcp({
    port: backend.port,
    key: "",
    project: "proto",
    name: "no-key-client",
    env: { RECALL_API_KEY_FILE: path.join(os.tmpdir(), "recall-definitely-missing.key") },
  });
  try {
    const result = await callTool(noKey.client, "recall_search", { query: "anything" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /No Recall API key configured|mcp:setup/i);
  } finally {
    await noKey.close();
  }
});