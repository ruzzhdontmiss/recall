const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { mkTmp, rm, freePort } = require("./_support");
const { startMcp } = require("./_mcp");

const CLI = path.join(__dirname, "..", "bin", "recall.js");

function run(home, port, args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: {
      ...process.env,
      RECALL_HOME: home,
      RECALL_PORT: String(port),
      EMBEDDINGS_PROVIDER: "tfidf",
      EXTRACTION_PROVIDER: "regex",
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 90000,
  });
}

function parse(res, label, expectedStatus = 0) {
  assert.equal(res.status, expectedStatus, `${label} failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new Error(`${label} did not print JSON:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
}

test("lifecycle: init, start, doctor, backup, restart and persistence", { timeout: 120000 }, async () => {
  const home = mkTmp("recall-cli-");
  const port = await freePort();
  try {
    const init = parse(run(home, port, ["init", "--json"]), "init");
    assert.equal(init.ok, true);
    assert.equal(init.url, `http://127.0.0.1:${port}`);
    assert.equal(init.keyCreated, true);
    assert.equal(init.keyMode, 0o600);
    assert.equal(fs.statSync(init.config).mode & 0o777, 0o600);
    assert.equal(fs.statSync(init.keyFile).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(path.join(init.dataDir, "recall.db")));

    const start = parse(run(home, port, ["start", "--json"]), "start");
    assert.equal(start.ok, true);
    assert.equal(start.status, "ready");
    assert.ok(start.pid > 0);

    const status = parse(run(home, port, ["status", "--json"]), "status");
    assert.equal(status.ok, true);
    assert.equal(status.running, true);
    assert.equal(status.readiness, "ready");

    const doctor = parse(run(home, port, ["doctor", "--json"]), "doctor");
    assert.equal(doctor.ok, true);
    assert.ok(doctor.checks.every((item) => item.status !== "fail"));
    const key = fs.readFileSync(init.keyFile, "utf8").trim();
    assert.ok(key.length > 20);
    assert.equal(JSON.stringify(doctor).includes(key), false, "doctor must not print the API key");

    const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Connection: "close" };
    const saved = await fetch(`http://127.0.0.1:${port}/v1/memories`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: "Lifecycle test: the shared SQLite store survives a restart.",
        category: "implementation",
        project: "recall",
      }),
    });
    assert.equal(saved.status, 201);
    const savedBody = await saved.json();
    assert.ok(savedBody.memoryId);

    // Search memory
    const searched = await fetch(
      `http://127.0.0.1:${port}/v1/search?q=restart&containerTag=recall`,
      { headers }
    );
    assert.equal(searched.status, 200);
    const searchBody = await searched.json();
    assert.ok(searchBody.results && searchBody.results.length > 0);
    assert.match(searchBody.results[0].text, /survives a restart/);

    // MCP tools discovery and memory retrieval
    const mcp = await startMcp({
      port,
      key,
      project: "recall",
      cwd: path.join(__dirname, ".."),
    });
    try {
      const toolList = await mcp.client.listTools();
      const toolNames = toolList.tools.map((t) => t.name);
      assert.ok(toolNames.includes("recall_search"));
      assert.ok(toolNames.includes("recall_remember"));
      assert.ok(toolNames.includes("recall_get_memory"));
      assert.ok(toolNames.includes("recall_update_memory"));
      assert.ok(toolNames.includes("recall_forget"));
      assert.ok(toolNames.includes("recall_list_projects"));
      assert.ok(toolNames.includes("recall_add_document"));

      const mcpRetrieve = await mcp.client.callTool({
        name: "recall_search",
        arguments: { query: "restart", project: "recall" },
      });
      assert.ok(mcpRetrieve.content && mcpRetrieve.content.length > 0);
      assert.match(mcpRetrieve.content[0].text, /survives a restart/);
    } finally {
      await mcp.close();
    }

    const backup = parse(run(home, port, ["backup", "--json"]), "backup");
    const backupDir = backup.outDir || backup.dir;
    assert.ok(backupDir, `backup output did not include a directory: ${JSON.stringify(backup)}`);
    assert.ok(fs.existsSync(backupDir), `backup directory is missing: ${backupDir}`);

    // Restore into fresh directory
    const restoreTarget = path.join(home, "restored-data");
    const restoreRes = parse(
      run(home, port, ["restore", "--from", backupDir, "--to", restoreTarget, "--json"]),
      "restore"
    );
    assert.equal(restoreRes.ok, true);
    assert.ok(fs.existsSync(path.join(restoreTarget, "recall.db")));

    assert.equal(run(home, port, ["stop"]).status, 0);
    const stopped = parse(run(home, port, ["status", "--json"]), "status after stop", 1);
    assert.equal(stopped.running, false);

    const restarted = parse(run(home, port, ["start", "--json"]), "restart");
    assert.equal(restarted.ok, true);
    assert.equal(restarted.status, "ready");

    const fetched = await fetch(
      `http://127.0.0.1:${port}/v1/memories/${savedBody.memoryId}?containerTag=recall`,
      { headers: { Authorization: `Bearer ${key}` } }
    );
    assert.equal(fetched.status, 200);
    const fetchedBody = await fetched.json();
    assert.match(fetchedBody.memory.text, /survives a restart/);

    assert.equal(run(home, port, ["stop"]).status, 0);
  } finally {
    run(home, port, ["stop"], { RECALL_HOME: home });
    rm(home);
  }
});

test("lifecycle: init --installed refreshes version metadata without losing the previous version", { timeout: 60000 }, async () => {
  const home = mkTmp("recall-cli-installed-");
  const port = await freePort();
  const pkg = require("../package.json");
  try {
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ schemaVersion: 1, installed: true, installedVersion: "0.2.0", url: `http://127.0.0.1:${port}`, port }, null, 2),
      { mode: 0o600 }
    );
    const first = parse(run(home, port, ["init", "--installed", "--json"]), "init installed");
    assert.equal(first.version, pkg.version);
    const config = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    assert.equal(config.installed, true);
    assert.equal(config.installedVersion, pkg.version);
    assert.equal(config.previousVersion, "0.2.0");

    const second = parse(run(home, port, ["init", "--installed", "--json"]), "init installed again");
    assert.equal(second.version, pkg.version);
    const after = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    assert.equal(after.installedVersion, pkg.version);
    assert.equal(after.previousVersion, "0.2.0");
  } finally {
    rm(home);
  }
});

test("lifecycle: start is idempotent and stop is safe when already stopped", { timeout: 90000 }, async () => {
  const home = mkTmp("recall-cli-idem-");
  const port = await freePort();
  try {
    parse(run(home, port, ["init", "--json"]), "init");
    const first = parse(run(home, port, ["start", "--json"]), "first start");
    const second = parse(run(home, port, ["start", "--json"]), "second start");
    assert.equal(second.alreadyRunning, true);
    assert.equal(second.pid, first.pid);

    assert.equal(run(home, port, ["stop"]).status, 0);
    assert.equal(run(home, port, ["stop"]).status, 0);
    const status = parse(run(home, port, ["status", "--json"]), "status", 1);
    assert.equal(status.running, false);
  } finally {
    run(home, port, ["stop"]);
    rm(home);
  }
});
