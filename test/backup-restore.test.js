// Backup and restore integration tests.
//
// These use a real SQLite store (and the legacy JSON store), real upload files,
// real hashes and a real server process started against the restored directory.
// They cover the failure modes that matter: a live database copied consistently,
// overwrite refusal, path traversal in a manifest, corrupted files, missing
// referenced uploads and symlinks.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("node:child_process");
const { mkTmp, rm, freePort, waitReady } = require("./_support");

process.env.EMBEDDINGS_PROVIDER = "tfidf";
process.env.EXTRACTION_PROVIDER = "regex";

const {
  createBackup,
  inspectBackup,
  restoreBackup,
  MANIFEST_NAME,
} = require("../lib/backup");
const { create: createSqlite } = require("../lib/storage/sqlite");
const { create: createJson } = require("../lib/storage/json");
const { issueApiKey } = require("../lib/auth");

const ROOT = path.join(__dirname, "..");
const CONTAINER = "backup-user";
const DOC_ID = "doc_backup_test";
const CHUNK_ID = "chunk_backup_test";
const MEMORY_ID = "mem_backup_test";
const DOC_TEXT =
  "Deployment runbook: the blue-green canary rollout requires two approvals from the platform team.";
const MEMORY_TEXT = "I work at Globex Inc. as a staff engineer.";
const FILE_TEXT = "Uploaded runbook: blue-green canary rollout, two approvals.\n";

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function sourceFor(dir, backend) {
  return {
    dataDir: dir,
    backend,
    dbFile: path.join(dir, backend === "json" ? "store.json" : "recall.db"),
    uploadDir: path.join(dir, "uploads"),
    dbName: backend === "json" ? "store.json" : "recall.db",
  };
}

function seed(backend = "sqlite", prefix = "recall-backup-test-") {
  const root = mkTmp(prefix);
  const dir = path.join(root, "source");
  const uploads = path.join(dir, "uploads");
  fs.mkdirSync(uploads, { recursive: true });

  const fileBytes = Buffer.from(FILE_TEXT);
  fs.writeFileSync(path.join(uploads, "doc-1.pdf"), fileBytes, { mode: 0o600 });
  // Unreferenced but valid uploads are included too.
  fs.writeFileSync(path.join(uploads, "extra.txt"), "unrelated but stored\n", { mode: 0o600 });
  // These must never enter a backup.
  fs.mkdirSync(path.join(uploads, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(uploads, "tmp", "leftover.tmp"), "transient");
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "must not be followed");
  fs.symlinkSync(outside, path.join(uploads, "link.pdf"));

  const now = new Date().toISOString();
  const store =
    backend === "json"
      ? createJson({ file: path.join(dir, "store.json") })
      : createSqlite({ file: path.join(dir, "recall.db") });

  const { key } = issueApiKey(store, {
    tenantId: "backup-tenant",
    containerTag: CONTAINER,
    name: "backup-test",
  });

  store.addDocument(
    {
      id: DOC_ID,
      containerTag: CONTAINER,
      content: DOC_TEXT,
      createdAt: now,
      source: "upload",
      filename: "runbook.txt",
      mediaType: "text/plain",
      byteSize: fileBytes.length,
      contentHash: sha256(fileBytes),
      status: "ready",
      storageKey: "doc-1.pdf",
      chunkCount: 1,
      updatedAt: now,
    },
    { provider: "tfidf", model: null }
  );
  store.addChunk({
    id: CHUNK_ID,
    documentId: DOC_ID,
    containerTag: CONTAINER,
    chunkIndex: 0,
    page: null,
    charStart: 0,
    charEnd: DOC_TEXT.length,
    text: DOC_TEXT,
    createdAt: now,
  });
  store.addMemory({
    id: MEMORY_ID,
    documentId: DOC_ID,
    containerTag: CONTAINER,
    text: MEMORY_TEXT,
    type: "fact",
    slot: "employer",
    slotValue: "Globex Inc.",
    status: "active",
    createdAt: now,
  });
  store.close();

  return {
    root,
    dir,
    uploads,
    key,
    source: sourceFor(dir, backend),
    fileBytes,
    backend,
  };
}

function stop(child) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 10000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function withRestoredServer(restoredDir, key, fn) {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "",
      DATA_DIR: restoredDir,
      PORT: String(port),
      STORAGE_BACKEND: "sqlite",
      EMBEDDINGS_PROVIDER: "tfidf",
      EXTRACTION_PROVIDER: "regex",
      AUTH_MODE: "required",
      RATE_LIMIT_PER_MIN: "100000",
      RATE_LIMIT_EXPENSIVE_PER_MIN: "100000",
      PRE_PARSE_RATE_LIMIT_PER_MIN: "100000",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 8000) stderr += chunk.toString();
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitReady(port);
    await fn(base);
  } catch (err) {
    if (stderr) err.message += `\nserver stderr:\n${stderr}`;
    throw err;
  } finally {
    await stop(child);
  }
}

