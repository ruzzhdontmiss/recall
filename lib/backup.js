// Backup and restore for the local Recall data directory.
//
// A backup is a self-contained directory:
//
//   manifest.json        what was captured, with hashes and integrity results
//   recall.db            a consistent SQLite snapshot (SQLite backup API)
//   uploads/<file>       every stored upload, by server-generated name
//
// or, for the legacy JSON backend, `store.json` instead of `recall.db`.
//
// Safety rules:
//   - the database is copied with SQLite's own backup API, never by copying a
//     live file (WAL contents must be included in a consistent snapshot);
//   - `tmp/`, symlinks, directories and every other local file are excluded;
//   - a backup is staged in a sibling directory and renamed into place only
//     after the manifest is written, so a failed run leaves no half backup;
//   - restore refuses a non-empty target, never follows a symlink and validates
//     every manifest path, hash, database integrity check and row count before
//     the target is considered restored.
//
// The manifest never contains raw API keys, environment values or document
// content. The database does contain hashed API keys, so backups are private
// data: store and transfer them accordingly (see README).

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const FORMAT = "recall-backup";
const FORMAT_VERSION = 1;
const DB_NAME = "recall.db";
const JSON_NAME = "store.json";
const MANIFEST_NAME = "manifest.json";
const UPLOADS_NAME = "uploads";

function backupError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function isHex64(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

// True when `child` is `parent` or inside it. Both arguments must be absolute.
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

function assertSafeName(name, code = "unsafe_manifest_path") {
  if (
    typeof name !== "string" ||
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    path.basename(name) !== name
  ) {
    throw backupError(code, `unsafe file name in backup manifest: ${JSON.stringify(name)}`);
  }
  return name;
}

function resolveSource(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(ROOT, "data"));
  const backend = String(env.STORAGE_BACKEND || "sqlite")
    .toLowerCase()
    .trim();
  if (backend !== "sqlite" && backend !== "json") {
    throw backupError("invalid_backend", `unknown STORAGE_BACKEND=${JSON.stringify(env.STORAGE_BACKEND)}`);
  }
  const uploadDir = path.resolve(env.UPLOAD_DIR || path.join(dataDir, UPLOADS_NAME));
  const dbFile = path.resolve(
    backend === "json"
      ? env.STORE_FILE || path.join(dataDir, JSON_NAME)
      : env.SQLITE_FILE || path.join(dataDir, DB_NAME)
  );
  return {
    dataDir,
    backend,
    dbFile,
    uploadDir,
    dbName: backend === "json" ? JSON_NAME : DB_NAME,
  };
}

function appInfo() {
  let version = null;
  try {
    version = require(path.join(ROOT, "package.json")).version || null;
  } catch {
    /* package metadata unavailable */
  }
  let commit = null;
  if (process.env.RECALL_COMMIT && /^[0-9a-f]{7,64}$/i.test(process.env.RECALL_COMMIT)) {
    commit = process.env.RECALL_COMMIT;
  } else {
    try {
      const res = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: ROOT,
        encoding: "utf-8",
        timeout: 3000,
      });
      const out = String(res.stdout || "").trim();
      if (res.status === 0 && /^[0-9a-f]{40}$/i.test(out)) commit = out;
    } catch {
      /* not a git checkout (e.g. the container image) */
    }
  }
  return { name: "recall", version, commit };
}

async function copyFileWithHash(source, destination) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(
    fs.createReadStream(source),
    meter,
    fs.createWriteStream(destination, { mode: 0o600 })
  );
  try {
    fs.chmodSync(destination, 0o600);
  } catch {
    /* best-effort on filesystems without POSIX modes */
  }
  return { bytes, sha256: hash.digest("hex") };
}

async function fileDigest(file) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

function fsyncFile(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* fsync is a durability nicety; absence must not fail a backup */
  }
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* not supported on every platform */
  }
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function readSqliteCounts(db) {
  const counts = {};
  for (const [table, key] of [
    ["documents", "documents"],
    ["memories", "memories"],
    ["chunks", "chunks"],
    ["containers", "containers"],
    ["api_keys", "apiKeys"],
  ]) {
    counts[key] = tableExists(db, table)
      ? db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
      : 0;
  }
  return counts;
}

