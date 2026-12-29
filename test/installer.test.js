const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { mkTmp, rm, freePort } = require("./_support");
const release = require("../lib/cli/release");

const ROOT = path.join(__dirname, "..");
const INSTALLER = path.join(ROOT, "install.sh");
// The installer test exercises the script's current pinned default, so it
// follows package.json rather than pinning a historical release fixture.
const VERSION = require("../package.json").version;
const PLATFORM = release.currentPlatform();

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}

const SERVER_SOURCE = `
const http = require("http");
const port = Number(process.env.PORT || 6767);
const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "recall", version: "${VERSION}" }));
    return;
  }
  if (req.url === "/readyz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ready", ready: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1");
const stop = () => process.exit(0);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;

const CLI_SOURCE = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const home = process.env.RECALL_HOME;
const port = process.env.RECALL_PORT || "6767";
const url = "http://127.0.0.1:" + port;
const app = path.resolve(__dirname, "..");
const cmd = process.argv[2];
function dirs() {
  for (const name of ["data", "logs", "run", "cache", "backups"]) {
    fs.mkdirSync(path.join(home, name), { recursive: true, mode: 0o700 });
  }
}
if (cmd === "init") {
  dirs();
  const config = {
    url,
    port: Number(port),
    apiKeyFile: path.join(home, "mcp.key"),
    dataDir: path.join(home, "data"),
  };
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const keyFile = path.join(home, "mcp.key");
  if (!fs.existsSync(keyFile)) {
    fs.writeFileSync(keyFile, "sm_fake_installer_key_do_not_print\\n", { mode: 0o600 });
  }
  fs.writeFileSync(path.join(home, "data", "recall.db"), "");
  process.exit(0);
}
if (cmd === "start") {
  dirs();
  const log = fs.openSync(path.join(home, "logs", "recall.log"), "a");
  const child = spawn(process.execPath, [path.join(app, "server.js")], {
    cwd: app,
    env: { ...process.env, PORT: port, HOST: "127.0.0.1" },
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  fs.closeSync(log);
  fs.writeFileSync(path.join(home, "run", "recall.pid"), String(child.pid));
  (async () => {
    for (let i = 0; i < 100; i += 1) {
      try {
        const res = await fetch(url + "/healthz");
        if (res.ok) process.exit(0);
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    process.exit(1);
  })();
  return;
}
if (cmd === "stop") {
  const pidFile = path.join(home, "run", "recall.pid");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    try { process.kill(pid, "SIGTERM"); } catch {}
    fs.rmSync(pidFile, { force: true });
  }
  process.exit(0);
}
process.exit(0);
`;

