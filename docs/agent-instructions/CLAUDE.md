# Project memory (Recall MCP)

Recall is this project's shared long-term memory, available through the
`recall_*` MCP tools. Claude Code, Codex, Cursor and other agents read and write
the same local SQLite store.

Before substantial work, call `recall_search` for this project and use the
returned architecture decisions, task status, blockers and preferences. Verify
critical details against the current repository.

After meaningful work, call `recall_remember` for concise durable facts:
decisions and reasons, implementation results, bug resolutions, task status,
known limitations and user preferences. Use one call per fact and include the
category. Record exact verification and commit references when relevant.

When information changes, use `recall_update_memory` on the existing memory
instead of creating a contradictory one. Only claim that a memory was saved when
the tool result confirms success.

Never store credentials, tokens, private keys, `.env` contents, customer data or
entire files. Do not save every command or temporary debugging output. Keep
searches and writes scoped to this project.

Available tools: `recall_search`, `recall_remember`, `recall_get_memory`,
`recall_update_memory`, `recall_forget`, `recall_list_projects`,
`recall_add_document`.

Full policy: `docs/AGENT_MEMORY.md`. Setup: `docs/MCP_SETUP.md`.