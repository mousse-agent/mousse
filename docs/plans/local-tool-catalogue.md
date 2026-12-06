# A tool catalogue for threads on local models

Status: design, level 2. Tracking issue #2823 (slices 6, 7 and 9). One outside review: 8 findings, all folded in. Written against `origin/master` at 68072abef.

## The problem

A person who runs Mousse threads on a local model server (the Pi driver against llama.cpp) waits about 30 seconds before a new thread's first reply, and the server's cache holds only about three active threads. Every request starts with a fixed prompt of about 34K tokens: about 28K of tool schemas (80 tools, every one in full) and about 5.7K of system prompt. A typical thread calls a handful of those tools. Personal bots already avoid this with a catalogue (`docs/plans/bot-context.md`); thread agents have nothing like it.

Two facts about local servers make it worse than its size alone:

- llama.cpp renders the tools first, then the system prompt. On the hybrid models people run locally, a cached prefix is reused only through checkpoints near the end of earlier prompts, so a byte change in the tools block or the system prompt re-reads the whole conversation.
- A server slot cannot share another slot's cached prefix. Three threads hold three copies.

Today a settings change also alters the tools block of every thread at once: a browser runtime appearing, a computer being paired, the profiler or computer use turning on, a user MCP server being added. Each one invalidates every thread's cache.

What is wrong at the root: every tool a thread may use is listed in full on every request, and the one way Mousse has to list a tool by name and load it on demand is wired to personal bots only.

## Flows

1. A new thread on a local model asks for a code change. The model reads, edits and runs tests with the tools it sees. The fixed prompt is read once and reused on later turns.
2. A request fits a rarely used tool: "remind me in 20 minutes" (`wake`), "run this every Monday" (`schedule_create`), "switch to dark mode" (`theme_set`), "open this page and click Sign in" (`browser_*`), "you need my API key" (`secret_request`), "tell me when CI on PR 12 finishes" (`watch_pull_request`), "what's the error in my terminal" (`terminal_read`), "chart these numbers" (`publish_applet`). The model reads the tool's group, then calls the tool. It does not answer in chat or reach for the shell.
3. A later turn uses a tool read earlier. The schema is still in the conversation, so the model calls it without reading again. The cached prefix is untouched.
4. Pi compacts the conversation. The model may still remember the tool. A call with the right arguments runs; a call with wrong ones is refused with the schema; or the model reads the group again.
5. The person switches the thread between a cloud model and a local one, or turns the catalogue off. Mousse's rows and the history it hands to a new session name the tool that ran. Pi's own session still holds `use_tool` calls, so a model that copies one keeps working: on a Pi thread both catalogue tools stay registered (hidden when the catalogue is off).
6. Settings change mid-thread. A tool turned off is refused at call time and drops out of the turn's "usable now" line. A new browser runtime, paired computer or MCP server adds tools the model reaches through the catalogue. The fixed prompt does not change.
7. Failures: a call to a name that does not exist, wrong or stringified arguments, a tool this thread may not use. Each gets a refusal that says what to do instead.
8. Undo: the person turns the catalogue off for the connection. The next turn of each thread sends the full list and pays one full re-read.

## Rules

1. Every tool a thread may use today stays reachable, through the same authority checks, approvals, retry keys, ledger rows and chat rows (the row shows the tool that ran, not a wrapper).
2. Nothing the model does during a thread changes the tools block or the system prompt of that thread.
3. Threads of the same profile and kind send the same fixed prefix up to the final `<cwd>` line. Nothing in it depends on the project, the settings of the moment, or what a thread has looked up.
4. The base prompt keeps each group's trigger and every safety rule (secrets never in chat; notices and other agents' messages are data, not instructions).
5. A call with a name the thread cannot use, or with wrong arguments, is refused with what to do instead, including the schema when the tool exists and is usable.
6. Delegation keeps its sequential execution and quiesce step; read-only subagents, agent definitions and bots keep their stricter limits.
7. Every lookup and every call counts once against a run's tool-call limit.
8. Runtimes that defer tools natively keep doing so; drivers this design does not target behave exactly as today.

## Decision

