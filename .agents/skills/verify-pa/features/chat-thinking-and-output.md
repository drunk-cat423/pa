# Chat thinking and output

Users chatting with PA when `PA_CHAT_THINKING=low` is enabled receive complete answers without hidden `max_tokens` truncation, multi-turn tool calls preserve reasoning continuity, truncated empty responses surface a clear error instead of silent blanks, and conversation history entries carry Beijing-time `sentAt` and `time_gap` markers with an immutable prefix.

## Sub-features

- `chat-thinking-low-wire`: `PA_CHAT_THINKING=low` emits `enable_thinking: true` and `reasoning_effort: "low"` with no `max_tokens` or `max_completion_tokens`, and no hard output cap text in prompts.
- `chat-tool-reasoning-continuity`: Assistant `reasoning_content` from a `tool_calls` turn is preserved on the continuation wire payload.
- `chat-length-empty-error`: Receiving `finish_reason: "length"` with an empty text body throws `RequestError` (`未生成回复正文`) rather than returning `""`.
- `chat-history-sentat-prefix`: Recorded conversations emit Beijing-time `sentAt` and `time_gap` lines while strictly preserving preceding `historyRaw` bytes and persisting messages/deliveries in SQLite.

## How to get to it (user POV)

- Configure `PA_CHAT_THINKING=low` in `.env` and send a QQ message or run `npm start` / `npm run console` to chat with PA.
- Trigger a multi-step tool call (such as reading history or web search) and receive the final reply.
- Send messages across multi-day or multi-hour gaps so subsequent prompts render Beijing timestamps and `time_gap` separators.

## Driving it with verify-pa

Preconditions: `npm run build` has succeeded, `RUN_DIR` is allocated outside the repository, and `doctor --run-dir "$RUN_DIR"` reports `"ok": true`.

- **Drive the full chat thinking and output scenario**: Run `node .agents/skills/verify-pa/scripts/verify-pa.mjs drive chat-thinking-and-output --run-dir "$RUN_DIR"` — starts local HTTP SSE mock servers on `127.0.0.1:0`, executes `readConfig`, `openConversation`, and `openRecordedConversation` against `$RUN_DIR/data/chat-thinking-and-output`, asserts wire payloads (`enable_thinking`, `reasoning_effort`, absent `max_tokens`/`max_completion_tokens`, preserved `reasoning_content`, `RequestError` on empty `length`, `ctx2.historyRaw.startsWith(ctx1.historyRaw)`), verifies persisted `messages` and `deliveries` rows via read-only `DatabaseSync`, and writes `$RUN_DIR/artifacts/chat-thinking-and-output.json` with exit code `0`.

## Gotchas

- Never point `baseUrl` at a live DashScope/DeepSeek endpoint during offline verification; always use the script's ephemeral `127.0.0.1:0` SSE mock server.
- Do not inspect or reuse `.local/pa/pa.sqlite`; the script forces isolated storage under `$RUN_DIR/data/chat-thinking-and-output`.
- `openConversation` and `openRecordedConversation` must be closed before opening the read-only SQLite second view or running `cleanup` on Windows so SQLite file locks are released.
