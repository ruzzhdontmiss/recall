// Conservative reconciliation between the document records and the uploaded
// files on local disk.
//
// Two directions are checked:
//   - orphaned files: a file in UPLOAD_DIR that no document record references;
//   - missing files:  a document record whose expected file is absent.
//
// Safety rules:
//   - records, chunks and provenance are NEVER modified — only unreferenced
//     *files* may be deleted, and only with an explicit apply flag;
//   - a file newer than the grace period is treated as "possibly in flight"
//     (a concurrent upload commits the file before it inserts the row) and is
//     never deleted;
//   - a transient filesystem error is reported, not treated as proof of an
//     orphan, so an unreadable directory/file is left alone;
//   - `tmp/` (in-progress buffered uploads) and any directories are skipped.
//
// The caller supplies the store (which exposes `documents`) and the file store
// (`uploadDir()` / `remove()`); `fsImpl` is injectable for tests.

const path = require("path");
const fs = require("fs");

const DEFAULT_GRACE_MS = 60 * 60 * 1000; // 1 hour

function errCode(err, fallback) {
  return (err && err.code) || fallback;
}

// Read the current reference set from the store. Called once to build the
// candidate list AND again immediately before every unlink, so a document that
// is committed while reconciliation is running can never lose its file.
function readReferences(db) {
  const docs = db.documents;
  if (!Array.isArray(docs)) throw new Error("store does not expose a documents array");
  const referenced = new Set();
  for (const d of docs) if (d && d.storageKey) referenced.add(d.storageKey);
  return referenced;
}

function reconcileStorage(options = {}) {
  const { db, storage } = options;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const graceMs = Number.isFinite(options.graceMs) ? options.graceMs : DEFAULT_GRACE_MS;
  const apply = Boolean(options.apply);
  const fsImpl = options.fsImpl || fs;

  if (!db || typeof db.documents === "undefined") {
    throw new Error("reconcileStorage requires a store exposing `documents`");
  }
  if (!storage || typeof storage.uploadDir !== "function" || typeof storage.remove !== "function") {
    throw new Error("reconcileStorage requires file storage with uploadDir()/remove()");
  }

  const uploadDir = storage.uploadDir();
  // The initial snapshot is only used to classify files for the report. It is
  // NEVER the sole authority for deletion: the reference set is re-read
  // immediately before each unlink (see the apply loop).
  let docs = [];
  let referenced = new Set();
  let referenceCheckFailed = null;
  try {
    docs = Array.from(db.documents || []);
    referenced = readReferences(db);
  } catch (err) {
    referenceCheckFailed = errCode(err, "reference_read_failed");
  }

  // -- direction 1: records whose expected file is absent / unreadable --------
  const missing = [];
  const unreadableRecords = [];
  let withFile = 0;
  for (const d of docs) {
    if (!d || !d.storageKey) continue;
    withFile += 1;
    try {
      const st = fsImpl.statSync(path.join(uploadDir, d.storageKey));
      if (!st.isFile()) {
        unreadableRecords.push({ documentId: d.id, name: d.storageKey, code: "not_a_file" });
      }
    } catch (err) {
      const c = errCode(err, "stat_failed");
      if (c === "ENOENT") missing.push({ documentId: d.id, name: d.storageKey });
      else unreadableRecords.push({ documentId: d.id, name: d.storageKey, code: c });
    }
  }

  // -- direction 2: files that no record references ---------------------------
  let names = [];
  let dirUnreadable = null;
  try {
    names = fsImpl.readdirSync(uploadDir);
  } catch (err) {
    // A missing upload dir simply means there is nothing to reconcile.
    if (errCode(err) !== "ENOENT") dirUnreadable = errCode(err, "readdir_failed");
  }

  const recent = [];
  const orphans = [];
  const unresolved = [];
  const skipped = [];
  let referencedFiles = 0;
  for (const name of names) {
    if (name === "tmp") continue;
    let st;
    try {
      // lstat (not stat): a symlink must never be treated as a regular file.
      st = fsImpl.lstatSync(path.join(uploadDir, name));
    } catch (err) {
      // Transient/unknown error: report it, never assume it is an orphan.
      unresolved.push({ name, code: errCode(err, "stat_failed") });
      continue;
    }
    if (st.isSymbolicLink()) {
      skipped.push({ name, code: "symlink" });
      continue;
    }
    if (!st.isFile()) continue; // directories and special files are never touched
    if (referenced.has(name)) {
      referencedFiles += 1;
      continue;
    }
    const ageMs = Math.max(0, now - st.mtimeMs);
    if (ageMs < graceMs) {
      recent.push({ name, ageMs }); // possibly a concurrent upload still in flight
      continue;
    }
    orphans.push({ name, size: st.size, ageMs });
  }

  // -- apply: delete orphaned files only --------------------------------------
  const removed = [];
  const failedRemovals = [];
  const lateReferenced = [];
  if (apply && !dirUnreadable && !referenceCheckFailed) {
    for (const o of orphans) {
      const full = path.join(uploadDir, o.name);

      // (1) Re-stat with lstat immediately before deletion. Never follow a
      // symlink and never delete a directory/special file.
      let st;
      try {
        st = fsImpl.lstatSync(full);
      } catch (err) {
        const code = errCode(err, "stat_failed");
        if (code === "ENOENT") skipped.push({ name: o.name, code: "already_gone" });
        else failedRemovals.push({ name: o.name, code });
        continue;
      }
      if (st.isSymbolicLink()) {
        skipped.push({ name: o.name, code: "symlink" });
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ name: o.name, code: "not_a_regular_file" });
        continue;
      }

      // (2) Re-read the authoritative reference set. If a document was
      // committed after candidate discovery, the file is now referenced and
      // must be kept. A read failure is treated conservatively: keep the file.
      let stillReferenced;
      try {
        stillReferenced = readReferences(db).has(o.name);
      } catch (err) {
        failedRemovals.push({ name: o.name, code: "reference_check_failed" });
        continue;
      }
      if (stillReferenced) {
        lateReferenced.push({ name: o.name });
        continue;
      }

      // (3) Unlink. `storage.remove` also refuses paths outside the upload dir.
      try {
        if (storage.remove(o.name)) {
          removed.push(o.name);
          continue;
        }
        // false means ENOENT or a refused/unsafe path. Verify which.
        try {
          fsImpl.lstatSync(full);
          failedRemovals.push({ name: o.name, code: "remove_refused" });
        } catch {
          skipped.push({ name: o.name, code: "already_gone" });
        }
      } catch (err) {
        failedRemovals.push({ name: o.name, code: errCode(err, "unlink_failed") });
      }
    }
  }

  const totalFiles =
    referencedFiles + recent.length + orphans.length + unresolved.length + skipped.length;
  return {
    backend: db.backend || "unknown",
    apply,
    now,
    graceMs,
    documents: { total: docs.length, withFile, withoutFile: docs.length - withFile },
    files: {
      total: totalFiles,
      referenced: referencedFiles,
      recent: recent.length,
      orphans: orphans.length,
      unresolved: unresolved.length,
      skipped: skipped.length,
    },
    referenceCheckFailed,
    missing,
    unreadableRecords,
    recent,
    orphans,
    unresolved,
    skipped,
    lateReferenced,
    removed,
    failedRemovals,
    dirUnreadable,
  };
}

module.exports = { reconcileStorage, DEFAULT_GRACE_MS };