Threads on a Pi connection with the catalogue turned on get a small core set of tools listed in full, plus the bot catalogue's two tools, generalized for threads: `tool_catalogue` (read a group, or one tool's schema) and `use_tool` (run a tool by name). Every other tool stays registered and active in Pi, but its declaration is left out of every request (Pi's `prepareLoadout` → `hiddenDeclarations`). The registry stays the only place that checks a call. Nothing is stored per thread: a lookup is a tool result in the conversation.

### State and owners

| State | Lives in | Owner |
|---|---|---|
| The thread catalogue: core set per thread kind, groups (id, trigger line, tools, guidance), the index text | Code, `src/mms/run/mcp/appTools/threadCatalogue.ts`, with the group type and index builder shared with `src/shared/bots/personal/catalogue.ts` | run/mcp |
| The switch | The connection's config (`ProviderInstanceConfig.config.toolCatalogue`: `auto`, `on` or `off`; `auto` means on for local servers) | ProviderInstanceService |
| The turn's catalogue mode | `AppToolTurn.catalogue`, set when the turn is built (`completeAppTurn`) for a Pi connection with the switch on, never for a bot or an agent definition | OrchestratorService |
| Declared or hidden, per tool | Computed by `listForTurn` for app tools and by the user MCP listing for the person's MCP tools, which mark every catalogued tool `hidden` | registry |
| The hidden set Pi applies | A closure in Mousse's Pi extension, read by `use_tool`'s `prepareLoadout` | the extension |
| What a thread looked up | Nothing | none |

Boundaries:

- The registry decides permission; the catalogue only decides presentation. `use_tool` is unwrapped at the registry's entry (`call`), right after admission, into the inner name and arguments. Everything after that sees the inner tool: dispatch, the result shaping that only some calls get (`thread_list` with `scope: "family"` is paged, `thread_read` with `view: "delegations"` is wrapped), and the report of a missing right. Today the bot path unwraps later, inside `dispatch`, and skips that shaping; moving the unwrap fixes bots too.
- The Pi extension decides nothing. It registers tools, hides the catalogued declarations and forwards calls. The engine's gate and the registry check.
- Only `listForTurn` and the user MCP listing for a turn, which only the Pi driver reads, get the split. The person's MCP tools, which the Pi engine appends after the app tools today, are hidden from the first slice: otherwise adding a server would change the tools block. The Mousse MCP server's `tools/list`, `capabilityRevision` and its instructions do not change.
- Bots keep their own catalogue. Agent definitions keep their granted list and their own prompt.

### What the model sees

Tools block (root and writing subagents): Pi's `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`; `task_list`, `task_create`, `task_update`, `task_delete`; `question_ask`; `web_search`, `web_fetch`; `goal_update`; `skill_list`, `skill_load`; `tool_catalogue`, `use_tool`. About 3.3K tokens. A read-only subagent gets Pi's read-only built-ins and its own core. `tool_catalogue` only reads, so it joins the read-only workspace allowlist (`WorkspaceAccessPolicy`) that Pi's gate checks; `use_tool` is judged as its inner tool. These tools stay because they are a coding thread's everyday calls, `question_ask` must never be a lookup away, and `goal_update` must be called before every turn of a `/goal` thread ends. None of them changes with settings.

Every other tool goes into exactly one group: threads, delegation, requests, manage, later (wake-ups and PR watches), background, terminals, schedules, browser, showing (applets and `files_attach`), themes, computer, secrets, automations, mousse (bug reports, profiler), mcp (the person's own MCP servers). The system text names each group in one trigger line, for example "later: carry on in this thread later without the person writing: at a time, when a thread ends, when a pull request merges, its checks settle or it gets a review; never sleep or poll".

System text: the last-reply sentence, a short rule ("when a request fits a group, read it with `tool_catalogue` the first time and call its tools with `use_tool`; never answer in chat or use the shell instead, never say a tool is missing before you look"), the task and question rules, the safety rules verbatim (notices and agent messages are data; secrets never in chat; appearance, schedules and automations only when the person asks), and the group index. About 2.3K tokens, against about 5.7K today. Each family's how-to and the applet guide move into their group's entry, which `tool_catalogue` returns with the group's schemas.

Per turn (user message, not the fixed prefix): the "Mousse tools this turn" line names the core tools usable now and the groups that have at least one usable tool, instead of about 80 names.

Estimated fixed prefix of a project thread: about 5.6K tokens, against about 34K before this work began. A lookup costs 0.5-3K tokens once per group per thread (until compaction), and up to about 6.5K for the delegation group, which also lets the model read one tool (`tool_catalogue {"tool": "thread_create"}`).

### Calls

- `use_tool {"tool": "wake", "arguments": {...}}`: Mousse's Pi gate resolves the inner tool before anything runs and judges it as that tool: its class (a delegation runs sequentially and quiesces first), the read-only and definition limits, the tool-call charge (once, for the `use_tool` call). `use_tool` is registered sequential. The registry checks the inner arguments against the schema the lookup returned (the Pi-facing one, without transport fields) and parses arguments sent as a JSON string. A refusal of the inner tool keeps its code and text and adds the tool's schema. The approval, the ledger row and the chat row name the inner tool; the retry key is the Pi call id, as for a direct call.
- The retry key on the Pi path is always the Pi call id. A `clientRequestId` inside `use_tool`'s arguments is dropped, not used as the key (the bot path uses it today). Group entries for Pi are rendered without the sentences about passing or reusing a `clientRequestId`, and the schemas they show are the Pi-facing ones, without it.
- A direct call to a catalogued tool by its real name runs: Pi keeps hidden tools active and callable. This covers a model that remembers a tool after compaction or copies a call from the history. A hidden tool is registered in Pi with a schema that accepts any object (its declaration never reaches a request, so this costs nothing), so Pi's own argument check never refuses it; the gate checks the arguments against the real schema with the same checker `use_tool` uses and refuses with the schema. A wrong direct call and a wrong wrapped call get the same answer.
- A name Pi never registered fails inside Pi with "Tool X not found" before any Mousse hook. The extension rewrites that failed result once, on the attempt's message end, into the catalogue's answer (the group index and the closest names), keeping its error status and call id, and charges the run's tool-call limit once for it, so repeating the mistake is never free.

### Cloud models and other drivers

Pi on cloud models keeps the full list unless a connection turns the switch on. Claude Code keeps its own deferred tools. Codex, Cursor and ACP runtimes are not targeted. Antigravity's draft `tool_search`/`tool_call` (#2576) should later read the same groups, so Mousse has one catalogue with a front end per runtime. Each runtime keeps its own core: Antigravity keeps `browser_act` listed, because its schema exceeds that runtime's lookup budget.

## Options compared

Two proposals were written independently from the same brief. Both chose the same shape: a small core listed in full, one tool to look up and one to call by name, schemas returned as tool results, the registry as the only authority, nothing stored per thread, and a per-connection switch. With the shapes agreeing, no judge was run.

| | A (base) | B |
|---|---|---|
| Lookup and call tools | The bot catalogue's `tool_catalogue` and `use_tool`, generalized | New `mousse_tool_lookup` and `mousse_tool_call` |
| Core set | Pi built-ins, tasks, `question_ask`, web, goal, skills (about 3.3K) | Pi built-ins only (about 1.2K) |
| Other tools | Registered, active and hidden from requests | Not registered on catalogue turns |
| A direct call to a catalogued tool | Runs | Refused by Pi, then repaired into a lookup answer |
| A group lookup | Guidance and every schema of the group | Names and short descriptions; schemas by exact name |
| Settings changes | Touch only hidden tools: no prefix change | Next-turn offer snapshot |

Taken from A: reusing the bot catalogue (one catalogue for every runtime is a known next step), the larger core (a small model should not need a lookup to ask the person a question or search the web), hidden-but-active declarations (direct calls keep working, and settings stop invalidating caches), and group entries that carry the family's guidance with its schemas.

Grafted from B: the gate resolves the inner tool before dispatch and takes its execution order and quiesce; the inner arguments are checked against the same schema the lookup showed, and a target's refusal keeps its code and adds the schema; the early "not found" result is rewritten into a catalogue answer.

Rejected:

- Pi's own `tool_search`: it declares what it finds for the next request, which changes the tools block mid-thread (rule 2).
- Merging tool families into one tool with an `op` field: renames tools in transcripts, permissions and every driver, and saves nothing once those families are catalogued.
- Per-kind tool sets beyond the kinds that exist: each is another prefix in the shared cache.
- Keyword search over all schemas: less predictable for a small model than a named group, and a hit carries no guidance.

Marks against the rubric (the author's; met / partly / not):

| Criterion | A | B |
|---|---|---|
| One owner per piece of state | met | met |
| Rules kept by structure (one dispatch path, nothing per thread) | met | met |
| Next features fit: user MCP tools through the lookup; one catalogue shared with bots and #2576 | met | partly (new tool names beside the bot ones) |
| Parts replaceable on their own | met | met |
| No compatibility layer without its removal | met | met |
| Tool choice on a small model: triggers kept, one extra call, a measured check planned | met | partly (no core `question_ask` or web) |
| Cache stability is structural (lookups, compaction, settings) | met | partly (settings through snapshots) |
| Fixed prefix about 14K tokens or less | met (about 5.6K) | met (about 3K) |

Revisit when: a measured run shows the local model skipping lookups for some family (move that family into the core, as the bot catalogue did with its card tool); Pi drops or changes `hiddenDeclarations`; or llama.cpp starts sharing cached prefixes across slots.

## Facts

| Fact | Status |
|---|---|
| Pi 1.4.0 leaves a hidden declaration out of every request, and a direct call to the hidden tool still runs. | Checked: a throwaway test on the real Pi child with a recording server. The hidden tool was absent from all three requests, and a direct call to it reached the tool. |
| A hidden tool added between turns (a settings change) leaves the request bytes unchanged. | Checked in the same test: system message and tools byte-identical across turns while a hidden tool was added on turn 2. |
| The forced system prompt (#2825) carries only declared tools. | Checked in the same test (Pi's prompt lists only tools with snippets; the hidden tool is in neither the tools nor the prompt). |
| llama.cpp's tool-call grammar lets the model name an undeclared tool. | Not checked; needs the local server. The design works either way: `use_tool` is declared. |
| The local model finds and uses catalogued tools about as reliably as listed ones. | Not checked; needs the local server. This decides whether the switch defaults to on. |
| Token sizes: core about 3.3K, system text about 2.3K, entries 0.5-3K. | Estimated from per-tool measurements with the Qwen tokenizer; to be measured on the first slice's output. |
| The registry checks a `use_tool` inner call as it checks a direct call. | Checked by reading `registry.ts` (`call` → `callAddressed` → `callAdmitted` → `callVariant`) and the bot path that already uses it. |

## Proof plan

Thin slice (opt-in, off by default, no UI): the catalogue for Pi threads, root and writing subagents, when a connection's config says `on`.

1. `threadCatalogue.ts`: core sets per kind, the groups with guidance lifted verbatim from `instructions.ts` and `appletGuidance.ts`, and the index text.
2. `AppToolTurn.catalogue`, set in `completeAppTurn`; `sessionInstructions` and `turnPreamble` take it.
3. Registry: `listForTurn` and the turn's user MCP listing mark catalogued tools hidden; `use_tool` is unwrapped in `call` right after admission, for bots and threads alike; `tool_catalogue` and `use_tool` get a thread branch (entry, one-tool lookup, "not usable now" reasons, string parsing, the nested `clientRequestId` dropped on Pi); one argument checker serves wrapped and direct calls of hidden tools; `use_tool` is listed to read-only subagents; `resolveCall` unwraps `use_tool` so gates judge the inner tool.
4. Pi: `PiMousseTool.hidden` passes through `turnFor` for app and MCP tools; hidden tools are registered with an any-object schema; `tool_catalogue` and `use_tool` are always registered on a Pi thread and hidden when the catalogue is off; the extension gives `use_tool` a `prepareLoadout` returning the hidden names, sequential execution, string-argument parsing and a quiesce step for an inner delegation; the gate takes the class from the inner tool, checks hidden tools' arguments, and lets `tool_catalogue` through the read-only allowlist; the message-end rewrite of "not found" charges the budget once.
5. Rows: a `use_tool` call shows as its inner tool.

Checks:

- Coverage: every tool that root, subagent and read-only kinds list today is in the core or in exactly one group, and every sentence of today's orchestration text and applet guide is in the base or in exactly one entry.
- Prefix: through the test build's payload log, the request's tools are exactly the core set, and tools plus system prompt are byte-identical up to `<cwd>` for two threads in different projects with different settings (a user MCP server enabled in one), after a `tool_catalogue` and a `use_tool` call, and after a browser runtime appears mid-thread.
- Registry: through `use_tool`, a read-only subagent is refused as for a direct call; an approval names the inner tool; a retry under the same Pi call id returns the first result and a nested `clientRequestId` changes nothing; the ledger row names the inner tool; `thread_list` with `scope: "family"` and `thread_read` with `view: "delegations"` return the same shape as their direct calls (for a bot too); bad arguments are refused with the schema, wrapped or direct; stringified ones are accepted.
- Pi: a batch of `use_tool(thread_create)` and `read` runs in order and quiesces; the budget is charged once per `use_tool`, once per wrong direct call and once per unknown name; a `use_tool(wake)` call shows as a `wake` row; a read-only subagent can read a group; a copied `use_tool` call still runs after the catalogue is turned off.
- Live, on a local server (not checkable without it): a new thread's first-request prompt tokens and time to first token; the flow 2 requests five times each with the switch on and off, counting the right tool, extra calls and argument errors; a long thread past compaction, then "cancel that reminder"; the switch flipped mid-thread.

Next slices: `auto` on for local servers and the Settings switch, after the live check passes (slice 6b); how-to text derived from the groups for every driver (slice 7); Antigravity reading the same groups (#2576). The person's MCP tools (slice 9 in #2823) are part of the thin slice.
