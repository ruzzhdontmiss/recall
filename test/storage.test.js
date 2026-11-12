const { test } = require("node:test");
const assert = require("node:assert");
const path = require("path");
const fs = require("fs");
const sqlite = require("../lib/storage/sqlite");
const { mkTmp, rm } = require("./_support");

function freshStore(t) {
  const dir = mkTmp();
  const file = path.join(dir, "recall.db");
  const store = sqlite.create({ file });
  t.after(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    rm(dir);
  });
  return { store, file, dir };
}

const DOC = {
  id: "d1",
  containerTag: "u1",
  content: "hello world",
  createdAt: "2024-01-01T00:00:00.000Z",
};

const MEM = {
  id: "m1",
  documentId: "d1",
  containerTag: "u1",
  text: "hello world",
  type: "static",
  slot: "greeting",
  slotValue: "hello",
  status: "active",
  createdAt: "2024-01-01T00:00:00.000Z",
  expiresAt: null,
  supersedes: null,
  extractedBy: "regex",
};

test("CRUD: add, read, update embedding", (t) => {
  const { store } = freshStore(t);
  store.addDocument({ ...DOC, embedding: [1.5, -2.25, 0] });
  store.addMemory({ ...MEM, embedding: null });

  assert.equal(store.documents.length, 1);
  assert.equal(store.memories.length, 1);
  assert.deepEqual(store.documents[0].embedding, [1.5, -2.25, 0]);
  assert.equal(store.memories[0].embedding, null);

  const updated = store.updateEmbedding("memory", "m1", [0.5, 0.5]);
  assert.deepEqual(updated.embedding, [0.5, 0.5]);
  assert.deepEqual(store.memories[0].embedding, [0.5, 0.5]);
  assert.equal(store.updateEmbedding("memory", "nope", [1]), null);
});

test("vector validation rejects bad embeddings and never truncates", (t) => {
  const { store } = freshStore(t);
  assert.throws(() => store.addDocument({ ...DOC, embedding: ["x"] }), /finite/);
  assert.throws(() => store.addDocument({ ...DOC, id: "d2", embedding: [] }), /non-empty/);
  assert.throws(() => store.addDocument({ ...DOC, id: "d3", embedding: [1, NaN] }), /finite/);
  assert.equal(store.documents.length, 0);

  // full 768-dim round-trip preserves every value exactly
  const vec = Array.from({ length: 768 }, (_, i) => (i % 7) * 0.123456789);
  store.addDocument({ ...DOC, id: "d4", embedding: vec });
  assert.deepEqual(store.documents[0].embedding, vec);
});

test("forgetMemory enforces container ownership", (t) => {
  const { store } = freshStore(t);
  store.addDocument({ ...DOC });
  store.addMemory({ ...MEM });

  assert.equal(store.forgetMemory("m1", "OTHER"), null, "cross-container forget must not match");
  assert.equal(store.memories[0].status, "active");

  const forgotten = store.forgetMemory("m1", "u1");
  assert.equal(forgotten.status, "forgotten");
  assert.equal(store.memories[0].status, "forgotten");
});

test("transaction commits related writes atomically", (t) => {
  const { store, file } = freshStore(t);
  store.transaction(() => {
    store.addDocument({ ...DOC });
    store.addMemory({ ...MEM });
  });
  assert.equal(store.documents.length, 1);
  assert.equal(store.memories.length, 1);

  const reopened = sqlite.create({ file });
  assert.equal(reopened.documents.length, 1);
  assert.equal(reopened.memories.length, 1);
  reopened.close();
});

test("transaction rolls back both SQL and the in-memory mirror", (t) => {
  const { store, file } = freshStore(t);
  assert.throws(
    () =>
      store.transaction(() => {
        store.addDocument({ ...DOC, id: "keep-me" });
        throw new Error("boom");
      }),
    /boom/
  );
  assert.equal(store.documents.length, 0, "in-memory mirror must be reverted");

  const reopened = sqlite.create({ file });
  assert.equal(reopened.documents.length, 0, "on-disk rows must be reverted");
  reopened.close();
});

