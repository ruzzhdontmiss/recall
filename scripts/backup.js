#!/usr/bin/env node
// Create a consistent backup of the local Recall data directory.
//
// The backup contains a SQLite snapshot (or the legacy JSON store), every
// upload file, and a manifest with hashes and integrity results. It never
// includes `tmp/`, symlinks, caches or `.env` files.
//
// Usage:
//   npm run backup
//   npm run backup -- --out /safe/place/recall-2026-11-11
//   npm run backup -- --inspect /safe/place/recall-2026-11-11
//   npm run backup -- --json
//
// Stop the server for the cleanest snapshot, or accept that uploads committed
// after the database snapshot are simply absent from it (the backup verifies
// that every referenced upload is present and fails rather than publishing an
// incomplete backup).

const path = require("path");
const { createBackup, inspectBackup } = require("../lib/backup");

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") opts.json = true;
    else if (token === "--help" || token === "-h") opts.help = true;
    else if (token === "--out" || token === "-o") {
      if (!argv[i + 1]) throw new Error("--out requires a directory");
      opts.out = argv[(i += 1)];
    } else if (token.startsWith("--out=")) opts.out = token.slice("--out=".length);
    else if (token === "--inspect") {
      if (!argv[i + 1]) throw new Error("--inspect requires a backup directory");
      opts.inspect = argv[(i += 1)];
    } else if (token.startsWith("--inspect=")) opts.inspect = token.slice("--inspect=".length);
    else throw new Error(`unknown argument: ${token}`);
  }
  return opts;
}

function usage() {
  console.log(
    [
      "Usage: node scripts/backup.js [options]",
      "",
      "  --out <dir>       destination directory (default: ./backups/recall-<timestamp>)",
      "  --inspect <dir>   verify an existing backup and print its contents",
      "  --json            print the result as JSON",
      "  --help            show this message",
      "",
      "Reads DATA_DIR, STORAGE_BACKEND, SQLITE_FILE, STORE_FILE and UPLOAD_DIR",
      "from the environment, exactly like the server.",
    ].join("\n")
  );
}

function displayPath(target) {
  const rel = path.relative(process.cwd(), target);
  return rel && !rel.startsWith(".." + path.sep) && rel !== ".." ? rel : target;
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function printInspection(result) {
  const { manifest } = result;
  console.log(`[backup] verified ${displayPath(result.dir)}`);
  console.log(
    `[backup] format=${manifest.format} version=${manifest.formatVersion} backend=${manifest.backend}`
  );
  console.log(`[backup] created=${manifest.createdAt} app=${manifest.app.version || "unknown"}`);
  console.log(
    `[backup] counts documents=${result.counts.documents} memories=${result.counts.memories} ` +
      `chunks=${result.counts.chunks}`
  );
  console.log(
    `[backup] uploads=${result.uploads.count} bytes=${result.uploads.bytes} ` +
      `referenced=${manifest.uploads.referenced}`
  );
  console.log(`[backup] database integrity=ok`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  if (opts.inspect) {
    const result = await inspectBackup(opts.inspect);
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dir: opts.inspect,
            backend: result.manifest.backend,
            createdAt: result.manifest.createdAt,
            app: result.manifest.app,
            counts: result.counts,
            uploads: result.uploads,
          },
          null,
          2
        )
      );
      return;
    }
    printInspection(result);
    return;
  }

  const outDir = opts.out || path.join(process.cwd(), "backups", `recall-${timestamp()}`);
  const result = await createBackup({ outDir });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          outDir,
          backend: result.manifest.backend,
          createdAt: result.manifest.createdAt,
          app: result.manifest.app,
          counts: result.manifest.counts,
          uploads: {
            count: result.manifest.uploads.count,
            bytes: result.manifest.uploads.totalBytes,
            referenced: result.manifest.uploads.referenced,
          },
          durationMs: result.durationMs,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`[backup] created ${displayPath(result.outDir)} in ${result.durationMs}ms`);
  console.log(
    `[backup] backend=${result.manifest.backend} documents=${result.manifest.counts.documents} ` +
      `memories=${result.manifest.counts.memories} chunks=${result.manifest.counts.chunks}`
  );
  console.log(
    `[backup] uploads=${result.manifest.uploads.count} bytes=${result.manifest.uploads.totalBytes} ` +
      `referenced=${result.manifest.uploads.referenced}`
  );
  console.log(`[backup] database integrity=ok; manifest written`);
  console.log("[backup] this directory contains private data (hashed API keys, documents); protect it");
}

main().catch((err) => {
  console.error(`[backup] failed: ${err.code ? `${err.code}: ` : ""}${err.message}`);
  process.exitCode = 1;
});