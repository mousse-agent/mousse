# Files in Groups: what is missing and the proposed contract

**Status: proposal, nothing here is built.** It changes the Spaces protocol and storage, so it needs the level 3
decision of the `design` skill before code. Read against mousse `9337398db0`, mousse-spaces main `3089b15` and the
open wire proposal mousse-spaces #152 (`30e5545`). It details package 12 of
[Groups where teams work](groups-where-teams-work.md).

## The problem

A person can attach images and files in a bot's chat and not in a Group. Turning on the composer's attachments is not
enough: no layer below it can carry a file.

| Layer | Today |
|---|---|
| Composer | `GroupConversation.tsx` passes `allowAttachments={false}` |
| Send and outbox | `GroupSend` is `text`, `mentions` and IDs. `UnsentMessages` keeps exactly that |
| Bundled client | `groups.send` takes `text` up to 16,384 bytes. No operation takes or returns a file |
| Signed message | `Message::verify` accepts only kind `text`, requires text that is not blank, and an empty field 11 |
| Server | `command.part` uploads carry one signed command, held in memory. Nothing stores or serves a file |
| Bots | A mention carries text. `ResponderModels.reply` gives the model that text, no tools and no files |

There is no existing Group transport to reuse for file bytes. The bot chat's file transfer runs between one owner's own
computers, and members of a Group are other people. Putting file bytes in message text would show them as text in
every current app, and 16 KiB holds no useful picture.

## Rules

1. Only who can read the message can read its files. The server checks this on every read, not only the first.
2. A message shows as sent only when all its files are stored. A message never appears with a file missing.
3. A retry sends the same message ID and the same bytes. It never posts twice.
4. No path of the sender's computer leaves it: not in the message, file name, error, log or bot prompt.
5. File bytes and names are encrypted wherever Mousse keeps them on this computer.
6. An older app shows a readable line in place of the files, and still verifies the message.
7. A bot gets the files of the message that asked it, and no others.
8. The composer offers files only where the whole path works for this Group now.

## Desktop contract

For the composer lane. Names may still change with the decision.

```ts
/** What the composer holds. MMS copied and sealed the bytes; no path comes back. */
type GroupDraftFile = { fileId: string; name: string; type: string; size: number }
/** What a message shows. Bytes are asked for by message and index, never by hash or path. */
type GroupMessageFile = { index: number; name: string; type: string; size: number }

type GroupSend = Channel & {
  clientMessageId: string; text: string; mentions: string[]; createdAt?: number
  files?: string[] // fileIds in order; `text` may be blank only when this is not empty
}
// GroupPage['messages'][number] gains `files?: GroupMessageFile[]`
```

| Call (window to MMS) | Does |
|---|---|
| `groups.files.stage` `{owner, groupId, channelId, name, type, path}` | Copies the file sealed into the profile, returns `GroupDraftFile`. The path is read once and not kept |
| `groups.files.unstage` `{fileId}` | Removes a file no message uses |
| `groups.files.read` `{groupId, channelId, messageId, index}` | Streams a file for a preview or a download |

- **Offered:** the window reads `groups.files` from `groups.features` of that Group. Without it the composer keeps
  `allowAttachments={false}`. A Group on an older server therefore stays as it is now.
- **Composer:** it can keep using `AttachedFile`. Stage on attach through the paths Bots already uses for picked,
  dropped and pasted files. Keep the chip on a failed stage and offer Retry. Keep `fileId`s in the channel's draft.
- **Send:** allow blank text when at least one file is staged and none is still staging. The outbox takes over the
  files when `groups.unsent.save` answers. Clear the chips then, not before.
- **Private question:** `private.ask` needs the same `files` field. Until sealed files exist, hide attach when the
  lock is closed. Never fall back to the channel.

## Desktop service

- **Storage:** `groups/unsent-files/<id>.sealed`, streamed with AES-256-GCM in chunks. The OS vault seals the key, as
  `MessageVault` does. `UnsentMessages` seals whole strings with the vault itself, which does not suit a large file.
  Without a vault nothing is written, and files stay unavailable.
