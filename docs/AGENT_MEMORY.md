# Agent memory policy

Recall is the shared, local, long-term memory for every AI coding agent on this
Mac. Claude Code, Codex, Cursor and any other MCP client read and write the same
SQLite-backed project memory. Nothing is stored in a per-agent copy.

Use Recall deliberately, not constantly. The goal is durable project context,
not a transcript.

## Before substantial work

1. Identify the current project (repository name, `RECALL_PROJECT`, or
   `.recall-project`).
2. Call `recall_search` for the project with a focused query:
   - architecture and layering
   - current release/task status
   - previous decisions and why they were made
   - known bugs, blockers and limitations
   - user preferences that affect the work
3. Read the returned memories before changing code.
4. Verify critical claims against the current repository. A memory is historical
   evidence, not proof that today's code is unchanged.

Example first query for a resumed project:

```text
recall_search({ query: "architecture current release status last completed task blockers decisions" })
```

## During work

Search again when you hit:

- an architectural choice that may already have been decided;
- context that may exist only in another agent's session;
- a bug or failure that may have been investigated before;
- a long-running task that spans sessions.

Use the project-scoped `project` argument. Do not search another project to
"see what is there"; that is how unrelated context leaks into the work.

## After meaningful work

Save only concise, durable, verified facts. One fact per call. Prefer these
categories:

| Category | Use for |
| --- | --- |
| `architecture_decision` | A decision and the reason it was chosen |
| `implementation` | What changed and where (paths, commit, PR) |
| `bug_and_resolution` | The failure, root cause and verified fix |
| `task_status` | What is done, in progress or blocked |
| `known_limitation` | A real constraint the next session must respect |
| `user_preference` | A durable working preference |
| `project_context` | Stable project-level context |
| `note` | Anything durable that does not fit above |

Good:

```text
recall_remember({
  content: "Decision: MCP is a stdio adapter over the authenticated local REST API, so one process owns SQLite and the embedding model. Verified by the two-client MCP test.",
  category: "architecture_decision",
  importance: "high",
  source: "claude-code"
})
```

Bad:

- "Ran npm test" (no result, no value).
- "Working on it" (not durable).
- A pasted source file or raw command log.
- An unverified claim of success.
- Any token, password, private key, connection string or customer secret.

## Revise instead of duplicating

When a decision or status changes:

1. `recall_search` for the existing memory.
2. `recall_get_memory` to confirm it is the right one.
3. `recall_update_memory` with the new content.

A content update creates a new revision and supersedes the old one. History is
preserved; the old revision no longer appears in search. Do not create a second
active memory that contradicts the first.

`recall_remember` also deduplicates exact normalized duplicates and returns the
existing id instead of creating a second row.

## Truthfulness and safety

- Only say a memory was saved when the tool result confirms success
  (`created: true`, `duplicate: true` with an id, or `updated: true`).
- Never put credentials, tokens, private keys, `.env` contents, customer data or
  entire source files into Recall.
- Do not use Recall for trivial questions that the repository can answer
  directly.
- `recall_forget` needs an exact memory id. There is no query-based or bulk
  deletion, by design.
- Project namespaces are authorization boundaries. Use `recall_list_projects` to
  see what the configured key can access.
- `recall_add_document` is limited to `.txt`, `.md`, `.pdf` inside
  `RECALL_MCP_ALLOWED_ROOTS`. Prefer remembering a short summary over uploading
  a large document.

## Available tools

| Tool | Purpose |
| --- | --- |
| `recall_search` | Hybrid retrieval over one project's memories |
| `recall_remember` | Save one durable classified memory (dedupes exact text) |
| `recall_get_memory` | Fetch one memory and its revision metadata |
| `recall_update_memory` | Update metadata in place or supersede with a new revision |
| `recall_forget` | Soft-delete one exact memory id |
| `recall_list_projects` | List namespaces owned by the API key |
| `recall_add_document` | Ingest a `.txt`, `.md` or `.pdf` from an allowed path |

A full setup and troubleshooting guide is in
[`docs/MCP_SETUP.md`](./MCP_SETUP.md).