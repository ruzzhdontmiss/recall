const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { mkTmp, rm } = require("./_support");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "bin", "recall.js");

test("cli: uninstall refuses unmanaged checkout, preserves data by default, and requires --yes to purge", () => {
  const home = mkTmp("recall-uninstall-test-");
  const binDir = mkTmp("recall-uninstall-bin-");
  const appVersion = "0.2.0";

  try {
    // 1. Refusal on unmanaged development checkout
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ schemaVersion: 1, installed: false, url: "http://127.0.0.1:6767" }),
      { mode: 0o600 }
    );
    const unmanagedRes = spawnSync(
      process.execPath,
      [CLI, "uninstall", "--json"],
      {
        env: { ...process.env, RECALL_HOME: home, RECALL_INSTALLED: "0" },
        encoding: "utf8",
      }
    );
    assert.notEqual(unmanagedRes.status, 0);
    assert.match(unmanagedRes.stderr, /refusing to uninstall a development checkout/);

    // 2. Set up a managed installation layout
    const appDir = path.join(home, "app", appVersion);
    fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "lib", "cli"), { recursive: true });
    fs.mkdirSync(path.join(home, "data"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(home, "backups"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(home, "cache"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(home, "logs"), { recursive: true, mode: 0o700 });

    // Copy runtime CLI files into the managed app directory
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(appDir, "package.json"));
    fs.copyFileSync(CLI, path.join(appDir, "bin", "recall.js"));
    fs.chmodSync(path.join(appDir, "bin", "recall.js"), 0o755);
    for (const file of fs.readdirSync(path.join(ROOT, "lib", "cli"))) {
      fs.copyFileSync(path.join(ROOT, "lib", "cli", file), path.join(appDir, "lib", "cli", file));
    }

    // Set up current symlink and bin symlink
    fs.symlinkSync(appDir, path.join(home, "current"), "dir");
    const binFile = path.join(binDir, "recall");
    fs.symlinkSync(path.join(home, "current", "bin", "recall.js"), binFile);

    // Create config, key and data
    const config = {
      schemaVersion: 1,
      installed: true,
      url: "http://127.0.0.1:6767",
      port: 6767,
      dataDir: path.join(home, "data"),
      cacheDir: path.join(home, "cache"),
      apiKeyFile: path.join(home, "mcp.key"),
      installedVersion: appVersion,
    };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.writeFileSync(path.join(home, "mcp.key"), "sm_test_uninstall_secret_key\n", { mode: 0o600 });
    fs.writeFileSync(path.join(home, "data", "recall.db"), "SQLITE_TEST_CONTENT");
    fs.writeFileSync(path.join(home, "data", "important_user_memory.txt"), "DO_NOT_DELETE");

    const managedCli = path.join(appDir, "bin", "recall.js");

    // 3. Uninstall without --purge: must preserve user data, config, and mcp.key
    const uninstallRes = spawnSync(
      process.execPath,
      [managedCli, "uninstall", "--json"],
      {
        env: {
          ...process.env,
          RECALL_HOME: home,
          RECALL_BIN_DIR: binDir,
          RECALL_INSTALLED: "1",
        },
        encoding: "utf8",
      }
    );
    assert.equal(uninstallRes.status, 0, `uninstall failed:\n${uninstallRes.stderr}\n${uninstallRes.stdout}`);
    const resData = JSON.parse(uninstallRes.stdout);
    assert.equal(resData.ok, true);
    assert.equal(resData.purged, false);

    // Code removed:
    assert.equal(fs.existsSync(path.join(home, "app")), false, "app code directory should be removed");
    assert.equal(fs.existsSync(path.join(home, "current")), false, "current symlink should be removed");
    assert.equal(fs.existsSync(binFile), false, "bin symlink should be removed");

    // Data preserved:
    assert.equal(fs.existsSync(path.join(home, "data", "recall.db")), true, "database must be preserved");
    assert.equal(fs.readFileSync(path.join(home, "data", "important_user_memory.txt"), "utf8"), "DO_NOT_DELETE");
    assert.equal(fs.existsSync(path.join(home, "mcp.key")), true, "API key must be preserved");
    assert.equal(fs.existsSync(path.join(home, "config.json")), true, "config must be preserved");

    // 4. Test purge without --yes: must fail and preserve data
    // Restore minimal code runner
    fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "lib", "cli"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(appDir, "package.json"));
    fs.copyFileSync(CLI, path.join(appDir, "bin", "recall.js"));
    fs.chmodSync(path.join(appDir, "bin", "recall.js"), 0o755);
    for (const file of fs.readdirSync(path.join(ROOT, "lib", "cli"))) {
      fs.copyFileSync(path.join(ROOT, "lib", "cli", file), path.join(appDir, "lib", "cli", file));
    }
    fs.symlinkSync(appDir, path.join(home, "current"), "dir");

    const purgeWithoutYes = spawnSync(
      process.execPath,
      [managedCli, "uninstall", "--purge"],
      {
        env: { ...process.env, RECALL_HOME: home, RECALL_BIN_DIR: binDir, RECALL_INSTALLED: "1" },
        encoding: "utf8",
      }
    );
    assert.notEqual(purgeWithoutYes.status, 0);
    assert.match(purgeWithoutYes.stderr, /pass --yes to confirm/);
    assert.equal(fs.existsSync(path.join(home, "data", "important_user_memory.txt")), true, "data must still be preserved");

    // 5. Test purge with --yes: permanently purges home
    const purgeWithYes = spawnSync(
      process.execPath,
      [managedCli, "uninstall", "--purge", "--yes", "--json"],
      {
        env: { ...process.env, RECALL_HOME: home, RECALL_BIN_DIR: binDir, RECALL_INSTALLED: "1" },
        encoding: "utf8",
      }
    );
    assert.equal(purgeWithYes.status, 0, `purge failed: ${purgeWithYes.stderr}`);
    const purgeData = JSON.parse(purgeWithYes.stdout);
    assert.equal(purgeData.ok, true);
    assert.equal(purgeData.purged, true);
    assert.equal(fs.existsSync(home), false, "home directory should be completely deleted with --purge --yes");
  } finally {
    rm(home);
    rm(binDir);
  }
});