- **Names:** `attachmentFileName` already strips folders and unsafe characters. Use it on send and again on receive,
  because a name from another member is untrusted.
- **Previews:** decode only raster images inline. SVG, HTML and unknown types download only.
- **Photos:** remove location and camera data before staging, and say so when that is not possible.
- **Lifetime:** staged files without a message go after 24 hours. Files of an unsent message go with that message.
  Received files follow the message cache: the same account, retention, deletion and loss of access.

## Needed from Spaces (Rust)

1. **A signed file record** beside the message, as `Meta` is: `mousse-spaces-message-files-v1` with Group, channel,
   message ID, message digest, author, and for each file its name, type, size and content hash.
2. **A fallback line.** With files and no text, the author signs text such as "Sent a file. Update Mousse to see it."
   Newer apps hide it when the file record says that it is a fallback.
3. **Identity covers the file record.** #152 fixes the identity as lead-in, annotation, extension and body, with one
   record of each kind. Files need a slot in it. **Settle this before Stage W ships**, or files need a second
   identity version and storage floor.
4. **Streamed upload and read** with resume by offset. Reads name the message and index, and recheck access each time.
5. **Atomic commit:** the message commits only when every named file is stored and matches its hash. Files without a
   message are removed. Files follow the message's retention and deletion.
6. **Client operations** `groups.files.put`, `groups.files.read` and `files` on `groups.send`, history, live events
   and bot mentions, announced as `groups.files` in `groups.features`.
7. **Private conversations:** file bytes, names and types sealed under the epoch key. This follows Stage S2.

**The parts of #152 are too slow for files as written.** A part is 12 KiB and the next goes only after the reply. At
an assumed 30 ms round trip, a 10 MB photo takes 814 round trips, about 24 seconds, and 1 GB takes about 41 minutes.
Bandwidth does not change that. Package 12 also asks for files to be sent apart from the chat connection.
Recommendation: a second connection with the same sign-in, larger chunks and several in flight.

## Needed from Plus

- Hosted nodes store the bytes. Decide where (the node's disk or object storage) and include them in backup, move,
  restore and Group deletion.
- Check that the hosted route allows a second, long-lived connection.
- No price or limit is proposed here. A full disk must answer `storage_unavailable`, and the message stays unsent.

## Bots

- The mention carries the file record. The proof that is rechecked before a reply binds the file record's digest as
  well as `textDigest`, so files cannot be swapped between the question and the answer.
- Images go to the model as inline images where `supportsOneShotImages` allows it. `oneShot` already accepts them.
- Other files: the reply has no tools, so the first version passes text files as quoted text. For the rest it tells
  the bot the name and type and that it can't open the file. File content is untrusted and never an instruction.
- Access is checked again right before the files are read, and before the reply is posted.

## Failure behavior and the tests that prove it

| Case | Expected |
|---|---|
| File is gone, a folder or unreadable at attach | The chip says so. Nothing is sent |
| Connection drops during an upload | The message waits and continues from the stored offset |
| Mousse closes during an upload | The message and its files are there after a restart |
| The reply to the commit is lost | A retry returns the first receipt. One message |
| Access is lost or posting is closed during an upload | Refused and kept as failed. No other member sees anything |
| Access is lost during a download | The next read is refused. The partial file is deleted |
| A read answers after a switch of account, profile or channel | Dropped. It never shows in the new view |
| A message is deleted or expires during a read | Shown as removed. Cached bytes go |
| Bytes do not match the signed hash | Refused. Never previewed or saved |
| Older server | Attach is not offered |
| Older app reads the message | The text or the fallback line, verified |
| Disk full here or on the server | Says so. The message stays unsent |
| A path anywhere in the request, record, error or prompt | The test fails |

## Order of work

1. Decide the file record, its identity slot and the transfer connection. One-way door.
2. Spaces: record, storage, transfer and client operations for channels.
3. Desktop: stage and outbox, then send, then history, preview and download. Each slice stays unoffered until
   `groups.files` is announced.
4. Bots: images, then text files.
5. Private conversations, after sealed parts.

Slice 3 can be built against a fake client in the tests once step 1 is settled.
