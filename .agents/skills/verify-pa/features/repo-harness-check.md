# Repo harness check

Developers and coding agents use `scripts/repo-check.mjs --changed <paths...> --json` to map modified source and ops files into the exact regression scopes and test files without launching the full test suite or reading `.env`.

## Sub-features

- `harness-changed-selection`: Passing `src/runtime.ts`, `src/memory-schedule.ts`, and `scripts/ops/deploy-release.mjs` to `--changed --json` resolves the expected scopes (`chat`, `context`, `memory`, `ops`, `storage`) and includes `context-timestamps-1214-compaction.test.mjs`, `ops-deploy-and-storage.test.mjs`, and `memory-1m-and-profile-dedup.test.mjs`.

## How to get to it (user POV)

- Run `node scripts/repo-check.mjs --changed <files...> --json` from the repository root to inspect affected test scopes before running regressions.

## Driving it with verify-pa

Preconditions: `RUN_DIR` is allocated outside the repository and `doctor --run-dir "$RUN_DIR"` reports `"ok": true`.

- **Drive the repo harness selection check**: Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive repo-harness-check --run-dir "$RUN_DIR"` — spawns `node scripts/repo-check.mjs --changed src/runtime.ts src/memory-schedule.ts scripts/ops/deploy-release.mjs --json` with a stripped environment (no `.env`), verifies exit code `0`, asserts the parsed `scopes` and `files` contain the expected regressions, and writes `$RUN_DIR/artifacts/repo-harness-check.json`.

## Gotchas

- `scripts/repo-check-scopes.mjs` must register every new regression test under the corresponding scopes; if a test file is omitted from `scopeFiles`, `--changed --json` will miss it unless the test file itself is passed.
- Always pass `--json` when verifying selection only; omitting `--json` triggers a full TypeScript build and `node --test` execution.
