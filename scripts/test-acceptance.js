const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { startMcp } = require("../test/_mcp");
const { freePort } = require("../test/_support");

const ROOT = path.join(__dirname, "..");
const RELEASE_DIR = path.join(ROOT, "dist", "release");
const INSTALLER = path.join(ROOT, "install.sh");

function runInstaller(installer, base, home, bin, port, extraArgs = [], extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      "bash",
      [installer, "--home", home, "--bin-dir", bin, "--port", String(port), ...extraArgs],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          RECALL_RELEASE_BASE: base,
          RECALL_ALLOW_INSECURE: "1",
          RECALL_HOME: home,
          RECALL_BIN_DIR: bin,
          RECALL_PORT: String(port),
          EMBEDDINGS_PROVIDER: "tfidf",
          EXTRACTION_PROVIDER: "regex",
          ...extraEnv,
        },
      }
    );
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

async function runAcceptance() {
  const isLive = process.argv.includes("--live");
  console.log(`=== PHASE 7: REAL RELEASE ACCEPTANCE TEST (${isLive ? "LIVE GITHUB RELEASE" : "LOCAL RELEASE ASSETS"}) ===`);

  let server = null;
  let releaseUrl = "";
  let installerPath = INSTALLER;

  if (isLive) {
    const version = process.env.RECALL_ACCEPTANCE_VERSION || require("../package.json").version;
    const tag = `v${version}`;
    console.log(`[acceptance] Testing against live GitHub Release ${tag} assets...`);
    releaseUrl = `https://github.com/ruzzhdontmiss/recall/releases/download/${tag}`;
    const tmpScriptDir = fs.mkdtempSync("/tmp/recall-live-installer-");
    installerPath = path.join(tmpScriptDir, "install.sh");
    const res = await fetch(`https://github.com/ruzzhdontmiss/recall/releases/download/${tag}/install.sh`);
    if (!res.ok) throw new Error("Failed to download live install.sh: " + res.status);
    fs.writeFileSync(installerPath, await res.text(), { mode: 0o755 });
  } else {
    // Ensure release bundle exists
    assert.ok(fs.existsSync(path.join(RELEASE_DIR, "version.json")), "version.json must exist in dist/release");
    const manifest = JSON.parse(fs.readFileSync(path.join(RELEASE_DIR, "version.json"), "utf8"));
    console.log(`[acceptance] Testing version: ${manifest.version} (${manifest.tag})`);

    // Start local release server
    const serverPort = await freePort();
    server = http.createServer((req, res) => {
      const name = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\//, "");
      const file = path.join(RELEASE_DIR, name);
      if (!file.startsWith(RELEASE_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(fs.readFileSync(file));
    });
    await new Promise((r) => server.listen(serverPort, "127.0.0.1", r));
    releaseUrl = `http://127.0.0.1:${serverPort}`;
    console.log(`[acceptance] Serving real release assets at ${releaseUrl}`);
  }

  const tempId = `recall-acc-${Date.now()}`;
  const tempHome = path.join("/tmp", `${tempId}-home`);
  const tempBin = path.join("/tmp", `${tempId}-bin`);
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(tempBin, { recursive: true });

  const appPort = await freePort();
  const cli = path.join(tempBin, "recall");

  try {
    // 1 & 2 & 3: Run installer against the real release bundle
    console.log(`[step 1-3] Running install.sh against ${isLive ? "live GitHub release" : "local release bundle"} asynchronously...`);
    const installRes = await runInstaller(installerPath, releaseUrl, tempHome, tempBin, appPort, ["--no-path"]);
    assert.equal(installRes.status, 0, `install.sh failed:\n${installRes.stdout}\n${installRes.stderr}`);
    console.log("✓ Installer downloaded, verified SHA-256, and extracted real bundle.");
    assert.ok(installRes.stdout.includes("checksum verified"), "output must show checksum verified");
    assert.ok(fs.existsSync(cli), "recall CLI binary must exist");

    // 4. Run recall doctor
    console.log("[step 4] Running recall doctor...");
    const doctorRes = spawnSync(cli, ["doctor", "--json"], {
      env: { ...process.env, RECALL_HOME: tempHome },
      encoding: "utf8",
    });
    assert.equal(doctorRes.status, 0, `doctor failed: ${doctorRes.stderr}`);
    const doctorJson = JSON.parse(doctorRes.stdout);
    assert.equal(doctorJson.ok, true, "doctor checks must pass");
    console.log("✓ recall doctor passed all checks.");

    // 5. Start Recall / check status
    console.log("[step 5] Checking Recall status...");
    const statusRes = spawnSync(cli, ["status", "--json"], {
      env: { ...process.env, RECALL_HOME: tempHome },
      encoding: "utf8",
    });
    assert.equal(statusRes.status, 0, `status failed: ${statusRes.stderr}`);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.running, true, "service must be running");
    assert.equal(statusJson.readiness, "ready", "service must report ready");
    console.log(`✓ Recall running (pid ${statusJson.pid}) at ${statusJson.url}`);

    // Read API key
    const keyFile = path.join(tempHome, "mcp.key");
    const apiKey = fs.readFileSync(keyFile, "utf8").trim();
    assert.ok(apiKey.length > 20, "API key must be generated");
    const authHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Connection: "close" };

    // 6. Save a test memory
    console.log("[step 6] Saving test memory via REST API...");
    const memoryText = "Acceptance verification test: persistent developer memory works across agent sessions.";
    const saveRes = await fetch(`http://127.0.0.1:${appPort}/v1/memories`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        content: memoryText,
        category: "architecture_decision",
        containerTag: "recall",
      }),
    });
    if (saveRes.status !== 201) {
      console.error(`save failed with status ${saveRes.status}: ${await saveRes.text()}`);
    }
    assert.equal(saveRes.status, 201, "saving memory must return 201");
    const saveBody = await saveRes.json();
    assert.ok(saveBody.memoryId, "must return memoryId");
    console.log(`✓ Saved memory (id ${saveBody.memoryId})`);

    // 7. Search for the memory
    console.log("[step 7] Searching for the memory via REST API...");
    const searchRes = await fetch(`http://127.0.0.1:${appPort}/v1/search?q=developer+memory&containerTag=recall`, {
      headers: authHeaders,
    });
    if (searchRes.status !== 200) {
      console.error(`search failed with status ${searchRes.status}: ${await searchRes.text()}`);
    }
    assert.equal(searchRes.status, 200, "search must return 200");
    const searchBody = await searchRes.json();
    assert.ok(searchBody.results && searchBody.results.length > 0, "search must return results");
    assert.match(searchBody.results[0].text, /persistent developer memory/, "search result must match text");
    console.log(`✓ Search returned matching memory with score ${searchBody.results[0].score}`);

    // 8. Discover MCP tools
    console.log("[step 8] Discovering MCP tools over stdio adapter...");
    const mcp = await startMcp({
      port: appPort,
      key: apiKey,
      project: "recall",
      cwd: tempHome,
      env: { RECALL_HOME: tempHome },
    });

    try {
      const toolList = await mcp.client.listTools();
      const toolNames = toolList.tools.map((t) => t.name);
      console.log(`✓ MCP tools discovered (${toolNames.length} tools): ${toolNames.join(", ")}`);
      assert.ok(toolNames.includes("recall_search"));
      assert.ok(toolNames.includes("recall_remember"));
      assert.ok(toolNames.includes("recall_get_memory"));
      assert.ok(toolNames.includes("recall_update_memory"));
      assert.ok(toolNames.includes("recall_forget"));
      assert.ok(toolNames.includes("recall_list_projects"));
      assert.ok(toolNames.includes("recall_add_document"));

      // 9. Retrieve memory through MCP
      console.log("[step 9] Retrieving memory via MCP recall_search...");
      const mcpRetrieve = await mcp.client.callTool({
        name: "recall_search",
        arguments: { query: "agent sessions", project: "recall" },
      });
      assert.ok(mcpRetrieve.content && mcpRetrieve.content.length > 0, "MCP recall_search must return content");
      assert.match(mcpRetrieve.content[0].text, /persistent developer memory/, "MCP content must match memory text");
      console.log("✓ Retrieved saved memory through MCP stdio protocol.");
    } finally {
      await mcp.close();
    }

    // 10. Restart Recall
    console.log("[step 10] Restarting Recall service...");
    const stopRes = spawnSync(cli, ["stop", "--json"], {
      env: { ...process.env, RECALL_HOME: tempHome },
      encoding: "utf8",
    });
    assert.equal(stopRes.status, 0);

    const startAgainRes = spawnSync(cli, ["start", "--json"], {
      env: {
        ...process.env,
        RECALL_HOME: tempHome,
        EMBEDDINGS_PROVIDER: "tfidf",
        EXTRACTION_PROVIDER: "regex",
      },
      encoding: "utf8",
    });
    assert.equal(startAgainRes.status, 0);
    console.log("✓ Recall stopped and restarted successfully.");

    // 11. Verify persistence across restart
    console.log("[step 11] Verifying persistence across restart...");
    const fetchAgain = await fetch(`http://127.0.0.1:${appPort}/v1/memories/${saveBody.memoryId}?containerTag=recall`, {
      headers: authHeaders,
    });
    assert.equal(fetchAgain.status, 200);
    const bodyAgain = await fetchAgain.json();
    assert.match(bodyAgain.memory.text, /persistent developer memory/);
    console.log("✓ Persistence confirmed: memory intact after restart.");

    // 12. Uninstall the application
    console.log("[step 12] Uninstalling Recall application...");
    const uninstallRes = spawnSync(cli, ["uninstall", "--json"], {
      env: { ...process.env, RECALL_HOME: tempHome, RECALL_BIN_DIR: tempBin },
      encoding: "utf8",
    });
    assert.equal(uninstallRes.status, 0, `uninstall failed: ${uninstallRes.stderr}`);
    const uninstallData = JSON.parse(uninstallRes.stdout);
    assert.equal(uninstallData.ok, true);
    assert.equal(uninstallData.purged, false);
    console.log("✓ Recall application code and launcher symlink uninstalled.");

    // 13. Confirm user data is preserved
    console.log("[step 13] Confirming user data preservation...");
    assert.equal(fs.existsSync(path.join(tempHome, "app")), false, "app code directory must be deleted");
    assert.equal(fs.existsSync(cli), false, "CLI symlink must be removed");
    assert.equal(fs.existsSync(path.join(tempHome, "data", "recall.db")), true, "recall.db MUST be preserved");
    assert.equal(fs.existsSync(keyFile), true, "API key file MUST be preserved");
    assert.equal(fs.existsSync(path.join(tempHome, "config.json")), true, "config.json MUST be preserved");

    // Verify SQLite directly in preserved database
    const Database = require("better-sqlite3");
    const db = new Database(path.join(tempHome, "data", "recall.db"));
    const row = db.prepare("select text from memories where id = ?").get(saveBody.memoryId);
    db.close();
    assert.ok(row, "memory row must exist in preserved sqlite database");
    assert.match(row.text, /persistent developer memory/);
    console.log("✓ Data preservation verified: SQLite database and memory rows intact after uninstall!");

    console.log("\n=== ALL 13 ACCEPTANCE STEPS PASSED SUCCESSFULLY ===");
    return true;
  } finally {
    // Stop any remaining process
    const pidFile = path.join(tempHome, "run", "recall.pid");
    if (fs.existsSync(pidFile)) {
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    if (server) await new Promise((r) => server.close(r));
    // Clean up temporary acceptance directories
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(tempBin, { recursive: true, force: true });
  }
}

runAcceptance()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`Acceptance test failed: ${err.message}\n${err.stack}`);
    process.exit(1);
  });
