#!/usr/bin/env node
// Interactive, non-destructive MCP setup helper.
//
//   npm run mcp:setup                 # show the exact changes, then ask
//   npm run mcp:setup -- --dry-run    # show only
//   npm run mcp:setup -- --yes        # apply project configs without prompting
//
// It writes only project-local config files (.mcp.json, .cursor/mcp.json) and a
// 0600 key file. It never overwrites an existing `recall` server entry and never
// edits a global agent config unless you explicitly pass --write-codex and
// confirm. Secrets are never printed or placed in client config files.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { resolveProject, projectRoot } = require("../lib/mcp/project");

const REPO = path.join(__dirname, "..");
const KEY_CLI = path.join(__dirname, "key-cli.js");
const SERVER_PATH = path.join(REPO, "scripts", "mcp-server.js");
const DEFAULT_KEY_FILE = path.join(os.homedir(), ".recall", "mcp.key");
const DEFAULT_URL = "http://127.0.0.1:6767";

function parseArgs(argv) {
  const args = {
    yes: false,
    dryRun: false,
    claude: false,
    cursor: false,
    writeCodex: false,
    createKey: true,
    help: false,
    project: null,
    tenant: process.env.RECALL_TENANT || "local",
    keyFile: process.env.RECALL_API_KEY_FILE || DEFAULT_KEY_FILE,
    url: process.env.RECALL_URL || DEFAULT_URL,
    dataDir: process.env.DATA_DIR || path.join(REPO, "data"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--claude") args.claude = true;
    else if (a === "--cursor") args.cursor = true;
    else if (a === "--write-codex") args.writeCodex = true;
    else if (a === "--no-create-key") args.createKey = false;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a.startsWith("--project=")) args.project = a.slice("--project=".length);
    else if (a === "--project") args.project = argv[++i];
    else if (a.startsWith("--tenant=")) args.tenant = a.slice("--tenant=".length);
    else if (a === "--tenant") args.tenant = argv[++i];
    else if (a.startsWith("--key-file=")) args.keyFile = a.slice("--key-file=".length);
    else if (a === "--key-file") args.keyFile = argv[++i];
    else if (a.startsWith("--url=")) args.url = a.slice("--url=".length);
    else if (a === "--url") args.url = argv[++i];
    else if (a.startsWith("--data-dir=")) args.dataDir = a.slice("--data-dir=".length);
    else if (a === "--data-dir") args.dataDir = argv[++i];
    else {
      console.error(`unknown option: ${a}`);
      process.exitCode = 1;
      args.help = true;
    }
  }
  if (!args.claude && !args.cursor) {
    args.claude = true;
    args.cursor = true;
  }
  return args;
}

function usage() {
  console.log(`usage: npm run mcp:setup -- [options]

Options:
  --dry-run          print the exact changes and exit
  --yes, -y          apply without prompting (still never overwrites)
  --claude           write .mcp.json (Claude Code / other clients)
  --cursor           write .cursor/mcp.json (Cursor)
  --write-codex      append [mcp_servers.recall] to ~/.codex/config.toml
  --project <name>   project namespace (default: RECALL_PROJECT/.recall-project/git root)
  --tenant <id>      tenant for a newly created key (default: local)
  --key-file <path>  key file (default: ${DEFAULT_KEY_FILE})
  --url <url>        Recall API URL (default: ${DEFAULT_URL})
  --data-dir <path>  DATA_DIR for key creation (default: ./data)
  --no-create-key    never create/copy a key; only write configs

Without --claude/--cursor, both project configs are proposed.`);
}

function maskKey(key) {
  if (!key) return "(none)";
  return key.length <= 10 ? "sm_…" : `${key.slice(0, 5)}…${key.slice(-4)}`;
}

function readJsonFile(file) {
  if (!fs.existsSync(file)) return { exists: false, value: {} };
  const raw = fs.readFileSync(file, "utf-8");
  try {
    return { exists: true, value: raw.trim() ? JSON.parse(raw) : {} };
  } catch (err) {
    throw new Error(`refusing to modify ${file}: it is not valid JSON (${err.message})`);
  }
}

