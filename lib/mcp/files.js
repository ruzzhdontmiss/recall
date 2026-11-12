// Filesystem guard for recall_add_document.
//
// The MCP tool may ingest a local file, but only:
//   * inside an explicitly allowed root (default: the project root, overridable
//     with RECALL_MCP_ALLOWED_ROOTS=/path/a,/path/b),
//   * a regular file (symlinks are resolved first, so a link cannot escape),
//   * a supported type (.txt, .md, .pdf) with matching magic bytes,
//   * within MAX_UPLOAD_BYTES.
//
// The file is read into memory and POSTed to the existing upload route; no path
// or directory listing ever reaches the API or the model.

const fs = require("fs");
const path = require("path");
const { detectUploadType, extensionOf } = require("../validate");

class FileGuardError extends Error {
  constructor(message, { code = "FILE_REJECTED" } = {}) {
    super(message);
    this.name = "FileGuardError";
    this.code = code;
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function realpathOrResolve(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function resolveAllowedFile({ filePath, roots, maxBytes }) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new FileGuardError("path is required", { code: "INVALID_PATH" });
  }
  const requested = path.resolve(filePath.trim());
  let real;
  try {
    real = fs.realpathSync(requested);
  } catch {
    throw new FileGuardError(`file not found: ${filePath}`, { code: "NOT_FOUND" });
  }

  const resolvedRoots = (roots || []).map(realpathOrResolve);
  if (!resolvedRoots.some((root) => isInside(root, real))) {
    throw new FileGuardError(
      `refusing to read ${filePath}: it is outside the allowed roots (${resolvedRoots.join(", ")}). ` +
        "Set RECALL_MCP_ALLOWED_ROOTS to an explicit comma-separated allowlist if this file is intentional.",
      { code: "OUTSIDE_ALLOWED_ROOTS" }
    );
  }

  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new FileGuardError(`file not found: ${filePath}`, { code: "NOT_FOUND" });
  }
  if (!stat.isFile()) {
    throw new FileGuardError(`not a regular file: ${filePath}`, { code: "NOT_A_FILE" });
  }
  if (stat.size === 0) {
    throw new FileGuardError("file is empty", { code: "EMPTY" });
  }
  if (typeof maxBytes === "number" && stat.size > maxBytes) {
    throw new FileGuardError(
      `file is ${stat.size} bytes, over the ${maxBytes}-byte upload limit`,
      { code: "TOO_LARGE" }
    );
  }

  const filename = path.basename(real);
  const ext = extensionOf(filename);
  if (![".txt", ".md", ".pdf"].includes(ext)) {
    throw new FileGuardError(
      `unsupported file type "${ext || "(none)"}"; only .txt, .md and .pdf are supported`,
      { code: "UNSUPPORTED_TYPE" }
    );
  }

  const buffer = fs.readFileSync(real);
  // Re-check the size after reading: the file could have grown between stat and
  // read, and the upload limit must hold for the bytes actually ingested.
  if (typeof maxBytes === "number" && buffer.length > maxBytes) {
    throw new FileGuardError(
      `file is ${buffer.length} bytes, over the ${maxBytes}-byte upload limit`,
      { code: "TOO_LARGE" }
    );
  }
  const detected = detectUploadType({ filename, declaredMime: null, buffer });
  if (!detected.ok) {
    throw new FileGuardError(detected.error, { code: "INVALID_FILE" });
  }

  return {
    path: real,
    filename: detected.filename,
    mediaType: detected.mediaType,
    extension: detected.ext,
    byteSize: buffer.length,
    buffer,
  };
}

module.exports = { FileGuardError, resolveAllowedFile, isInside };