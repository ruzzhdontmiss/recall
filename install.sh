#!/usr/bin/env bash
# Recall installer.
#
#   curl -fsSL https://github.com/ruzzhdontmiss/recall/releases/download/v0.2.0/install.sh | bash
#
# What it does:
#   1. checks OS, architecture, Node.js, disk and memory
#   2. downloads a versioned release manifest and bundle over HTTPS
#   3. verifies the bundle's SHA-256 before extracting it
#   4. installs application code under ~/.recall/app/<version>
#   5. initializes SQLite, the data directory and a 0600 API key
#   6. links `recall` into ~/.local/bin and optionally updates PATH
#   7. starts the backend and waits for a health check
#
# It never uses sudo, never installs a system service, never prints the API key,
# and never deletes an existing database. Data lives outside the application
# directory and survives updates and uninstall.

set -eu
set -o pipefail

DEFAULT_VERSION="0.2.0"
REPO="${RECALL_REPO:-ruzzhdontmiss/recall}"
VERSION="${RECALL_VERSION:-$DEFAULT_VERSION}"
HOME_DIR="${RECALL_HOME:-$HOME/.recall}"
BIN_DIR="${RECALL_BIN_DIR:-$HOME/.local/bin}"
PORT=""
PORT_EXPLICIT=0
NO_PATH=0
NO_START=0
DOWNLOAD_MODEL=0
FORCE=0
ALLOW_INSECURE="${RECALL_ALLOW_INSECURE:-0}"

if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  BOLD=$(printf '\033[1m')
  DIM=$(printf '\033[2m')
  GREEN=$(printf '\033[32m')
  YELLOW=$(printf '\033[33m')
  RED=$(printf '\033[31m')
  RESET=$(printf '\033[0m')
else
  BOLD=""; DIM=""; GREEN=""; YELLOW=""; RED=""; RESET=""
fi

say() { printf '%s\n' "$*"; }
step() { printf '%s→%s %s\n' "$DIM" "$RESET" "$*"; }
ok() { printf '%s✓%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die() { printf '%s✗%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Recall installer

Usage:
  install.sh [options]

Options:
  --version <version>   Install a specific release (default: the version this
                        script was published with)
  --home <dir>          Recall home directory (default: ~/.recall)
  --bin-dir <dir>       Where to link the `recall` command (default: ~/.local/bin)
  --port <port>         Local API port for a new install (default: 6767)
  --no-path             Do not modify a shell rc file
  --no-start            Install and initialize, but do not start the backend
  --download-model      Pre-download the local embedding model
  --force               Replace an existing application directory for this version
  --help                Show this message

Environment:
  RECALL_VERSION, RECALL_HOME, RECALL_BIN_DIR, RECALL_PORT
  RECALL_RELEASE_BASE   Override the release base URL (testing or a mirror)
  RECALL_ALLOW_INSECURE=1
                        Permit HTTP release URLs. Never use for a real install.
  RECALL_REPO           GitHub repository slug (default: ruzzhdontmiss/recall)
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version requires a value"
      VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --home)
      [ $# -ge 2 ] || die "--home requires a value"
      HOME_DIR="$2"; shift 2 ;;
    --home=*) HOME_DIR="${1#*=}"; shift ;;
    --bin-dir)
      [ $# -ge 2 ] || die "--bin-dir requires a value"
      BIN_DIR="$2"; shift 2 ;;
    --bin-dir=*) BIN_DIR="${1#*=}"; shift ;;
    --port)
      [ $# -ge 2 ] || die "--port requires a value"
      PORT="$2"; PORT_EXPLICIT=1; shift 2 ;;
    --port=*) PORT="${1#*=}"; PORT_EXPLICIT=1; shift ;;
    --no-path) NO_PATH=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --download-model) DOWNLOAD_MODEL=1; shift ;;
    --force) FORCE=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown option: $1 (use --help)" ;;
  esac
done

VERSION="${VERSION#v}"
case "$VERSION" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "invalid version: $VERSION" ;;
esac
case "$VERSION" in
  *[!0-9A-Za-z.+-]*) die "invalid version: $VERSION" ;;
esac
if [ -n "$PORT" ]; then
  case "$PORT" in
    *[!0-9]*) die "--port must be a number" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "--port must be between 1 and 65535"
  fi
fi