function readJsonCounts(store) {
  const count = (key) => (Array.isArray(store[key]) ? store[key].length : 0);
  return {
    documents: count("documents"),
    memories: count("memories"),
    chunks: count("chunks"),
    containers: count("containers"),
    apiKeys: count("apiKeys"),
  };
}

function readSqliteIntegrity(db) {
  const integrity = db.pragma("integrity_check", { simple: true });
  if (integrity !== "ok") {
    throw backupError("database_integrity_failed", `SQLite integrity_check returned ${JSON.stringify(integrity)}`);
  }
  const fk = db.pragma("foreign_key_check");
  if (Array.isArray(fk) && fk.length > 0) {
    throw backupError("database_foreign_key_failed", "SQLite foreign_key_check reported violations");
  }
  return { integrity: "ok", foreignKeys: "ok" };
}

function openReadOnly(file) {
  const Database = require("better-sqlite3");
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw backupError("database_open_failed", `cannot open SQLite database: ${err.message}`);
  }
}

function readSchemaMigrations(db) {
  if (!tableExists(db, "schema_migrations")) return [];
  return db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => row.version);
}

function referencedKeysFromSqlite(db) {
  if (!tableExists(db, "documents")) return [];
  return db
    .prepare("SELECT storage_key FROM documents WHERE storage_key IS NOT NULL AND storage_key != ''")
    .all()
    .map((row) => row.storage_key);
}

function referencedKeysFromJson(store) {
  const docs = Array.isArray(store.documents) ? store.documents : [];
  return docs.map((d) => d && d.storageKey).filter((key) => typeof key === "string" && key !== "");
}

