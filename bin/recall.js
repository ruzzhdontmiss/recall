#!/usr/bin/env node
// Recall lifecycle CLI.
//
// This is the installed-product command (`recall start`, `recall doctor`, ...).
// The pre-existing HTTP administration CLI remains available as
// `npm run recall -- whoami` / `node scripts/recall-cli.js`; it is not replaced.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const paths = require("../lib/cli/paths");
const configStore = require("../lib/cli/config");
const semver = require("../lib/cli/semver");
const release = require("../lib/cli/release");
const { runDoctor } = require("../lib/cli/doctor");
const {
  isAlive,
  readPid,
  writePid,
  removePid,
  fetchJson,
  waitForReady,
  stopProcess,
  tail,
} = require("../lib/cli/process");

const APP_ROOT = paths.APP_ROOT;

function version() {
  return release.readPackageVersion(APP_ROOT) || "0.0.0";
}

function out(text = "") {
  console.log(text);
}

function err(text = "") {
  console.error(text);
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function usage() {
  return [
    "Recall — local-first memory for AI agents",
    "",
    "Usage: recall <command> [options]",
    "",
    "Lifecycle:",
    "  init                 Create the data directory, config and API key",
    "  start                Start the local backend in the background",
    "  stop                 Stop the local backend",
    "  status               Show process and readiness status",
    "  doctor               Diagnose config, database, key, backend and MCP",
    "  logs                 Show recent backend logs",
    "",
    "Agents:",
    "  mcp setup [args]     Write project MCP configs (delegates to setup-mcp)",
    "  mcp status [--json]  Verify backend, key, project and MCP tools",
    "",
    "Data:",
    "  backup [args]        Create a verified backup",
    "  restore [args]       Restore into a fresh directory (--from/--to)",
    "",
    "Maintenance:",
    "  update [--check]     Check for or install a verified release",
    "  update --rollback    Switch back to the previous installed version",
    "  uninstall            Remove code; keep data unless --purge --yes",
    "",
    "Other:",
    "  version              Print version information",
    "  help                 Show this message",
    "",
    "Common options:",
    "  --json               Machine-readable output where supported",
    "  --yes                Confirm a destructive operation",
    "  --force              Force stop or reinstall where supported",
    "  --installed          Mark this copy as installer-managed",
    "  --download-model     Pre-download the local embedding model",
    "  --rotate-key         Create a new API key and revoke the previous one",
    "",
    "Docs: https://github.com/ruzzhdontmiss/recall/blob/main/docs/INSTALL.md",
  ].join("\n");
}

function has(args, name) {
  return args.includes(name);
}

function valueOf(args, name, fallback = null) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function withoutOptions(args, names) {
  const result = [];
  for (let i = 0; i < args.length; i += 1) {
    if (names.has(args[i])) {
      if (names.get(args[i]) === "value") i += 1;
      continue;
    }
    result.push(args[i]);
  }
  return result;
}

function runNode(script, args, env, { stdio = "inherit" } = {}) {
  const res = spawnSync(process.execPath, [path.join(APP_ROOT, "scripts", script), ...args], {
    cwd: APP_ROOT,
    env,
    stdio,
    encoding: "utf8",
  });
  if (res.error) throw res.error;
  return res;
}

function keyFileMode(file) {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

function writeKeyFile(file, key) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

function createKey(config, env) {
  const res = runNode(
    "key-cli.js",
    ["create", "--tenant", config.tenant, "--container", config.container, "--json"],
    configStore.serverEnv(config, env),
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  if (res.status !== 0) {
    throw new Error(`could not create an API key: ${(res.stderr || "").trim() || "key-cli failed"}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error("key-cli returned an unreadable response");
  }
  if (!parsed || !parsed.key) throw new Error("key-cli did not return a key");
  return parsed;
}

function revokeKey(config, env, keyId) {
  if (!keyId) return false;
  const res = runNode(
    "key-cli.js",
    ["revoke", "--tenant", config.tenant, "--id", keyId, "--json"],
    configStore.serverEnv(config, env),
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  return res.status === 0;
}

function initDatabase(config, env) {
  const layout = configStore.resolveLayout(config, env);
  configStore.ensureDirs(layout);
  const previous = { dataDir: process.env.DATA_DIR, backend: process.env.STORAGE_BACKEND };
  process.env.DATA_DIR = layout.dataDir;
  process.env.STORAGE_BACKEND = process.env.STORAGE_BACKEND || "sqlite";
  try {
    const db = require(path.join(APP_ROOT, "lib", "storage"));
    db.ping();
    db.close();
  } finally {
    if (previous.dataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous.dataDir;
    if (previous.backend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = previous.backend;
  }
}

async function cmdInit(args, env) {
  const json = has(args, "--json");
  const quiet = has(args, "--quiet");
  let config = configStore.load(env);
  if (has(args, "--installed")) {
    config.installed = true;
    const activeVersion = version();
    if (config.installedVersion && config.installedVersion !== activeVersion) {
      config.previousVersion = config.installedVersion;
    }
    config.installedVersion = activeVersion;
  }
  if (has(args, "--data-dir")) config.dataDir = path.resolve(valueOf(args, "--data-dir"));
  if (has(args, "--port")) {
    const port = Number.parseInt(valueOf(args, "--port"), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1-65535");
    config.port = port;
    config.url = `http://127.0.0.1:${port}`;
  }
  if (has(args, "--tenant")) config.tenant = valueOf(args, "--tenant");
  if (has(args, "--container")) config.container = valueOf(args, "--container");
  if (!has(args, "--installed")) {
    config.installedVersion = config.installedVersion || version();
  }

  configStore.ensureDirs(configStore.resolveLayout(config, env));
  initDatabase(config, env);

  const rotate = has(args, "--rotate-key");
  let keyCreated = false;
  let keyId = config.keyId || null;
  const keyFile = configStore.resolveLayout(config, env).keyFile;
  let keyMissing = true;
  try {
    keyMissing = fs.readFileSync(keyFile, "utf8").trim().length === 0;
  } catch {
    keyMissing = true;
  }
  if (keyMissing || rotate) {
    if (rotate && keyId) revokeKey(config, env, keyId);
    const created = createKey(config, env);
    writeKeyFile(keyFile, created.key);
    keyId = created.id;
    keyCreated = true;
  }

  config = configStore.save({ ...config, keyId }, env);

  let model = null;
  if (has(args, "--download-model")) {
    if (!json) out("Downloading the local embedding model (this can take a few minutes)…");
    const res = runNode("prefetch-model.js", [], configStore.serverEnv(config, env));
    if (res.status !== 0) throw new Error("model pre-download failed; run `recall init --download-model` again");
    model = "downloaded";
  }

  const layout = configStore.resolveLayout(config, env);
  const result = {
    ok: true,
    version: version(),
    home: layout.home,
    config: layout.configFile,
    dataDir: layout.dataDir,
    keyFile: layout.keyFile,
    keyCreated,
    keyMode: keyFileMode(layout.keyFile),
    installed: Boolean(config.installed),
    model,
    url: config.url,
  };
  if (json) return printJson(result);
  if (quiet) return 0;
  out("Recall initialized");
  out(`  home:     ${layout.home}`);
  out(`  data:     ${layout.dataDir}`);
  out(`  config:   ${layout.configFile}`);
  out(`  api key:  ${layout.keyFile} (${keyCreated ? "created" : "existing"}, mode ${keyFileMode(layout.keyFile)?.toString(8) || "?"})`);
  out(`  version:  ${version()}`);
  if (config.installed) {
    out("");
    out("Next: recall start");
    out("      recall mcp setup");
  } else {
    out("");
    out("This is a development checkout. Start it with `npm run dev` or `recall start`.");
  }
  return 0;
}

function readConfigOrInit(env) {
  const layout = paths.baseLayout(env);
  if (!fs.existsSync(layout.configFile)) {
    throw new Error("Recall is not initialized. Run `recall init` first.");
  }
  return configStore.load(env);
}

async function cmdStart(args, env) {
  const json = has(args, "--json");
  let config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  configStore.ensureDirs(layout);

  const existing = readPid(layout.pidFile);
  if (existing && isAlive(existing)) {
    const result = { ok: true, alreadyRunning: true, pid: existing, url: config.url };
    if (json) return printJson(result);
    out(`Recall is already running (pid ${existing}) at ${config.url}`);
    return 0;
  }
  removePid(layout.pidFile);

  const keyFile = configStore.resolveLayout(config, env).keyFile;
  if (!fs.existsSync(keyFile)) {
    await cmdInit(["--quiet", ...(config.installed ? ["--installed"] : [])], env);
    config = configStore.load(env);
  }

  const logFd = fs.openSync(layout.logFile, "a", 0o600);
  const child = spawn(process.execPath, [path.join(APP_ROOT, "server.js")], {
    cwd: APP_ROOT,
    env: configStore.serverEnv(config, env),
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.on("error", (error) => {
    err(`Recall process error: ${error.message}`);
  });
  child.unref();
  writePid(layout.pidFile, child.pid);

  try {
    const ready = await waitForReady(config.url, { timeoutMs: 45000 });
    const result = {
      ok: true,
      pid: child.pid,
      url: config.url,
      status: ready.status,
      log: layout.logFile,
    };
    if (json) return printJson(result);
    out(`Recall started (pid ${child.pid}) at ${config.url}`);
    out(`  log: ${layout.logFile}`);
    const embeddingState = ready.dependencies && ready.dependencies.embeddings;
    if (ready.status === "degraded" && embeddingState && embeddingState.provider === "tfidf") {
      out("  note: dense embeddings are unavailable; search is running lexically. Run `recall doctor`.");
    }
    return 0;
  } catch (error) {
    removePid(layout.pidFile);
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      /* already exited */
    }
    err(`Recall failed to start: ${error.message}`);
    const recent = tail(layout.logFile, 30);
    if (recent) {
      err("");
      err("Recent log output:");
      err(recent);
    }
    return 1;
  }
}

async function cmdStop(args, env) {
  const json = has(args, "--json");
  const config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  const pid = readPid(layout.pidFile);
  if (!pid || !isAlive(pid)) {
    removePid(layout.pidFile);
    if (json) return printJson({ ok: true, running: false });
    out("Recall is not running.");
    return 0;
  }
  const result = await stopProcess(pid, { force: has(args, "--force") });
  if (!result.stopped) {
    if (json) return printJson({ ok: false, running: true, pid });
    err(`Recall (pid ${pid}) did not stop within 15s. Retry with --force.`);
    return 1;
  }
  removePid(layout.pidFile);
  if (json) return printJson({ ok: true, running: false, pid, forced: result.forced });
  out(`Recall stopped${result.forced ? " (forced)" : ""} (pid ${pid}).`);
  return 0;
}

async function cmdStatus(args, env) {
  const json = has(args, "--json");
  const config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  const pid = readPid(layout.pidFile);
  const running = Boolean(pid && isAlive(pid));
  let health = null;
  let ready = null;
  if (running) {
    try {
      health = await fetchJson(`${config.url}/healthz`, { timeoutMs: 3000 });
      ready = await fetchJson(`${config.url}/readyz`, { timeoutMs: 3000 });
    } catch {
      /* reported below */
    }
  }
  const ok = Boolean(running && ready && ready.ready);
  const result = {
    ok,
    running,
    pid: running ? pid : null,
    url: config.url,
    version: version(),
    installedVersion: config.installedVersion || null,
    dataDir: layout.dataDir,
    keyFile: layout.keyFile,
    logFile: layout.logFile,
    health: health ? health.status : null,
    readiness: ready ? ready.status : null,
  };
  if (json) {
    printJson(result);
    return ok ? 0 : 1;
  }
  out(`Recall ${running ? "running" : "stopped"}${running && pid ? ` (pid ${pid})` : ""}`);
  out(`  url:       ${config.url}`);
  out(`  version:   ${version()}`);
  out(`  data:      ${layout.dataDir}`);
  out(`  log:       ${layout.logFile}`);
  if (running && !ready) out("  readiness: unreachable — run `recall doctor`");
  else if (ready) out(`  readiness: ${ready.status}${ready.degraded ? " (lexical fallback)" : ""}`);
  return ok ? 0 : 1;
}

async function cmdDoctor(args, env) {
  const json = has(args, "--json");
  const config = readConfigOrInit(env);
  const report = await runDoctor({ config, env });
  if (json) {
    printJson(report);
    return report.ok ? 0 : 1;
  }
  out(`Recall doctor${report.version ? ` (v${report.version})` : ""}`);
  for (const item of report.checks) {
    const label = item.status === "pass" ? "ok  " : item.status === "warn" ? "warn" : "FAIL";
    out(`  [${label}] ${item.name}: ${item.detail}`);
    if (item.hint) out(`         → ${item.hint}`);
  }
  out("");
  out(report.ok ? "All required checks passed." : "Some checks failed. Fix the items marked FAIL.");
  return report.ok ? 0 : 1;
}

function cmdLogs(args, env) {
  const config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  const count = Number.parseInt(valueOf(args, "--lines", "60"), 10) || 60;
  const text = tail(layout.logFile, count);
  if (!text) {
    out(`(no log output yet at ${layout.logFile})`);
    return 0;
  }
  out(text);
  return 0;
}

function delegate(script, args, env) {
  const res = runNode(script, args, env);
  return res.status === null ? 1 : res.status;
}

async function cmdMcp(args, env) {
  const [sub, ...rest] = args;
  if (!sub || sub === "help" || sub === "--help") {
    out("Usage: recall mcp <setup|status> [options]");
    out("");
    out("  setup    write project MCP configs (never overwrites an existing recall entry)");
    out("  status   verify backend, key, project and the seven MCP tools");
    return 0;
  }
  const config = readConfigOrInit(env);
  const mcpEnv = configStore.mcpEnv(config, env);
  if (sub === "setup") return delegate("setup-mcp.js", rest, mcpEnv);
  if (sub === "status") return delegate("mcp-doctor.js", rest, mcpEnv);
  err(`unknown mcp command: ${sub}`);
  return 2;
}

async function cmdBackup(args, env) {
  const config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
  const hasOut = args.includes("--out") || args.some((arg) => arg.startsWith("--out="));
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const extra = hasOut ? args : ["--out", path.join(layout.backupsDir, `recall-${stamp}`), ...args];
  return delegate("backup.js", extra, configStore.serverEnv(config, env));
}

async function cmdRestore(args, env) {
  const config = readConfigOrInit(env);
  if (!args.includes("--from") && !args.some((arg) => arg.startsWith("--from="))) {
    err("restore needs --from <backup-dir> and --to <fresh-dir>");
    return 2;
  }
  return delegate("restore.js", args, configStore.serverEnv(config, env));
}

function switchCurrent(layout, target) {
  const tmp = `${layout.currentLink}.${process.pid}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(target, tmp, "dir");
    fs.renameSync(tmp, layout.currentLink);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

async function startAfterUpdate(config, env, layout, appRoot) {
  const logFd = fs.openSync(layout.logFile, "a", 0o600);
  const child = spawn(process.execPath, [path.join(appRoot, "server.js")], {
    cwd: appRoot,
    env: configStore.serverEnv(config, env),
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();
  writePid(layout.pidFile, child.pid);
  try {
    await waitForReady(config.url, { timeoutMs: 45000 });
    return child.pid;
  } catch (error) {
    removePid(layout.pidFile);
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      /* already exited */
    }
    throw error;
  }
}

async function cmdUpdate(args, env) {
  const json = has(args, "--json");
  const allowInsecure = env.RECALL_ALLOW_INSECURE === "1";
  let config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  const current = config.installedVersion || version();

  if (has(args, "--rollback")) {
    if (!config.installed) throw new Error("updates are only managed for installed copies");
    const previous = config.previousVersion;
    if (!previous) throw new Error("there is no previous version to roll back to");
    const target = path.join(layout.appDir, previous);
    if (!fs.existsSync(target)) throw new Error(`previous version directory is missing: ${target}`);
    const pid = readPid(layout.pidFile);
    if (pid && isAlive(pid)) await cmdStop([], env);
    switchCurrent(layout, target);
    config = configStore.save({ ...config, installedVersion: previous, previousVersion: current }, env);
    try {
      const newPid = await startAfterUpdate(config, env, layout, target);
      const result = { ok: true, rolledBack: true, from: current, to: previous, pid: newPid, url: config.url };
      if (json) return printJson(result);
      out(`Rolled back to Recall ${previous} (pid ${newPid}) at ${config.url}.`);
      return 0;
    } catch (error) {
      const currentDir = path.join(layout.appDir, current);
      switchCurrent(layout, currentDir);
      configStore.save({ ...config, installedVersion: current, previousVersion: previous }, env);
      try {
        await startAfterUpdate(config, env, layout, currentDir);
      } catch {
        /* report the rollback failure below */
      }
      throw new Error(`rollback started but the previous version is not healthy: ${error.message}`);
    }
  }

  const requested = valueOf(args, "--version");
  const manifest = await release.fetchManifest({ config, env, version: requested, allowInsecure });
  const latest = manifest.version;
  if (!semver.isValid(current)) throw new Error(`installed version is not valid semver: ${current}`);
  const updateAvailable = semver.isGreater(latest, current);

  if (has(args, "--check")) {
    const result = { ok: true, current, latest, updateAvailable, minNode: manifest.minNode || null, notes: manifest.notes || null };
    if (json) return printJson(result);
    out(`Current: ${current}`);
    out(`Latest:  ${latest}`);
    out(updateAvailable ? "Update available. Run `recall update`." : "Recall is up to date.");
    return 0;
  }
  if (!updateAvailable) {
    if (json) return printJson({ ok: true, current, latest, updateAvailable: false });
    out(`Recall ${current} is already up to date.`);
    return 0;
  }
  if (!config.installed) {
    throw new Error("this is a development checkout; update it with git, or reinstall with the official installer");
  }
  if (manifest.minNode && release.nodeMajor() < Number(manifest.minNode)) {
    throw new Error(`release ${latest} requires Node ${manifest.minNode}+; current Node is ${process.versions.node}`);
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "recall-update-"));
  const previousDir = path.join(layout.appDir, current);
  const staging = path.join(layout.appDir, `.staging-${latest}-${process.pid}`);
  let backupDir = null;
  let stopped = false;
  let switched = false;
  try {
    const { file } = await release.downloadVerifiedAsset({
      manifest,
      config,
      env,
      allowInsecure,
      destination: path.join(temp, release.assetName(latest)),
    });
    fs.mkdirSync(layout.appDir, { recursive: true, mode: 0o700 });
    fs.rmSync(staging, { recursive: true, force: true });
    const appDir = release.safeExtract(file, staging);
    const got = release.readPackageVersion(appDir);
    if (got !== latest) throw new Error(`downloaded bundle is version ${got}, expected ${latest}`);

    const pid = readPid(layout.pidFile);
    if (pid && isAlive(pid)) {
      const stop = await stopProcess(pid, { force: true });
      if (!stop.stopped) throw new Error("could not stop the running backend; update aborted");
      removePid(layout.pidFile);
      stopped = true;
    }

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    backupDir = path.join(layout.backupsDir, `pre-update-${current}-${stamp}`);
    const backup = runNode(
      "backup.js",
      ["--out", backupDir, "--json"],
      configStore.serverEnv(config, env),
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    if (backup.status !== 0) throw new Error("pre-update backup failed; update aborted");

    const destination = path.join(layout.appDir, latest);
    if (fs.existsSync(destination)) throw new Error(`version directory already exists: ${destination}`);
    fs.renameSync(appDir, destination);
    switchCurrent(layout, destination);
    switched = true;
    config = configStore.save({ ...config, installedVersion: latest, previousVersion: current }, env);

    const newPid = await startAfterUpdate(config, env, layout, destination);
    const result = {
      ok: true,
      updated: true,
      from: current,
      to: latest,
      pid: newPid,
      url: config.url,
      backup: backupDir,
      rollback: "recall update --rollback",
    };
    if (json) return printJson(result);
    out(`Updated Recall ${current} → ${latest} (pid ${newPid}).`);
    out(`  backup:   ${backupDir}`);
    out(`  rollback: recall update --rollback`);
    return 0;
  } catch (error) {
    // If the symlink/config moved but the new version did not become healthy,
    // put the previous version back and restart it.
    if (switched) {
      switchCurrent(layout, previousDir);
      configStore.save({ ...config, installedVersion: current, previousVersion: latest }, env);
    }
    if ((stopped || switched) && fs.existsSync(previousDir)) {
      try {
        await startAfterUpdate(config, env, layout, previousDir);
      } catch {
        /* original error is more useful */
      }
    }
    throw new Error(`update failed${stopped ? " (the previous version was restarted)" : ""}: ${error.message}`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function removePathBlock(file, binDir) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  if (!text.includes("# >>> recall installer >>>")) return false;
  const backup = `${file}.recall-backup-${Date.now()}`;
  fs.copyFileSync(file, backup);
  const lines = text.split(/\r?\n/);
  const kept = [];
  let inside = false;
  for (const line of lines) {
    if (line.trim() === "# >>> recall installer >>>") {
      inside = true;
      continue;
    }
    if (line.trim() === "# <<< recall installer <<<") {
      inside = false;
      continue;
    }
    if (!inside) kept.push(line);
  }
  fs.writeFileSync(file, kept.join("\n"));
  return true;
}

async function cmdUninstall(args, env) {
  const json = has(args, "--json");
  const config = readConfigOrInit(env);
  const layout = configStore.resolveLayout(config, env);
  let isManaged = false;
  try {
    const installedRoot = fs.realpathSync(layout.appDir);
    const appRoot = fs.realpathSync(layout.appRoot);
    const relative = path.relative(installedRoot, appRoot);
    isManaged = config.installed && relative && !relative.startsWith("..") && !path.isAbsolute(relative);
  } catch {
    const installedRoot = path.resolve(layout.appDir);
    const appRoot = path.resolve(layout.appRoot);
    const relative = path.relative(installedRoot, appRoot);
    isManaged = config.installed && relative && !relative.startsWith("..") && !path.isAbsolute(relative);
  }
  if (!isManaged) {
    throw new Error(
      "refusing to uninstall a development checkout; remove it with git, or run the installer-managed CLI"
    );
  }
  const purge = has(args, "--purge");
  if (purge && !has(args, "--yes")) {
    throw new Error("--purge deletes memories and documents; pass --yes to confirm");
  }

  const pid = readPid(layout.pidFile);
  if (pid && isAlive(pid)) {
    const stopped = await stopProcess(pid, { force: true });
    if (!stopped.stopped) throw new Error("could not stop Recall; uninstall aborted");
    removePid(layout.pidFile);
  }

  // Remove only a symlink that points into this Recall installation.
  try {
    const link = fs.readlinkSync(layout.binFile);
    if (link.includes(".recall") || link.includes("recall")) fs.rmSync(layout.binFile, { force: true });
  } catch {
    /* no symlink */
  }

  for (const rc of [path.join(os.homedir(), ".zshrc"), path.join(os.homedir(), ".bashrc"), path.join(os.homedir(), ".profile")]) {
    removePathBlock(rc, layout.binDir);
  }

  fs.rmSync(layout.currentLink, { force: true });
  fs.rmSync(layout.appDir, { recursive: true, force: true });

  const preserved = [layout.dataDir, layout.cacheDir, layout.backupsDir, layout.keyFile, layout.configFile, layout.logsDir];
  if (purge) {
    for (const target of [layout.home]) fs.rmSync(target, { recursive: true, force: true });
  }
  const result = {
    ok: true,
    removedApp: layout.appDir,
    purged: purge,
    preserved: purge ? [] : preserved,
  };
  if (json) return printJson(result);
  out("Recall code removed.");
  if (purge) {
    out("Memory data, uploads, backups, config and API key were deleted.");
  } else {
    out("Your data was preserved:");
    for (const target of preserved) out(`  ${target}`);
    out("");
    out("To remove it later: recall uninstall --purge --yes");
  }
  return 0;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const args = [...argv];
  if (!args.length || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    out(usage());
    return 0;
  }
  if (args[0] === "version" || args[0] === "--version" || args[0] === "-v") {
    if (has(args, "--json")) {
      printJson({
        version: version(),
        node: process.versions.node,
        platform: release.currentPlatform(),
        installed: configStore.load(env).installed,
      });
    } else {
      out(`recall ${version()} (node ${process.versions.node}, ${release.currentPlatform()})`);
    }
    return 0;
  }

  const [command, ...rest] = args;
  try {
    switch (command) {
      case "init":
        return await cmdInit(rest, env);
      case "start":
        return await cmdStart(rest, env);
      case "stop":
        return await cmdStop(rest, env);
      case "status":
        return await cmdStatus(rest, env);
      case "doctor":
        return await cmdDoctor(rest, env);
      case "logs":
        return cmdLogs(rest, env);
      case "mcp":
        return await cmdMcp(rest, env);
      case "backup":
        return await cmdBackup(rest, env);
      case "restore":
        return await cmdRestore(rest, env);
      case "update":
        return await cmdUpdate(rest, env);
      case "uninstall":
        return await cmdUninstall(rest, env);
      default:
        err(`unknown command: ${command}`);
        err("");
        err(usage());
        return 2;
    }
  } catch (error) {
    err(`recall: ${error.message}`);
    return 1;
  }
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`recall: ${error.message}`);
      process.exitCode = 1;
    });
}

module.exports = { main, usage, version };
