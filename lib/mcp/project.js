// Project (container) resolution for the local MCP adapter.
//
// Recall already isolates memories by container tag. The MCP layer maps a human
// "project" name onto that existing mechanism, with deterministic discovery:
//
//   1. explicit tool argument           (project/container)
//   2. RECALL_PROJECT environment var
//   3. nearest `.recall-project` file   (first non-empty, non-comment line)
//   4. git repository root basename
//   5. current working directory basename
//
// Nothing here hardcodes a project, container or tenant.

const fs = require("fs");
const path = require("path");
const { isValidContainerTag } = require("../validate");

const MAX_TAG_CHARS = 128;

// Turn an arbitrary directory/name into a tag the existing validator accepts.
// Existing valid tags are preserved exactly (including uppercase), so an
// explicitly configured container keeps working; only names that would be
// rejected are slugified.
function normalizeProjectTag(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (isValidContainerTag(raw)) return raw;

  let slug = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._:-]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[-._:]+$/u, "")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_TAG_CHARS);
  if (!slug || !isValidContainerTag(slug)) return null;
  return slug;
}

function findUp(start, names) {
  let dir = path.resolve(start);
  for (;;) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return { dir, candidate, name };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findProjectFile(start) {
  const found = findUp(start, [".recall-project"]);
  if (!found) return null;
  try {
    const stat = fs.statSync(found.candidate);
    if (!stat.isFile()) return null;
    const line = fs
      .readFileSync(found.candidate, "utf-8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    return line ? { value: line, file: found.candidate } : null;
  } catch {
    return null;
  }
}

function findGitRoot(start) {
  const found = findUp(start, [".git"]);
  return found ? found.dir : null;
}

function projectRoot(start = process.cwd()) {
  return findGitRoot(start) || path.resolve(start);
}

// Returns { project, source, projectFile?, root }. `explicit` is untrusted tool
// input; it is normalized with the same rules as discovered names.
function resolveProject({ explicit, cwd = process.cwd(), env = process.env } = {}) {
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== "") {
    const project = normalizeProjectTag(String(explicit));
    if (!project) {
      throw new Error(
        "invalid project name: use 1-128 letters, numbers, dots, underscores, colons or dashes"
      );
    }
    return { project, source: "argument", root: projectRoot(cwd) };
  }

  if (env.RECALL_PROJECT && String(env.RECALL_PROJECT).trim() !== "") {
    const project = normalizeProjectTag(String(env.RECALL_PROJECT));
    if (!project) {
      throw new Error(
        "invalid RECALL_PROJECT: use 1-128 letters, numbers, dots, underscores, colons or dashes"
      );
    }
    return { project, source: "env", root: projectRoot(cwd) };
  }

  const projectFile = findProjectFile(cwd);
  if (projectFile) {
    const project = normalizeProjectTag(projectFile.value);
    if (!project) {
      throw new Error(
        `invalid project name in ${projectFile.file}: expected letters, numbers, dots, underscores, colons or dashes`
      );
    }
    return {
      project,
      source: "project-file",
      projectFile: projectFile.file,
      root: projectRoot(cwd),
    };
  }

  const gitRoot = findGitRoot(cwd);
  if (gitRoot) {
    const project = normalizeProjectTag(path.basename(gitRoot));
    if (project) return { project, source: "git-root", root: gitRoot };
  }

  const project = normalizeProjectTag(path.basename(path.resolve(cwd)));
  if (project) return { project, source: "cwd", root: path.resolve(cwd) };

  throw new Error(
    "could not derive a project name from the working directory; set RECALL_PROJECT explicitly"
  );
}

module.exports = {
  normalizeProjectTag,
  resolveProject,
  projectRoot,
  findProjectFile,
  findGitRoot,
};