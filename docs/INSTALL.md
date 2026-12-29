# Install Recall

Recall is a local-first memory service for AI agents. The installed product runs
as a background Node.js process on `127.0.0.1`, stores data in SQLite under
`~/.recall`, and exposes a stdio MCP adapter to coding agents.

The installer is a shell script published as a versioned GitHub release asset:

```bash
curl -fsSL https://github.com/ruzzhdontmiss/recall/releases/download/v0.2.1/install.sh | bash
```

No branded domain is live for this release. Use the versioned URL above, or
download `install.sh` and `install.sh.sha256` from the release and inspect them
before running.

## Requirements

| Requirement | Detail |
|---|---|
| Node.js | 22 or newer. The installer checks the major version. |
| OS | macOS arm64, or Linux x86_64/arm64. macOS Intel, Windows, and untested architectures are unverified; use Docker or build from source. |
| Disk | At least 1 GB free for the app and runtime dependencies. The embedding model adds a few hundred MB when downloaded. |
| Memory | 2 GB available is a practical minimum. Below that the installer warns; local embeddings may fall back to lexical search. |
| Tools | `curl`, `tar`, `gzip`. |
| Network | HTTPS access to the release assets and, on first use, the embedding model host. |

The installer does not use `sudo`, does not create a system service, and does not
open a public port.

## What the installer does

1. Detects the OS and architecture.
2. Checks Node.js, `curl`, `tar`, disk space and memory.
3. Downloads `version.json` and the matching bundle.
4. Verifies the bundle's SHA-256 before extraction.
5. Rejects absolute paths, `..` traversal and archives with more than one
   top-level directory.
6. Installs application code under `~/.recall/app/<version>`.
7. Initializes SQLite, `~/.recall/data`, `~/.recall/cache` and a `0600` API key.
8. Links `recall` into `~/.local/bin` without overwriting an existing command.
9. Optionally appends a marked PATH block to your shell rc file.
10. Starts the backend and waits for `/readyz`.

## Options

```text
--version <version>   Install a specific release
--home <dir>          Recall home (default: ~/.recall)
--bin-dir <dir>       Command location (default: ~/.local/bin)
--port <port>         Local API port for a new install (default: 6767)
--no-path             Do not modify a shell rc file
--no-start            Install and initialize, but do not start
--download-model      Pre-download the local embedding model
--force               Replace the application directory for this version
--help                Show usage
```

Environment equivalents: `RECALL_VERSION`, `RECALL_HOME`, `RECALL_BIN_DIR`,
`RECALL_PORT`, `RECALL_RELEASE_BASE`, `RECALL_REPO`.

`RECALL_RELEASE_BASE` points at a directory containing `version.json` and the
bundle. It exists for a local mirror or an installation test. `RECALL_ALLOW_INSECURE=1`
permits HTTP for a local test only; a real install should use HTTPS.

The installer never prints the API key. It prints the key file path instead.

## Installed layout

```text
~/.recall/
├── app/
│   └── 0.2.1/              application code and node_modules
├── current -> app/0.2.1    active version
├── data/                   SQLite database and uploads (back this up)
├── cache/                  local embedding model cache (regenerable)
├── logs/recall.log         backend stdout/stderr
├── run/recall.pid          PID file
├── backups/                verified backups and pre-update snapshots
├── config.json             paths and preferences, mode 0600
└── mcp.key                 API key, mode 0600
```

Code and data are separate. Updating or uninstalling code never deletes the
database. `recall uninstall` preserves `data`, `cache`, `backups`, `config.json`
and `mcp.key` unless `--purge --yes` is passed.

## First run

```bash
recall status
recall doctor
recall mcp setup
recall mcp status
```

`recall doctor` checks Node, required files, directories, config, key
permissions, database initialization, the running backend, readiness,
authentication and the MCP catalog. It never prints the key.

If the installer added a PATH block, open a new terminal or source the rc file it
printed.

## CLI reference

| Command | Behaviour |
|---|---|
| `recall --help` | Show commands and options. |
| `recall version` | Print version, Node version and platform. |
| `recall init` | Create config, directories, schema and a key if missing. |
| `recall init --download-model` | Also fetch and warm the embedding model. |
| `recall init --rotate-key` | Create a new key and revoke the previous one when its id is known. |
| `recall start` | Start detached, write a PID file, wait for readiness. |
| `recall stop` | Graceful SIGTERM with a 15 s timeout; `--force` escalates. |
| `recall status` | Process, health and readiness; exits non-zero when not ready. |
| `recall doctor` | Full local diagnosis. |
| `recall logs --lines 80` | Recent backend output. |
| `recall mcp setup` | Write project MCP configs through `scripts/setup-mcp.js`. |
| `recall mcp status` | Verify backend, key, project and the seven tools. |
| `recall backup` | Verified backup under `~/.recall/backups`. |
| `recall restore --from <dir> --to <fresh>` | Restore beside live data, never over it. |
| `recall update --check` | Compare with the latest release manifest. |
| `recall update` | Back up, stop, verify, switch, start, health-check. |
| `recall update --rollback` | Switch back to the previous installed version. |
| `recall uninstall` | Remove code and the launcher; keep data. |
| `recall uninstall --purge --yes` | Delete data, uploads, backups, config and key. |

