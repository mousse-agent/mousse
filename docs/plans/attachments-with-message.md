# Attachments travel with the message

Stage 6 of #2287. Design level 1: a council of three reviewers already rejected the separate upload step and chose this direction (stable send id, manifest, reserved space with saved offsets, bytes on the bulk channel, accept only when complete, receipt on retry, same-thread order). This note fixes the shape and the slices.

## Problem

A message with images to a thread on another computer goes in two steps: the images are uploaded first (`routed.stage`, or `routed.stage.open` and `routed.stage.part` since #2280 and #2303), and then the message is sent naming what was uploaded (`stagedValues`). Three things go wrong:

- **A retry can't find the first send.** The window keeps the same request id after an unconfirmed send. The retry uploads the images again and gets new random stage ids, so the final call has the same idempotency key and different parameters. The other computer's request ledger refuses that as a conflict instead of answering the receipt of the message it already accepted.
- **The bytes ride the interactive lane.** Each 32 KiB part is a routed call (`routed.stage.part`, base64 in JSON) on `mousse.rpc`, which shares credit with every click and read. The engine already has a bulk lane (`mousse.put`) for exactly this.
- **A later message can overtake an image message** to the same thread: a text sent while the images are still uploading reaches the other computer first.

## Flows

1. **Send.** The person sends a message with images to a thread on another computer. It shows as sending, then as sent once the other computer accepts it. Nothing else changes in the window.
2. **Link drops mid-upload.** The send waits for the link (as any call does), asks the other computer where it stands, and goes on from the bytes it already holds.
3. **Either computer restarts mid-upload.** The other computer kept the bytes and offsets on disk. The window's retry (same request id) goes on from there.
4. **The reply to the message is lost.** The retry finds the original receipt: no bytes are sent again and no second message is created.
5. **Older computer.** A computer that does not offer `routed.send.open` gets the #2280/#2303 path, unchanged.

## Rules

1. One send has one stable id, `snd_…`, derived from the method and the call's request id. Every attempt of the same request uses the same id.
2. The manifest is the ordered list of the send's large values (one per staged key, in the row's order), each with its size and SHA-256 digest. The same send id with a different manifest is refused (`send_changed`).
3. The receiver checks the whole manifest against its limits and reserves its full size before taking any byte. A send that would go over a limit is refused at once, with nothing held.
4. The receiver saves how many bytes of each value it holds, in order, after writing them. A restart never finds more held than the file has.
5. Bytes go over the bulk lane (`mousse.put`), starting at the offset the receiver holds; a write at another offset is refused.
6. The message is accepted only when every value of its manifest is complete and matches its digest; until then the call is refused and nothing runs.
7. The ids the final call names are derived from the caller, send id, position, size and digest, so every attempt sends the same parameters and the ledger answers a retry with the first receipt.
8. A send the receiver accepted stays known as accepted as long as the ledger keeps its result (7 days); opening it again answers "accepted" and no bytes go.
9. Messages from this computer to the same thread on the same computer are sent in order: each waits until the one before it is accepted or has failed. Other threads don't wait.
10. A send's state on each side is one explicit state moved by one transition function.

## Shape