test("constraint failure inside a transaction reverts earlier writes", (t) => {
  const { store } = freshStore(t);
  store.addDocument({ ...DOC });
  assert.throws(() =>
    store.transaction(() => {
      store.addDocument({ ...DOC, id: "tmp", content: "tmp" });
      store.addDocument({ ...DOC }); // duplicate PK -> throws
    })
  );
  assert.deepEqual(
    store.documents.map((d) => d.id),
    ["d1"],
    "the temp row must be rolled back"
  );
});

test("data and vectors survive close/reopen", (t) => {
  const { store, file } = freshStore(t);
  const vec = [0.25, 0.5, 0.75, 1];
  store.addDocument({ ...DOC, embedding: vec });
  store.addMemory({ ...MEM, embedding: vec });
  store.close();

  const reopened = sqlite.create({ file });
  assert.deepEqual(reopened.documents[0].embedding, vec);
  assert.deepEqual(reopened.memories[0].embedding, vec);
  assert.equal(reopened.memories[0].slot, "greeting");
  reopened.close();
});

test("embedding dimension metadata is stored", (t) => {
  const { store, file } = freshStore(t);
  store.addDocument({ ...DOC, embedding: [1, 2, 3] });
  const row = store.db.prepare("SELECT embedding_dim, embedding_provider FROM documents").get();
  assert.equal(row.embedding_dim, 3);
  assert.ok(typeof row.embedding_provider === "string" && row.embedding_provider.length > 0);
});

test("reset clears all rows", (t) => {
  const { store } = freshStore(t);
  store.addDocument({ ...DOC });
  store.addMemory({ ...MEM });
  store.reset();
  assert.equal(store.documents.length, 0);
  assert.equal(store.memories.length, 0);
});

test("a second connection's writes are visible after reload", (t) => {
  const { store, file } = freshStore(t);
  const other = sqlite.create({ file });
  other.addDocument({ ...DOC, id: "external" });
  other.close();

  assert.equal(store.documents.length, 0, "mirror is stale before reload");
  store.reload();
  assert.deepEqual(
    store.documents.map((d) => d.id),
    ["external"]
  );
});

test("migrations are applied once, in order, and are idempotent", (t) => {
  const { store, file } = freshStore(t);
  const versions = store.db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((r) => r.version);
  assert.deepEqual(versions, [
    "001_init.sql",
    "002_auth.sql",
    "003_documents.sql",
    "004_memory_metadata.sql",
  ]);

  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const table of ["documents", "memories", "containers", "api_keys", "chunks"]) {
    assert.ok(tables.includes(table), `${table} must exist`);
  }

  // 003 is additive: upload metadata columns exist on documents.
  const docCols = store.db
    .prepare("PRAGMA table_info(documents)")
    .all()
    .map((r) => r.name);
  for (const col of ["content_hash", "storage_key", "chunk_count", "previous_document_id"]) {
    assert.ok(docCols.includes(col), `documents.${col} must exist`);
  }

  // 004 is additive: agent-memory attribution/classification columns exist and
  // are nullable, so extraction-pipeline rows need no backfill.
  const memCols = store.db
    .prepare("PRAGMA table_info(memories)")
    .all()
    .map((r) => r.name);
  for (const col of ["category", "importance", "source", "updated_at"]) {
    assert.ok(memCols.includes(col), `memories.${col} must exist`);
  }

  // Re-opening must not re-run migrations (idempotent) or throw on existing tables.
  const again = sqlite.create({ file });
  try {
    const versions2 = again.db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((r) => r.version);
    assert.deepEqual(versions2, versions);
  } finally {
    again.close();
  }
});

