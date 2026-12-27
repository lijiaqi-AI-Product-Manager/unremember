# unremember

<p align="center"><img src="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/unremember/main/assets/logo.svg" width="100" alt="unremember"></p>

**Remove a phrase from a local coding session, check what changed, and keep a way back.**

[简体中文](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/README.zh-CN.md) · [2.1 release notes](https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/tag/v2.1.0) · [Security model](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/SECURITY.md)

[![CI](https://github.com/lijiaqi-AI-Product-Manager/unremember/actions/workflows/ci.yml/badge.svg)](https://github.com/lijiaqi-AI-Product-Manager/unremember/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/unremember.svg)](https://www.npmjs.com/package/unremember)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/LICENSE)

A prompt can reappear in an answer, an automatic summary, project memory or a cached copy. unremember finds literal matches in selected **Claude Code** or **dsh v4** files. It shows the edit scope before writing. Planning, inspection and local verification work offline. The package has no runtime dependencies.

## Try a read-only rehearsal

Use Node.js 22.19+ on the 22.x line or Node.js 24+. Commands below use a fictional marker. Never put a real credential in shell history. If a credential has been exposed, rotate it separately.

The command installs the versioned GitHub release directly. Check that `unremember --version` prints `2.1.0`. You can verify the archive against [SHA256SUMS](https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/download/v2.1.0/SHA256SUMS) on the same release.

```sh
npm install --global --ignore-scripts https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/download/v2.1.0/unremember-2.1.0.tgz
unremember --version
unremember doctor
unremember sessions
unremember plan last --text "demo-marker-7429" --scope span --stores session --no-save
```

`last` selects the newest session in the current working directory. Use a full ID, an unambiguous prefix or a transcript path to select another session. `--cwd` and `--platform cc|dsh` narrow the search. `sessions` hides previews and paths unless explicitly requested in a local terminal.

## Review multiple variants in 2.1

Use a UTF-8 shell. For actual sensitive inputs, pass data from a protected source to stdin. The example values are fictional. Do not store real targets in shell history.

```sh
unremember sessions --limit 10 --since 2026-01-01
printf '%s' '["demo-marker-7429","demo-marker-8142"]' | unremember plan last --stdin-json --scope span --stores session --no-save --html > review.html
```

Open the Chinese-language offline report locally. It omits original text, identifiers and paths. Read warnings in the terminal before deciding. `--stdin-json` accepts 1–100 strings, up to 64 KiB in total, for plan, pending and verify. Dates use UTC. If recent sessions tie, choose an ID and platform.

- Inspect a saved plan first. Pass its `review` value back with `apply <id> --expect-review <value> --max-files 1 --max-ops 10 --yes` to bind automation to the inspected plan and a maximum amount of work. The fingerprint detects changes, not authorship. Keep the local state directory private.
- `resume <id> --preview` leaves the pending request in place. Semantic preview also requires `--semantic --yes` and sends data to the configured provider. Exclude `--preview` only after authorizing changes.
- Review `doctor` for retained plaintext and `purge-backups <id> --dry-run` or `purge-plans <id> --dry-run` before permanently deleting anything. A dry run is a point-in-time count. Repeat it if state changes.
- The JSON error envelope keeps `code` and adds `reason` and `next` without raw exception details. Use `<command> --help` for syntax.

## Review, apply and undo

Exit the target session first. Replace `<id>` with the generated plan ID. To keep your literal out of command-line arguments, supply one UTF-8 target through a trusted pipe or redirected file. The example uses POSIX input redirection.

```sh
unremember plan last --stdin --scope span --stores related < target.txt
unremember inspect <id>
unremember apply <id> --yes
unremember verify last --stdin --stores related < target.txt
unremember rollback <id>
unremember rollback <id> --yes
```

PowerShell can pipe a UTF-8 string with `Get-Content -Raw -Encoding utf8 .\target.txt | unremember plan last --stdin --scope span`. Input is capped at 64 KiB and one trailing line break is removed. Protect any input files you create. Repeat `--text` for multiple literal variants or `--message` for Claude UUIDs or dsh sequence numbers. A message ID can select an entire entry even with `--scope span`.

### Choose what to include

| Option | Coverage |
| --- | --- |
| `--stores session` | Main transcript plus Claude subagent logs or dsh generations |
| `--stores related` (default) | Session scope plus matching Claude history, project memory, file history and tool output, or the session's dsh cache |
| `--stores all` | Also shared paste caches, matching shared dsh JSON storage and text attachments. These may belong to other sessions |
| `--scope span` | Replace matched text while retaining surrounding message text where supported |
| `--scope turn` (default) | Delete a matching Claude prompt and its turn, or clear matching dsh message fields while keeping event order |

Inspect before applying either scope. A dedicated Claude memory note can be removed as a file, including its index entry. History rows, tool pairs, thinking blocks, stream copies and replay data have structural dependencies. `span` can still change these larger units. Identity and linkage metadata are excluded from literal content counts.

### Read the result

`inspect` rechecks readiness and estimates bytes and whole-file deletions. It writes no files. `--show-paths` adds local paths and operation locations in human-readable mode. The default JSON report omits paths, excerpts, hashes and replacement values.

```json
{
  "schema": "unremember.plan.v2",
  "id": "20261226-123000-aabbccddeeff",
  "platform": "claude-code",
  "status": "ready",
  "coverage": { "mode": "session", "scanned": 1, "excluded": 2 },
  "total": { "files": 1, "operations": 2, "warnings": 1, "blockers": 0 },
  "residual": 0,
  "stores": [{ "kind": "cc-transcript", "files": 1, "operations": { "redact-span": 2 } }],
  "sizes": { "bytesBefore": 894, "bytesAfter": 892, "deletedFiles": 0 }
}
```

A plan can be `planned`, `empty` or `blocked`. A zero simulated residual refers only to exact literals in the selected content. `null` means an incomplete check. Verification scans the **current files** and emits `found`, `not-found` or `inconclusive`. Remote retention, paraphrases, other projects and existing backups remain outside it.

The CLI exits 0 on success. A failed check, blocked operation, unknown result or write preview without `--yes` exits 1. A successful `plan` can still be empty. Check `status` before proceeding.

## Recovery and private data

- Before writing, the tool simulates all edits, checks hashes, obtains a writer lock and backs up affected files. It checks for a running session twice. An uncertain live state stops execution.
- Each file is replaced atomically. Multi-file writes can still be interrupted. Automatic recovery only handles files written in this attempt whose current contents are unchanged. Keep an independent copy of important sessions.
- `rollback` checks every selected backup copy before writing. A later edit or recreated note stops a tracked restore. Preserve the newer file separately if you need to reconcile versions.
- `UNREMEMBER_HOME` defaults to `~/.unremember`. Plans contain metadata such as paths. Backups and pending requests contain original data. Configure `UNREMEMBER_ENCRYPTION_KEY_FILE` or `UNREMEMBER_ENCRYPTION_KEY` to encrypt **new** backups and pending payloads. Keep the key separate. Losing it prevents recovery.
- `plans`, `backups` and `requests` list state. `cancel <session-id> --yes` removes a pending request. After verification, `purge-plans <id> --yes` and `purge-backups <id> --yes` remove local records. Purging a backup removes the undo option.
- `CLAUDE_CONFIG_DIR` and `DSH_HOME` select agent data roots. Claude transcripts default to a 48 MiB input limit, configurable via `UNREMEMBER_MAX_SESSION_BYTES`. Decoded dsh logs are limited to 256 MiB. Unknown matching event formats and broken JSONL records block changes.

## Pending requests and optional services

A running session can queue `pending <session-id> --stdin --scope span`. Exit it, then review `resume <session-id>`. Add `--yes` to execute. An interactive restart requires `--launch`. A queued request keeps its scope. Verify the session selection before storing any target.

- **Semantic location** sends the description, literal hints and candidate excerpts to `UNREMEMBER_SEMANTIC_BASE_URL`. Configure `UNREMEMBER_SEMANTIC_MODEL` and optionally `UNREMEMBER_SEMANTIC_API_KEY`. Use HTTPS or loopback HTTP. `plan <session> --about "the example label" --semantic --yes` requires the returned quotes to exist in their specific input fields. Review all suggestions. Coverage of paraphrases cannot be guaranteed.
- **Optional agent probes** start a client and can incur costs or share session context with its provider. Use disposable sessions and synthetic markers only. `verify <session> --canary demo-marker-7429 --agent --yes --probes 5` runs up to five checks. `--semantic` also sends answers and markers to the configured judge. Repeated errors or only unknown replies yield an inconclusive result. No live provider is necessary for local verification.

## Upgrading from 1.x

| Previously | 2.0 |
| --- | --- |
| `plan --json` included raw operations | Read the count-only schema. Recreate old plans before applying |
| `last` could fall back to another project | Explicit selection is required when the current directory has no session |
| Shared caches included implicitly | Opt in with `--stores all` |
| `verify` started external clients | Local by default. Use `--agent --yes` for synthetic probes |
| `rollback <id>` wrote immediately | Preview first. Use `--yes` to restore. Untracked old backups also require `--allow-legacy` |
| Purge without an ID selected everything | Explicit `--all --yes` required |
| Custom dsh shell template on resume | Use `DSH_BIN` and `DSH_PROFILE` with `--launch`. `CLAUDE_BIN` selects the Claude executable |

## Library and development

ES modules include type definitions. Import `ClaudeAdapter`, `DshAdapter`, `buildPlan`, `planReport`, `inspectPlan`, `applyPlan`, `checkSessionContent` and `rollbackPlan` from `unremember`. The low-level `Store` API is for trusted, application-owned state. Prefer plan and rollback helpers for user-facing actions.

```sh
npm ci --ignore-scripts
npm test
npm run coverage
mkdir release
npm pack --ignore-scripts --pack-destination release
npm run smoke -- release
```

The smoke test installs the archive offline and checks a complete compressed-session round trip using temporary data. [Contributing](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/LICENSE)

<!-- project-growth:start -->

## Project growth

Star history updates daily. Refresh dates use UTC; Star dates follow GitHub's aggregates. Daily npm download requests are also shown.

<a href="https://github.com/lijiaqi-AI-Product-Manager/unremember/stargazers">
<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/stars-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/stars-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/stars-dark.svg">
  <img src="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/stars-light.svg" width="960" alt="unremember · GitHub Star history">
</picture>
</a>

<a href="https://www.npmjs.com/package/unremember">
<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/downloads-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/downloads-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/downloads-dark.svg">
  <img src="https://raw.githubusercontent.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/main/assets/growth/unremember/downloads-light.svg" width="960" alt="unremember · Daily download requests">
</picture>
</a>

Download counts include repeated and automated requests. They do not measure unique users.

[Data sources and metric definitions](https://github.com/lijiaqi-AI-Product-Manager/lijiaqi-AI-Product-Manager/blob/main/docs/growth.md)

<!-- project-growth:end -->
