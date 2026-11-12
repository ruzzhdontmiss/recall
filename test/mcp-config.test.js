// MCP configuration and project-resolution unit tests. No backend or client is
// started here: these cover the deterministic discovery rules that decide which
// namespace a memory lands in and which files a document tool may read.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { mkTmp, rm } = require("./_support");
const {
  normalizeProjectTag,
  resolveProject,
  findGitRoot,
} = require("../lib/mcp/project");
const { loadConfig, readKeyFile } = require("../lib/mcp/config");

test("explicit project wins and existing valid tags are preserved", () => {
  const resolved = resolveProject({ explicit: "Sonora_2", cwd: mkTmp("recall-proj-"), env: {} });
  assert.equal(resolved.project, "Sonora_2");
  assert.equal(resolved.source, "argument");
});

test("project names that would be invalid tags are slugified", () => {
  assert.equal(normalizeProjectTag("My Project / API"), "my-project-api");
  assert.equal(normalizeProjectTag("  ---  "), null);
  assert.equal(normalizeProjectTag(""), null);
  assert.equal(normalizeProjectTag(42), null);
  assert.throws(
    () => resolveProject({ explicit: "!!!", cwd: mkTmp("recall-proj-"), env: {} }),
    /invalid project name/i
  );
});

test("the nearest .recall-project file overrides the git root name", () => {
  const root = mkTmp("recall-proj-file-");
  try {
    const nested = path.join(root, "packages", "api");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".recall-project"), "# comment\nsonora\n");
    const resolved = resolveProject({ cwd: nested, env: {} });
    assert.equal(resolved.project, "sonora");
    assert.equal(resolved.source, "project-file");
    assert.equal(resolved.projectFile, path.join(root, ".recall-project"));
    assert.equal(findGitRoot(nested), root);
  } finally {
    rm(root);
  }
});

test("the git root basename is the fallback inside a repository", () => {
  const root = mkTmp("recall-git-root-");
  try {
    fs.mkdirSync(path.join(root, ".git"));
    const nested = path.join(root, "src", "deep");
    fs.mkdirSync(nested, { recursive: true });
    const resolved = resolveProject({ cwd: nested, env: {} });
    assert.equal(resolved.project, path.basename(root));
    assert.equal(resolved.source, "git-root");
  } finally {
    rm(root);
  }
});

test("a 0600 key file is read without exposing the value in config", () => {
  const dir = mkTmp("recall-mcp-config-");
  try {
    const keyFile = path.join(dir, "mcp.key");
    fs.writeFileSync(keyFile, "sm_test_key_value\n", { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    const config = loadConfig({
      cwd: dir,
      env: {
        RECALL_PROJECT: "configtest",
        RECALL_API_KEY_FILE: keyFile,
        RECALL_URL: "http://127.0.0.1:6767",
      },
    });
    assert.equal(config.apiKey, "sm_test_key_value");
    assert.equal(config.keySource, "file");
    assert.equal(config.project, "configtest");
    assert.deepEqual(config.allowedRoots, [dir]);
    assert.deepEqual(config.warnings, []);
    const file = readKeyFile(keyFile);
    assert.equal(file.insecure, false);
  } finally {
    rm(dir);
  }
});

test("an insecure key file is reported but still used", () => {
  const dir = mkTmp("recall-mcp-keymode-");
  try {
    const keyFile = path.join(dir, "mcp.key");
    fs.writeFileSync(keyFile, "sm_test_key_value\n", { mode: 0o644 });
    fs.chmodSync(keyFile, 0o644);
    const config = loadConfig({
      cwd: dir,
      env: { RECALL_PROJECT: "configtest", RECALL_API_KEY_FILE: keyFile },
    });
    assert.equal(config.apiKey, "sm_test_key_value");
    assert.ok(config.warnings.some((w) => /chmod 600/.test(w)));
  } finally {
    rm(dir);
  }
});

test("a missing key is reported as a warning, not a crash", () => {
  const dir = mkTmp("recall-mcp-nokey-");
  try {
    const config = loadConfig({
      cwd: dir,
      env: {
        RECALL_PROJECT: "configtest",
        RECALL_API_KEY_FILE: path.join(dir, "missing.key"),
      },
    });
    assert.equal(config.apiKey, null);
    assert.ok(config.warnings.some((w) => /no API key configured/.test(w)));
  } finally {
    rm(dir);
  }
});

test("document access defaults to the project root only", () => {
  const root = mkTmp("recall-mcp-roots-");
  try {
    fs.mkdirSync(path.join(root, ".git"));
    const nested = path.join(root, "src");
    fs.mkdirSync(nested);
    const config = loadConfig({
      cwd: nested,
      env: { RECALL_PROJECT: "roots", RECALL_API_KEY: "sm_test_key_value" },
    });
    assert.deepEqual(config.allowedRoots, [root]);
  } finally {
    rm(root);
  }
});