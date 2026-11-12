// Safety boundaries: no cross-tenant container access, no arbitrary filesystem
// reads, no secret logging, and no ambiguous destructive operations.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { mkTmp, rm, createKey } = require("./_support");
const { startBackend, startMcp, callTool, textOf, REPO } = require("./_mcp");
const { normalizeBaseUrl } = require("../lib/mcp/recall-client");

let dir;
let allowedDir;
let outsideDir;
let backend;
let key;
let otherKey;
let mcp;

before(async () => {
  dir = mkTmp("recall-mcp-safety-");
  allowedDir = mkTmp("recall-mcp-allowed-");
  outsideDir = mkTmp("recall-mcp-outside-");
  key = createKey(dir, { tenant: "safe", container: "safe" });
  otherKey = createKey(dir, { tenant: "other", container: "other" });
  backend = await startBackend({ dir });

  fs.writeFileSync(path.join(allowedDir, "notes.txt"), "Allowed project notes about the build pipeline.");
  fs.writeFileSync(path.join(allowedDir, "bad.json"), '{"not":"an upload type"}');
  fs.writeFileSync(path.join(allowedDir, "fake.pdf"), "this is not a PDF");
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP-SECRET-DO-NOT-LEAK");
  try {
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(allowedDir, "link.txt"));
  } catch {
    /* symlink creation is best-effort on unusual filesystems */
  }

  mcp = await startMcp({
    port: backend.port,
    key,
    project: "safe",
    name: "safety-client",
    env: { RECALL_MCP_ALLOWED_ROOTS: allowedDir },
  });
});

after(async () => {
  if (mcp) await mcp.close();
  if (backend) await backend.stop();
  rm(dir);
  rm(allowedDir);
  rm(outsideDir);
});

test("a key cannot read or write another tenant's container", async () => {
  const write = await callTool(mcp.client, "recall_remember", {
    content: "Cross-tenant write attempt",
    project: "other",
  });
  assert.equal(write.isError, true);
  assert.match(textOf(write), /403|does not own|forbidden/i);

  const read = await callTool(mcp.client, "recall_search", {
    query: "anything",
    project: "other",
  });
  assert.equal(read.isError, true);
  assert.match(textOf(read), /403|does not own|forbidden/i);

  // The owning key can still use its own container.
  const own = await callTool(mcp.client, "recall_remember", { content: "Safe project fact" });
  assert.notEqual(own.isError, true, textOf(own));
  assert.equal(own.structuredContent.project, "safe");
});

test("document ingestion is limited to allowed roots and supported files", async () => {
  const allowed = await callTool(mcp.client, "recall_add_document", {
    path: path.join(allowedDir, "notes.txt"),
  });
  assert.notEqual(allowed.isError, true, textOf(allowed));
  assert.equal(allowed.structuredContent.status, "ready");
  assert.ok(allowed.structuredContent.chunkCount >= 1);

  const unsupported = await callTool(mcp.client, "recall_add_document", {
    path: path.join(allowedDir, "bad.json"),
  });
  assert.equal(unsupported.isError, true);
  assert.match(textOf(unsupported), /unsupported file type/i);

  const fakePdf = await callTool(mcp.client, "recall_add_document", {
    path: path.join(allowedDir, "fake.pdf"),
  });
  assert.equal(fakePdf.isError, true);
  assert.match(textOf(fakePdf), /valid PDF/i);

  const outside = await callTool(mcp.client, "recall_add_document", {
    path: path.join(outsideDir, "secret.txt"),
  });
  assert.equal(outside.isError, true);
  assert.match(textOf(outside), /outside the allowed roots/i);
  assert.ok(!textOf(outside).includes("TOP-SECRET"), "file contents must never be echoed");

  const symlink = path.join(allowedDir, "link.txt");
  if (fs.existsSync(symlink)) {
    const escaped = await callTool(mcp.client, "recall_add_document", { path: symlink });
    assert.equal(escaped.isError, true);
    assert.match(textOf(escaped), /outside the allowed roots/i);
  }

  const directory = await callTool(mcp.client, "recall_add_document", { path: allowedDir });
  assert.equal(directory.isError, true);
  assert.match(textOf(directory), /not a regular file|unsupported file type/i);

  const missing = await callTool(mcp.client, "recall_add_document", {
    path: path.join(allowedDir, "missing.txt"),
  });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /not found/i);

  // An MCP provenance document must not surface as a document search hit, so an
  // updated memory cannot leak an old revision. Hybrid search may return the
  // memory row, never the wrapper document.
  const search = await callTool(mcp.client, "recall_search", {
    query: "build pipeline",
    mode: "hybrid",
  });
  assert.notEqual(search.isError, true, textOf(search));
  assert.ok(!search.structuredContent.results.some((r) => r.source === "document"));
  assert.ok(search.structuredContent.results.some((r) => r.source === "chunk"));
});

test("forget requires an exact id and never deletes by query", async () => {
  const saved = await callTool(mcp.client, "recall_remember", {
    content: "This row must survive an ambiguous forget attempt.",
    category: "task_status",
  });
  const id = saved.structuredContent.memoryId;

  const ambiguous = await callTool(mcp.client, "recall_forget", { id: "all" });
  assert.equal(ambiguous.isError, true);
  assert.match(textOf(ambiguous), /not found/i);

  const stillThere = await callTool(mcp.client, "recall_get_memory", { id });
  assert.notEqual(stillThere.isError, true, textOf(stillThere));
  assert.equal(stillThere.structuredContent.memory.effectiveStatus, "active");
});

test("authentication failures are actionable and never echo the key", async () => {
  const wrongKey = "sm_wrong_key_for_testing_1234567890";
  const bad = await startMcp({
    port: backend.port,
    key: wrongKey,
    project: "safe",
    name: "wrong-key-client",
  });
  try {
    const result = await callTool(bad.client, "recall_search", { query: "anything" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /401|rejected the API key/i);
    assert.ok(!textOf(result).includes(wrongKey), "tool errors must not echo the key");
    assert.ok(!bad.stderr().includes(wrongKey), "stderr must not echo the key");
  } finally {
    await bad.close();
  }
  assert.ok(!mcp.stderr().includes(key), "stderr must never contain the configured key");
  assert.ok(!mcp.stderr().includes(REPO), "stderr should not dump repository paths on success");
});

test("remote URLs are refused unless explicitly allowed", () => {
  assert.throws(() => normalizeBaseUrl("http://example.com:6767"), /not loopback/i);
  assert.throws(() => normalizeBaseUrl("https://recall.example.com"), /not loopback/i);
  assert.throws(() => normalizeBaseUrl("file:///tmp/recall"), /http/i);
  assert.throws(() => normalizeBaseUrl("http://user:pass@127.0.0.1:6767"), /credentials/i);
  assert.equal(normalizeBaseUrl("http://127.0.0.1:6767"), "http://127.0.0.1:6767");
  assert.equal(normalizeBaseUrl("http://localhost:6767/"), "http://localhost:6767");
  assert.equal(
    normalizeBaseUrl("https://recall.example.com", { allowRemote: true }),
    "https://recall.example.com"
  );
});