// `recall doctor` — verify an installed instance without printing secrets.

const fs = require("fs");
const path = require("path");
const { resolveLayout } = require("./config");
const { isAlive, readPid, fetchJson } = require("./process");
const release = require("./release");

function check(name, status, detail, hint) {
  return { name, status, detail: detail || "", hint: hint || "" };
}

function fileMode(file) {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

async function runDoctor({ config, env = process.env }) {
  const layout = resolveLayout(config, env);
  const checks = [];

  checks.push(
    release.nodeMajor() >= release.MIN_NODE_MAJOR
      ? check("node", "pass", `v${process.versions.node}`)
      : check("node", "fail", `v${process.versions.node}`, `install Node.js ${release.MIN_NODE_MAJOR} or newer`)
  );

  for (const [label, file] of [
    ["package.json", path.join(layout.appRoot, "package.json")],
    ["server.js", path.join(layout.appRoot, "server.js")],
    ["MCP adapter", path.join(layout.appRoot, "scripts", "mcp-server.js")],
  ]) {
    checks.push(
      fs.existsSync(file)
        ? check(label, "pass", file)
        : check(label, "fail", `missing ${file}`, "reinstall Recall with the official installer")
    );
  }

  checks.push(
    fs.existsSync(layout.configFile)
      ? check("config", "pass", layout.configFile)
      : check("config", "fail", `missing ${layout.configFile}`, "run `recall init`")
  );

  for (const [label, dir] of [
    ["data dir", layout.dataDir],
    ["cache dir", layout.cacheDir],
    ["log dir", layout.logsDir],
  ]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.accessSync(dir, fs.constants.W_OK);
      checks.push(check(label, "pass", dir));
    } catch (err) {
      checks.push(check(label, "fail", `${dir}: ${err.message}`, "check ownership and permissions"));
    }
  }

  const keyMode = fileMode(layout.keyFile);
  if (keyMode === null) {
    checks.push(check("api key", "fail", `missing ${layout.keyFile}`, "run `recall init` to generate a key"));
  } else {
    const secret = fs.readFileSync(layout.keyFile, "utf8").trim();
    if (!secret) {
      checks.push(check("api key", "fail", "key file is empty", "run `recall init --rotate-key`"));
    } else if ((keyMode & 0o077) !== 0) {
      checks.push(
        check("api key", "warn", `mode ${keyMode.toString(8)} is readable by group/others`, `chmod 600 ${layout.keyFile}`)
      );
    } else {
      checks.push(check("api key", "pass", `mode ${keyMode.toString(8)}`));
    }
  }

  // Database initialization/readability. Requiring the storage facade after
  // DATA_DIR is set is safe in this short-lived process; it is closed again.
  try {
    process.env.DATA_DIR = layout.dataDir;
    process.env.STORAGE_BACKEND = process.env.STORAGE_BACKEND || "sqlite";
    const db = require(path.join(layout.appRoot, "lib", "storage"));
    db.ping();
    const empty = db.isEmpty();
    db.close();
    checks.push(check("database", "pass", empty ? "initialized (empty)" : "initialized"));
  } catch (err) {
    checks.push(check("database", "fail", err.message, "run `recall init`; if it persists, restore a backup"));
  }

  const pid = readPid(layout.pidFile);
  const running = Boolean(pid && isAlive(pid));
  if (!running) {
    checks.push(check("backend", "fail", "not running", "run `recall start`"));
  } else {
    try {
      const health = await fetchJson(`${config.url}/healthz`, { timeoutMs: 3000 });
      const ready = await fetchJson(`${config.url}/readyz`, { timeoutMs: 3000 });
      checks.push(check("backend", "pass", `pid ${pid}, version ${health.version || "unknown"}`));
      checks.push(
        ready.status === "ready"
          ? check("readiness", "pass", ready.status)
          : check("readiness", "warn", String(ready.status || "unknown"))
      );
      try {
        const secret = fs.readFileSync(layout.keyFile, "utf8").trim();
        const me = await fetchJson(`${config.url}/v1/whoami`, {
          timeoutMs: 3000,
          headers: { authorization: `Bearer ${secret}` },
        });
        checks.push(check("auth", "pass", `tenant ${me.tenantId}, space ${me.containerTag}`));
      } catch (err) {
        checks.push(check("auth", "fail", err.message, "run `recall init --rotate-key` and update MCP configs"));
      }
    } catch (err) {
      checks.push(check("backend", "fail", `pid ${pid} is alive but ${config.url} is not healthy: ${err.message}`, "check `recall logs`"));
    }
  }

  let tools = [];
  try {
    tools = require(path.join(layout.appRoot, "lib", "mcp", "catalog")).MCP_TOOLS.map((tool) => tool.name);
    checks.push(check("mcp catalog", "pass", `${tools.length} tools`));
  } catch (err) {
    checks.push(check("mcp catalog", "fail", err.message, "reinstall Recall"));
  }

  return {
    ok: checks.every((item) => item.status !== "fail"),
    checks,
    version: release.readPackageVersion(layout.appRoot),
    config,
    layout,
    tools,
  };
}

module.exports = { runDoctor };
