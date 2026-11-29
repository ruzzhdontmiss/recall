// Filesystem layout for the installed Recall CLI.
//
// Everything the installer creates lives under one directory (default
// ~/.recall). Keeping application code, data, the API key and logs in separate
// subdirectories makes uninstall/update safe: code can be replaced or removed
// without touching the database.

const fs = require("fs");
const os = require("os");
const path = require("path");

const APP_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_PORT = 6767;
const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const REPO = "ruzzhdontmiss/recall";

function homeDir(env = process.env) {
  const p = path.resolve(env.RECALL_HOME || path.join(os.homedir(), ".recall"));
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function baseLayout(env = process.env) {
  const home = homeDir(env);
  return {
    home,
    appRoot: APP_ROOT,
    appDir: path.join(home, "app"),
    currentLink: path.join(home, "current"),
    configFile: path.join(home, "config.json"),
    dataDir: path.join(home, "data"),
    cacheDir: path.join(home, "cache"),
    logsDir: path.join(home, "logs"),
    logFile: path.join(home, "logs", "recall.log"),
    runDir: path.join(home, "run"),
    pidFile: path.join(home, "run", "recall.pid"),
    keyFile: path.join(home, "mcp.key"),
    backupsDir: path.join(home, "backups"),
    binDir: path.resolve(env.RECALL_BIN_DIR || path.join(os.homedir(), ".local", "bin")),
    binFile: path.resolve(env.RECALL_BIN_DIR || path.join(os.homedir(), ".local", "bin"), "recall"),
  };
}

function isInstalled(layout, env = process.env) {
  if (env.RECALL_INSTALLED === "1") return true;
  try {
    const realAppDir = fs.realpathSync(layout.appDir);
    const realAppRoot = fs.realpathSync(layout.appRoot);
    const rel = path.relative(realAppDir, realAppRoot);
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    const rel = path.relative(layout.appDir, layout.appRoot);
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
  }
}

module.exports = {
  APP_ROOT,
  DEFAULT_PORT,
  DEFAULT_URL,
  REPO,
  homeDir,
  baseLayout,
  isInstalled,
};
