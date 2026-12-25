# Live views

What another device shows of this computer (its thread list, a thread, a terminal, its bots, a bot's chat) is a live view: the state once, then only what changed. It is kept in memory, never signed and never written to disk to be sent.

## Why

A thread, a terminal and the lists used to travel as records of a stored, signed stream, one stream per reader. Each change of any thread rebuilt, checked, hashed, signed and stored the whole thread list for every device that read it: 105 to 190 ms of the main thread per device, often twice per message, and about 1 GB written per hour, for data that can always be built again. This computer's own windows already get one row per change (`threads.row`). Another device is one more window, with less access.

## Shape

One `LiveView` per subject (`src/mms/bridge/live/`), shared by every reader of it.

- `run`: a random id. It changes when the view's history can no longer be continued: a restart of Mousse, the view let go while nobody read it, an undo, edit or branch switch.
- `seq`: one counter. Every change takes the next number.
- `changes`: a map from a **key** (one row, one message, the queue, the questions, the turn's state) to its latest change `{ seq, type, data }`. A change of the same key replaces the older one and moves to the end, so a slow reader gets the newest version only, and a removed row stays as a change that says it is gone. `data` may be a function of the reader, for what depends on who reads it (questions within the device's permission limit, bots the device reaches). The map is bounded; `floor` is the last number that fell out of it.
- The full state is not kept: it is built from the profile's services when a reader needs it, as a window's is. The lists alone keep their rows as built, to tell which of them changed.

A reader opens a stream (`mousse.sub`, or `mousse.botsub` for bots) and sends `{ t: 'view', kind, threadId?, ptyId?, botId?, after?: { run, seq } }`. The owner answers:

- `{ t: 'batch', run, seq, full?, more? }` with JSON bytes in parts of at most 48 KiB. `more` marks every part but the last. A batch is one unit: the reader applies it when it is whole, and `seq` then says **complete up to here**. With `full` it is the whole state; otherwise a list of changes in order.
- `{ t: 'notice', type, data }`: something that happened (the thread's subagents changed, a title could not be made). It goes to readers connected now, or only to the one device it is for (`voice.ask`), is not numbered and is never sent again: whoever opens the view reads that state itself.
- `{ t: 'end', error }`.

The next batch is built only when the one before left (`drained`), from what is newest then. Text of a reply being written goes at most every 100 ms.

`LiveReader` (one class, used for every kind here and by the phone app) has one named state: `loading`, `live`, `catching_up`, `offline`, `refused`. `offline` comes from the computer's status (`online-status.md`); nothing else sets it. A `refused` view is not asked for on a timer: the computer says when what a device may do there changed (`access.changed`), or the connection is new, and then it is asked for again at once.

## Rules

1. A reader resumes only from the `run` and `seq` of a batch it applied whole. The same run with `seq` at or above `floor` gets the changes after it; anything else gets the full state.
2. After any order of changes, drops, reconnects and restarts, a reader that is `live` shows what a fresh full state would show it.
3. A device may follow exactly what it may read with a call, by the same check. It is asked when a view opens, again after everything the open waited for, and before every batch and notice. Losing access ends the view with the same answer as for a thread that does not exist. Any change of what a device may do here drops the paged replies held for it; its saved copies go when it next hears it.
4. A private thread, a thread not shared and a bot's own thread are never in another device's view, not even as a removed row the device had never seen.
5. The main thread's work for one changed row does not grow with the number of threads, and what is shared is built once for all readers.
6. Nothing is signed or written to disk to send a view.
7. A gap or a refused batch asks for the view again from nothing, which gives the full state; it never closes the connection. A batch still on its way when what a device may read changes is not finished: the view ends and is asked for again.
8. A window gets one update per batch, never one older than it shows. A finished message is never followed by its older text. A reader that joins mid-reply sees the reply so far.
9. Views never take the last places on a connection: 8 of its 64 are left for calls, and 4 of the 16 for bots. When none is left for something that stays open, the thread used longest ago that nobody has in view gives up its place at once; with none to give, a view waits and asks again. A running turn is never ended to make room.
10. When a connection moves to a better path, each view opens on the new one from its last batch and moves once the first batch there has arrived whole; the old one closes after.
11. A remote row moves only when dragged, sent to from here, or moved to the front by its owner. A row is offline only while its computer is; it leaves only when its owner says so. A notification comes only from a change on a view that was already live; what a bot told while its computer was away is one silent notice (`remote-bots.md`).

## The views

**Lists** (`kind: 'lists'`). One row per thread with its status and marks, plus one entry each for projects, bots, the model revision and the Devices revision. All devices get the same rows; a phone rolls up subagents' states itself, as it already does. Rows are built from the thread that changed. A set of changed ids is collected for 40 ms, so two threads changing at once are two rows, not the whole list. A change of a row's last-update time alone goes at most every 3 s. Some changes reach no event (another process changed a thread, a Git remote changed, an archived thread passed 30 days): every 15 s a check compares file stamps and ids, and sends only rows that differ. Threads archived more than 30 days ago are never in the view; the Archive page asks for them.

**A thread** (`kind: 'thread'`). The full state is the newest part of the transcript (200 messages, 16 MiB) with the queue, questions and turn, read off the event loop when the thread is not loaded. Changes keep the event types windows use. A message the reader does not have yet goes to the end; one older than the oldest message it holds belongs to the pages it has not asked for and is left out. A change that is no plain edit or addition (an undo, an edit, a branch switch, a message removed, a transcript read again from disk) starts a new `run`, so readers get the full state. The thread's folder is watched only while a device reads the view, and what changed in it is a notice (`files.changed`). After a gap a window is told once that everything in the folder may have changed, since a notice is never sent again.

**A terminal** (`kind: 'terminal'`). The full state is the scrollback and its sequence, also for a while after it ended. Output is keyed by sequence, so none replaces another.

**Bots** (`kind: 'bots'`, `kind: 'bot'`). Rows depend on the reader (its outbox, the models it may see), so each reader has its own view; everything else is the same. The list of bots is sent whole when it changes, being small. A bot's chat is its newest page with the replies being written; the text of a reply is a change that the next one replaces, and each new message of a reply is a notice, so it starts a typing row once.

**Git progress** is a notice sent to the device that started the action, on the call's own connection. It has no view.

## Saved copies

A copy of the lists and of the newest page of a recently opened thread is kept for when a computer is offline, in one table (`remote_copies`), by computer id. The lists are written when the computer disconnects, when Mousse quits, and at most once an hour while connected; a thread's page when this computer stops following it, when Mousse quits, and at most once an hour. It is only ever shown; a reader never resumes from it. It holds no statuses, questions or running turns. Private, incognito, expiring, archived and no longer shared threads are never saved, and a copy goes when its row does.

## What goes

`ThreadStreamAdapter`, `ThreadDisplayProjection`, `privateStreams`, `streamsPort`, the display parts of the sync store, `nodeAuthority`, the display decoder, the engine's record subscription, `routed.stream.open` and `routed.stream.close`, publishing on the peers port, the blob subscription for a large reply (the reply says its size), and the tables `bridge_thread_streams`, `net_bridge_hub_threads` and `remote_lists_cache`. The v1 link stops carrying threads.

Every computer and phone updates together. Saved copies start empty once.
