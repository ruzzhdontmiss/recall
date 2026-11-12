// Shared-memory semantics across two independent MCP client sessions:
// remember, search, REST retrieval, dedupe, revision/update, forget and
// project isolation.

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { mkTmp, rm, createKey } = require("./_support");
const { startBackend, startMcp, callTool, textOf } = require("./_mcp");

const DECISION =
  "Decision: the MCP adapter is a stdio process that calls the authenticated local REST API instead of opening SQLite itself.";
const REVISED =
  "Revised decision: the MCP adapter is a stdio process over the authenticated local REST API, with one backend owning SQLite and embeddings.";
const SONORA = "Sonora uses a queue worker named Aurora for nightly thumbnail generation.";

let dir;
let backend;
let key;
let mcpA;
let mcpB;

before(async () => {
  dir = mkTmp("recall-mcp-memory-");
  key = createKey(dir, { tenant: "memory", container: "recall" });
  backend = await startBackend({ dir });
  mcpA = await startMcp({ port: backend.port, key, project: "recall", name: "client-a" });
  mcpB = await startMcp({ port: backend.port, key, project: "recall", name: "client-b" });
});

after(async () => {
  if (mcpA) await mcpA.close();
  if (mcpB) await mcpB.close();
  if (backend) await backend.stop();
  rm(dir);
});