HOME_DIR="${HOME_DIR%/}"
BIN_DIR="${BIN_DIR%/}"
[ -n "$HOME_DIR" ] || die "home directory cannot be empty"
[ -n "$BIN_DIR" ] || die "bin directory cannot be empty"

case "$HOME_DIR" in
  /*) ;;
  *) HOME_DIR="$(cd "$(dirname "$HOME_DIR")" 2>/dev/null && pwd)/$(basename "$HOME_DIR")" || die "could not resolve --home" ;;
esac
case "$BIN_DIR" in
  /*) ;;
  *) BIN_DIR="$(cd "$(dirname "$BIN_DIR")" 2>/dev/null && pwd)/$(basename "$BIN_DIR")" || die "could not resolve --bin-dir" ;;
esac

say ""
say "${BOLD}Recall${RESET} ${DIM}· local-first memory for AI agents${RESET}"
say ""

# --------------------------------------------------------------- platform ---

OS_NAME=$(uname -s 2>/dev/null || echo unknown)
MACHINE=$(uname -m 2>/dev/null || echo unknown)
case "$OS_NAME" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *) die "unsupported operating system: $OS_NAME (releases cover macOS and Linux; Windows users can use Docker)" ;;
esac
case "$MACHINE" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x86_64" ;;
  *) die "unsupported architecture: $MACHINE (releases cover arm64 and x86_64)" ;;
esac
PLATFORM="$OS-$ARCH"
if [ "$PLATFORM" = "darwin-x86_64" ]; then
  die "macOS Intel (x86_64) is not supported by the local ONNX embedding runtime; please use Docker"
fi
step "platform: $PLATFORM"

# ----------------------------------------------------------- prerequisites ---

command -v node >/dev/null 2>&1 || die "Node.js 22 or newer is required; install it from https://nodejs.org"
command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
command -v gzip >/dev/null 2>&1 || die "gzip is required"

NODE_VERSION=$(node -p 'process.versions.node' 2>/dev/null || echo 0.0.0)
NODE_MAJOR=${NODE_VERSION%%.*}
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "could not determine the Node.js version" ;;
esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  die "Node.js 22 or newer is required; found v$NODE_VERSION"
fi
ok "node v$NODE_VERSION"

FREE_KB=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
case "$FREE_KB" in ''|*[!0-9]*) FREE_KB=0 ;; esac
if [ "$FREE_KB" -gt 0 ] && [ "$FREE_KB" -lt 1048576 ]; then
  die "at least 1 GB of free disk space is required under $HOME; found $((FREE_KB / 1024)) MB"
fi
if [ "$FREE_KB" -ge 1048576 ]; then
  ok "disk: $((FREE_KB / 1024 / 1024)) GB free"
else
  warn "could not determine free disk space; continuing"
fi

if [ "$OS" = "darwin" ]; then
  MEM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
  case "$MEM_BYTES" in ''|*[!0-9]*) MEM_BYTES=0 ;; esac
  MEM_MB=$((MEM_BYTES / 1048576))
else
  MEM_KB=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
  case "$MEM_KB" in ''|*[!0-9]*) MEM_KB=0 ;; esac
  MEM_MB=$((MEM_KB / 1024))
fi
if [ "$MEM_MB" -gt 0 ] && [ "$MEM_MB" -lt 2048 ]; then
  warn "only ${MEM_MB} MB of RAM detected; local embeddings may be slow or fall back to lexical search"
fi

# -------------------------------------------------------------- download ----

if [ -n "${RECALL_RELEASE_BASE:-}" ]; then
  BASE="${RECALL_RELEASE_BASE%/}"
  MANIFEST_URL="$BASE/version.json"
else
  BASE="https://github.com/$REPO/releases/download/v$VERSION"
  MANIFEST_URL="$BASE/version.json"
fi

check_url() {
  case "$1" in
    https://*) return 0 ;;
    http://*)
      if [ "$ALLOW_INSECURE" = "1" ]; then
        warn "allowing insecure HTTP for $1"
        return 0
      fi
      die "refusing insecure URL $1; use HTTPS or set RECALL_ALLOW_INSECURE=1 for a local test"
      ;;
    *) die "refusing non-HTTP release URL: $1" ;;
  esac
}

fetch() {
  url="$1"
  dest="$2"
  check_url "$url"
  if [ "$ALLOW_INSECURE" = "1" ]; then
    proto="=https,http"
  else
    proto="=https"
  fi
  curl --proto "$proto" --tlsv1.2 -fL --retry 3 --retry-delay 1 \
    --connect-timeout 15 --max-time 900 -o "$dest" "$url" \
    || die "download failed: $url"
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/recall-install.XXXXXX") || die "could not create a temporary directory"
cleanup() { [ -n "${TMP:-}" ] && rm -rf "$TMP"; }
trap cleanup EXIT
trap 'cleanup; exit 130' HUP INT TERM

step "downloading release manifest v$VERSION"
fetch "$MANIFEST_URL" "$TMP/version.json"

MANIFEST_LINE=$(node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const platform = process.argv[2];
const want = process.argv[3];
if (!m || typeof m !== "object") throw new Error("manifest is not an object");
if (!/^[0-9]+\.[0-9]+\.[0-9]+/.test(String(m.version || ""))) throw new Error("manifest version is invalid");
if (m.version !== want) throw new Error("manifest is for " + m.version + ", not " + want);
const asset = m.assets && m.assets[platform];
if (!asset) throw new Error("release " + m.version + " has no build for " + platform);
if (!/^[A-Za-z0-9._-]+$/.test(String(asset.file || ""))) throw new Error("asset filename is invalid");
if (!/^[a-f0-9]{64}$/i.test(String(asset.sha256 || ""))) throw new Error("asset checksum is invalid");
process.stdout.write([m.version, asset.file, String(asset.sha256).toLowerCase(), String(m.minNode || 22)].join("\t"));
' "$TMP/version.json" "$PLATFORM" "$VERSION" 2>"$TMP/manifest.err") || {
  cat "$TMP/manifest.err" >&2 || true
  die "release manifest is invalid or does not match v$VERSION"
}

TAB=$(printf '\t')
OLDIFS=$IFS
IFS=$TAB
set -- $MANIFEST_LINE
IFS=$OLDIFS
[ $# -eq 4 ] || die "release manifest is incomplete"
MANIFEST_VERSION=$1
ASSET_FILE=$2
ASSET_SHA=$3
MIN_NODE=$4

case "$MIN_NODE" in ''|*[!0-9]*) MIN_NODE=22 ;; esac
if [ "$NODE_MAJOR" -lt "$MIN_NODE" ]; then
  die "release $MANIFEST_VERSION requires Node.js $MIN_NODE or newer; found v$NODE_VERSION"
fi
ok "release $MANIFEST_VERSION for $PLATFORM"

step "downloading $ASSET_FILE"
fetch "$BASE/$ASSET_FILE" "$TMP/$ASSET_FILE"

step "verifying SHA-256"
ACTUAL_SHA=$(node -e '
const crypto = require("crypto");
const fs = require("fs");
const hash = crypto.createHash("sha256");
const stream = fs.createReadStream(process.argv[1]);
stream.on("data", (chunk) => hash.update(chunk));
stream.on("error", (err) => { console.error(err.message); process.exit(1); });
stream.on("end", () => process.stdout.write(hash.digest("hex")));
' "$TMP/$ASSET_FILE") || die "could not hash the release archive"
if [ "$ACTUAL_SHA" != "$ASSET_SHA" ]; then
  die "checksum mismatch for $ASSET_FILE (expected $ASSET_SHA, got $ACTUAL_SHA)"
fi
ok "checksum verified"

# --------------------------------------------------------------- extract ----

step "validating archive"
tar -tzf "$TMP/$ASSET_FILE" > "$TMP/list" || die "could not read the release archive"
ARCHIVE_ROOT=""
while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  case "$entry" in
    /*) die "release archive contains an absolute path: $entry" ;;
  esac
  case "/$entry/" in
    */../*) die "release archive contains path traversal: $entry" ;;
  esac
  first=${entry%%/*}
  [ -n "$first" ] || die "release archive contains an empty entry"
  if [ -z "$ARCHIVE_ROOT" ]; then
    ARCHIVE_ROOT="$first"
  elif [ "$first" != "$ARCHIVE_ROOT" ]; then
    die "release archive has more than one top-level directory"
  fi
done < "$TMP/list"
[ -n "$ARCHIVE_ROOT" ] || die "release archive is empty"

mkdir -p "$TMP/extract"
tar -xzf "$TMP/$ASSET_FILE" -C "$TMP/extract" || die "could not extract the release archive"
APP_SRC="$TMP/extract/$ARCHIVE_ROOT"
[ -f "$APP_SRC/package.json" ] || die "release archive is missing package.json"
[ -f "$APP_SRC/server.js" ] || die "release archive is missing server.js"
[ -f "$APP_SRC/bin/recall.js" ] || die "release archive is missing bin/recall.js"
[ -d "$APP_SRC/node_modules" ] || die "release archive is missing runtime dependencies"
ok "archive verified"

BUNDLE_VERSION=$(node -p 'require(process.argv[1]).version' "$APP_SRC/package.json" 2>/dev/null || echo "")
[ "$BUNDLE_VERSION" = "$MANIFEST_VERSION" ] || die "release bundle is version ${BUNDLE_VERSION:-unknown}, expected $MANIFEST_VERSION"

# --------------------------------------------------------------- install ----

APP_HOME="$HOME_DIR/app"
APP_DIR="$APP_HOME/$MANIFEST_VERSION"
mkdir -p "$HOME_DIR" "$APP_HOME" "$HOME_DIR/data" "$HOME_DIR/cache" "$HOME_DIR/logs" "$HOME_DIR/backups" "$HOME_DIR/run"
chmod 700 "$HOME_DIR" "$HOME_DIR/data" "$HOME_DIR/cache" "$HOME_DIR/logs" "$HOME_DIR/backups" "$HOME_DIR/run" 2>/dev/null || true

if [ -e "$APP_DIR" ]; then
  if [ "$FORCE" = "1" ]; then
    step "replacing existing $APP_DIR"
    rm -rf "$APP_DIR"
  else
    step "reusing existing application directory $APP_DIR"
  fi
fi

if [ ! -e "$APP_DIR" ]; then
  step "installing application to $APP_DIR"
  mv "$APP_SRC" "$APP_DIR" || die "could not install the application"
fi
chmod +x "$APP_DIR/bin/recall.js" 2>/dev/null || true
[ -f "$APP_DIR/scripts/mcp-server.js" ] && chmod +x "$APP_DIR/scripts/mcp-server.js" 2>/dev/null || true

# Switch the `current` symlink atomically. The running process keeps its own
# working directory; the installer stops it before starting the new version.
ln -s "$APP_DIR" "$TMP/current.link"
mv -f "$TMP/current.link" "$HOME_DIR/current"

if [ -L "$BIN_DIR/recall" ]; then
  existing=$(readlink "$BIN_DIR/recall" || echo "")
  case "$existing" in
    *".recall"*|*"$HOME_DIR"*) ln -sfn "$HOME_DIR/current/bin/recall.js" "$BIN_DIR/recall" ;;
    *)
      warn "not overwriting $BIN_DIR/recall (it points to $existing)"
      BIN_LINKED=0
      ;;
  esac
elif [ -e "$BIN_DIR/recall" ]; then
  warn "not overwriting existing $BIN_DIR/recall"
  BIN_LINKED=0
else
  mkdir -p "$BIN_DIR"
  ln -s "$HOME_DIR/current/bin/recall.js" "$BIN_DIR/recall"
fi
if [ "${BIN_LINKED:-1}" = "1" ]; then
  ok "linked $BIN_DIR/recall"
fi

# ------------------------------------------------------------------- PATH ---

add_path_block() {
  rc="$1"
  marker="# >>> recall installer >>>"
  if [ -f "$rc" ] && grep -qF "$marker" "$rc" 2>/dev/null; then
    return 0
  fi
  if [ -f "$rc" ]; then
    cp -p "$rc" "$rc.recall-backup-$(date +%Y%m%d%H%M%S)" || warn "could not back up $rc"
  else
    : > "$rc" || { warn "could not create $rc"; return 0; }
  fi
  {
    printf '\n%s\n' "$marker"
    printf 'export PATH="%s:$PATH"\n' "$BIN_DIR"
    printf '%s\n' "# <<< recall installer <<<"
  } >> "$rc" || { warn "could not update $rc"; return 0; }
  PATH_UPDATED="$rc"
}

PATH_UPDATED=""
if [ "$NO_PATH" = "0" ]; then
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *)
      case "${SHELL:-}" in
        */zsh) RC="$HOME/.zshrc" ;;
        */bash)
          if [ "$OS" = "darwin" ]; then RC="$HOME/.bash_profile"; else RC="$HOME/.bashrc"; fi
          ;;
        *) RC="$HOME/.profile" ;;
      esac
      add_path_block "$RC"
      ;;
  esac
