// Recall MCP tool definitions.
//
// Every tool is a thin, validated adapter over the local authenticated REST API.
// Results always carry both a short human-readable text block and the same data
// as structuredContent, so different clients can render them appropriately.

const { z } = require("zod");
const { normalizeProjectTag } = require("./project");
const { resolveAllowedFile } = require("./files");
const { CATEGORIES, IMPORTANCE } = require("../memory-service");

const PROJECT_SCHEMA = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Project namespace (Recall container), e.g. \"recall\" or \"sonora\". Defaults to RECALL_PROJECT, .recall-project, the git root name, or the cwd name."
  );

const ID_SCHEMA = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "memory id must contain only letters, numbers, _ or -")
  .describe("Exact memory id returned by recall_search or recall_remember.");

function toolError(err) {
  const message = err && err.message ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: message },
  };
}

function textResult(structured, text) {
  return {
    content: [{ type: "text", text: text || JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
  };
}

function selectProject(args, defaults) {
  const explicit = args.container || args.project;
  if (args.container && args.project) {
    const a = normalizeProjectTag(args.project);
    const b = normalizeProjectTag(args.container);
    if (a !== b) {
      throw new Error(
        `project and container disagree ("${args.project}" vs "${args.container}"); pass only one`
      );
    }
  }
  const project = normalizeProjectTag(explicit || defaults.project);
  if (!project) {
    throw new Error(
      "could not determine a project namespace; pass project, or set RECALL_PROJECT / create a .recall-project file"
    );
  }
  return project;
}

function snippet(text, max = 400) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatSearch(results) {
  const head =
    `Project: ${results.project} · mode: ${results.searchMode} · ranking: ${results.ranking || "unknown"}` +
    ` · provider: ${results.embeddingsProvider || "unknown"}\n`;
  if (!results.results.length) return `${head}No matching memories.`;
  const lines = results.results.map((hit, i) => {
    const meta = [
      hit.category ? `category=${hit.category}` : null,
      hit.importance ? `importance=${hit.importance}` : null,
      hit.memorySource ? `source=${hit.memorySource}` : null,
      hit.updatedAt ? `updated=${hit.updatedAt}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    return `${i + 1}. score=${hit.score} id=${hit.id}${meta ? ` (${meta})` : ""}\n   ${snippet(
      hit.text,
      1200
    )}`;
  });
  return `${head}${lines.join("\n")}`;
}

function registerRecallTools(server, { client, defaults }) {
  server.registerTool(
    "recall_search",
    {
      title: "Search Recall memory",
      description:
        "Search the shared project memory for relevant context before substantial work. " +
        "Uses Recall's existing hybrid (dense + lexical) retrieval. Results are scoped to one project.",
      inputSchema: {
        query: z.string().min(1).max(1000).describe("What to look for (natural language)."),
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum hits (default 10)."),
        min_score: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Optional relevance floor. Omit unless you need abstention."),
        mode: z
          .enum(["memories", "hybrid", "documents"])
          .optional()
          .describe("memories (default), hybrid (memories + documents) or documents."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const project = selectProject(args, defaults);
        const results = await client.search({
          query: args.query,
          project,
          limit: args.limit || 10,
          minScore: args.min_score,
          mode: args.mode || "memories",
        });
        return textResult(results, formatSearch(results));
      })
  );

  server.registerTool(
    "recall_remember",
    {
      title: "Remember a durable project fact",
      description:
        "Save one concise, durable item to project memory: an architecture decision, implementation result, " +
        "bug and resolution, task status, known limitation or user preference. Exact duplicate active memories " +
        "are returned instead of being created twice. Never store secrets, credentials, entire files or raw logs.",
      inputSchema: {
        content: z
          .string()
          .min(1)
          .max(200000)
          .describe("The durable statement to remember. One decision/fact per call."),
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
        category: z.enum(CATEGORIES).optional().describe("Classification of the memory."),
        importance: z.enum(IMPORTANCE).optional().describe("How important this is to retain."),
        source: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Attribution label, e.g. claude-code, codex, cursor (default mcp)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const project = selectProject(args, defaults);
        const result = await client.remember({
          project,
          content: args.content,
          category: args.category,
          importance: args.importance,
          source: args.source === undefined ? "mcp" : args.source,
        });
        const memory = result.memory || {};
        const text = result.duplicate
          ? `Already remembered in project "${project}": ${memory.id}\n${snippet(memory.text, 1200)}`
          : `Saved to project "${project}": ${memory.id}\n${snippet(memory.text, 1200)}`;
        return textResult({ ...result, project }, text);
      })
  );

  server.registerTool(
    "recall_forget",
    {
      title: "Forget one memory",
      description:
        "Soft-delete one memory by its exact id. Requires an exact target; there is no query-based or bulk deletion. " +
        "The original history is retained server-side as forgotten.",
      inputSchema: {
        id: ID_SCHEMA,
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const project = selectProject(args, defaults);
        await client.forget({ project, id: args.id });
        const result = { memoryId: args.id, project, forgotten: true };
        return textResult(result, `Forgot memory ${args.id} in project "${project}".`);
      })
  );

  server.registerTool(
    "recall_list_projects",
    {
      title: "List project namespaces",
      description:
        "List the project namespaces (Recall containers) owned by the configured API key. " +
        "Use this to choose a project before searching or saving.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      run(async () => {
        const projects = await client.listProjects();
        const result = { projects, defaultProject: defaults.project };
        const text = projects.length
          ? `Projects: ${projects.join(", ")}\nDefault: ${defaults.project}`
          : `No projects yet. Default: ${defaults.project}`;
        return textResult(result, text);
      })
  );

  server.registerTool(
    "recall_get_memory",
    {
      title: "Get one memory",
      description:
        "Fetch one memory by exact id, including category, importance, source, timestamps and revision link.",
      inputSchema: {
        id: ID_SCHEMA,
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const project = selectProject(args, defaults);
        const result = await client.getMemory({ project, id: args.id });
        const memory = result.memory || {};
        return textResult(
          { ...result, project },
          `Memory ${memory.id} (${memory.effectiveStatus || memory.status}) in "${project}"\n${snippet(
            memory.text,
            2000
          )}`
        );
      })
  );

  server.registerTool(
    "recall_update_memory",
    {
      title: "Update a memory",
      description:
        "Update memory metadata in place, or replace its content. A content change creates a new revision and " +
        "supersedes the old one (history is preserved, no duplicate active rows). The returned memoryId is the " +
        "current revision; supersededId is the previous one.",
      inputSchema: {
        id: ID_SCHEMA,
        content: z.string().min(1).max(200000).optional().describe("New content (creates a revision)."),
        category: z.enum(CATEGORIES).optional(),
        importance: z.enum(IMPORTANCE).optional(),
        source: z.string().min(1).max(64).optional(),
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const changes = {};
        for (const key of ["content", "category", "importance", "source"]) {
          if (args[key] !== undefined) changes[key] = args[key];
        }
        if (!Object.keys(changes).length) {
          throw new Error("provide at least one of: content, category, importance, source");
        }
        const project = selectProject(args, defaults);
        const result = await client.updateMemory({ project, id: args.id, changes });
        const text = result.contentChanged
          ? `Updated memory: new revision ${result.memoryId} supersedes ${result.supersededId} in "${project}".`
          : `Updated metadata in place for memory ${result.memoryId} in "${project}".`;
        return textResult({ ...result, project }, text);
      })
  );

  server.registerTool(
    "recall_add_document",
    {
      title: "Ingest a local document",
      description:
        "Ingest a .txt, .md or .pdf file from an explicitly allowed local path into the project. " +
        "Filesystem access is restricted to RECALL_MCP_ALLOWED_ROOTS (default: the project root), " +
        "and the file is validated by the existing upload pipeline. Prefer remembering a concise summary " +
        "rather than uploading large or secret-bearing files.",
      inputSchema: {
        path: z.string().min(1).max(4096).describe("Absolute or cwd-relative path to the file."),
        project: PROJECT_SCHEMA,
        container: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Explicit container override (normally use project)."),
        extract_facts: z
          .boolean()
          .optional()
          .describe("Also run the existing fact extractor over the document (default false)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      run(async () => {
        const project = selectProject(args, defaults);
        const file = resolveAllowedFile({
          filePath: args.path,
          roots: defaults.allowedRoots,
          maxBytes: defaults.maxUploadBytes,
        });
        const uploaded = await client.uploadDocument({
          project,
          filename: file.filename,
          mediaType: file.mediaType,
          buffer: file.buffer,
          extractFacts: Boolean(args.extract_facts),
        });
        const document = uploaded.document || {};
        const result = {
          project,
          filename: file.filename,
          documentId: document.id || null,
          status: document.status || null,
          duplicate: Boolean(uploaded.duplicate),
          chunkCount: uploaded.chunkCount || 0,
          memoriesExtracted: uploaded.memoriesExtracted || 0,
        };
        const text = result.duplicate
          ? `Already ingested ${file.filename} in project "${project}" (document ${result.documentId}).`
          : `Ingested ${file.filename} into "${project}" (document ${result.documentId}, ${result.chunkCount} chunks).`;
        return textResult(result, text);
      })
  );

  async function run(fn) {
    try {
      return await fn();
    } catch (err) {
      return toolError(err);
    }
  }
}

module.exports = { registerRecallTools, selectProject };