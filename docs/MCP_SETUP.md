# Recall MCP setup (macOS, local only)

Recall exposes its existing memory service to MCP-compatible coding agents over
**stdio**. There is no public port, no hosted dependency and no second database.

```text
Claude Code ─┐
Codex ───────┼─ stdio MCP process ── authenticated HTTP ── Recall backend ── SQLite
Cursor ──────┘        (one per client)      (127.0.0.1)        (one process)
```

Each MCP process is a thin adapter. The MCP adapter never opens SQLite; during
normal operation the Recall backend owns the database and initializes
embeddings, so concurrent agents share one store without SQLite writer races.

## Prerequisites

- macOS on the target Mac.
- Node.js 22 or newer (`node --version`).
- This repository with dependencies installed: `npm install`.
- No API keys for OpenAI/Anthropic are required. Local Xenova embeddings and the
  regex extractor are the offline baseline.
- The MCP SDK is pinned in `package.json`
  (`@modelcontextprotocol/sdk@1.32.2`, MCP spec 2025-11-25).

## 1. Start the Recall backend

In one terminal, from the repository:

```bash
npm run dev
```

Leave it running. It listens on `http://127.0.0.1:6767` by default and persists
data under `./data` (SQLite). Do not start two backends against the same
`DATA_DIR`; run one.

Check it from another terminal:

```bash
curl -s http://127.0.0.1:6767/healthz
```

## 2. Configure the key and project (recommended helper)

```bash
npm run mcp:setup
```

The helper:

- derives the project namespace (or accepts `--project recall`);
- creates an API key only if `~/.recall/mcp.key` does not already exist;
- writes the key to a `0600` file and prints only a masked value;
- shows the exact `.mcp.json` and `.cursor/mcp.json` changes;
- asks for confirmation before writing;
- never overwrites an existing `recall` server entry;
- prints a Codex TOML snippet (and only appends it with `--write-codex`; it asks
  for confirmation unless you passed `--yes`).

Useful variants:

```bash
npm run mcp:setup -- --dry-run          # show, write nothing
npm run mcp:setup -- --claude           # only .mcp.json
npm run mcp:setup -- --cursor           # only .cursor/mcp.json
npm run mcp:setup -- --project sonora   # choose the namespace
npm run mcp:setup -- --yes              # non-interactive
```

The key file is read by the MCP process at startup. The raw key is never placed
in a client config file.

### Manual key creation

If you prefer to manage the key yourself:

```bash
npm run key:create -- --tenant local --container recall --name mcp
```

The key is printed once. Store it safely:

```bash
mkdir -p ~/.recall && chmod 700 ~/.recall
# Paste the key when prompted; it is not echoed.
read -rs RECALL_KEY
printf '%s\n' "$RECALL_KEY" > ~/.recall/mcp.key
chmod 600 ~/.recall/mcp.key
unset RECALL_KEY
```

Do not commit the key. `~/.recall` is outside the repository by design.

## 3. Client configuration

Find the absolute Node path once:

```bash
which node
# e.g. /Users/you/.nvm/versions/node/v22.14.0/bin/node
```

Use absolute paths in client configs. GUI-launched clients often do not inherit
your shell `PATH`.

### Claude Code

