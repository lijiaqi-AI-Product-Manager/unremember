## unremember 2.0.0

Preview how many files change, apply a reviewed plan, then check the selected local stores again. The default verification path runs offline. No live account is needed for the bundled smoke test.

### Changes that affect existing scripts

- Use `inspect <id>` for a read-only rehearsal. `plan --json` now returns a count-only report. Add `--no-save` to avoid creating a plan file.
- Supply one literal through `--stdin`. Select `--stores session` for transcripts only. The default `related` excludes global paste caches, shared storage caches and attachments. Use `all` only after reviewing the scope.
- `verify` scans local content. Agent probes require `--agent --yes` and a synthetic marker. The runner reports errors and inconclusive answers without displaying responses.
- `rollback <id>` previews the recovery. Add `--yes` to restore. A legacy backup without tracked changes also requires `--allow-legacy`. Purging every record requires `--all --yes`.
- `resume` preserves the pending scope. Use `--launch` only when you want an interactive restart. Custom shell templates have been replaced by `CLAUDE_BIN`, `DSH_BIN` and `DSH_PROFILE`.
- Supported runtimes are Node.js 22.19 or later on the 22.x line, and Node.js 24 or later. Recreate pending 1.x plans from the original request before applying them.

### Integrity and recovery

The release includes an npm tarball, a CycloneDX dependency inventory and SHA-256 checksums. The installed tarball runs a synthetic compressed-session round trip. Each edited file is checked before replacement. Recovery verifies every selected copy and refuses to overwrite later changes. Keep independent backups for important data. A local content check cannot establish what a remote service retained.

[Usage and migration](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/v2.0.0/README.md) · [Security model](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/v2.0.0/SECURITY.md)