**Receiver (`staging.ts`).** A new table `routed_send(caller, send, method, state, touched_at)` and `routed_send_item(stage, caller, send, idx)`. Each item is an ordinary value sent a part at a time (`routed_stage_part`, its `PartedState` and `partedTransition` from #2303), so the bytes, offsets, digest check, limits, restart handling and sweep are the ones that exist. The send's own state:

```
ReceivedSendState = receiving | complete | accepted
events: items (all complete or not), accepted
```

`routed.send.open { send, method, items: [{ size, blob }] }` answers `{ send, state, items: [{ stage, received }] }`. A failed item (damaged, or its file gone) starts again at 0 on the next open. The final call is unchanged: `stagedValues` names the item ids, the existing resolve refuses anything not complete, and the call's success marks the send accepted and frees the items.

**Bulk write (`netEngine/session`).** A `mousse.put` exchange `{ t: 'stage.put', stage, offset, bytes }`, then `bytes` frames, then `commit`. The owner writes each frame at its offset through the item's state, sends `{ t: 'held', received }` each time it saves (every `MOUSSE_NET_ENGINE_UPLOAD_SAVE_BYTES`, default 256 KiB), and `{ t: 'stored', received }` at the end. The caller's wait is reset by each `held`, so a slow link that keeps moving never times out (`MOUSSE_NET_ENGINE_UPLOAD_IDLE_MS`, default 60 s, is how long it may go without one). A newer write to the same value supersedes an older one still open after a lost link.

**Sender (`RoutedClient`, a new `sendUpload.ts`).** Before a call with large values to a computer that offers `send.open`:

```
SendState = reserving | sending (held per item) | complete | accepted | failed (error)
events: reserved (state, held), held (item, received), lost, refused (error), answered (reply)
```

Lost link or a refused offset: back to `reserving` after the link is back (the call's existing wait). No byte newly held for the stall time: `failed` with "didn't answer". The final call goes through `invoke`, the existing durable path, so a lost reply is found by its request id.

**Order.** `RoutedClient.call` keeps one chain per computer and thread for message methods (`orchestrator.send`, `orchestrator.steer`, `queue.enqueue`, `orchestrator.answerQuestions`); a call joins it before its upload and leaves when its reply settles.

## Rejected

- **One value per image.** Offsets already resume inside a value, so splitting the images array buys nothing for resume and would change every routed row that stages images.
- **A new key naming the send in the final call.** Needs a new version of every stageable row; deterministic item ids give the same receipt replay with no row change.
- **Raw image bytes instead of the JSON text.** Saves a quarter of the bytes but changes how images are carried everywhere; worth a separate change.
- **Bigger parts over `routed.stage.part`.** Still the interactive lane, still one ledger row per part.

## Slices

| Slice | What | Depends on | Check |
|---|---|---|---|
| 6a | Receiver: `routed.send.open`, the send tables and state, the bulk write on `mousse.put`, accept-when-complete, accepted state for retries. Advertised, unused. | — | `tests/net/bridge/routed/sendManifest.test.ts`, `tests/netEngine/stagedUpload.test.ts`, `staging.test.ts` |
| 6b | Sender: thread sends to a computer that offers `send.open` use it; same-thread order; older computers keep the #2280/#2303 path. | 6a | `tests/net/bridge/routed/sendUpload.test.ts`; two paired dev instances, an image across a dropped link |
| 6c | A message with files to a bot on another computer goes as one send: `bots.send.open` (Use, behind the bot gate) opens it in the routed staging, bound to the device and to that bot's chat (method `bots.chat.send:<botId>`); the bytes go on `mousse.put`, each chunk checked against the bot gate (the device's bot level and the bot in its reach, not "Work on threads"); `bots.chat.send` version 2 names the files as `sent: [{ stage, name }]`, taken only when the whole send is in, handed to the chat by their paths (copied into the bot's files folder, never read into memory), and answered from the ledger on a retry. To a computer without `bots.send.open`, or over a link without the bulk lane, files go ahead with `bots.stage` as before. | 6b | `tests/net/bridge/routed/sendManifest.test.ts`, `sendUpload.test.ts`, `tests/netEngine/checks/botRouter.test.ts` |

**What stays for older computers.** `routed.stage` (whole upload) stays for computers from before parts; `routed.stage.open` / `routed.stage.part` stay for computers from before `send.open`; `bots.stage` (and `staged` on `bots.chat.send`) stays for computers from before `bots.send.open`, and for links without the bulk lane. There is no minimum peer version, so nothing is retired until no supported peer version lacks the new path.

## Not covered here

- The window matching an unconfirmed send by text instead of receipt (#2287 council's second finding) is separate.
- A bot send's held files are not dropped the moment the device loses the bot (as `bots.stage`'s are): its bytes stop at the next chunk, the message is refused, and what was held goes with the send's hour.