function serverEntry({ project, keyFile, url, withType = false }) {
  const entry = {
    command: process.execPath,
    args: [SERVER_PATH],
    env: {
      RECALL_PROJECT: project,
      RECALL_API_KEY_FILE: keyFile,
      RECALL_URL: url,
    },
  };
  // Cursor requires an explicit transport for local command servers. Claude
  // Code infers stdio from `command`, so only Cursor gets the field.
  return withType ? { type: "stdio", ...entry } : entry;
}

function proposedConfig(entry) {
  return { mcpServers: { recall: entry } };
}

function mergeIntoConfig(file, entry) {
  const parsed = readJsonFile(file);
  if (parsed.value.mcpServers && parsed.value.mcpServers.recall) {
    return { status: "exists", file };
  }
  const next = parsed.value;
  next.mcpServers = next.mcpServers || {};
  next.mcpServers.recall = entry;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
  return { status: parsed.exists ? "merged" : "created", file };
}

function codexSnippet({ project, keyFile, url }) {
  return `[mcp_servers.recall]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(SERVER_PATH)}]
env = { RECALL_PROJECT = ${JSON.stringify(project)}, RECALL_API_KEY_FILE = ${JSON.stringify(
    keyFile
  )}, RECALL_URL = ${JSON.stringify(url)} }
# Codex gives optional MCP servers only about one second to finish the initial
# tool list, which can omit a local Node server on a cold start. Require it.
required = true
# Headless \`codex exec\` runs with approval policy "never" and may deny
# non-read-only MCP tools. Approve this local server's tools explicitly.
default_tools_approval_mode = "approve"`;
}

function appendCodex(snippet) {
  const codexConfig = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(codexConfig)) {
    const raw = fs.readFileSync(codexConfig, "utf-8");
    if (/^\s*\[mcp_servers\.recall\]/m.test(raw)) return { status: "exists", file: codexConfig };
    fs.appendFileSync(codexConfig, `\n${snippet}\n`, "utf-8");
    return { status: "appended", file: codexConfig };
  }
  fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
  fs.writeFileSync(codexConfig, `${snippet}\n`, "utf-8");
  return { status: "created", file: codexConfig };
}

