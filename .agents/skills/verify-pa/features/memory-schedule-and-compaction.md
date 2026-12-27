# Memory schedule and compaction

New material batches only maintain person profiles and the AI profile. Compression keeps recent dialogue and archives finished topics. The driver exercises the actual background worker, SQLite store, and wire decoder using synthetic messages.

## Sub-features

- `memory-threshold-30-messages` checks that 29 ordinary messages and one long message stay below the short timer. The thirtieth message or an explicit pending update enables the 10 minute idle timer.
- `memory-profile-observation` follows one bound person across a group and a private conversation. A joke stays out of the active profile. A second independent source supports an inference. A later denial removes it from the active revision. Each batch makes one profile request, with no separate topic request. The other room's original wording must be absent.
- `memory-fallback-4h`: Low-volume chatter below 30 messages falls back to `reason: "interval"` after 4 hours (`14_400_000` ms).
- `memory-periodic-compaction-7d` checks both the 7 day age and 10 minute idle conditions. A proposal survives as a proposal. A recent objection remains verbatim. Indexing the completed topic twice leaves one searchable item, and capacity compression remains independently available.
- `memory-compression-budget-8000` checks the legacy 8000 character budget and the smaller shared budget for new structured responses using a million-token window and 8192 output tokens.
- `memory-interval-days-limit`: `readAutoMemoryConfig` defaults `compressionIntervalDays` to `7`, accepts `0`..`365`, and throws when `PA_MEMORY_COMPRESSION_INTERVAL_DAYS > 365`.

## How to get to it (user POV)

- In a memory-enabled session, ask the assistant to remember a preference. Mention a tentative preference in conversation and correct it later. Check the latest profile, pending items, and older revisions.

## Driving it with verify-pa

Build with `npm run build`. Use a new directory outside the repository for `RUN_DIR`. Run the skill's doctor there before driving this feature.

Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive memory-schedule-and-compaction --run-dir "$RUN_DIR"`. The driver controls the clock in five temporary SQLite stores. In `artifacts/memory-schedule-and-compaction.json`, expect four `profiles` steps, two observation sources, reconstructed revision fact counts [1, 1, 0] and link counts [2, 2, 0], one indexed topic and one committed summary. A wording-only edit retains the original evidence. Cleanup preserves the artifact. No live model, QQ account or production database is needed.

## Gotchas

- `dist/` must be rebuilt after any edit to `src/config.ts`, `src/memory-schedule.ts`, `src/auto-memory-store.ts`, or `src/memory-work.ts`; stale `dist/` will cause `doctor` to fail or `drive` to test old behavior.
- Every `ConversationStore` instance must be closed in a `finally` block before opening read-only second views or running `cleanup` on Windows.
