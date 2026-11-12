// Shared helpers for MCP integration tests.
//
// These tests are intentionally end-to-end: a real Recall backend child process
// plus one or more real stdio MCP client processes, exactly like Claude Code,
// Codex or Cursor would launch them.

const path = require("path");
const { spawn } = require("node:child_process");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { freePort, waitReady } = require("./_support");

const REPO = path.join(__dirname, "..");
const MCP_SERVER = path.join(REPO, "scripts", "mcp-server.js");

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve({ code: child && child.exitCode });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, signal: "SIGKILL" });
    }, 10000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.kill("SIGTERM");
  });
}

async function startBackend({ dir, env = {} } = {}) {
  const port = await freePort();
  let stderr = "";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: REPO,
    env: {
      ...process.env,
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "",
      DATA_DIR: dir,
      PORT: String(port),
      STORAGE_BACKEND: "sqlite",
      EMBEDDINGS_PROVIDER: "tfidf",
      EXTRACTION_PROVIDER: "regex",
      AUTH_MODE: "required",
      RATE_LIMIT_PER_MIN: "100000",
      RATE_LIMIT_EXPENSIVE_PER_MIN: "100000",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  await waitReady(port);
  return {
    child,
    port,
    base: `http://127.0.0.1:${port}`,
    stderr: () => stderr,
    stop: () => stopChild(child),
  };
}

async function startMcp({
  port,
  key,
  project,
  cwd = REPO,
  env = {},
  name = "recall-test-client",
} = {}) {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    cwd,
    env: {
      ...process.env,
      RECALL_URL: `http://127.0.0.1:${port}`,
      RECALL_API_KEY: key,
      RECALL_PROJECT: project,
      ...env,
    },
    stderr: "pipe",
  });
  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
  }
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    stderr: () => stderr,
    close: () => client.close(),
  };
}

function textOf(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

async function callTool(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

module.exports = {
  REPO,
  MCP_SERVER,
  startBackend,
  startMcp,
  stopChild,
  textOf,
  callTool,
};