async function get(base, key, endpoint) {
  const res = await fetch(base + endpoint, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const raw = await res.text();
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return { status: res.status, body, raw };
}

test("SQLite backup is consistent, excludes transient/symlink files, and verifies", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "backup");
    const result = await createBackup({ source: ctx.source, outDir });

    assert.equal(result.manifest.backend, "sqlite");
    assert.deepEqual(result.manifest.counts, {
      documents: 1,
      memories: 1,
      chunks: 1,
      containers: 1,
      apiKeys: 1,
    });
    assert.equal(result.manifest.uploads.count, 2);
    assert.deepEqual(
      result.manifest.uploads.files.map((f) => f.name).sort(),
      ["doc-1.pdf", "extra.txt"]
    );
    assert.equal(result.manifest.uploads.referenced, 1);
    assert.equal(result.manifest.uploads.skipped, 1, "the symlink is reported, never copied");
    assert.deepEqual(fs.readdirSync(path.join(outDir, "uploads")).sort(), [
      "doc-1.pdf",
      "extra.txt",
    ]);
    assert.ok(!fs.existsSync(path.join(outDir, "uploads", "tmp")));

    // The database copy is self-contained: no WAL/SHM sidecar is needed.
    assert.ok(fs.existsSync(path.join(outDir, "recall.db")));
    assert.ok(!fs.existsSync(path.join(outDir, "recall.db-wal")));
    assert.ok(!fs.existsSync(path.join(outDir, "recall.db-shm")));

    assert.equal(fs.statSync(path.join(outDir, MANIFEST_NAME)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(outDir, "recall.db")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(outDir, "uploads", "doc-1.pdf")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(outDir).mode & 0o777, 0o700);

    // The manifest describes data, never content, keys or paths.
    const manifestText = fs.readFileSync(path.join(outDir, MANIFEST_NAME), "utf-8");
    assert.ok(!manifestText.includes(ctx.key), "the raw API key must never be in a backup");
    assert.ok(!manifestText.includes("Globex"), "document/memory content must not be in the manifest");
    assert.ok(!manifestText.includes(ctx.dir), "absolute source paths must not be in the manifest");

    const inspected = await inspectBackup(outDir);
    assert.deepEqual(inspected.counts, result.manifest.counts);
    assert.equal(inspected.uploads.count, 2);
  } finally {
    rm(ctx.root);
  }
});

test("restore into a fresh directory preserves data and supports real retrieval", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "backup");
    await createBackup({ source: ctx.source, outDir });
    const restored = path.join(ctx.root, "restored");

    const result = await restoreBackup({
      backupDir: outDir,
      targetDir: restored,
      source: sourceFor(path.join(ctx.root, "live"), "sqlite"),
    });
    assert.equal(result.backend, "sqlite");
    assert.deepEqual(result.counts, {
      documents: 1,
      memories: 1,
      chunks: 1,
      containers: 1,
      apiKeys: 1,
    });
    assert.equal(result.referencedUploads, 1);
    assert.equal(
      fs.readFileSync(path.join(restored, "uploads", "doc-1.pdf"), "utf-8"),
      FILE_TEXT
    );
    assert.equal(fs.statSync(path.join(restored, "uploads", "doc-1.pdf")).mode & 0o777, 0o600);

    // Open the restored store directly: records, chunks and provenance are intact.
    const store = createSqlite({ file: path.join(restored, "recall.db") });
    try {
      const doc = store.getDocument(DOC_ID, CONTAINER);
      assert.equal(doc.filename, "runbook.txt");
      assert.equal(doc.storageKey, "doc-1.pdf");
      assert.equal(doc.chunkCount, 1);
      assert.equal(store.listChunksByDocument(DOC_ID, CONTAINER).length, 1);
      assert.equal(store.getMemory(MEMORY_ID, CONTAINER).text, MEMORY_TEXT);
    } finally {
      store.close();
    }

    // Start the real server against the restored directory and exercise the
    // HTTP surface with the API key that was restored with the database.
    await withRestoredServer(restored, ctx.key, async (base) => {
      const who = await get(base, ctx.key, "/v1/whoami");
      assert.equal(who.status, 200);

      const mems = await get(base, ctx.key, `/v1/memories?containerTag=${CONTAINER}`);
      assert.equal(mems.status, 200);
      assert.ok(mems.body.memories.some((m) => m.id === MEMORY_ID && m.text === MEMORY_TEXT));

      const doc = await get(base, ctx.key, `/v1/documents/${DOC_ID}?containerTag=${CONTAINER}`);
      assert.equal(doc.status, 200);
      assert.equal(doc.body.document.filename, "runbook.txt");
      assert.equal(doc.body.document.source, "upload");
      assert.equal(doc.body.chunks.length, 1);
      assert.equal(doc.body.document.storageKey, undefined, "storage keys are server-side only");

      const search = await get(
        base,
        ctx.key,
        `/v1/search?q=blue-green%20canary%20rollout&containerTag=${CONTAINER}&searchMode=documents`
      );
      assert.equal(search.status, 200);
      assert.ok(search.body.results.length >= 1, "restored document is searchable");
      assert.ok(search.body.results.some((hit) => hit.documentId === DOC_ID));
      assert.ok(!search.raw.includes(ctx.key));
      assert.ok(!search.raw.includes(restored));

      const memorySearch = await get(
        base,
        ctx.key,
        `/v1/search?q=where%20do%20I%20work&containerTag=${CONTAINER}&searchMode=memories`
      );
      assert.equal(memorySearch.status, 200);
      assert.ok(memorySearch.body.results.some((hit) => hit.id === MEMORY_ID));

      // Deletion in the restored instance removes the restored file, and only
      // that copy; the backup and the original source remain untouched.
      const del = await fetch(`${base}/v1/documents/${DOC_ID}?containerTag=${CONTAINER}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ctx.key}` },
      });
      assert.equal(del.status, 200);
      assert.ok(!fs.existsSync(path.join(restored, "uploads", "doc-1.pdf")));
      assert.ok(fs.existsSync(path.join(ctx.uploads, "doc-1.pdf")));
      assert.ok(fs.existsSync(path.join(outDir, "uploads", "doc-1.pdf")));

      const after = await get(base, ctx.key, `/v1/documents/${DOC_ID}?containerTag=${CONTAINER}`);
      assert.equal(after.status, 404);
    });
  } finally {
    rm(ctx.root);
  }
});

