// Configuration for the local stdio MCP adapter.
//
// The adapter never stores or prints an API key. It accepts one from
// RECALL_API_KEY (preferred for process managers) or reads a 0600 key file
// (default ~/.recall/mcp.key). Client configs therefore point at a file path,
// not at a secret value.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { readConfig: readDocConfig } = require("../documents/config");
const { resolveProject } = require("./project");

const DEFAULT_URL = "http://127.0.0.1:6767";
const DEFAULT_KEY_FILE = path.join(os.homedir(), ".recall", "mcp.key");

function expandHome(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function readKeyFile(file) {
  const resolved = path.resolve(expandHome(file));
  if (!fs.existsSync(resolved)) {
    return { key: null, file: resolved, exists: false, insecure: false };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`RECALL_API_KEY_FILE is not a file: ${resolved}`);
  }
  const key = fs.readFileSync(resolved, "utf-8").trim();
  if (!key) {
    return { key: null, file: resolved, exists: true, insecure: false, empty: true };
  }
  // POSIX permissions: group/other must not have any access. We warn (rather
  // than fail) so a user can still run the adapter and fix the mode; the key is
  // never echoed.
  const insecure = process.platform !== "win32" && (stat.mode & 0o077) !== 0;
  return { key, file: resolved, exists: true, insecure };
}

function parseAllowedRoots(raw, fallback) {
  const values = String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const roots = values.length ? values : fallback;
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    const resolved = path.resolve(expandHome(root));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function parseTimeout(raw) {
  if (raw === undefined || String(raw).trim() === "") return 30000;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1000 || n > 120000) {
    throw new Error("invalid RECALL_MCP_TIMEOUT_MS (expected an integer 1000..120000)");
  }
  return n;
}

function loadConfig({ env = process.env, cwd = process.cwd() } = {}) {
  const warnings = [];
  const projectInfo = resolveProject({ cwd, env });

  let apiKey = env.RECALL_API_KEY ? String(env.RECALL_API_KEY).trim() : null;
  let keySource = apiKey ? "env" : null;
  let keyFile = path.resolve(expandHome(env.RECALL_API_KEY_FILE || DEFAULT_KEY_FILE));
  if (!apiKey) {
    const file = readKeyFile(keyFile);
    apiKey = file.key;
    keySource = apiKey ? "file" : null;
    keyFile = file.file;
    if (!file.exists) {
      warnings.push(
        `no API key configured: set RECALL_API_KEY or create ${file.file} ` +
          "(run `npm run mcp:setup`)"
      );
    } else if (file.empty) {
      warnings.push(`API key file ${file.file} is empty`);
    }
    if (file.insecure) {
      warnings.push(
        `API key file ${file.file} is readable by group/others; run: chmod 600 ${file.file}`
      );
    }
  }

  const docConfig = readDocConfig(env);
  // Default file access is the project root (git root, or cwd outside a repo).
  // That already contains the working directory; an unrelated cwd can never
  // silently widen the allowlist. Set RECALL_MCP_ALLOWED_ROOTS for more.
  const allowedRoots = parseAllowedRoots(env.RECALL_MCP_ALLOWED_ROOTS, [projectInfo.root]);
  const allowRemote = ["1", "true", "yes"].includes(
    String(env.RECALL_ALLOW_REMOTE || "").trim().toLowerCase()
  );

  return {
    baseUrl: String(env.RECALL_URL || DEFAULT_URL).trim(),
    apiKey,
    keySource,
    keyFile,
    project: projectInfo.project,
    projectSource: projectInfo.source,
    projectRoot: projectInfo.root,
    projectFile: projectInfo.projectFile || null,
    allowedRoots,
    maxUploadBytes: docConfig.maxUploadBytes,
    allowRemote,
    timeoutMs: parseTimeout(env.RECALL_MCP_TIMEOUT_MS),
    warnings,
  };
}

module.exports = {
  DEFAULT_URL,
  DEFAULT_KEY_FILE,
  expandHome,
  readKeyFile,
  parseAllowedRoots,
  loadConfig,
};