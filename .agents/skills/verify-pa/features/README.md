# PA verification map

This directory is the maintained source for verifying the user-facing behavior of PA. Read the index before driving the application, then follow the matching feature file as the literal recipe.

## Baseline preconditions

- Build the TypeScript output (`npm run build`) from the PA repository root before running any verification command.
- Allocate an isolated run directory `RUN_DIR` outside the repository root (PowerShell: `Join-Path ([System.IO.Path]::GetTempPath()) ("verify-pa-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))`; Bash: `RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/verify-pa-XXXXXX")"`), and never rely on shell `$$` or shared static paths across runs.
- Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs doctor --run-dir "$RUN_DIR"` and require `"ok": true` (Node.js `>=24.15.0`, fresh `dist/`, writable isolated `RUN_DIR`).
- Never read real `.env`, `.local/`, production SQLite databases, QQ credentials, or live SSH hosts during offline verification.

## Driving conventions

- Start every recipe from a fresh `RUN_DIR` unless continuing the same verification session.
- Treat every command as literal and preserve quoted flags and feature names.
- Drive compiled `dist/` modules and `scripts/` entrypoints via `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive <feature|all> --run-dir "$RUN_DIR"`.
- Bind local HTTP SSE mocks strictly to `127.0.0.1:0` (ephemeral port `0`) and close servers in `finally` blocks.
- Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs cleanup --run-dir "$RUN_DIR"` after every run (pass or fail); cleanup removes temporary SQLite/runtime state under `$RUN_DIR/data` while preserving `$RUN_DIR/artifacts/`.

## Proof and skip reporting

- Capture both the action and the resulting state (wire payloads, error classes/messages, exit codes, and read-only SQLite second views) in `$RUN_DIR/artifacts/*.json`.
- Mutation proof requires opening the target SQLite database via a read-only second view (`DatabaseSync(..., { readOnly: true })`) and confirming persisted rows.
- Record the feature ID and exact command executed alongside every artifact.
- Report any unreachable path or unverified live boundary (live QQ Gateway, live DashScope/DeepSeek endpoints, live SSH `systemd` host) explicitly instead of claiming end-to-end production coverage.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-pa` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Chat thinking and output](./chat-thinking-and-output.md) covers `PA_CHAT_THINKING=low`, unlimited chat output tokens, tool-continuation `reasoning_content` preservation, empty-body `length` error handling, immutable Beijing-time `sentAt` / `time_gap` history prefixes, and room-local historical topic recall with turn-scoped `topicRef` validation.
- [Memory schedule and compaction](./memory-schedule-and-compaction.md) covers profile-only batches, observation and correction across rooms, recent dialogue retention, and local topic indexing.
- [Deploy switch and rollback](./deploy-switch-and-rollback.md) covers `status.json`-based readiness checking, `staged_release_missing` exit `3` non-rollback guard, and automatic `runRollback` on ready timeout or `sync-and-check` failure.
- [Repo harness check](./repo-harness-check.md) covers `scripts/repo-check.mjs --changed --json` scope resolution and regression file selection.