function createKey({ dataDir, tenant, project }) {
  const res = spawnSync(
    process.execPath,
    [KEY_CLI, "create", "--tenant", tenant, "--container", project, "--name", "mcp", "--json"],
    {
      cwd: REPO,
      // Respect the user's STORAGE_BACKEND (SQLite default, JSON rollback).
      env: { ...process.env, DATA_DIR: dataDir },
      encoding: "utf-8",
    }
  );
  if (res.status !== 0) {
    throw new Error(
      `could not create an API key: ${(res.stderr || res.stdout || "").trim() || "key-cli failed"}`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error("key-cli returned an unexpected response");
  }
  if (!parsed.key) throw new Error("key-cli did not return a key");
  return parsed.key;
}

function writeKeyFile(file, key) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${key.trim()}\n`, { encoding: "utf-8", mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const readline = require("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function printChange(label, file, content) {
  console.log(`\n${label}: ${file}`);
  console.log("--- proposed content ---");
  console.log(content.trimEnd());
  console.log("--- end ---");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return usage();

  const info = resolveProject({ explicit: args.project });
  const project = info.project;
  const keyFile = path.resolve(args.keyFile.replace(/^~(?=$|\/)/, os.homedir()));
  const url = args.url;
  const cwd = process.cwd();
  const root = projectRoot(cwd);

  console.log(`Recall MCP setup — project "${project}" (${info.source})`);
  console.log(`  repository: ${REPO}`);
  console.log(`  project root: ${root}`);
  console.log(`  key file: ${keyFile}`);
  console.log(`  api url: ${url}`);

  let keyExists = fs.existsSync(keyFile) && fs.readFileSync(keyFile, "utf-8").trim().length > 0;
  let newKey = null;
  if (!keyExists && args.createKey) {
    if (process.env.RECALL_API_KEY) {
      newKey = process.env.RECALL_API_KEY.trim();
      console.log(`  key: will copy RECALL_API_KEY into the 0600 key file (${maskKey(newKey)})`);
    } else {
      console.log(`  key: none found; a new key will be created for tenant "${args.tenant}" (${maskKey("sm_new")})`);
    }
  } else if (!keyExists) {
    console.log("  key: MISSING (--no-create-key); tool calls will fail until configured");
  } else {
    console.log("  key: existing 0600 file will be used (value never printed)");
  }

  const claudeEntry = serverEntry({ project, keyFile, url });
  const cursorEntry = serverEntry({ project, keyFile, url, withType: true });
  const codex = codexSnippet({ project, keyFile, url });
  const targets = [];
  // Project-scoped client configs belong at the project root, not wherever the
  // helper happened to be launched from inside the repository.
  if (args.claude) targets.push({ file: path.join(root, ".mcp.json"), entry: claudeEntry });
  if (args.cursor)
    targets.push({ file: path.join(root, ".cursor", "mcp.json"), entry: cursorEntry });

  for (const { file, entry } of targets) {
    let existingRecall = false;
    try {
      const parsed = readJsonFile(file);
      existingRecall = Boolean(parsed.value.mcpServers && parsed.value.mcpServers.recall);
    } catch (err) {
      console.error(`\nERROR: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    printChange(
      existingRecall ? "SKIP (already configured)" : "Will write",
      file,
      JSON.stringify(proposedConfig(entry), null, 2)
    );
  }

  const codexPath = path.join(os.homedir(), ".codex", "config.toml");
  console.log(`\nCodex (manual by default): ${codexPath}`);
  console.log("--- proposed snippet ---");
  console.log(codex);
  console.log("--- end ---");
  if (args.writeCodex) console.log("  (--write-codex: will append this section after confirmation)");

  if (args.dryRun) {
    console.log("\nDry run: nothing written.");
    return;
  }

  if (!args.yes) {
    const ok = await confirm("\nApply these project-local changes? [y/N] ");
    if (!ok) {
      console.log("Aborted; nothing written. Re-run with --yes for non-interactive use.");
      process.exitCode = 1;
      return;
    }
  }

  if (!keyExists && args.createKey) {
    if (!newKey) {
      newKey = createKey({ dataDir: path.resolve(args.dataDir), tenant: args.tenant, project });
    }
    writeKeyFile(keyFile, newKey);
    keyExists = true;
    console.log(`\nAPI key written to ${keyFile} (mode 0600): ${maskKey(newKey)}`);
    console.log("The raw key is not printed; it stays in the file.");
  }

  for (const { file, entry } of targets) {
    const result = mergeIntoConfig(file, entry);
    if (result.status === "exists") {
      console.log(`Kept existing recall entry in ${file}`);
    } else {
      console.log(`${result.status === "created" ? "Created" : "Merged"} ${file}`);
    }
  }

  if (args.writeCodex) {
    const result = appendCodex(codex);
    console.log(
      result.status === "exists"
        ? `Kept existing [mcp_servers.recall] in ${result.file}`
        : `Updated ${result.file} (${result.status})`
    );
  } else {
    console.log(`Codex: append the snippet above to ${codexPath} manually, or re-run with --write-codex.`);
  }

  console.log("\nNext steps:");
  console.log("  1. Start the backend: npm run dev");
  console.log("  2. Verify:            npm run mcp:doctor");
  console.log("  3. Restart the MCP client (Claude Code / Cursor / Codex) so it reloads the config.");
  console.log(`  4. In the client, ask it to search Recall for project "${project}".`);
}

main().catch((err) => {
  console.error(`mcp setup failed: ${(err && err.message) || err}`);
  process.exitCode = 1;
});