test("JSON backend backups and restores with parity", async () => {
  const ctx = seed("json");
  try {
    const outDir = path.join(ctx.root, "backup");
    await createBackup({ source: ctx.source, outDir });
    assert.ok(fs.existsSync(path.join(outDir, "store.json")));
    assert.ok(!fs.existsSync(path.join(outDir, "recall.db")));

    const restored = path.join(ctx.root, "restored");
    const result = await restoreBackup({
      backupDir: outDir,
      targetDir: restored,
      source: sourceFor(path.join(ctx.root, "live"), "json"),
    });
    assert.deepEqual(result.counts, {
      documents: 1,
      memories: 1,
      chunks: 1,
      containers: 1,
      apiKeys: 1,
    });

    const store = createJson({ file: path.join(restored, "store.json") });
    try {
      assert.equal(store.getDocument(DOC_ID, CONTAINER).filename, "runbook.txt");
      assert.equal(store.getMemory(MEMORY_ID, CONTAINER).text, MEMORY_TEXT);
      assert.equal(store.listChunksByDocument(DOC_ID, CONTAINER).length, 1);
      assert.ok(store.getApiKeyByHash(crypto.createHash("sha256").update(ctx.key).digest("hex")));
    } finally {
      store.close();
    }
    assert.equal(
      fs.readFileSync(path.join(restored, "uploads", "doc-1.pdf"), "utf-8"),
      FILE_TEXT
    );
  } finally {
    rm(ctx.root);
  }
});

test("backup refuses an existing destination and a missing referenced upload", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "backup");
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(outDir, "keep.txt"), "not ours");
    await assert.rejects(
      () => createBackup({ source: ctx.source, outDir }),
      (err) => err.code === "destination_exists"
    );
    assert.equal(fs.readFileSync(path.join(outDir, "keep.txt"), "utf-8"), "not ours");

    const missing = path.join(ctx.root, "missing");
    fs.mkdirSync(missing, { recursive: true });
    fs.writeFileSync(path.join(missing, "recall.db"), fs.readFileSync(path.join(ctx.dir, "recall.db")));
    fs.mkdirSync(path.join(missing, "uploads"), { recursive: true });
    await assert.rejects(
      () => createBackup({ source: sourceFor(missing, "sqlite"), outDir: path.join(ctx.root, "b2") }),
      (err) => err.code === "referenced_upload_missing"
    );
    assert.ok(!fs.existsSync(path.join(ctx.root, "b2")), "a failed backup is not published");
  } finally {
    rm(ctx.root);
  }
});