fi
if [ -n "$PATH_UPDATED" ]; then
  ok "added $BIN_DIR to PATH in $PATH_UPDATED"
fi

# ------------------------------------------------------------------- init ---

step "initializing data, database and API key"
INIT_ARGS="init --installed --quiet"
[ "$DOWNLOAD_MODEL" = "1" ] && INIT_ARGS="$INIT_ARGS --download-model"
[ "$PORT_EXPLICIT" = "1" ] && INIT_ARGS="$INIT_ARGS --port $PORT"
# The argument list is intentionally unquoted: every value is validated above.
# shellcheck disable=SC2086
RECALL_HOME="$HOME_DIR" RECALL_INSTALLED=1 node "$APP_DIR/bin/recall.js" $INIT_ARGS \
  || die "initialization failed; run: RECALL_HOME=\"$HOME_DIR\" node \"$APP_DIR/bin/recall.js\" init"

CONFIG_FILE="$HOME_DIR/config.json"
[ -f "$CONFIG_FILE" ] || die "initialization did not create $CONFIG_FILE"
URL=$(node -p 'require(process.argv[1]).url' "$CONFIG_FILE" 2>/dev/null || echo "")
[ -n "$URL" ] || die "could not read the API URL from $CONFIG_FILE"
KEY_FILE=$(node -p 'require(process.argv[1]).apiKeyFile' "$CONFIG_FILE" 2>/dev/null || echo "$HOME_DIR/mcp.key")
[ -f "$KEY_FILE" ] || die "initialization did not create an API key"
chmod 600 "$KEY_FILE" 2>/dev/null || true
ok "data: $HOME_DIR/data"
ok "key:  $KEY_FILE (mode 0600, never printed)"