Project scope is recommended. Create `.mcp.json` in the project root (or accept
the helper's output):

```json
{
  "mcpServers": {
    "recall": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/recall/scripts/mcp-server.js"],
      "env": {
        "RECALL_PROJECT": "recall",
        "RECALL_API_KEY_FILE": "/Users/you/.recall/mcp.key",
        "RECALL_URL": "http://127.0.0.1:6767"
      }
    }
  }
}
```

`type` is omitted deliberately: Claude Code infers stdio from `command`. Cursor
uses the same JSON shape but requires an explicit `"type": "stdio"`; see the
Cursor section.

CLI equivalent:

```bash
claude mcp add --transport stdio --scope project recall \
  --env RECALL_PROJECT=recall \
  --env RECALL_API_KEY_FILE=$HOME/.recall/mcp.key \
  --env RECALL_URL=http://127.0.0.1:6767 \
  -- /absolute/path/to/node /absolute/path/to/recall/scripts/mcp-server.js
```

Verify:

```bash
claude mcp list
```

Start a new Claude Code session and run `/mcp`. Approve the project-scoped
server the first time, then confirm the seven `recall_*` tools are listed.

### OpenAI Codex

Codex uses TOML, not JSON. Add to `~/.codex/config.toml` (or
`.codex/config.toml` in a trusted project):

```toml
[mcp_servers.recall]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/recall/scripts/mcp-server.js"]
env = { RECALL_PROJECT = "recall", RECALL_API_KEY_FILE = "/Users/you/.recall/mcp.key", RECALL_URL = "http://127.0.0.1:6767" }
# Codex gives optional MCP servers only about one second to finish the initial
# tool list, which can omit a local Node server on a cold start. Require it.
required = true
# Headless `codex exec` runs with approval policy "never" and may deny
# non-read-only MCP tools. Approve this local server's tools explicitly.
default_tools_approval_mode = "approve"
```

`required = true` makes Codex wait for Recall's full startup instead of silently
loading a session with no `recall_*` tools. The backend may still be down; the
adapter starts regardless and returns an actionable tool error.

`default_tools_approval_mode = "approve"` is what lets non-interactive Codex sessions
call `recall_remember`, `recall_update_memory` and `recall_add_document`. Interactive
sessions can omit it and approve each prompt instead; if you prefer that, use
`"auto"` and expect a prompt for every write. It applies only to this local Recall
server, not to Codex's shell or file permissions. `recall_forget` remains an exact-id
soft delete.

Equivalent CLI form (writes your user config):

```bash
codex mcp add recall \
  --env RECALL_PROJECT=recall \
  --env RECALL_API_KEY_FILE=$HOME/.recall/mcp.key \
  --env RECALL_URL=http://127.0.0.1:6767 \
  -- /absolute/path/to/node /absolute/path/to/recall/scripts/mcp-server.js
```

Verify with `codex mcp list`, then start a new Codex session and ask it to call
`recall_list_projects`. Codex reads config at startup; there is no hot reload.
Project-level `.codex/config.toml` is only loaded for projects you have trusted.

### Cursor

Project scope: `.cursor/mcp.json`. Global: `~/.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "recall": {
      "type": "stdio",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/recall/scripts/mcp-server.js"],
      "env": {
        "RECALL_PROJECT": "recall",
        "RECALL_API_KEY_FILE": "/Users/you/.recall/mcp.key",
        "RECALL_URL": "http://127.0.0.1:6767"
      }
    }
  }
}
```

Cursor requires `"type": "stdio"` for local command servers. Restart Cursor,
open **Customize → MCPs** and enable `recall`, or inspect **Output → MCP Logs**.
Ask Cursor to call `recall_list_projects` to confirm discovery.

### Any other MCP client (generic stdio)

Use the same `mcpServers` JSON shape as Cursor/Claude, or the client's equivalent
stdio fields:

- command: absolute Node path
- args: absolute path to `scripts/mcp-server.js`
- env: `RECALL_PROJECT`, `RECALL_API_KEY_FILE`, optional `RECALL_URL`
- transport: stdio (no URL, no port)

Do not put the raw key in the config. Point `RECALL_API_KEY_FILE` at the `0600`
file.

## 4. Verify the whole chain

With the backend running:

```bash
npm run mcp:doctor
```

This checks reachability, key presence (never the value), project resolution,
allowed roots and the tool catalog. For machine-readable output:

```bash
npm run mcp:doctor -- --json
```

A real cross-client test you can repeat manually:

1. In Claude Code: ask it to `recall_remember` a unique project fact.
2. Close Claude Code completely.
3. Open Codex (or Cursor) in the same project.
4. Ask it to `recall_search` for that fact.
5. Confirm the returned text and id match.

The automated equivalent lives in `test/mcp-memory.test.js` and
`test/mcp-workflow.test.js`.

## Tool reference

| Tool | Inputs | Result |
| --- | --- | --- |
| `recall_search` | `query` (required), `project`, `container`, `limit` 1–20, `min_score` 0–1, `mode` `memories`/`hybrid`/`documents` | Active memory hits with id, score, text, category, importance, source, timestamps |
| `recall_remember` | `content` (required), `project`, `container`, `category`, `importance` `low`/`medium`/`high`, `source` | `memoryId`, `created`, `duplicate`, memory |
| `recall_forget` | exact `id` (required), `project` | `forgotten: true`; soft delete only |
| `recall_list_projects` | none | Namespaces owned by the API key |
| `recall_get_memory` | exact `id` (required), `project` | Memory plus `effectiveStatus` |
| `recall_update_memory` | `id` plus at least one of `content`, `category`, `importance`, `source` | `memoryId`, `contentChanged`, `supersededId` |
| `recall_add_document` | `path` (required), `project`, `extract_facts` | document id, status, chunk count, extracted memories |

Categories: `project_context`, `architecture_decision`, `implementation`,
`bug_and_resolution`, `task_status`, `known_limitation`, `user_preference`,
`note`.

### Revision semantics

- `recall_remember` deduplicates exact normalized text among **active** memories
  in the same project and returns the existing id.
- `recall_update_memory` with a changed `content` creates a new memory/document
  revision, marks the old row `superseded`, and preserves history.
- Metadata-only updates (`category`, `importance`, `source`) modify the row in
  place and bump `updated_at`.
- `recall_forget` marks one exact row `forgotten`. It is not a hard delete and
  there is no query-based bulk deletion.

## Project namespaces

The `project` argument maps to Recall's existing container tag. Resolution order:

1. explicit `project` / `container` argument;
2. `RECALL_PROJECT`;
3. nearest `.recall-project` file (first non-empty, non-comment line);
4. git repository root basename;
5. current working directory basename.

Use one project per repository, e.g. `recall`, `sonora`, `personal`,
`experiments`. A search is always scoped to exactly one container, so memories
from another project are not mixed in.

There is no implicit global overlay. If you want memories shared across projects,
create an explicit `global` namespace and search it intentionally; it is just
another container and does not leak automatically.

For multiple repositories, prefer a project-level client config with an explicit
`RECALL_PROJECT` per repo. That prevents the adapter from deriving a different
namespace when a client launches from a different directory.

## Lifecycle

- **Backend:** `npm run dev` (or `npm start`). One process per `DATA_DIR`.
- **MCP:** started by each client from `scripts/mcp-server.js`. No port, no
  daemon, no manual process.
- **If the backend is down:** tools return `Recall API is not reachable ... Start
  it with npm run dev`. The MCP process stays alive.
- **Data:** SQLite under `DATA_DIR` (default `./data`), plus uploads under
  `DATA_DIR/uploads`. Nothing is stored in a temporary directory.
- **Embeddings:** local Xenova/Transformers.js by default. The first model load
  can be slow; the backend warms it up at startup.

### Optional: start the backend at login (launchd)

If you do not want to keep a terminal open, adapt
[`docs/launchd/com.recall.server.plist.example`](./launchd/com.recall.server.plist.example).
Do not install it automatically; review the paths and run
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.recall.server.plist`
yourself. Keep `KeepAlive` conservative if you prefer manual control.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No Recall API key configured` | Run `npm run mcp:setup`, or set `RECALL_API_KEY_FILE`. |
| `Recall rejected the API key (401)` | The key was revoked or belongs to another store. Create a new key and update the `0600` file. |
| `does not own this project/container (403)` | The key's tenant does not own that container. Use `recall_list_projects`, or create a key for that project. |
| `Recall API is not reachable` | Start `npm run dev`; confirm `RECALL_URL` and the port. |
| `RECALL_URL ... is not loopback` | Remote URLs are refused by default. Use loopback, or set `RECALL_ALLOW_REMOTE=1` only with TLS. |
| Client lists no tools | Use the absolute Node path, restart the client, and check its MCP logs. Cursor stdio entries need `"type": "stdio"`. |
| Claude Code shows the server but no tools | Approve it in `/mcp`; check the backend is running and the key file is readable. |
| Codex does not see it | Restart Codex; check `codex mcp list`; project `.codex/config.toml` only loads for trusted projects. |
| Codex sometimes starts without `recall_*` tools | Add `required = true` to `[mcp_servers.recall]`; otherwise Codex may give an optional local server only ~1s to finish its initial tool list. |
| Codex denies `recall_remember`/`recall_update_memory` with approval `never` | Add `default_tools_approval_mode = "approve"` to `[mcp_servers.recall]` (headless `codex exec` cannot answer prompts). |
| `key file ... readable by group/others` | `chmod 600 ~/.recall/mcp.key`. |
| Document upload rejected | Only `.txt`, `.md`, `.pdf` inside `RECALL_MCP_ALLOWED_ROOTS` (default: the project root: git root, or cwd outside a repo). |
| Search is slow on first call | The local embedding model is loading. Later calls reuse it. |

Run `npm run mcp:doctor` first; it reports most of these checks.

## Uninstall

1. Remove the `recall` entry from `.mcp.json`, `.cursor/mcp.json`, and/or
   `~/.codex/config.toml`.
2. Restart the clients.
3. Revoke the key if desired:

   ```bash
   npm run key:list -- --tenant local
   npm run key:revoke -- --tenant local --id <key_id>
   ```

4. Delete `~/.recall/mcp.key`.
5. Leave `DATA_DIR` intact unless you intentionally want to remove memories.
   Back it up first.

## Backup and recovery

The MCP integration adds no separate state. Back up the existing store:

```bash
npm run backup
```

Restore follows the existing safe restore flow (`npm run restore` refuses a
non-empty target and never restores over a live `DATA_DIR`). See the main
`README.md` for the exact backup/restore commands. The API key file is not part
of the data backup; recreate it with `npm run key:create` or `npm run mcp:setup`.

## Known limitations

- stdio only. There is no HTTP MCP transport and no public listener.
- The server cannot detect which agents are connected; stdio sessions belong to
  each client process. The dashboard reports adapter availability, not live
  connections.
- Search returns active memories. Superseded/forgotten rows remain fetchable by
  exact id for history and audit.
- Deduplication is exact normalized text, not semantic near-duplicate merging.
  Use `recall_update_memory` to revise related memories.
- Hosted embedding/extraction providers require their own keys and are not part
  of the offline baseline. Local Xenova/TF-IDF fallback is the verified path.
- `recall_add_document` is intentionally narrow: `.txt`, `.md`, `.pdf` under an
  allowlist. It is not a general filesystem tool.