#!/usr/bin/env node
// Recall MCP server (stdio).
//
// Lifecycle:
//   1. `npm run dev` (or `npm start`) runs the Recall HTTP service on loopback.
//   2. Each MCP client launches this process and speaks JSON-RPC over stdin/stdout.
//   3. This process only talks to the running service over its authenticated API,
//      so there is exactly one SQLite writer and one embedding initialization.
//
// stdout is reserved for the MCP protocol. Every diagnostic goes to stderr.

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const pkg = require("../package.json");
const { loadConfig } = require("../lib/mcp/config");
const { RecallClient } = require("../lib/mcp/recall-client");
const { registerRecallTools } = require("../lib/mcp/tools");

const INSTRUCTIONS =
  "Recall is the user's shared, local, long-term project memory. Search it before substantial work " +
  "(architecture, previous decisions, blockers, task status), and save concise verified decisions after " +
  "meaningful work. Always scope to the current project. Never store credentials, tokens, private keys, " +
  "entire files or raw logs. Exact duplicate memories are deduplicated; use recall_update_memory to revise " +
  "stale information instead of creating contradictory records. Only claim a memory was saved when the " +
  "tool result confirms it.";

function log(message) {
  // stderr only: stdout is the MCP transport.
  console.error(`[recall-mcp] ${message}`);
}

async function main() {
  const config = loadConfig();
  for (const warning of config.warnings) log(`warning: ${warning}`);

  const client = new RecallClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs,
    allowRemote: config.allowRemote,
  });

  const server = new McpServer(
    { name: "recall", version: pkg.version || "0.0.0" },
    { instructions: INSTRUCTIONS }
  );

  registerRecallTools(server, {
    client,
    defaults: {
      project: config.project,
      allowedRoots: config.allowedRoots,
      maxUploadBytes: config.maxUploadBytes,
    },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  log(
    `ready · project=${config.project} (${config.projectSource}) · api=${config.baseUrl} · auth=${
      config.apiKey ? config.keySource : "missing"
    }`
  );
  if (!config.apiKey) {
    log("no API key: tool calls will fail until RECALL_API_KEY or RECALL_API_KEY_FILE is configured");
  }

  let closing = false;
  async function shutdown(reason) {
    if (closing) return;
    closing = true;
    log(`shutting down (${reason})`);
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref();
    try {
      await server.close();
    } catch {
      /* best-effort: the transport may already be closed */
    }
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.stdin.on("end", () => shutdown("stdin closed"));
  process.stdout.on("error", () => shutdown("stdout closed"));

  process.on("uncaughtException", (err) => {
    log(`uncaught exception: ${(err && err.message) || err}`);
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    log(`unhandled rejection: ${(err && err.message) || err}`);
    process.exit(1);
  });
}

main().catch((err) => {
  log(`startup failed: ${(err && err.message) || err}`);
  process.exit(1);
});