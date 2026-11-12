// Static description of the local MCP tool surface.
//
// Kept dependency-free so the dashboard's /v1/integrations endpoint can report
// the tool names without loading the MCP SDK or starting a stdio transport. The
// actual schemas live in lib/mcp/tools.js; this catalog is documentation only.

const MCP_TOOLS = [
  {
    name: "recall_search",
    description: "Search project-scoped memories with the existing hybrid retrieval engine.",
  },
  {
    name: "recall_remember",
    description: "Save a durable project decision, implementation note or task status.",
  },
  {
    name: "recall_forget",
    description: "Soft-delete one memory by its exact id (no query-based deletion).",
  },
  {
    name: "recall_list_projects",
    description: "List the project namespaces (containers) owned by the API key.",
  },
  {
    name: "recall_get_memory",
    description: "Fetch one memory by id, including its revision metadata.",
  },
  {
    name: "recall_update_memory",
    description: "Update metadata in place, or supersede a memory with a new revision.",
  },
  {
    name: "recall_add_document",
    description: "Ingest .txt, .md or .pdf from an explicitly allowed local path.",
  },
];

module.exports = { MCP_TOOLS };