test("claimContainer returns false (never throws) when another tenant wins the insert race", (t) => {
  const { store } = freshStore(t);
  store.db
    .prepare("INSERT INTO containers (container_tag, tenant_id, created_at) VALUES (?, ?, ?)")
    .run("race_tag", "other_tenant", "2024-01-01T00:00:00.000Z");

  // Force the TOCTOU window: the first ownership lookup misses (the competing
  // row is not "visible" to us yet), then the INSERT hits the existing row.
  const realGet = store.getContainer.bind(store);
  let calls = 0;
  store.getContainer = (tag) => {
    calls += 1;
    return calls === 1 ? null : realGet(tag);
  };

  const claimed = store.claimContainer("race_tag", "my_tenant");
  assert.equal(claimed, false, "a lost race must return false, not throw");
  assert.equal(realGet("race_tag").tenantId, "other_tenant", "ownership must never be overwritten");
});

test("003 upgrades a pre-existing Phase-3 database without touching old rows", (t) => {
  const dir = mkTmp();
  const file = path.join(dir, "legacy.db");
  t.after(() => rm(dir));

  // Build a database as it existed before Phase 4: only 001 + 002 applied.
  const Database = require("better-sqlite3");
  const migDir = path.join(__dirname, "..", "lib", "storage", "migrations");
  const raw = new Database(file);
  raw.exec(fs.readFileSync(path.join(migDir, "001_init.sql"), "utf-8"));
  raw.exec(fs.readFileSync(path.join(migDir, "002_auth.sql"), "utf-8"));
  raw.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
  );
  const mark = raw.prepare(
    "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)"
  );
  mark.run("001_init.sql", "2024-01-01T00:00:00.000Z");
  mark.run("002_auth.sql", "2024-01-01T00:00:00.000Z");
  // Legacy rows use only the pre-Phase-4 columns.
  raw
    .prepare("INSERT INTO documents (id, container_tag, content, created_at) VALUES (?, ?, ?, ?)")
    .run("legacy1", "u1", "old text", "2024-01-01T00:00:00.000Z");
  raw
    .prepare(
      "INSERT INTO memories (id, document_id, container_tag, text, type, slot, slot_value, status, created_at, expires_at, supersedes, extracted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "legacymem",
      "legacy1",
      "u1",
      "old fact",
      "static",
      "greeting",
      "old",
      "active",
      "2024-01-01T00:00:00.000Z",
      null,
      null,
      "regex"
    );
  raw.close();

  // Opening through the store applies 003 additively.
  const store = sqlite.create({ file });
  t.after(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
  });

  const doc = store.getDocument("legacy1", "u1");
  assert.ok(doc, "a legacy document must still load");
  assert.equal(doc.content, "old text");
  assert.ok(!("source" in doc), "legacy documents keep their Phase-3 shape");
  assert.equal(store.listMemories("u1").length, 1, "legacy memories are untouched");
  assert.equal(store.listChunks("u1").length, 0, "no chunks exist for legacy rows");
  assert.equal(store.findDocumentByHash("u1", null), null);

  const versions = store.db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((r) => r.version);
  assert.deepEqual(versions, [
    "001_init.sql",
    "002_auth.sql",
    "003_documents.sql",
    "004_memory_metadata.sql",
  ]);
});

test("supersedeSlot writes through so supersession survives reopen", (t) => {
  const { store, file } = freshStore(t);
  store.addDocument({ ...DOC });
  store.addMemory({ ...MEM, id: "m1", slot: "location", text: "I live in Berlin." });
  store.addMemory({ ...MEM, id: "m2", slot: "employer", text: "I work at Acme." });

  const changed = store.supersedeSlot("u1", "location", "2024-06-01T00:00:00.000Z");
  assert.deepEqual(changed, ["m1"]);
  assert.equal(store.memories.find((m) => m.id === "m1").status, "superseded");

  // Reopen: the supersession must be durable, not just in the in-memory mirror.
  store.close();
  const reopened = sqlite.create({ file });
  try {
    const berlin = reopened.memories.find((m) => m.id === "m1");
    assert.equal(berlin.status, "superseded");
    assert.equal(berlin.supersededAt, "2024-06-01T00:00:00.000Z");
    assert.equal(reopened.memories.find((m) => m.id === "m2").status, "active");
  } finally {
    reopened.close();
  }
});
