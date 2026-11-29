// Process and HTTP helpers shared by the lifecycle commands.

const fs = require("fs");
const path = require("path");

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readPid(file) {
  try {
    const value = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writePid(file, pid) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${pid}\n`, { mode: 0o600 });
}

function removePid(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

async function fetchJson(url, { timeoutMs = 4000, headers } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${url}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

async function waitForReady(baseUrl, { timeoutMs = 30000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const body = await fetchJson(`${baseUrl.replace(/\/+$/, "")}/readyz`, { timeoutMs: 2000 });
      return body;
    } catch (err) {
      last = err;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  const suffix = last ? ` (last error: ${last.message})` : "";
  throw new Error(`Recall did not become ready at ${baseUrl}${suffix}`);
}

async function waitForExit(pid, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return !isAlive(pid);
}

async function stopProcess(pid, { timeoutMs = 15000, force = false } = {}) {
  if (!isAlive(pid)) return { stopped: true, forced: false };
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
    return { stopped: true, forced: false };
  }
  if (await waitForExit(pid, timeoutMs)) return { stopped: true, forced: false };
  if (!force) return { stopped: false, forced: false };
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  return { stopped: await waitForExit(pid, 3000), forced: true };
}

function tail(file, lines = 30) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

module.exports = {
  isAlive,
  readPid,
  writePid,
  removePid,
  fetchJson,
  waitForReady,
  waitForExit,
  stopProcess,
  tail,
};
