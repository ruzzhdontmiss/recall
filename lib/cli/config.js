// Installed-CLI configuration.
//
// The config file contains paths and preferences, never the API key. The key
// lives in a separate 0600 file so it can be rotated without editing config and
// so no config file can accidentally be committed with a secret in it.

const fs = require("fs");
const path = require("path");
const {
  DEFAULT_PORT,
  DEFAULT_URL,
  REPO,
  baseLayout,
  isInstalled,
} = require("./paths");

const SCHEMA_VERSION = 1;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`could not read ${file}: ${err.message}`);
  }
}

function defaults(env = process.env) {
  const layout = baseLayout(env);
  const port = Number.parseInt(env.RECALL_PORT, 10) || DEFAULT_PORT;
  return {
    schemaVersion: SCHEMA_VERSION,
    url: env.RECALL_URL || (port === DEFAULT_PORT ? DEFAULT_URL : `http://127.0.0.1:${port}`),
    host: env.RECALL_HOST || "127.0.0.1",
    port,
    dataDir: layout.dataDir,
    cacheDir: layout.cacheDir,
    apiKeyFile: layout.keyFile,
    tenant: env.RECALL_TENANT || "local",
    container: env.RECALL_CONTAINER || "recall",
    installed: isInstalled(layout, env),
    releaseBase: env.RECALL_RELEASE_BASE || "",
    repo: REPO,
    installedVersion: null,
    previousVersion: null,
    createdAt: null,
    updatedAt: null,
  };
}

function normalize(raw, env = process.env) {
  const base = defaults(env);
  if (!raw || typeof raw !== "object") return base;
  const merged = { ...base, ...raw };
  // Environment overrides are deliberate and always win over a stale file.
  if (env.RECALL_URL) merged.url = env.RECALL_URL;
  if (env.RECALL_HOST) merged.host = env.RECALL_HOST;
  if (env.RECALL_PORT) merged.port = Number.parseInt(env.RECALL_PORT, 10) || merged.port;
  if (env.RECALL_DATA_DIR) merged.dataDir = path.resolve(env.RECALL_DATA_DIR);
  if (env.RECALL_API_KEY_FILE) merged.apiKeyFile = path.resolve(env.RECALL_API_KEY_FILE);
  if (env.RECALL_TENANT) merged.tenant = env.RECALL_TENANT;
  if (env.RECALL_CONTAINER) merged.container = env.RECALL_CONTAINER;
  if (env.RECALL_RELEASE_BASE) merged.releaseBase = env.RECALL_RELEASE_BASE;
  if (env.RECALL_INSTALLED === "1") merged.installed = true;
  return merged;
}

function load(env = process.env) {
  const layout = baseLayout(env);
  return normalize(readJson(layout.configFile), env);
}

function save(config, env = process.env) {
  const layout = baseLayout(env);
  fs.mkdirSync(layout.home, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const next = {
    ...config,
    schemaVersion: SCHEMA_VERSION,
    createdAt: config.createdAt || now,
    updatedAt: now,
  };
  const tmp = `${layout.configFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, layout.configFile);
  try {
    fs.chmodSync(layout.configFile, 0o600);
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return next;
}

function resolveLayout(config, env = process.env) {
  const base = baseLayout(env);
  return {
    ...base,
    dataDir: path.resolve(config.dataDir || base.dataDir),
    cacheDir: path.resolve(config.cacheDir || base.cacheDir),
    keyFile: path.resolve(config.apiKeyFile || base.keyFile),
  };
}

function ensureDirs(layout) {
  for (const dir of [
    layout.home,
    layout.dataDir,
    path.join(layout.dataDir, "uploads"),
    layout.cacheDir,
    layout.logsDir,
    layout.runDir,
    layout.backupsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

// Environment for the Recall backend child process. User-provided provider
// settings (EMBEDDINGS_PROVIDER, EXTRACTION_PROVIDER, ...) pass through, so a
// test or an advanced install can use tfidf/regex without editing the CLI.
function serverEnv(config, env = process.env) {
  const layout = resolveLayout(config, env);
  return {
    ...env,
    NODE_ENV: "production",
    HOST: config.host,
    PORT: String(config.port),
    DATA_DIR: layout.dataDir,
    UPLOAD_DIR: path.join(layout.dataDir, "uploads"),
    EMBEDDINGS_CACHE_DIR: layout.cacheDir,
    AUTH_MODE: "required",
    STORAGE_BACKEND: env.STORAGE_BACKEND || "sqlite",
  };
}

// Environment for the MCP adapter and MCP setup/doctor scripts.
function mcpEnv(config, env = process.env) {
  const layout = resolveLayout(config, env);
  return {
    ...env,
    RECALL_URL: config.url,
    RECALL_API_KEY_FILE: layout.keyFile,
    RECALL_PROJECT: config.container,
  };
}

module.exports = {
  SCHEMA_VERSION,
  defaults,
  normalize,
  load,
  save,
  resolveLayout,
  ensureDirs,
  serverEnv,
  mcpEnv,
  readJson,
};
