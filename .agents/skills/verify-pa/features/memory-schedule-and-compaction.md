# Memory schedule and compaction

PA defers background material extraction until either 30 chat messages accumulate or explicit pending profile items exist (falling back to a 4-hour `interval` trigger for low-volume chatter), schedules 7-day periodic context compaction alongside capacity compaction with an `8000`-character summary budget, and rejects `PA_MEMORY_COMPRESSION_INTERVAL_DAYS` values above `365`.

## Sub-features

- `memory-threshold-30-messages`: Fewer than 30 messages (including a single `>200`-character message) do not trigger 10m `idle` or 30m `maxWait` material extraction, while 30 messages or an active `person_profile_pending` item trigger 10m `idle`.
- `memory-fallback-4h`: Low-volume chatter below 30 messages falls back to `reason: "interval"` after 4 hours (`14_400_000` ms).
- `memory-periodic-compaction-7d`: Uncompacted history older than 7 days waits for 10 minutes of idle activity, reserves a `compression` job with `reason: "interval"`, clears the periodic trigger after `commit`, and runs independently of `capacity` compression.
- `memory-compression-budget-8000`: `memoryOutputBudget` allocates up to `8000` summary characters for `compression` under a 1M context / 8192 memory output budget and passes `assertMemoryOutputFits`.
- `memory-interval-days-limit`: `readAutoMemoryConfig` defaults `compressionIntervalDays` to `7`, accepts `0`..`365`, and throws when `PA_MEMORY_COMPRESSION_INTERVAL_DAYS > 365`.

## How to get to it (user POV)

- Set `PA_MEMORY_ENABLED=true` and optional `PA_MEMORY_COMPRESSION_INTERVAL_DAYS` (0–365) in `.env`.
- Converse in a QQ group or private chat and inspect background memory jobs via `npm run memory:jobs` or the local console.

## Driving it with verify-pa

Preconditions: `npm run build` has succeeded, `RUN_DIR` is allocated outside the repository, and `doctor --run-dir "$RUN_DIR"` reports `"ok": true`.

- **Drive the memory schedule and compaction scenario**: Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive memory-schedule-and-compaction --run-dir "$RUN_DIR"` — validates `readAutoMemoryConfig` (`7`, `365`, rejection on `366`), exercises `ConversationStore` across five isolated SQLite databases in `$RUN_DIR/data/memory-schedule-and-compaction`, verifies `memoryOutputBudget` (`summaryCharacters: 8000`) and `assertMemoryOutputFits`, reads `auto_memory_jobs`, `conversation_context_state`, and `person_profile_pending` through read-only `DatabaseSync`, and writes `$RUN_DIR/artifacts/memory-schedule-and-compaction.json` with exit code `0`.

## Gotchas

- `dist/` must be rebuilt after any edit to `src/config.ts`, `src/memory-schedule.ts`, `src/auto-memory-store.ts`, or `src/memory-work.ts`; stale `dist/` will cause `doctor` to fail or `drive` to test old behavior.
- Every `ConversationStore` instance must be closed in a `finally` block before opening read-only second views or running `cleanup` on Windows.
