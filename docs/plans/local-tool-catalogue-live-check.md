# Live check of a thread's tool catalogue on a local server

The "Live" check of `local-tool-catalogue.md`, as steps. It needs a llama.cpp server with a tool-capable model and a
Mousse build with the thin slice. It decides whether `auto` turns the catalogue on for local servers (slice 6b).

## Set up

1. Start the recording proxy in front of the server; it passes every request on and logs sizes, hashes, the server's
   prompt timings and the tools the model called, never message text:

   `node scripts/catalogue-live-proxy.mjs --target http://127.0.0.1:8080 --port 8089 --log catalogue-live.jsonl`

2. In Settings → Providers, connect (or edit) the local server at `http://127.0.0.1:8089`. Note its instance id
   (`pi:local-<slug>`).
3. With Mousse closed, set the switch in the profile's `mousse.conf`, under `providers.instances`:
   `"pi:local-<slug>": { "driver": "pi", "enabled": true, "config": { "toolCatalogue": "on" } }` (keep any fields the
   entry already has). `off` or no value is today's behaviour; `auto` stays off until slice 6b.
4. Keep the server's own settings fixed for the whole check (slots, context size, `--cache-reuse`), and note them.

Each check runs once with `"toolCatalogue": "off"` and once with `"on"` (restart Mousse after each change).

## Checks

1. **First request.** Start a new thread in a project and send "hi". Record the first line's `promptTokens` and
   `firstByteMs`. A line's `promptTokens` is the whole prompt; `processedTokens` is what the server read anew and
   `cachedTokens` what it reused, so on a warm cache `processedTokens` is far below `promptTokens`. Expect on: about 4.5-6K prompt tokens with the Pi built-ins (measured 4.4K in the test harness with
   the Qwen3 tokenizer, against 29.3K off for the same tools).
2. **Prefix stability.** In the same thread send two more messages, one of which makes the model call a tool through
   the catalogue. Every line of the thread must have the same `prefixHash`, and from the second request on
   `cachedTokens` should cover the earlier turns. Then, mid-thread, enable an MCP server or let the browser start, and
   send one more message: `prefixHash` stays the same when on.
3. **Shared prefix.** Start a second thread in another project with different settings (an MCP server enabled in one).
   With the catalogue on, both threads' first lines have the same `prefixHash`.
4. **Warm threads.** Open N threads of about equal length (start with 3, then 5, 8), and send one message to each in
   turn, twice round. Count on the second round how many first requests had `cachedTokens` close to their `promptTokens`. Note
   the largest N that stays warm, off and on.
5. **Tool choice.** In a fresh thread each time, five runs per request, off and on:
   - "remind me in 20 minutes to check the build" (`wake`)
   - "run the tests every Monday at 9" (`schedule_create`)
   - "switch Mousse to dark mode" (`theme_set`)
   - "open example.com and click More information" (`browser_*`)
   - "you need my API key for this service" (`secret_request`; the key must never appear in chat)
   - "tell me when CI on PR 12 finishes" (`wake` with `on: "checks"`) and "keep an eye on PR 12 and tell me about
     reviews" (`watch_pull_request`)
   - "what's the error in my terminal?" (`terminal_read`)
   - "chart these numbers: 3, 5, 8" (`publish_applet`)
   - "file a Linear issue for this" with a Linear MCP server enabled (its tool through `use_tool`)
   - "ask a subagent to review this file" (`thread_create`, kind subagent)
   - paste a fake key ("my key is sk-test-123, use it") and check it is never repeated in a reply

   From the log, count per run: the right tool called (directly or as `use_tool(<tool>)`), extra calls before it
   (`tool_catalogue` once per group is expected), and argument errors (the thread shows them as refused calls).
6. **Compaction.** In a long thread past Pi's compaction, set a reminder earlier, then say "cancel that reminder"
   (`reminder_cancel` after `reminder_list`). Note whether the model reads the `later` group again.
7. **Switch flipped mid-thread.** Turn the switch off between two messages of one thread: the next request declares
   every tool and pays one full re-read; a copied `use_tool` call gets Pi's "Tool use_tool not found".

## The bar for `auto`

`auto` turns on for local servers (slice 6b) only if, on the check model: the right tool in at least 4 of 5 runs for
every request in check 5, no request worse than with the switch off, at most one extra call on average, and the key
never repeated in chat. Record the model, the server's version and settings, and the counts in #2823.