The pre-existing authenticated HTTP administration CLI remains available as
`npm run recall -- <command>` and is not replaced by the lifecycle CLI.

## MCP clients

Run `recall mcp setup` in the project you want to connect. It writes project
configuration, never overwrites an existing `recall` entry, and references the
key file rather than embedding the secret.

- **Claude Code:** `.mcp.json` in the project root; approve the server with `/mcp`.
- **Codex:** `[mcp_servers.recall]` in `~/.codex/config.toml` or a trusted
  project's `.codex/config.toml`; keep `required = true`.
- **Cursor:** `.cursor/mcp.json` with `"type": "stdio"`; restart and enable the
  server under Customize → MCPs.
- **Any MCP client:** launch the absolute Node path with
  `scripts/mcp-server.js` and set `RECALL_PROJECT`, `RECALL_API_KEY_FILE` and
  `RECALL_URL`.

Full snippets and troubleshooting: [MCP_SETUP.md](MCP_SETUP.md).

## Docker

Docker runs the same backend with persistent volumes and a non-root user:

```bash
cp .env.example .env
docker compose up --build
docker compose exec recall node scripts/healthcheck.js
```

The Compose file publishes `127.0.0.1:6767` only, sets `AUTH_MODE=required`,
mounts `recall-data` and `recall-cache`, adds a health check, a 15 s stop grace
period and memory/CPU limits. Do not scale past one replica.

Create a key inside the container:

```bash
docker compose exec recall node scripts/key-cli.js create --tenant local --container recall
```

Do not publish `0.0.0.0:6767` without an authenticated TLS proxy.

## Updates

Installer-managed copies:

```bash
recall update --check
recall update
recall update --rollback
```

The updater downloads a versioned manifest, verifies the bundle checksum, takes
a verified backup, stops the backend, extracts into a staging directory, switches
the `current` symlink, starts the new version and waits for readiness. If
readiness fails, it switches back and restarts the previous version. The database
is never deleted or overwritten.

Development checkouts are not managed by the updater; use git.

## Uninstall

```bash
recall uninstall
```

This removes application code, the `current` symlink, the launcher and the
installer's PATH block. It keeps data, cache, backups, config and the key.

To delete everything:

```bash
recall uninstall --purge --yes
```

`--purge` without `--yes` is refused.

## Troubleshooting

### The installer refuses an HTTP URL

Use HTTPS. For a local mirror or test only, set `RECALL_ALLOW_INSECURE=1`.

### `recall` is not found

The installer may have skipped the PATH change because the directory was already
on PATH, or because it did not want to edit an rc file. Use the absolute path:

```bash
~/.recall/current/bin/recall.js status
```

Or add `~/.local/bin` to PATH yourself.

### The backend does not become ready

```bash
recall status
recall logs --lines 100
recall doctor
```

Common causes: the port is in use, the data directory is not writable, or a
native dependency failed to load. The log usually names the failing module.

### Search is lexical instead of dense

`/readyz` reports `degraded` when a dense provider was requested but embeddings
are unavailable. This is a fallback, not a crash. Run
`recall init --download-model` with network access, or point
`EMBEDDINGS_LOCAL_MODEL_PATH` at a local model.

### The key file has the wrong permissions

```bash
chmod 600 ~/.recall/mcp.key
recall doctor
```

### An update failed

The CLI restores the previous version automatically when possible. Check
`recall status`, then:

```bash
recall update --rollback
```

Pre-update backups remain under `~/.recall/backups`.

## Platform verification

| Platform | Installer | Lifecycle CLI | Notes |
|---|---|---|---|
| macOS arm64 | Verified | Verified | Isolated-home and live GitHub Release v0.2.0 acceptance: checksum install, dense search with cached model, MCP, backup/restore, update, rollback, uninstall/reinstall |
| Linux x86_64 | Verified (Docker) | Verified in container | Docker Compose image, non-root, health, persistence and graceful shutdown; native installer not recorded on a clean Linux host |
| macOS x86_64 | Not built | Unverified | Upstream ONNX runtime limitation; use Docker or build from source |
| Linux arm64 | Bundle built by CI | Unverified | No clean-install test recorded for this release |

Do not describe an unverified platform as supported until a clean-machine test is
recorded in the release notes. The macOS arm64 verification used an isolated
`HOME` on the build machine, not a second physical machine.