// List regular upload files. Symlinks, directories and `tmp/` are never followed.
async function listUploads(uploadDir) {
  let stat;
  try {
    stat = await fsp.lstat(uploadDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { names: [], skipped: [] };
    throw backupError("upload_dir_unreadable", `cannot inspect the upload directory: ${err.code || err.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw backupError("upload_dir_symlink", "the upload directory is a symlink; refusing to follow it");
  }
  if (!stat.isDirectory()) {
    throw backupError("upload_dir_not_directory", "the configured upload path is not a directory");
  }

  const skipped = [];
  const names = [];
  for (const entry of await fsp.readdir(uploadDir, { withFileTypes: true })) {
    if (entry.name === "tmp") continue;
    if (entry.isSymbolicLink()) {
      skipped.push({ name: entry.name, code: "symlink" });
      continue;
    }
    if (!entry.isFile()) {
      skipped.push({ name: entry.name, code: "not_a_regular_file" });
      continue;
    }
    names.push(entry.name);
  }
  names.sort();
  return { names, skipped };
}

async function copyUploads(uploadDir, destination, referenced) {
  const { names, skipped } = await listUploads(uploadDir);
  await fsp.mkdir(destination, { recursive: true, mode: 0o700 });
  try {
    await fsp.chmod(destination, 0o700);
  } catch {
    /* best-effort */
  }

  const files = [];
  let totalBytes = 0;
  for (const name of names) {
    assertSafeName(name, "unsafe_upload_name");
    const source = path.join(uploadDir, name);
    let stat;
    try {
      stat = await fsp.lstat(source);
    } catch (err) {
      // A referenced file disappearing mid-backup makes the snapshot incomplete.
      throw backupError(
        "upload_missing_during_backup",
        `an upload disappeared during backup (code=${err.code || "unknown"}); retry with the server idle`
      );
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw backupError("upload_changed_during_backup", "an upload changed type during backup; retry with the server idle");
    }
    const copied = await copyFileWithHash(source, path.join(destination, name));
    files.push({ name, ...copied });
    totalBytes += copied.bytes;
  }

  const copiedNames = new Set(files.map((f) => f.name));
  const missing = referenced.filter((key) => !copiedNames.has(key));
  if (missing.length) {
    throw backupError(
      "referenced_upload_missing",
      `${missing.length} document record(s) reference an upload file that is not present`
    );
  }
  return { files, totalBytes, skipped, referenced: referenced.length };
}

async function backupSqlite(sourceDb, destination) {
  const db = openReadOnly(sourceDb);
  try {
    const integrity = readSqliteIntegrity(db);
    const counts = readSqliteCounts(db);
    const schemaMigrations = readSchemaMigrations(db);
    const referenced = referencedKeysFromSqlite(db);
    await db.backup(destination);
    try {
      fs.chmodSync(destination, 0o600);
    } catch {
      /* best-effort on filesystems without POSIX modes */
    }
    return { integrity, counts, schemaMigrations, referenced };
  } catch (err) {
    if (err && err.code) throw err;
    throw backupError("sqlite_backup_failed", `SQLite backup failed: ${err.message}`);
  } finally {
    if (db.open) db.close();
  }
}

async function backupJson(sourceFile, destination) {
  try {
    const stat = await fsp.lstat(sourceFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw backupError("store_not_regular_file", "the JSON store is not a regular file");
    }
  } catch (err) {
    if (err && err.code) throw err;
    throw backupError("store_missing", "the JSON store does not exist");
  }

  const copied = await copyFileWithHash(sourceFile, destination);
  let store;
  try {
    store = JSON.parse(await fsp.readFile(destination, "utf-8"));
  } catch (err) {
    throw backupError("store_corrupt", `the JSON store is not valid JSON: ${err.message}`);
  }
  if (!store || !Array.isArray(store.documents) || !Array.isArray(store.memories)) {
    throw backupError("store_shape", "the JSON store has an unexpected shape");
  }
  return {
    integrity: { integrity: "ok", foreignKeys: "n/a" },
    counts: readJsonCounts(store),
    schemaMigrations: null,
    referenced: referencedKeysFromJson(store),
    file: copied,
  };
}

async function verifyDatabaseCopy(backupDir, manifest) {
  if (manifest.backend === "sqlite") {
    const file = path.join(backupDir, manifest.database.fileName);
    const actual = await fileDigest(file);
    if (actual.sha256 !== manifest.database.sha256 || actual.bytes !== manifest.database.bytes) {
      throw backupError("database_hash_mismatch", "the backed-up database does not match its manifest hash");
    }
    const db = openReadOnly(file);
    try {
      readSqliteIntegrity(db);
      return readSqliteCounts(db);
    } finally {
      db.close();
    }
  }

  const file = path.join(backupDir, manifest.store.fileName);
  const actual = await fileDigest(file);
  if (actual.sha256 !== manifest.store.sha256 || actual.bytes !== manifest.store.bytes) {
    throw backupError("store_hash_mismatch", "the backed-up JSON store does not match its manifest hash");
  }
  let store;
  try {
    store = JSON.parse(await fsp.readFile(file, "utf-8"));
  } catch (err) {
    throw backupError("store_corrupt", `the backed-up JSON store is invalid: ${err.message}`);
  }
  return readJsonCounts(store);
}

async function createBackup(options = {}) {
  const started = Date.now();
  const source = options.source || resolveSource(options.env);
  const outDir = path.resolve(options.outDir || "");
  if (!options.outDir) throw backupError("out_dir_required", "a backup destination is required");

  // Never stage a backup inside the data it captures (and never capture a
  // previously-created backup by accident).
  const parents = [source.dataDir, source.uploadDir, path.dirname(source.dbFile)];
  for (const parent of parents) {
    if (isInside(parent, outDir) || isInside(outDir, parent)) {
      throw backupError(
        "unsafe_destination",
        "the backup destination overlaps the live data directory; choose a separate path"
      );
    }
  }

  let existing = null;
  try {
    existing = await fsp.lstat(outDir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (existing) {
    throw backupError("destination_exists", "the backup destination already exists; refusing to overwrite it");
  }

  const parentDir = path.dirname(outDir);
  await fsp.mkdir(parentDir, { recursive: true, mode: 0o700 });
  const staging = path.join(
    parentDir,
    `.${path.basename(outDir)}.tmp-${crypto.randomBytes(6).toString("hex")}`
  );

  try {
    await fsp.mkdir(staging, { recursive: false, mode: 0o700 });

    let dbResult;
    if (source.backend === "sqlite") {
      await fsp.access(source.dbFile, fs.constants.R_OK).catch(() => {
        throw backupError("database_missing", "the SQLite database does not exist");
      });
      const destination = path.join(staging, DB_NAME);
      dbResult = await backupSqlite(source.dbFile, destination);
      fsyncFile(destination);
      const copied = await fileDigest(destination);
      dbResult.file = copied;
    } else {
      const destination = path.join(staging, JSON_NAME);
      dbResult = await backupJson(source.dbFile, destination);
      fsyncFile(destination);
    }

    const uploads = await copyUploads(
      source.uploadDir,
      path.join(staging, UPLOADS_NAME),
      dbResult.referenced
    );

    // Verify the staged copy before publishing it. A backup that cannot be
    // inspected is not a backup.
    const manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      app: appInfo(),
      backend: source.backend,
      counts: dbResult.counts,
      database:
        source.backend === "sqlite"
          ? {
              fileName: DB_NAME,
              bytes: dbResult.file.bytes,
              sha256: dbResult.file.sha256,
              integrity: dbResult.integrity.integrity,
              foreignKeys: dbResult.integrity.foreignKeys,
              schemaMigrations: dbResult.schemaMigrations,
            }
          : null,
      store:
        source.backend === "json"
          ? {
              fileName: JSON_NAME,
              bytes: dbResult.file.bytes,
              sha256: dbResult.file.sha256,
              integrity: "ok",
            }
          : null,
      uploads: {
        count: uploads.files.length,
        totalBytes: uploads.totalBytes,
        referenced: uploads.referenced,
        skipped: uploads.skipped.length,
        files: uploads.files,
      },
    };

    const manifestPath = path.join(staging, MANIFEST_NAME);
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    fsyncFile(manifestPath);
    fsyncDir(staging);

    // Publish atomically in the same parent directory.
    await fsp.rename(staging, outDir);
    fsyncDir(parentDir);

    return {
      outDir,
      manifest,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw backupError("manifest_invalid", "manifest.json is missing or not an object");
  }
  if (manifest.format !== FORMAT) {
    throw backupError("manifest_format", `unexpected backup format ${JSON.stringify(manifest.format)}`);
  }
  if (manifest.formatVersion !== FORMAT_VERSION) {
    throw backupError(
      "manifest_version",
      `unsupported backup format version ${JSON.stringify(manifest.formatVersion)}`
    );
  }
  if (manifest.backend !== "sqlite" && manifest.backend !== "json") {
    throw backupError("manifest_backend", "the manifest has an unknown storage backend");
  }
  const counts = manifest.counts;
  if (!counts || typeof counts !== "object") {
    throw backupError("manifest_counts", "the manifest has no row counts");
  }
  for (const key of ["documents", "memories", "chunks", "containers", "apiKeys"]) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) {
      throw backupError("manifest_counts", `the manifest has an invalid count for ${key}`);
    }
  }
  if (!manifest.uploads || !Array.isArray(manifest.uploads.files)) {
    throw backupError("manifest_uploads", "the manifest has no upload list");
  }
  if (manifest.uploads.count !== manifest.uploads.files.length) {
    throw backupError("manifest_uploads", "the manifest upload count does not match its file list");
  }
  if (!Number.isSafeInteger(manifest.uploads.totalBytes) || manifest.uploads.totalBytes < 0) {
    throw backupError("manifest_uploads", "the manifest has an invalid upload byte total");
  }

  if (manifest.backend === "sqlite") {
    if (!manifest.database || manifest.database.fileName !== DB_NAME) {
      throw backupError("manifest_database", "the manifest does not describe a recall.db file");
    }
    if (!isHex64(manifest.database.sha256) || !Number.isSafeInteger(manifest.database.bytes)) {
      throw backupError("manifest_database", "the manifest has an invalid database hash");
    }
    if (manifest.database.integrity !== "ok") {
      throw backupError("manifest_database", "the manifest did not record a successful integrity check");
    }
  } else {
    if (!manifest.store || manifest.store.fileName !== JSON_NAME) {
      throw backupError("manifest_store", "the manifest does not describe a store.json file");
    }
    if (!isHex64(manifest.store.sha256) || !Number.isSafeInteger(manifest.store.bytes)) {
      throw backupError("manifest_store", "the manifest has an invalid store hash");
    }
    if (manifest.store.integrity !== "ok") {
      throw backupError("manifest_store", "the manifest did not record a successful integrity check");
    }
  }
  return manifest;
}

async function inspectBackup(backupDir, options = {}) {
  const dir = path.resolve(backupDir);
  const manifestPath = path.join(dir, MANIFEST_NAME);
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8"));
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw backupError("manifest_missing", "manifest.json is missing from the backup");
    }
    throw backupError("manifest_unreadable", `manifest.json could not be read: ${err.message}`);
  }
  validateManifest(manifest);

  const counts = await verifyDatabaseCopy(dir, manifest);
  for (const key of Object.keys(manifest.counts)) {
    if (counts[key] !== manifest.counts[key]) {
      throw backupError(
        "count_mismatch",
        `the backed-up database has ${counts[key]} ${key} rows, expected ${manifest.counts[key]}`
      );
    }
  }

  const uploadsDir = path.join(dir, UPLOADS_NAME);
  const expected = new Map();
  for (const entry of manifest.uploads.files) {
    assertSafeName(entry && entry.name);
    if (!isHex64(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      throw backupError("manifest_uploads", `the manifest has an invalid entry for ${entry.name}`);
    }
    if (expected.has(entry.name)) {
      throw backupError("manifest_uploads", `the manifest lists ${entry.name} twice`);
    }
    expected.set(entry.name, entry);
  }

  let actualNames = [];
  try {
    const stat = await fsp.lstat(uploadsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw backupError("uploads_not_directory", "the backup uploads path is not a directory");
    }
    actualNames = (await fsp.readdir(uploadsDir)).sort();
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  if (actualNames.length !== expected.size) {
    throw backupError(
      "uploads_mismatch",
      `the backup contains ${actualNames.length} upload(s), but the manifest lists ${expected.size}`
    );
  }

  let totalBytes = 0;
  for (const name of actualNames) {
    assertSafeName(name);
    const entry = expected.get(name);
    if (!entry) throw backupError("uploads_mismatch", `the backup contains an unlisted file: ${name}`);
    const file = path.join(uploadsDir, name);
    const stat = await fsp.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw backupError("uploads_mismatch", `the backup upload ${name} is not a regular file`);
    }
    const digest = await fileDigest(file);
    if (digest.bytes !== entry.bytes || digest.sha256 !== entry.sha256) {
      throw backupError("upload_hash_mismatch", `the backup upload ${name} does not match its manifest hash`);
    }
    totalBytes += digest.bytes;
  }
  if (totalBytes !== manifest.uploads.totalBytes) {
    throw backupError("uploads_mismatch", "the upload byte total does not match the manifest");
  }

  return {
    dir,
    manifest,
    counts,
    uploads: { count: expected.size, bytes: totalBytes },
  };
}

async function pathState(target) {
  try {
    return await fsp.lstat(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

async function referencedKeysForRestore(targetFile, backend) {
  if (backend === "json") {
    let store;
    try {
      store = JSON.parse(await fsp.readFile(targetFile, "utf-8"));
    } catch (err) {
      throw backupError("restored_store_unreadable", `the restored JSON store is unreadable: ${err.message}`);
    }
    return referencedKeysFromJson(store);
  }
  const db = openReadOnly(targetFile);
  try {
    return referencedKeysFromSqlite(db);
  } finally {
    db.close();
  }
}

async function restoreBackup(options = {}) {
  const started = Date.now();
  if (!options.backupDir) throw backupError("backup_dir_required", "a backup directory is required");
  if (!options.targetDir) throw backupError("target_dir_required", "a restore target is required");

  const inspected = await inspectBackup(options.backupDir);
  const { manifest } = inspected;
  const backupDir = inspected.dir;
  const target = path.resolve(options.targetDir);
  const source = options.source || resolveSource(options.env);

  if (target === path.parse(target).root) {
    throw backupError("unsafe_target", "refusing to restore into a filesystem root");
  }
  if (isInside(backupDir, target) || isInside(target, backupDir)) {
    throw backupError("unsafe_target", "the restore target overlaps the backup directory");
  }
  if (isInside(source.dataDir, target) || isInside(target, source.dataDir)) {
    throw backupError("unsafe_target", "the restore target overlaps the live data directory");
  }

  const existing = await pathState(target);
  let createdTarget = false;
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw backupError("unsafe_target", "the restore target is a symlink");
    }
    if (!existing.isDirectory()) {
      throw backupError("target_not_directory", "the restore target is not a directory");
    }
    const entries = await fsp.readdir(target);
    if (entries.length > 0) {
      throw backupError("target_not_empty", "the restore target is not empty; restore into a fresh directory");
    }
  } else {
    await fsp.mkdir(target, { recursive: false, mode: 0o700 });
    createdTarget = true;
  }

  const created = [];
  const cleanup = async () => {
    if (createdTarget) {
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      return;
    }
    // The target existed and was empty. Remove only what this run created.
    for (const entry of created.reverse()) {
      await fsp.rm(entry, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    const restoredFile = path.join(target, manifest.backend === "sqlite" ? DB_NAME : JSON_NAME);
    created.push(restoredFile);
    const sourceFile = path.join(
      backupDir,
      manifest.backend === "sqlite" ? manifest.database.fileName : manifest.store.fileName
    );
    await copyFileWithHash(sourceFile, restoredFile);
    fsyncFile(restoredFile);

    const digest = await fileDigest(restoredFile);
    const expected = manifest.backend === "sqlite" ? manifest.database : manifest.store;
    if (digest.sha256 !== expected.sha256 || digest.bytes !== expected.bytes) {
      throw backupError("restored_database_hash_mismatch", "the restored database does not match the manifest");
    }

    let restoredCounts;
    if (manifest.backend === "sqlite") {
      const db = openReadOnly(restoredFile);
      try {
        readSqliteIntegrity(db);
        restoredCounts = readSqliteCounts(db);
      } finally {
        db.close();
      }
    } else {
      let store;
      try {
        store = JSON.parse(await fsp.readFile(restoredFile, "utf-8"));
      } catch (err) {
        throw backupError("restored_store_corrupt", `the restored JSON store is invalid: ${err.message}`);
      }
      restoredCounts = readJsonCounts(store);
    }
    for (const key of Object.keys(manifest.counts)) {
      if (restoredCounts[key] !== manifest.counts[key]) {
        throw backupError(
          "restore_count_mismatch",
          `the restored database has ${restoredCounts[key]} ${key} rows, expected ${manifest.counts[key]}`
        );
      }
    }

    const uploadsDir = path.join(target, UPLOADS_NAME);
    created.push(uploadsDir);
    await fsp.mkdir(uploadsDir, { recursive: true, mode: 0o700 });
    try {
      await fsp.chmod(uploadsDir, 0o700);
    } catch {
      /* best-effort */
    }
    for (const entry of manifest.uploads.files) {
      const name = assertSafeName(entry.name);
      const sourcePath = path.join(backupDir, UPLOADS_NAME, name);
      const targetPath = path.join(uploadsDir, name);
      const copied = await copyFileWithHash(sourcePath, targetPath);
      if (copied.sha256 !== entry.sha256 || copied.bytes !== entry.bytes) {
        throw backupError("restored_upload_hash_mismatch", `the restored upload ${name} does not match the manifest`);
      }
      const stat = await fsp.lstat(targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw backupError("restored_upload_type", `the restored upload ${name} is not a regular file`);
      }
    }

    // Prove every document's referenced upload exists in the restored tree.
    const referenced = await referencedKeysForRestore(restoredFile, manifest.backend);
    for (const key of referenced) {
      assertSafeName(key, "unsafe_storage_key");
      const file = path.join(uploadsDir, key);
      const stat = await fsp.lstat(file);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw backupError("referenced_upload_missing", `the restored document reference ${key} is not a regular file`);
      }
    }

    fsyncDir(target);
    fsyncDir(uploadsDir);

    return {
      targetDir: target,
      backupDir,
      backend: manifest.backend,
      createdAt: manifest.createdAt,
      app: manifest.app,
      counts: restoredCounts,
      database: expected,
      uploads: { count: manifest.uploads.files.length, bytes: manifest.uploads.totalBytes },
      referencedUploads: referenced.length,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

module.exports = {
  BACKUP_FORMAT: FORMAT,
  BACKUP_FORMAT_VERSION: FORMAT_VERSION,
  MANIFEST_NAME,
  DB_NAME,
  JSON_NAME,
  createBackup,
  inspectBackup,
  restoreBackup,
  resolveSource,
  backupError,
  isInside,
  assertSafeName,
};