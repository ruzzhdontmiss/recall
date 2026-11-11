#!/usr/bin/env node
// Restore a Recall backup into a fresh, separate data directory.
//
// The target must not exist or must be empty. The source backup is verified
// first: manifest shape, file hashes, SQLite integrity and row counts, and the
// presence of every referenced upload. Nothing is written to the live data
// directory, and a failed restore removes only what it created.
//
// Usage:
//   npm run restore -- --from backups/recall-20261111T120000Z --to /srv/recall-restored
//   npm run restore -- --from <backup> --to <target> --json
//
// After a restore, start the server with:
//   DATA_DIR=<target> npm start
// Keep the original data directory untouched until the restored instance has
// been checked.

const { restoreBackup } = require("../lib/backup");

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") opts.json = true;
    else if (token === "--help" || token === "-h") opts.help = true;
    else if (token === "--from" || token === "-f") {
      if (!argv[i + 1]) throw new Error("--from requires a backup directory");
      opts.from = argv[(i += 1)];
    } else if (token.startsWith("--from=")) opts.from = token.slice("--from=".length);
    else if (token === "--to" || token === "-t") {
      if (!argv[i + 1]) throw new Error("--to requires a target directory");
      opts.to = argv[(i += 1)];
    } else if (token.startsWith("--to=")) opts.to = token.slice("--to=".length);
    else throw new Error(`unknown argument: ${token}`);
  }
  return opts;
}

function usage() {
  console.log(
    [
      "Usage: node scripts/restore.js --from <backup-dir> --to <fresh-dir> [--json]",
      "",
      "  --from <dir>   verified backup directory",
      "  --to <dir>     fresh restore target (must be absent or empty)",
      "  --json         print the result as JSON",
      "  --help         show this message",
      "",
      "The live DATA_DIR is never a valid target. Restore beside it, verify the",
      "restored instance, then switch DATA_DIR deliberately.",
    ].join("\n")
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }
  if (!opts.from) throw new Error("--from is required");
  if (!opts.to) throw new Error("--to is required");

  const result = await restoreBackup({ backupDir: opts.from, targetDir: opts.to });

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          targetDir: result.targetDir,
          backend: result.backend,
          createdAt: result.createdAt,
          app: result.app,
          counts: result.counts,
          uploads: result.uploads,
          referencedUploads: result.referencedUploads,
          database: {
            integrity: "ok",
            bytes: result.database.bytes,
            sha256: result.database.sha256,
          },
          durationMs: result.durationMs,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`[restore] restored into ${result.targetDir} in ${result.durationMs}ms`);
  console.log(`[restore] backend=${result.backend} backupCreated=${result.createdAt}`);
  console.log(
    `[restore] counts documents=${result.counts.documents} memories=${result.counts.memories} ` +
      `chunks=${result.counts.chunks}`
  );
  console.log(
    `[restore] uploads=${result.uploads.count} bytes=${result.uploads.bytes} ` +
      `referenced=${result.referencedUploads}`
  );
  console.log("[restore] database integrity=ok; hashes and row counts match the manifest");
  console.log(`[restore] start with: DATA_DIR=${result.targetDir} npm start`);
}

main().catch((err) => {
  console.error(`[restore] failed: ${err.code ? `${err.code}: ` : ""}${err.message}`);
  process.exitCode = 1;
});