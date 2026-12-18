# Conversation streaming protocol

English · [简体中文](streaming-protocol.zh-CN.md)

The browser posts a message to `/api/chat`. The server invokes the agent session, maps SDK events to browser events, writes the events to the session log, and streams them to the browser. The client reduces the stream to message parts and renders the conversation.

## Transport and persistence

Each SSE frame contains one JSON payload on a `data:` line and ends in a blank line. The browser uses `fetch`, a reader, and a streaming text decoder so that it can POST the message and optional image. A chunk can end in the middle of a character or event. Only parse complete frames.

The server records the same events it streams. A disconnected browser can reattach while a turn is still running, or replay it later. Tool starts, progress, results, and errors carry the tool call ID so that parallel calls can update their own UI elements.

## Events

| Event family | Events | Payload |
| --- | --- | --- |
| Model output | `token`, `thinking` | Incremental text |
| Tool activity | `tool_start`, `progress`, `tool_end` | Call ID, tool, arguments, progress, result |
| Assets | `video`, `image`, `audio`, `products` | Playable media or product details |
| Script selection | `script`, `script_matched` | Generation prompt or selected script |
| Measurement | `phase`, `usage` | Server timing and model-reported token usage |
| Completion | `error`, `done` | Failure details or completion |

The server maps SDK events into this contract. `ThinkSplitter` recognizes inline reasoning tags across chunk boundaries and flushes held text at the end of the stream. `TurnTiming` measures model and tool phases on the server so replay and live viewing show the same durations.

## Recovery

`/api/session/:sessionId/attach` replays saved turns and, when appropriate, begins streaming live events. Turn boundaries come from the persisted turn-start records. The server subscribes before reading the log, buffers arrivals during replay, and deduplicates them by sequence number before delivery. The client batches replay updates to avoid rendering once per token.

## Inline UI directives

The assistant can embed a product card, comparison, or a clickable question in its text. For example:

```text
::ask{"q":"Which opening should we shoot?","options":["Open on the product","Open on the finished look"]}
```

`normalizeGuiProtocol` converts supported structured card blocks to directives. `parseDirectives` keeps ordinary text and card data in order, including when a partial marker arrives during streaming. Product cards reference IDs; product details arrive through the `products` event. The frontend applies local UI labels while preserving the text supplied in the conversation.

## Rendering and maintenance

Live conversations, reconnections, and read-only shares use the same event reducer. Adjacent text deltas merge into one part. Interleaved reasoning, tool calls, and subsequent text retain their ordering. A callback stores product details outside the reducer.

Keep the server event union and the frontend event types in sync when adding a new event. Phase timing currently attaches to the latest matching part, so event ordering matters. Literal directive syntax in assistant text can be interpreted as a card.
