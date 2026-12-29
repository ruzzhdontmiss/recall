# Releasing Recall

Releases are tag-driven. A tag never deploys the website and never touches user
data; it builds platform bundles, verifies them, and publishes a GitHub Release.

## Versioning

Recall uses semantic versioning.

- **Patch** (`0.2.1`): fixes without configuration or data changes.
- **Minor** (`0.3.0`): additive API/tool changes, backward compatible.
- **Major** (`1.0.0`): may change storage or configuration; requires migration and
  rollback notes.

The version must match in all of these places:

- `package.json` and `package-lock.json`
- `install.sh` → `DEFAULT_VERSION`
- `docs/releases/<version>.md`
- the git tag `v<version>`

`scripts/build-release.js` refuses to build when `package.json` and `install.sh`
disagree.

## Release artifacts

| Asset | Purpose |
|---|---|
| `recall-<version>-<os>-<arch>.tar.gz` | Runtime bundle with production `node_modules`. |
| `recall-<version>-<os>-<arch>.tar.gz.sha256` | Checksum for manual verification. |
| `version.json` | Manifest consumed by the installer and `recall update`. |
| `install.sh` | Installer pinned to this version. |
| `install.sh.sha256` | Checksum for manual verification. |

Platforms built by the workflow: `darwin-arm64`, `linux-x86_64`, `linux-arm64`.
macOS Intel is not built (upstream ONNX runtime support; use Docker) and is
unverified. Linux arm64 is built but has no clean-install verification yet.

Manifest shape:

```json
{
  "version": "0.2.1",
  "tag": "v0.2.1",
  "minNode": 22,
  "releasedAt": "2026-11-27T00:00:00.000Z",
  "notes": "...",
  "assets": {
    "darwin-arm64": {
      "file": "recall-0.2.1-darwin-arm64.tar.gz",
      "sha256": "…64 hex characters…",
      "size": 12345678
    }
  }
}
```

The installer verifies that the manifest version equals the requested version,
that the asset filename is a plain name, and that the checksum is 64 hex
characters. It downloads over HTTPS, hashes the archive and only then extracts.

Checksums provide integrity, not independent publisher authentication: the
manifest and the artifacts are fetched from the same release endpoint, and no
artifact signing is implemented. If that endpoint or its TLS is compromised, the
checksum it serves can be replaced too. For higher assurance, inspect the
release assets and build provenance independently before installing.

## Preflight

Run from a clean checkout:

```bash
npm ci
npm test
node scripts/build-site.js
SITE_URL=https://your-domain.example node scripts/build-site.js
bash -n install.sh
```

Then build one local bundle on the target platform:

```bash
node scripts/build-release.js --platform darwin-arm64 --out dist/release --use-current
```

`--use-current` copies the existing production `node_modules`; a real CI build
uses `npm ci --omit=dev` inside the staging directory. Verify:

```bash
tar -tzf dist/release/recall-0.2.1-darwin-arm64.tar.gz | head
cat dist/release/version.json
```

Install from the local manifest to prove the whole path:

```bash
RECALL_ALLOW_INSECURE=1 RECALL_RELEASE_BASE=http://127.0.0.1:8099 \
  RECALL_HOME=/tmp/recall-install-test \
  ./install.sh --no-path
```

The release workflow does not run this end-to-end install; it builds and verifies
the runtime on each platform. Record any manual install evidence in the release
notes.

## Tag and publish

```bash
git tag -a v0.2.1 -m "Release v0.2.1"
git push origin v0.2.1
```

The `Release` workflow:

1. runs the test suite on Linux x86_64;
2. builds one bundle on each matrix runner (`macos-15` → `darwin-arm64`,
   `ubuntu-24.04` → `linux-x86_64`, `ubuntu-24.04-arm` → `linux-arm64`);
3. uploads a fragment (`version-<platform>.json`) per platform;
4. merges the fragments into one `version.json` and re-verifies every checksum;
5. checksums `install.sh`;
6. creates or updates the GitHub Release with the notes from
   `docs/releases/<version>.md`.

A manual run of the workflow accepts an existing tag.

If a runner label is unavailable, that platform fails and the release is
incomplete. Do not publish a manifest that claims a platform that was not built.

## Compatibility

Every release must state:

- minimum Node.js version;
- tested OS/architecture combinations;
- storage compatibility and migration behaviour;
- any changed environment variables or client configuration;
- whether rollback is supported and how.

Updates preserve `~/.recall/data`, `~/.recall/config.json`, `~/.recall/mcp.key`
and `~/.recall/backups`. Additive migrations run on start. A release that needs
a destructive migration must not use the normal updater.

## Rollback

The updater keeps the previous application directory and records
`previousVersion` in `config.json`:

```bash
recall update --rollback
```

During an update, if the new version fails readiness, the CLI switches the
`current` symlink back and restarts the previous version. A pre-update backup is
written under `~/.recall/backups/pre-update-<version>-<timestamp>`.

Rollback switches code, not data. If a migration changed the schema, verify that
the previous version can still read it before relying on rollback; otherwise
restore the pre-update backup into a fresh directory with `recall restore`.

## Website deployment

The site is static output in `dist/site`. Vercel builds it with:

```bash
node scripts/build-site.js
```

Set `SITE_URL` in the Vercel project to the production origin. Without it, the
build omits canonical URLs and `sitemap.xml` rather than emitting a fabricated
domain. The site contains no API keys, no analytics and no user data. Deploying
the site is independent of publishing a release.

## Security rules

- Never commit `.env`, `mcp.key`, databases, uploads or backups.
- Never log the API key. The installer and CLI print paths only.
- Release assets are built from a clean install of the lockfile.
- The bundle build fails if it finds `data/`, `backups/`, `uploads/`, `.git/`,
  `.env`, `mcp.key`, `store.json`, SQLite files or logs.
- The workflow uses the repository `GITHUB_TOKEN`; no long-lived release secret
  is required.
- Do not add a post-install remote shell step. The installer runs only the
  checksum-verified local bundle.

## Post-release checks

1. Download `install.sh`, `install.sh.sha256` and `version.json` from the
   release; verify the installer checksum.
2. Compare every downloaded bundle against its published `.sha256` and the
   manifest checksum.
3. Run `node scripts/test-acceptance.js --live` (targets the version in
   `package.json`; set `RECALL_ACCEPTANCE_VERSION` to test another tag) against
   the public release in an isolated directory.
4. Verify the website build's installer command points at the published tag.
5. Install on a clean machine for each platform claimed as supported.
6. Run `recall doctor`, save a memory, restart, retrieve it, run `recall backup`.
7. Run `recall update --check` from the previous version.
8. Record unverified platforms explicitly in the release notes.