# ------------------------------------------------------------------ start ---

if [ "$NO_START" = "0" ]; then
  step "starting Recall"
  # Stop a backend from a previous version before switching to the new one.
  if [ -f "$HOME_DIR/run/recall.pid" ]; then
    RECALL_HOME="$HOME_DIR" node "$HOME_DIR/current/bin/recall.js" stop >/dev/null 2>&1 || true
  fi
  RECALL_HOME="$HOME_DIR" node "$APP_DIR/bin/recall.js" start || die "Recall did not start; inspect $HOME_DIR/logs/recall.log"
  HEALTH=$(curl -fsS --max-time 10 "$URL/healthz" 2>/dev/null || echo "")
  [ -n "$HEALTH" ] || die "health check failed at $URL/healthz; inspect $HOME_DIR/logs/recall.log"
  READY=$(curl -fsS --max-time 10 "$URL/readyz" 2>/dev/null || echo "")
  case "$READY" in
    *'"ready":true'*) ok "health check: ready" ;;
    *) warn "backend is reachable but not fully ready; run: recall doctor" ;;
  esac
fi

# ----------------------------------------------------------------- finish ---

say ""
say "${GREEN}${BOLD}Recall $MANIFEST_VERSION is installed.${RESET}"
say ""
say "  ${DIM}home${RESET}     $HOME_DIR"
say "  ${DIM}data${RESET}     $HOME_DIR/data"
say "  ${DIM}key${RESET}      $KEY_FILE"
say "  ${DIM}url${RESET}      $URL"
say ""
if [ "$NO_START" = "0" ]; then
  say "Next:"
else
  say "Next:"
  say "  recall start"
fi
say "  recall mcp setup     ${DIM}# connect Claude Code, Codex, Cursor or any MCP client${RESET}"
say "  recall doctor        ${DIM}# verify the installation${RESET}"
say ""
if [ -n "$PATH_UPDATED" ]; then
  say "Open a new terminal (or run ${BOLD}source \"$PATH_UPDATED\"${RESET}) so ${BOLD}recall${RESET} is on PATH."
  say ""
fi
if [ "${BIN_LINKED:-1}" != "1" ]; then
  say "Run the CLI directly with:"
  say "  $HOME_DIR/current/bin/recall.js"
  say ""
fi
say "${DIM}No data was sent anywhere. Recall is running locally.${RESET}"
say ""
