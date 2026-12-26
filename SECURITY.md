# Security

## Reporting

Do **not** open a public issue for a vulnerability involving secret leakage, path traversal, or credential exposure. Use GitHub's private vulnerability reporting for this repository, or contact the maintainer through the profile page.

Include:

- affected version / commit
- platform and OS
- a synthetic reproduction, if possible
- whether a real session or credential was exposed

## Threat model

`unremember` is a local, offline-by-default tool. It edits files the user already owns and can already read.

It does **not** protect against:

- server-side retention, telemetry, cloud sessions, or backups you do not control
- secrets already committed to git, written into project files, or copied to another machine
- a running agent that has already loaded the old context into memory
- a malicious local process with read access to your home directory
- semantic paraphrases that do not contain the literal target

The default verification command reads local content. Launching a client requires the explicit agent option. A client may send session context to its provider and incur charges. Use artificial markers and temporary test sessions for that option. Semantic mode sends targets and candidate excerpts to a configured service. The judge can also send responses. Check the destination and authorization before using either service.

Keep the complete state directory private. JSON summaries omit paths and literal targets, but local plans contain paths, identifiers, hashes and changes. These can be sensitive even without an explicit target. Backups and pending requests hold original data. Set `UNREMEMBER_ENCRYPTION_KEY_FILE` or `UNREMEMBER_ENCRYPTION_KEY` to encrypt newly created backup payloads and pending files using AES-256-GCM. This leaves manifest metadata readable. Losing the key prevents recovery. File modes on Unix do not configure Windows ACLs.

Use only trusted local plans and backups. Stop the client before changing files. The tool checks each source, verifies the backup and checks again immediately before replacement. Multiple replacements do not form one filesystem transaction. A power outage or another local writer can still interrupt the operation. Preserve current files and backups if recovery stops. A later change blocks tracked rollback. Older backups cannot prove that the destination was left untouched.

## Scope

The current release supports Claude Code transcripts and dsh session v4. Unknown matching event types and malformed log records block writes. A zero content count covers the selected stores and literal matches only.
