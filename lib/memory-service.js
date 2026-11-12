// Agent-memory service.
//
// The MCP tools and the additive REST routes share this module so classification,
// deduplication and revision semantics are implemented exactly once. It is a
// thin, synchronous data layer: embedding is done by the caller (it is async and
// expensive), then handed in as a vector. The existing storage backends remain
// the only persistence mechanism — no second database or memory engine.

const crypto = require("crypto");
const { validateContent } = require("./validate");
const { effectiveStatus } = require("./extract/persist");

const CATEGORIES = [
  "project_context",
  "architecture_decision",
  "implementation",
  "bug_and_resolution",
  "task_status",
  "known_limitation",
  "user_preference",
  "note",
];
const CATEGORY_SET = new Set(CATEGORIES);
const IMPORTANCE = ["low", "medium", "high"];
const IMPORTANCE_SET = new Set(IMPORTANCE);

// Attribution labels are display metadata, not secrets. Keep them short and
// free of control characters so they are safe in logs, responses and the UI.
const SOURCE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}$/u;

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function normalizeText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function validateCategory(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !CATEGORY_SET.has(value)) {
    return { status: 400, error: `category must be one of: ${CATEGORIES.join(", ")}` };
  }
  return null;
}

function validateImportance(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !IMPORTANCE_SET.has(value)) {
    return { status: 400, error: `importance must be one of: ${IMPORTANCE.join(", ")}` };
  }
  return null;
}

function validateSource(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !SOURCE_RE.test(value.trim())) {
    return {
      status: 400,
      error: "source must be 1-64 characters (letters, numbers, . _ : -)",
    };
  }
  return null;
}

// Validate a remember payload. Returns { ok: true, value } or an HTTP-shaped
// error. Unknown fields are ignored (the route accepts containerTag separately).
function validateCreate(body = {}) {
  const contentError = validateContent(body.content);
  if (contentError) return { ok: false, ...contentError };
  const categoryError = validateCategory(body.category);
  if (categoryError) return { ok: false, ...categoryError };
  const importanceError = validateImportance(body.importance);
  if (importanceError) return { ok: false, ...importanceError };
  const sourceError = validateSource(body.source);
  if (sourceError) return { ok: false, ...sourceError };

  return {
    ok: true,
    value: {
      content: body.content.trim(),
      category: body.category == null ? null : body.category,
      importance: body.importance == null ? null : body.importance,
      source: body.source == null ? null : body.source.trim(),
    },
  };
}

// Validate an update payload. At least one mutable field is required so an empty
// PATCH cannot silently "touch" a memory and confuse revision history.
function validateUpdate(body = {}) {
  const allowed = ["content", "category", "importance", "source"];
  const provided = allowed.filter((key) => has(body, key));
  if (!provided.length) {
    return { ok: false, status: 400, error: `at least one of ${allowed.join(", ")} is required` };
  }

  const value = {};
  if (has(body, "content")) {
    const contentError = validateContent(body.content);
    if (contentError) return { ok: false, ...contentError };
    value.content = body.content.trim();
  }
  if (has(body, "category")) {
    const e = validateCategory(body.category);
    if (e) return { ok: false, ...e };
    value.category = body.category;
  }
  if (has(body, "importance")) {
    const e = validateImportance(body.importance);
    if (e) return { ok: false, ...e };
    value.importance = body.importance;
  }
  if (has(body, "source")) {
    const e = validateSource(body.source);
    if (e) return { ok: false, ...e };
    value.source = body.source == null ? null : body.source.trim();
  }
  return { ok: true, value };
}

// Exact normalized-text duplicate detection among active memories in one
// container. Deliberately conservative: semantic near-duplicates are left for
// the agent to update explicitly, so remember can never silently merge two
// different decisions.
function findDuplicate(db, containerTag, content, now = new Date()) {
  const target = normalizeText(content);
  let match = null;
  for (const mem of db.listMemories(containerTag)) {
    if (effectiveStatus(mem, now) !== "active") continue;
    if (normalizeText(mem.text) === target) match = mem;
  }
  return match;
}

function newId() {
  return crypto.randomUUID();
}

// Insert a memory plus its provenance document in one transaction. The document
// is marked source="mcp" so the search route can exclude provenance wrappers:
// only the memory row (with its own metadata) is user-visible.
function insertMemoryRecord({
  db,
  containerTag,
  content,
  category = null,
  importance = null,
  source = null,
  embedding = null,
  supersedes = null,
  now = new Date(),
}) {
  const iso = now.toISOString();
  const documentId = newId();
  const memoryId = newId();

  return db.transaction(() => {
    db.addDocument({
      id: documentId,
      containerTag,
      content,
      createdAt: iso,
      updatedAt: iso,
      embedding,
      source: "mcp",
      status: "ready",
    });
    return db.addMemory({
      id: memoryId,
      documentId,
      containerTag,
      text: content,
      type: "note",
      slot: null,
      slotValue: null,
      status: "active",
      createdAt: iso,
      updatedAt: iso,
      expiresAt: null,
      supersedes,
      extractedBy: "mcp",
      category,
      importance,
      source,
      embedding,
    });
  });
}

// Apply an update. A changed body creates a new revision and supersedes the old
// row (history preserved, no contradiction); metadata-only changes update in
// place. Returns { memory, contentChanged, supersededId } or { error }.
function updateMemoryRecord({
  db,
  containerTag,
  id,
  changes,
  embedding = null,
  now = new Date(),
}) {
  const existing = db.getMemory(id, containerTag);
  if (!existing) return { error: { status: 404, error: "memory not found" } };
  if (existing.status === "forgotten") {
    return { error: { status: 409, error: "memory is forgotten and cannot be updated" } };
  }
  if (existing.status !== "active") {
    // A content update would try to supersede an already-superseded row and
    // fail late; reject it up front with an actionable message.
    return {
      error: { status: 409, error: `memory is ${existing.status} and cannot be updated` },
    };
  }

  const contentChanged =
    has(changes, "content") && normalizeText(changes.content) !== normalizeText(existing.text);

  if (!contentChanged) {
    const patch = { updatedAt: now.toISOString() };
    for (const key of ["category", "importance", "source"]) {
      if (has(changes, key)) patch[key] = changes[key];
    }
    const memory = db.updateMemoryMeta(id, containerTag, patch);
    if (!memory) return { error: { status: 404, error: "memory not found" } };
    return { memory, contentChanged: false, supersededId: null };
  }

  const iso = now.toISOString();
  const category = has(changes, "category") ? changes.category : existing.category ?? null;
  const importance = has(changes, "importance")
    ? changes.importance
    : existing.importance ?? null;
  const source = has(changes, "source") ? changes.source : existing.source ?? null;

  const memory = db.transaction(() => {
    const next = insertMemoryRecord({
      db,
      containerTag,
      content: changes.content,
      category,
      importance,
      source,
      embedding,
      supersedes: id,
      now,
    });
    const old = db.supersedeMemory(id, containerTag, iso);
    if (!old) throw new Error("could not supersede the previous memory revision");
    return next;
  });

  return { memory, contentChanged: true, supersededId: id };
}

module.exports = {
  CATEGORIES,
  IMPORTANCE,
  normalizeText,
  validateCreate,
  validateUpdate,
  findDuplicate,
  insertMemoryRecord,
  updateMemoryRecord,
};