async function rest(pathname) {
  const res = await fetch(backend.base + pathname, {
    headers: { Authorization: `Bearer ${key}` },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("client A saves; client B and the REST API retrieve the same memory", async () => {
  const saved = await callTool(mcpA.client, "recall_remember", {
    content: DECISION,
    category: "architecture_decision",
    importance: "high",
    source: "claude-code",
  });
  assert.notEqual(saved.isError, true, textOf(saved));
  const data = saved.structuredContent;
  assert.equal(data.created, true);
  assert.equal(data.duplicate, false);
  assert.ok(data.memoryId);

  const found = await callTool(mcpB.client, "recall_search", {
    query: "stdio adapter authenticated REST API",
    project: "recall",
  });
  assert.notEqual(found.isError, true, textOf(found));
  const hit = found.structuredContent.results.find((r) => r.id === data.memoryId);
  assert.ok(hit, "the second client must see the memory saved by the first");
  assert.equal(hit.category, "architecture_decision");
  assert.equal(hit.importance, "high");
  assert.equal(hit.memorySource, "claude-code");
  assert.ok(hit.updatedAt);

  const viaRest = await rest(`/v1/memories/${data.memoryId}?containerTag=recall`);
  assert.equal(viaRest.status, 200);
  assert.equal(viaRest.body.memory.text, DECISION);
  assert.equal(viaRest.body.memory.effectiveStatus, "active");

  // The provenance document behind an MCP memory is internal; the document
  // list must show real uploads only, while the memory row stays visible.
  const docs = await rest("/v1/documents?containerTag=recall");
  assert.equal(docs.status, 200);
  assert.ok(!docs.body.documents.some((doc) => doc.source === "mcp"));
});

test("an exact duplicate is deduplicated instead of creating a second row", async () => {
  const first = await callTool(mcpA.client, "recall_search", {
    query: "stdio adapter authenticated REST API",
  });
  const id = first.structuredContent.results[0].id;

  const again = await callTool(mcpB.client, "recall_remember", { content: `  ${DECISION}  ` });
  assert.notEqual(again.isError, true, textOf(again));
  assert.equal(again.structuredContent.created, false);
  assert.equal(again.structuredContent.duplicate, true);
  assert.equal(again.structuredContent.memoryId, id);
});

test("content updates create a revision and supersede the old row", async () => {
  const before = await callTool(mcpA.client, "recall_search", { query: "stdio adapter REST API" });
  const oldId = before.structuredContent.results[0].id;

  const updated = await callTool(mcpB.client, "recall_update_memory", {
    id: oldId,
    content: REVISED,
    importance: "high",
  });
  assert.notEqual(updated.isError, true, textOf(updated));
  assert.equal(updated.structuredContent.contentChanged, true);
  assert.equal(updated.structuredContent.supersededId, oldId);
  assert.notEqual(updated.structuredContent.memoryId, oldId);
  const newId = updated.structuredContent.memoryId;

  const search = await callTool(mcpA.client, "recall_search", {
    query: "one backend owning SQLite and embeddings",
  });
  assert.ok(search.structuredContent.results.some((r) => r.id === newId));
  assert.ok(!search.structuredContent.results.some((r) => r.id === oldId));

  const oldRow = await rest(`/v1/memories/${oldId}?containerTag=recall`);
  assert.equal(oldRow.body.memory.effectiveStatus, "superseded");
  const newRow = await rest(`/v1/memories/${newId}?containerTag=recall`);
  assert.equal(newRow.body.memory.effectiveStatus, "active");
  assert.equal(newRow.body.memory.supersedes, oldId);

  // A superseded revision must not be updated (or silently revived).
  const stale = await callTool(mcpB.client, "recall_update_memory", {
    id: oldId,
    content: "Attempt to edit a historical revision.",
  });
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /superseded/i);

  const metadata = await callTool(mcpA.client, "recall_update_memory", {
    id: newId,
    category: "implementation",
    importance: "medium",
  });
  assert.equal(metadata.structuredContent.contentChanged, false);
  assert.equal(metadata.structuredContent.memoryId, newId);
  const metaRow = await rest(`/v1/memories/${newId}?containerTag=recall`);
  assert.equal(metaRow.body.memory.category, "implementation");
  assert.equal(metaRow.body.memory.importance, "medium");
});

test("forget is exact, soft, and removes the memory from search", async () => {
  const search = await callTool(mcpB.client, "recall_search", {
    query: "one backend owning SQLite and embeddings",
  });
  const id = search.structuredContent.results[0].id;

  const bad = await callTool(mcpB.client, "recall_forget", { id: "not-a-real-memory" });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /not found/i);

  const forgotten = await callTool(mcpA.client, "recall_forget", { id });
  assert.notEqual(forgotten.isError, true, textOf(forgotten));
  assert.equal(forgotten.structuredContent.forgotten, true);

  const after = await callTool(mcpB.client, "recall_search", {
    query: "one backend owning SQLite and embeddings",
  });
  assert.ok(!after.structuredContent.results.some((r) => r.id === id));
  const row = await rest(`/v1/memories/${id}?containerTag=recall`);
  assert.equal(row.body.memory.effectiveStatus, "forgotten");

  const updateForgotten = await callTool(mcpB.client, "recall_update_memory", {
    id,
    category: "task_status",
  });
  assert.equal(updateForgotten.isError, true);
  assert.match(textOf(updateForgotten), /forgotten/i);

  // A forgotten memory is not an active duplicate: remembering it again creates
  // a fresh row rather than reviving the deleted one.
  const recreated = await callTool(mcpB.client, "recall_remember", { content: REVISED });
  assert.equal(recreated.structuredContent.created, true);
  assert.notEqual(recreated.structuredContent.memoryId, id);
});

test("projects are isolated and listable", async () => {
  const saved = await callTool(mcpA.client, "recall_remember", {
    content: SONORA,
    project: "sonora",
    category: "implementation",
  });
  assert.notEqual(saved.isError, true, textOf(saved));

  const inSonora = await callTool(mcpB.client, "recall_search", {
    query: "Aurora nightly thumbnail",
    project: "sonora",
  });
  assert.ok(inSonora.structuredContent.results.some((r) => r.id === saved.structuredContent.memoryId));

  const inRecall = await callTool(mcpB.client, "recall_search", {
    query: "Aurora nightly thumbnail",
    project: "recall",
  });
  assert.ok(
    !inRecall.structuredContent.results.some((r) => r.text.includes("Aurora")),
    "a sonora memory must not leak into recall"
  );

  const projects = await callTool(mcpB.client, "recall_list_projects", {});
  assert.ok(projects.structuredContent.projects.includes("recall"));
  assert.ok(projects.structuredContent.projects.includes("sonora"));

  const forbidden = await callTool(mcpB.client, "recall_search", {
    query: "anything",
    project: "another-tenant-project",
  });
  assert.equal(forbidden.isError, true);
  assert.match(textOf(forbidden), /403|does not own|forbidden/i);
});

test("invalid memory metadata is rejected without creating rows", async () => {
  const listBefore = await rest("/v1/memories?containerTag=recall");
  const countBefore = listBefore.body.memories.length;
  const bad = await callTool(mcpA.client, "recall_remember", {
    content: "A note with invalid metadata",
    importance: "urgent",
  });
  assert.equal(bad.isError, true);
  const listAfter = await rest("/v1/memories?containerTag=recall");
  assert.equal(listAfter.body.memories.length, countBefore);
});