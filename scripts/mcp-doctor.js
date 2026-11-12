#!/usr/bin/env node
// Diagnose the local MCP integration: backend reachability, API key, project
// resolution, allowed roots and the tool catalog. Prints no secret values.
//
//   npm run mcp:doctor
//   npm run mcp:doctor -- --json

const { loadConfig } = require("../lib/mcp/config");
const { RecallClient } = require("../lib/mcp/recall-client");
const { MCP_TOOLS } = require("../lib/mcp/catalog");

function parseArgs(argv) {
  return {
    json: argv.includes("--json"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

async function diagnose() {
  const config = loadConfig();
  const report = {
    apiUrl: config.baseUrl,
    project: config.project,
    projectSource: config.projectSource,
    projectRoot: config.projectRoot,
    projectFile: config.projectFile,
    apiKey: { configured: Boolean(config.apiKey), source: config.keySource, file: config.keyFile },
    allowedRoots: config.allowedRoots,
    maxUploadBytes: config.maxUploadBytes,
    warnings: config.warnings.slice(),
    tools: MCP_TOOLS.map((t) => t.name),
    backend: null,
    whoami: null,
    projects: null,
  };

  const client = new RecallClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs,
    allowRemote: config.allowRemote,
  });

  try {
    const health = await client.health();
    report.backend = { ok: true, status: health.status, version: health.version };
  } catch (err) {
    report.backend = { ok: false, error: err.message };
  }

  if (config.apiKey) {
    try {
      report.whoami = await client.whoami();
    } catch (err) {
      report.whoami = { error: err.message };
    }
    try {
      report.projects = await client.listProjects();
    } catch (err) {
      report.projects = { error: err.message };
    }
  }

  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: npm run mcp:doctor [-- --json]");
    return;
  }
  const report = await diagnose();
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("Recall MCP doctor");
    console.log(`  api:            ${report.apiUrl}`);
    console.log(
      `  backend:        ${
        report.backend.ok ? `ok (version ${report.backend.version})` : `FAILED — ${report.backend.error}`
      }`
    );
    console.log(`  project:        ${report.project} (${report.projectSource})`);
    if (report.projectFile) console.log(`  project file:   ${report.projectFile}`);
    console.log(
      `  api key:        ${report.apiKey.configured ? `configured (${report.apiKey.source})` : "MISSING"}`
    );
    console.log(`  key file:       ${report.apiKey.file}`);
    console.log(`  allowed roots:  ${report.allowedRoots.join(", ")}`);
    console.log(`  tools:          ${report.tools.join(", ")}`);
    if (report.whoami && !report.whoami.error) {
      console.log(`  tenant:         ${report.whoami.tenantId}`);
      console.log(`  default space:  ${report.whoami.containerTag}`);
    } else if (report.whoami && report.whoami.error) {
      console.log(`  tenant:         FAILED — ${report.whoami.error}`);
    }
    if (Array.isArray(report.projects)) {
      console.log(`  projects:       ${report.projects.length ? report.projects.join(", ") : "(none yet)"}`);
    } else if (report.projects && report.projects.error) {
      console.log(`  projects:       FAILED — ${report.projects.error}`);
    }
    for (const warning of report.warnings) console.log(`  warning:        ${warning}`);
    console.log("");
    console.log("If the backend is not reachable, run `npm run dev` in this repository first.");
  }

  // A reachable backend with no usable key is still a failed setup: tool calls
  // would fail. Report that as a non-zero exit so this is automation-friendly.
  const authFailed =
    report.apiKey.configured &&
    ((report.whoami && report.whoami.error) || (report.projects && report.projects.error));
  const failed = !report.backend.ok || !report.apiKey.configured || Boolean(authFailed);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`mcp doctor failed: ${(err && err.message) || err}`);
  process.exitCode = 1;
});