# Project memory (Recall MCP)

Recall is this project's shared long-term memory. It is available through the
`recall_*` MCP tools and is shared by every agent working on this Mac.

## Before substantial work

1. Search Recall for the current project before planning or editing:
   `recall_search` with a focused query covering architecture, release/task
   status, prior decisions, blockers and preferences.
2. Use the returned context. Verify critical claims against the current
   repository; memory is historical evidence, not current source code.
3. Keep the search scoped to this project. Do not read another project unless
   the task explicitly concerns it.

## During work

Search again when you encounter an existing architecture decision, a bug that
may already have been investigated, or context that may exist only in another
agent's session.

## After meaningful work

Save concise, durable, verified facts with `recall_remember`. Use one call per
fact and one of these categories:

`project_context`, `architecture_decision`, `implementation`,
`bug_and_resolution`, `task_status`, `known_limitation`, `user_preference`,
`note`.

Include file paths, commit references and the exact verification status when
relevant. Record why a decision was made, not only what changed.

Do not save:

- every command or repeated status message;
- temporary debugging output or entire source files;
- secrets, tokens, passwords, private keys or private customer data;
- speculation presented as fact;
- unverified claims of success.

When a decision or status changes, search for the old memory and use
`recall_update_memory` (a content update supersedes the old revision). Do not
create contradictory active memories.

Only say a memory was saved when the tool result confirms it. Use
`recall_forget` only with an exact memory id.

## Tools

- `recall_search` — hybrid retrieval scoped to one project
- `recall_remember` — save one durable classified memory
- `recall_get_memory` — fetch one memory by id
- `recall_update_memory` — update metadata or supersede content
- `recall_forget` — soft-delete one exact id
- `recall_list_projects` — list available namespaces
- `recall_add_document` — ingest `.txt`, `.md` or `.pdf` from an allowed path

Full policy: `docs/AGENT_MEMORY.md`. Setup: `docs/MCP_SETUP.md`.