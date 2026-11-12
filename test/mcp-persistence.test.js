// Persistence: a memory saved by one MCP process survives both an MCP restart
// and a full Recall backend restart, and remains visible to a fresh client.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { mkTmp, rm, createKey } = require("./_support");
const { startBackend, startMcp, callTool, textOf } = require("./_mcp");

const CONTENT =
  "Persistence decision: SQLite under DATA_DIR is the only store; the stdio adapter keeps no local memory copy.";

let dir;
let key;
let backend;

before(async () => {
  dir = mkTmp("recall-mcp-persist-");
  key = createKey(dir, { tenant: "persist", container: "persist" });
  backend = await startBackend({ dir });
});

after(async () => {
  if (backend) await backend.stop();
  rm(dir);
});

test("memory survives MCP restart and backend restart", async () => {
  const first = await startMcp({
    port: backend.port,
    key,
    project: "persist",
    name: "persist-writer",
  });
  let memoryId;
  try {
    const saved = await callTool(first.client, "recall_remember", {
      content: CONTENT,
      category: "architecture_decision",
    });
    assert.notEqual(saved.isError, true, textOf(saved));
    memoryId = saved.structuredContent.memoryId;
  } finally {
    await first.close();
  }

  const second = await startMcp({
    port: backend.port,
    key,
    project: "persist",
    name: "persist-reader",
  });
  try {
    const found = await callTool(second.client, "recall_search", { query: "stdio adapter memory copy" });
    assert.ok(found.structuredContent.results.some((r) => r.id === memoryId));
  } finally {
    await second.close();
  }

  // Full backend restart: a new process, same DATA_DIR.
  await backend.stop();
  backend = await startBackend({ dir });

  const third = await startMcp({
    port: backend.port,
    key,
    project: "persist",
    name: "persist-after-backend-restart",
  });
  try {
    const found = await callTool(third.client, "recall_search", { query: "SQLite DATA_DIR only store" });
    const hit = found.structuredContent.results.find((r) => r.id === memoryId);
    assert.ok(hit, "the memory must survive a backend process restart");
    assert.equal(hit.text, CONTENT);

    const direct = await callTool(third.client, "recall_get_memory", { id: memoryId });
    assert.notEqual(direct.isError, true, textOf(direct));
    assert.equal(direct.structuredContent.memory.text, CONTENT);
  } finally {
    await third.close();
  }

  const res = await fetch(`${backend.base}/v1/memories/${memoryId}?containerTag=persist`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.memory.text, CONTENT);
});