function createFakeRelease(dir, { badChecksum = false } = {}) {
  const name = `recall-${VERSION}-${PLATFORM}`;
  const staging = path.join(dir, "staging");
  const app = path.join(staging, name);
  write(path.join(app, "package.json"), JSON.stringify({ name: "recall-fake", version: VERSION }, null, 2));
  write(path.join(app, "server.js"), SERVER_SOURCE);
  write(path.join(app, "bin", "recall.js"), CLI_SOURCE, 0o755);
  write(path.join(app, "node_modules", ".keep"), "");

  const archive = path.join(dir, `${name}.tar.gz`);
  const tar = spawnSync("tar", ["-czf", archive, "-C", staging, name], {
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(tar.status, 0, tar.stderr);

  const checksum = badChecksum ? "0".repeat(64) : sha256(archive);
  write(
    path.join(dir, "version.json"),
    JSON.stringify(
      {
        version: VERSION,
        tag: `v${VERSION}`,
        minNode: 22,
        assets: { [PLATFORM]: { file: `${name}.tar.gz`, sha256: checksum, size: fs.statSync(archive).size } },
      },
      null,
      2
    )
  );
  return { archive, name };
}

async function serveRelease(dir) {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\//, "");
    const file = path.join(dir, name);
    if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

// The release server runs in this process, so the installer must run
// asynchronously: spawnSync would block the event loop and the download would
// deadlock.
function runInstaller(base, home, bin, port, extraArgs = [], extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn("bash", [INSTALLER, "--home", home, "--bin-dir", bin, "--port", String(port), ...extraArgs], {
      env: {
        ...process.env,
        RECALL_RELEASE_BASE: base,
        RECALL_ALLOW_INSECURE: "1",
        RECALL_HOME: home,
        RECALL_BIN_DIR: bin,
        RECALL_PORT: String(port),
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 120000);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function stopFake(home, port) {
  spawnSync(process.execPath, [path.join(home, "current", "bin", "recall.js"), "stop"], {
    env: { ...process.env, RECALL_HOME: home, RECALL_PORT: String(port) },
    encoding: "utf8",
    timeout: 10000,
  });
  const pidFile = path.join(home, "run", "recall.pid");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

test("installer downloads, verifies, extracts, links, initializes and starts", { timeout: 120000 }, async () => {
  const dir = mkTmp("recall-installer-release-");
  const home = mkTmp("recall-installer-home-");
  const bin = mkTmp("recall-installer-bin-");
  const port = await freePort();
  const { base, server } = await serveRelease(dir);
  try {
    createFakeRelease(dir);
    const res = await runInstaller(base, home, bin, port, ["--no-path"]);
    assert.equal(res.status, 0, `installer failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    const appDir = path.join(home, "app", VERSION);
    assert.ok(fs.existsSync(path.join(appDir, "package.json")));
    assert.ok(fs.existsSync(path.join(appDir, "bin", "recall.js")));
    assert.equal(fs.realpathSync(path.join(home, "current")), fs.realpathSync(appDir));
    assert.ok(fs.lstatSync(path.join(bin, "recall")).isSymbolicLink());

    const config = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    assert.equal(config.port, port);
    assert.equal(fs.statSync(path.join(home, "mcp.key")).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(path.join(home, "data", "recall.db")));

    const output = `${res.stdout}\n${res.stderr}`;
    assert.equal(output.includes("sm_fake_installer_key_do_not_print"), false, "installer must not print the key");
    assert.match(output, /checksum verified/);

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.equal((await ready.json()).ready, true);

    // Re-running the installer preserves data and is idempotent.
    write(path.join(home, "data", "marker.txt"), "keep me");
    const again = await runInstaller(base, home, bin, port, ["--no-path", "--force"]);
    assert.equal(again.status, 0, `reinstall failed:\n${again.stdout}\n${again.stderr}`);
    assert.equal(fs.readFileSync(path.join(home, "data", "marker.txt"), "utf8"), "keep me");
    assert.equal(fs.readFileSync(path.join(home, "mcp.key"), "utf8").trim(), "sm_fake_installer_key_do_not_print");
  } finally {
    stopFake(home, port);
    await new Promise((resolve) => server.close(resolve));
    rm(dir);
    rm(home);
    rm(bin);
  }
});

test("installer refuses a checksum mismatch and installs nothing", { timeout: 60000 }, async () => {
  const dir = mkTmp("recall-installer-bad-");
  const home = mkTmp("recall-installer-bad-home-");
  const bin = mkTmp("recall-installer-bad-bin-");
  const port = await freePort();
  const { base, server } = await serveRelease(dir);
  try {
    createFakeRelease(dir, { badChecksum: true });
    const res = await runInstaller(base, home, bin, port, ["--no-path", "--no-start"]);
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /checksum mismatch/);
    assert.equal(fs.existsSync(path.join(home, "app", VERSION)), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rm(dir);
    rm(home);
    rm(bin);
  }
});

test("installer refuses plain HTTP without the explicit test flag", { timeout: 30000 }, async () => {
  const home = mkTmp("recall-installer-http-");
  const bin = mkTmp("recall-installer-http-bin-");
  try {
    const res = spawnSync(
      "bash",
      [INSTALLER, "--home", home, "--bin-dir", bin, "--no-path", "--no-start"],
      {
        env: {
          ...process.env,
          RECALL_RELEASE_BASE: "http://127.0.0.1:1",
          RECALL_HOME: home,
          RECALL_BIN_DIR: bin,
          RECALL_ALLOW_INSECURE: "",
        },
        encoding: "utf8",
        timeout: 30000,
      }
    );
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /refusing insecure URL/);
    assert.equal(fs.existsSync(path.join(home, "app", VERSION)), false);
  } finally {
    rm(home);
    rm(bin);
  }
});

test("installer adds one idempotent PATH block and backs up the rc file", { timeout: 60000 }, async () => {
  const dir = mkTmp("recall-installer-path-");
  const fakeHome = mkTmp("recall-installer-fake-home-");
  const home = path.join(fakeHome, ".recall");
  const bin = path.join(fakeHome, ".local", "bin");
  const port = await freePort();
  const { base, server } = await serveRelease(dir);
  try {
    createFakeRelease(dir);
    const rc = path.join(fakeHome, ".zshrc");
    write(rc, "export EDITOR=vim\n");
    const env = { HOME: fakeHome, SHELL: "/bin/zsh" };
    const first = await runInstaller(base, home, bin, port, ["--no-start"], env);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    const text = fs.readFileSync(rc, "utf8");
    assert.equal((text.match(/# >>> recall installer >>>/g) || []).length, 1);
    assert.match(text, /export PATH="/);
    assert.match(text, /export EDITOR=vim/);
    const backups = fs.readdirSync(fakeHome).filter((name) => name.startsWith(".zshrc.recall-backup-"));
    assert.equal(backups.length, 1);

    const second = await runInstaller(base, home, bin, port, ["--no-start"], env);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal((fs.readFileSync(rc, "utf8").match(/# >>> recall installer >>>/g) || []).length, 1);
  } finally {
    stopFake(home, port);
    await new Promise((resolve) => server.close(resolve));
    rm(dir);
    rm(fakeHome);
  }
});