test("restore refuses unsafe targets and never overwrites them", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "backup");
    await createBackup({ source: ctx.source, outDir });

    const nonEmpty = path.join(ctx.root, "non-empty");
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "user data");
    await assert.rejects(
      () =>
        restoreBackup({
          backupDir: outDir,
          targetDir: nonEmpty,
          source: sourceFor(path.join(ctx.root, "live"), "sqlite"),
        }),
      (err) => err.code === "target_not_empty"
    );
    assert.equal(fs.readFileSync(path.join(nonEmpty, "keep.txt"), "utf-8"), "user data");

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir: outDir,
          targetDir: ctx.dir,
          source: ctx.source,
        }),
      (err) => err.code === "unsafe_target"
    );

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir: outDir,
          targetDir: path.join(outDir, "inside"),
          source: sourceFor(path.join(ctx.root, "live"), "sqlite"),
        }),
      (err) => err.code === "unsafe_target"
    );

    // An existing empty directory is acceptable and is populated in place.
    const empty = path.join(ctx.root, "empty");
    fs.mkdirSync(empty);
    const result = await restoreBackup({
      backupDir: outDir,
      targetDir: empty,
      source: sourceFor(path.join(ctx.root, "live"), "sqlite"),
    });
    assert.ok(fs.existsSync(path.join(result.targetDir, "recall.db")));
  } finally {
    rm(ctx.root);
  }
});

test("inspect rejects corrupted uploads, databases and unsafe manifest paths", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "backup");
    await createBackup({ source: ctx.source, outDir });

    // Tampered upload.
    const upload = path.join(outDir, "uploads", "extra.txt");
    const original = fs.readFileSync(upload);
    fs.writeFileSync(upload, Buffer.concat([original, Buffer.from("x")]));
    await assert.rejects(() => inspectBackup(outDir), (err) => err.code === "upload_hash_mismatch");
    fs.writeFileSync(upload, original);

    // Tampered database.
    const dbFile = path.join(outDir, "recall.db");
    const originalDb = fs.readFileSync(dbFile);
    fs.writeFileSync(dbFile, Buffer.concat([originalDb, Buffer.from([0])]));
    await assert.rejects(() => inspectBackup(outDir), (err) => err.code === "database_hash_mismatch");
    fs.writeFileSync(dbFile, originalDb);

    // Symlink in place of a backed-up upload: never followed.
    fs.rmSync(upload);
    const outside = path.join(ctx.root, "outside.txt");
    fs.symlinkSync(outside, upload);
    await assert.rejects(() => inspectBackup(outDir), (err) => err.code === "uploads_mismatch");
    fs.rmSync(upload);
    fs.writeFileSync(upload, original);

    // A manifest path that tries to escape the backup directory.
    const manifestPath = path.join(outDir, MANIFEST_NAME);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.uploads.files[0].name = "../escape.pdf";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    await assert.rejects(() => inspectBackup(outDir), (err) => err.code === "unsafe_manifest_path");

    // And restore must refuse the same backup without creating the target.
    const target = path.join(ctx.root, "restore-target");
    await assert.rejects(
      () =>
        restoreBackup({
          backupDir: outDir,
          targetDir: target,
          source: sourceFor(path.join(ctx.root, "live"), "sqlite"),
        }),
      (err) => err.code === "unsafe_manifest_path"
    );
    assert.ok(!fs.existsSync(target));
  } finally {
    rm(ctx.root);
  }
});

test("CLI: backup and restore work and report failures with a non-zero exit", async () => {
  const ctx = seed("sqlite");
  try {
    const outDir = path.join(ctx.root, "cli-backup");
    const env = {
      ...process.env,
      DATA_DIR: ctx.dir,
      STORAGE_BACKEND: "sqlite",
      UPLOAD_DIR: ctx.uploads,
      EMBEDDINGS_PROVIDER: "tfidf",
    };
    const backup = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "backup.js"), "--out", outDir, "--json"],
      { cwd: ROOT, env, encoding: "utf-8" }
    );
    assert.equal(backup.status, 0, backup.stderr);
    const backupJson = JSON.parse(backup.stdout);
    assert.equal(backupJson.ok, true);
    assert.equal(backupJson.counts.documents, 1);

    const inspect = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "backup.js"), "--inspect", outDir, "--json"],
      { cwd: ROOT, env, encoding: "utf-8" }
    );
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.equal(JSON.parse(inspect.stdout).ok, true);

    const target = path.join(ctx.root, "cli-restore");
    const restore = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "restore.js"), "--from", outDir, "--to", target, "--json"],
      { cwd: ROOT, env, encoding: "utf-8" }
    );
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(JSON.parse(restore.stdout).ok, true);
    assert.ok(fs.existsSync(path.join(target, "recall.db")));

    const again = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "restore.js"), "--from", outDir, "--to", target],
      { cwd: ROOT, env, encoding: "utf-8" }
    );
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /target_not_empty/);
  } finally {
    rm(ctx.root);
  }
});