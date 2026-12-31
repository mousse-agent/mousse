# Files a model hands the user

Design level 2, crossing the run engine's tools, thread and bot storage, the remote routes and the window. Two proposals were written independently; this one (B below) was chosen. Written against master `fb14a9e29`. Slices 1 (threads) and 2 (bots) are built; the rest is planned in section 8. A thread now keeps a copy of each file its agent hands over ([files in chats last](binary-attachments.md)); the text below says so where it matters.

## 1. Problem

**Who cannot do what.** A model in a thread or a bot that made or found a file for the person can only write its path, or a Markdown link to it, in its reply. The window then guesses from the text which words are a file, where that file is, and what a click should open. The guess has mangled paths, has opened the wrong place (a bot's file link switched the window to Threads), and cannot work for a file on another computer that is outside the thread's folder.

### Flows

1. **Thread hands a file.** A thread's model writes `report.pdf` in its worktree and hands it over. The reply shows a file chip (name, type icon, size; a picture shows as a picture). A click opens it in that thread's Files panel. Right-click offers Open, Show in folder, Save as… and Copy path.
2. **Bot hands a file.** A bot makes a spreadsheet in its scratch folder, or finds a PDF in a folder its owner allowed, and hands it over. Its next chat message shows the chip. A click opens the file inside the bot's chat view; the window never leaves the chat.
3. **Agent chat in Chats.** Same as flow 1, but a click opens the file without moving the window out of Chats.
4. **From another computer.** The person views that thread or bot from a second computer. The chip shows the same name, size and picture. Open reads the file from the computer that has it, in pages, and shows it read-only; Save as… saves a copy; Show in folder says the file is on that computer.
5. **File changed or gone.** The person clicks a chip days later. The file opens where it is while it is as it was handed, so an edit reaches the real one. Once it changed, was deleted or lost its worktree, the copy the thread kept opens, read-only and with no words about it. Only a file with no copy (over 200 MB, in a folder of sign-ins, or no room on the disk) opens as it is now, or shows "No longer there".
6. **Refused hand-over.** The model names a folder, a missing file, a file it may not read, or more files than a message holds. The tool answers with the reason for each, and the person sees nothing for that file. The model never gets "shown" for a file the person does not see.
7. **Subagent and bot work.** A subagent hands a file: it shows in the subagent's own thread, and the parent's result notice names it so the parent can hand it on. A bot's work thread hands a file: the bot's next message to its owner carries it, as work pictures do today.

### Rules

1. A handed file is a record (name, where it is, size, when it was last changed), never words in a reply. The window does not parse reply text to show or open it.
2. A file is handed only by a tool call that Mousse checked: it exists, it is a regular file, and the turn may read it. Every refusal names its reason to the model.
3. Every file the tool reports as shown is shown to the person, on the message of the turn that handed it.
4. Opening a handed file opens it where the message is (the thread's Files panel, the bot's chat, the Chats view). It never changes the sidebar mode, the active thread or the active bot.
5. Another computer reads only a file that a stored message hands, by that message and the file's id, never by a path it supplies, and only with its access to that thread or bot checked on every page.
6. A read checks the file against its record. A file that changed, is missing, or whose path now resolves somewhere else (a swapped link) is read from the thread's copy; with no copy, a changed one is read as it is and the others are gone.
7. A bot hands only files its file check lets it read, and every file a bot hands lives in its files folder, so its owner's other devices can read it the way they read its pictures today.
8. Deleting or clearing a thread or a bot chat drops its records and any copies Mousse made for them.

### Fixed and free

- **Fixed:** bot chat rows keep `attachments` as they are; older apps already show them. The `mousse-file://` link format and `thread.replyImage` keep working. Remote limits stay (`REMOTE_BOT_FILE_BYTES`, 25 MB per remote read).
- **Free:** the tool's name and arguments, a new optional field on a thread's `ChatMessage`, a new routed read, and the renderer's chip.
- **Out of scope:** folders as handed items (see open questions); the phone app; linking paths typed in prose (issue #615 owns that); a model sending files to another model.

## 2. What exists

**Threads.**
- A reply's file links are found in its Markdown. `normalizeMarkdown` and `markFileLinksIn` (`src/renderer/chat/components/agent-elements/markdown.tsx`) protect `mousse-file://` links and turn inline code that looks like a path into a link. `classifyLink` and `routeLink` (`src/renderer/utils/chatLinks.ts`) send every file link through one window event, `mousse:open-file`, to the Files panel (`src/renderer/services/fileLinks.ts`, `FilesPanel.tsx` around line 700). That opener switches thread and surface, and for a thread of another computer refuses any file outside the thread's folder.
- `formatMousseFileLink` (`src/shared/chatReferences.ts`) is already the "canonical agent-authored link format". It is still text the model must write correctly.
- `publish_applet` is the model for "a tool call during a turn, shown on its reply": the turn stages applets (`AppToolTurn.onPublishApplet`, `stagedApplets` in `OrchestratorService.ts`), and the finished reply keeps them as `presentationParts`.
- `thread.replyImage` (`src/mms/protocol/handlers.ts`) is the model for a remote read gated by the reply: another computer reads a picture file only when the named reply shows that path.

**Bots.**
- `botPaths.ts` and `botReplyImages.ts` rescue paths from a bot's words with regular expressions; #2682 just fixed several of their failures.
- A bot's chat row already carries files: `BotChatMessage.attachments`. Pictures a tool hands a bot are saved in its files folder and taken by the activation's next message (`src/mms/bots/chat/toolImages.ts`, `projection.ts` `shown`). Work pictures reach the bot's reply the same way (`workMedia`).
- Another device reads a bot's file through `bots.chat.file` (`src/mms/bridge/remote/botFiles.ts`), which reads only inside the bot's files folder.
- A bot's non-picture files show as `BotOtherFiles` pills (`BotImages.tsx:195`): plain text, with no click.
- A bot's scratch folder is removed when its activation ends (`BotEngine.ts` cleanup), so a path to a file there dies with the turn.
- `files_read`, `files_list` and `files_write` (`src/mms/run/mcp/appTools/botFiles.ts`) already check a bot's paths against its file access.

**Root cause.** A file the model hands over is stored only as words in its reply, so where the file is, whether it exists and what opens it are guessed by the window, after the fact, without the context the service had when the model handed it (the computer, the thread's folder, the bot's files folder, the turn's rights).

## 3. Options

### A. Keep paths in text, harden the guess

Tell every model to write `mousse-file://open?path=…` links, keep improving the parsers, and make the opener choose its surface from where the link is drawn.

- **Easy:** no new tool or storage; works with older replies.
- **Hard:** still text. A model that writes a plain path, a relative path, or a path of another computer still fails. Nothing checks the file exists. Remote threads still cannot open a file outside their folder. Bots on other devices still cannot open a file outside the files folder.
- **Undo cost:** none.
- **Depends on:** models following link guidance reliably. History in #2682 says they do not.

### B. A tool hands files; the message keeps them as records (recommended)

A `files_attach` tool, for threads and bots, checks each file and adds a record to the turn's reply. The window draws records as chips and opens them by host, never by parsing text. Threads point at the file where it is. Bots keep every handed file in their files folder (copying it there when it is outside). Another computer reads a handed file through one routed read gated by the message.

- **Easy:** reliable chips and opens; remote works; reuses the bot attachment path, remote bot reads, the applet staging pattern and the `thread.replyImage` gate.
- **Hard:** a file in a thread's worktree goes when the worktree is removed; models must learn the tool.
- **Undo cost:** low. The record is an optional field; dropping the tool leaves text links as today.
- **Depends on:** facts F1–F5 below.

### C. A Mousse-owned keep for every handed file

Every handed file, thread or bot, is copied into a per-profile keep (`<profileHome>/handed-files/<thread|bot>/<id>`), like `WebPictures`. Chips read only from the keep; "Open original" is a second action.

- **Easy:** files never go missing; one read path for local and remote.
- **Hard:** disk use for large outputs (builds, videos); a cap that refuses big files or a second path for them; opening a thread's file edits a copy, not the real file, which is wrong for work in a repo; purge and sync work (`check-on-real-data`).
- **Undo cost:** medium: a new store with retention.
- **Depends on:** the person preferring durability over editing the real file.

### D. The service resolves paths in the finished reply

No tool. When a turn ends, the service finds paths in the reply text, resolves them against the thread's folder or the bot's files folder, and stores the ones that exist as records.

- **Easy:** works with every model's habits and with no new tool.
- **Hard:** still guesses which words are paths; cannot tell "here is your file" from "I edited `src/a.ts`"; turns every mentioned file into a chip.
- **Undo cost:** low.
- **Depends on:** path detection being accurate enough. It is what #615 does for links in prose; it does not give a deliberate hand-over.

## 4. Facts the recommendation rests on

All were checked by reading master; none needed a spike.

- **F1.** Mousse tools reach every runtime in threads and bots: `publish_applet` is offered to both (`BOT_APPLET_TOOL` in `src/shared/bots/personal/manifest.ts`, `PUBLISH_APPLET_TOOL` in `appTools/applets.ts`).
- **F2.** A tool call can be tied to the finished reply of its turn: `stagedApplets` and `publishAppletPresentation` in `OrchestratorService.ts`.
- **F3.** A bot's tool output can reach the activation's next chat message as files, including work threads: `keepToolImages` / `takeToolImages`, `workMedia`.
- **F4.** Another device already reads any file in a bot's files folder in pages (`bots.chat.file`, `readBotFilePage`), and a remote thread reply's picture file by its reply (`thread.replyImage`, `fileService.readAssetRange`).
- **F5.** A bot's scratch folder is removed after its activation, so a bot's handed file outside its files folder must be copied to last.

Not checked: how each runtime's model takes to a new tool in practice (needs real turns, see the proof plan).

## 5. Recommendation: option B

### The record

One browser-safe type in `src/shared/handedFiles.ts`:

```ts
interface HandedFile {
  id: string          // hf_<uuid>, unique in its thread or bot chat
  name: string        // what the chip reads: the file's name, or a short label the model gave
  path: string        // full path on the computer that ran the turn (a bot's: inside its files folder)
  size: number
  modifiedAt: string  // with size, the fingerprint a read checks
  type: 'image' | 'pdf' | 'text' | 'document' | 'other'  // by first bytes, then extension; SVG is 'text'
  caption?: string    // at most 120 characters
}
```

- **Thread:** `ChatMessage.handedFiles?: HandedFile[]` on the turn's final assistant row, next to `presentationParts`.
- **Bot:** the chat row's existing `attachments` (`{ name, path }`), which already reach older apps, other devices and the journal. Slice 2 keeps them as `{ name, path }` only, so a bot's caption is not shown yet; `size`, `type` and `caption` can be added later as optional fields that older apps ignore.

At most 10 handed files per message (`MAX_BOT_CHAT_ATTACHMENTS`), counting a bot's tool pictures.

### The tool

`files_attach { files: [{ path, name?, caption? }] }`, 1–10 items, offered to threads and bots. The name follows `<resource>_<action>` and the bot `files_*` family (docs/plans/tool-api.md).

Checks, per file, in the service:
- A full path; a relative path is read from the thread's folder (a bot's: its files folder).
- It exists, it is a regular file (a folder is refused: "attach the files in it"), and it can be opened for reading.
- **Bot:** the turn's file check allows reading it (the same check `files_read` uses, `BotAuthority.files`). A file outside the files folder is copied to `<files folder>/sent/<date>/<name>` (no overwrite, " (2)" on a clash, as `copyBotAttachments` does), at most `MAX_BOT_CHAT_ATTACHMENT_BYTES` (50 MB); the record names the copy.
- **Thread:** no extra check beyond what the service can read; the thread's agent can already read and print the same file with its own tools.
- Room left on the message.

Answer: `{ attached: [{ id, name, size }], refused: [{ path, reason }] }` plus one line: "Shown to the person under your reply. Refer to them by name; don't paste their paths." Retries dedupe by the call's key (tool-api.md "Retry").

### Thread pipeline

1. The tool stages records for the turn through a new `AppToolTurn.onAttachFiles`, as `onPublishApplet` stages applets.
2. The tool step in the transcript draws the chips from the tool's answer at once, so the person sees them while the turn runs.
3. When the turn ends, the orchestrator writes the staged records to the final assistant row. A turn that ends with no reply row (a Stop before any text) gets a row of its own with no text and the files, so rule 3 holds.
4. A subagent's result notice lists its handed files by name and path, so a parent can hand them on with `files_attach`.
5. Forks and handoffs copy the field with the message. The copies are in the thread's own folder (`shown-files/<hash>/<name>`, named by the record's `kept`), so they go wherever it goes. A fork gets its own, as [the plan](binary-attachments.md) says.

### Bot pipeline

1. The tool keeps records for the activation, as `keepToolImages` does, and the generalised `takeToolFiles` (today `takeToolImages`) gives them to the activation's next message, including a dispatch's reply and a question's bubble.
2. A work thread's handed files reach the bot's reply as its pictures do (`workMedia`).
3. The journal already names a row's files (`filesOf`), so the bot's memory, search and Forget see them.
4. Clearing or deleting the chat removes `sent/` copies with the files folder rules that exist.

### Reading from another computer

- **Bot:** unchanged. Every handed file is in the files folder, so `bots.chat.file` reads it, with the access gate it has.
- **Thread:** a new routed read, `thread.handedFile { threadId, messageId, fileId, offset, length }`. It reads the message (loaded or from the thread database, as `thread.replyImage` does), finds the record, checks the real path and fingerprint, reads a piece through `fileService.readAssetRange`, and reads the message again after the piece, so a deleted thread hands nothing over. Same piece size as other remote reads; the 25 MB limit was later moved to the viewing window (see "Opening like a local file" below). A file whose fingerprint changed is read from the thread's copy.
- As built (slice 4): the record also keeps `realPath`, where its path led when it was handed; a read does not follow the path once it leads elsewhere, which catches a folder on the way swapped for a link as well as the file itself. The read is its own code rather than `fileService.readAssetRange`, which takes only preview types; it still applies the routed guard. A second read, `thread.handedFileStates { threadId, messageId }`, says for every file of one reply whether it can be opened, and to a window of the thread's own computer where, so chips ask once per reply. A piece read from the copy names the write time the original had, so a read under way when the original changes goes on as the same version.
- A viewer from before this change does not show thread chips; the reply's words still stand. Known limit until it updates, as with web pictures.
- Opening like a local file: the viewing window copies a remote handed file whole into the same local cache as a remote thread's attached files (`src/main/ipc/remoteAttachments.ts`, by reply and file id), at most 25 MiB, and opens the copy as the Files panel would: a video plays in the chat's video player, Markdown renders and code shows in the code editor. Save as… does not go through the copy: it reads the file from its computer a piece at a time and writes each piece to disk, so it has no 25 MiB limit. The thread's computer reads a handed file over 25 MiB only in pieces of at most 1 MiB, as Save as… asks for them, and still refuses a whole-file preview of one (a window from before this change asks in 8 MiB pieces). A piece of a file written to while it is read is refused, so no piece mixes two versions. Save as… compares the bytes it wrote with the preview's when the preview read them (a hash), not only the size and write time. A thread's computer from before this change still refuses one, and Save as… says to update Mousse there.

### Window

- One `HandedFileChip` component, used by thread replies, bot messages (replacing `BotOtherFiles` pills for the bot's own files) and the tool step. A picture shows through the existing picture paths (`BotReplyMedia` for bots; `MessageImage` for threads).
- **Opening is chosen by the host, not by a window event.** Each surface provides a `HandedFilesHost` by context, as `BotFilesContext` does today:
  - thread: opens in that thread's Files panel (local), or a read-only viewer fed by `thread.handedFile` (remote);
  - bot chat: the existing `BotFilesHost.open`;
  - Chats: a read-only viewer in place.
  None of them switch sidebar mode or the active thread (rule 4).
- State per chip: ready, no longer there, too large to open here ("Open it on <computer>"), or failed with a reason. A stat on show is batched and never blocks drawing the message.
- Right-click: Open, Show in folder (this computer only), Save as…, Copy path. Keyboard and accessible name: "File report.pdf, 2.1 MB".

### Guidance

- The thread instructions (`src/mms/run/mcp/instructions.ts`) and bot instructions (`src/mms/bots/instructions.ts`) get one line: "To give the person a file you made or found, call files_attach; don't write its path as a link."
- Text links stay as they are for code references (`src/a.ts:12`) and older replies. The path rescue in `botPaths.ts` stays until handed files are used widely; removing it is its own later slice, decided on real use.

### Taken from the other options

- From C: a bot's handed file is copied into a place Mousse keeps (its files folder), because that is where a bot's files already live and its devices read them.
- From A: the opener chooses its surface from where it is drawn. That also helps text links, and slice 3 applies it to them.

### What would make it worth revisiting

- People lose files they were handed because worktrees are removed: then add copies for threads (option C, for threads only).
- Models keep writing paths instead of calling the tool: then add D on top, turning checked paths in the finished reply into records.
- The phone app shows chats: it reads through the same routes.

## 6. Work in flight

- **#2682** (merged) fixed bot path parsing and kept bot file links inside the bot view. This design builds on it and later retires most of that parsing.
- **#2684** (merged) sends owner chat images to bots inline. Inbound, not overlapping.
- **Issue #615** (open) links paths typed in prose. Complementary: it is how text paths behave; this design is how a deliberate hand-over behaves. The host-chosen opener (slice 3) is shared ground; whoever lands second reuses it.
- **Branches `issue-2202-bounded-attachment-transfer` and `stage6-attachments-receiver`** move uploads to another computer onto the bulk lane. Upload direction only. A later version of `thread.handedFile` could read on the bulk lane once that lands.
- **Work on owner images sent to bots** (`botChatAttachments`) is inbound and does not change `attachments` on the bot's own rows.
- `scripts/related-work.mjs` ran at `fb14a9e`; the open PRs touching the planned paths (#2576, #2575, #871) touch unrelated lines. Two broad term searches were cut at 300 closed PRs; narrower terms found no tool for handing files.

## 7. Open questions for the person

Slice 1 builds the recommended answers to 1, 2 and 4, and slice 2 the answer to 3 (50 MB); each can still change.

1. **Live file or copy, for threads?** Recommended: point at the live file, so edits show and the Files panel edits the real file; a removed worktree then means "No longer there". The other choice is a copy per hand-over (more disk, never lost). Decided later: both. The live file opens while it is unchanged, else the copy.
2. **Folders.** Recommended: not in the first version (a folder opens in Files or Show in folder only). Say if models should hand folders.
3. **Size cap for a bot's copy.** Recommended: 50 MB, as owner attachments to bots. Larger files are refused with the reason, and the bot says where the file is in words.
4. **Tool name.** `files_attach` is proposed. `files_share` and `send_file` were considered.

## 8. Slices

Each slice is one PR that merges alone and leaves master working. No slice is stacked on another: each branches from master once the slices it depends on have merged. The design doc lands with slice 1.

| # | Slice | Depends on | Files | Verified by |
|---|---|---|---|---|
| 1 | **Threads on this computer (thin slice).** `files_attach` for thread turns; the turn stages records and its last reply keeps them as `handedFiles` however the turn ends; chips under the reply open the file in that thread's Files panel, with Show in folder and Copy path on right-click. Bots never hold the tool yet. | — | `src/shared/handedFiles.ts`, `src/mms/handedFiles/attach.ts`, `src/mms/run/mcp/appTools/handedFiles.ts`, `appTools/index.ts`, `appTools/types.ts`, `OrchestratorService.ts`, `shared/types.ts`, `renderer/components/handedFiles/`, `mousseToUI.ts`, `message-list.tsx`, `assistant-blocks.ts`, `appStore.ts`, `mousse-tools.ts` | `tests/handedFiles.test.ts` (the check, as a table), `tests/run/appToolHandedFiles.test.ts` (a vendor turn calls the tool over MCP; the reply row holds the files; a failed turn still shows them), `tests/renderer/handedFileChips.test.ts` (the transcript shows chips; a click opens the file for that thread); tool-list snapshots |
| 2 | **Bots.** `files_attach` for a bot's main turns and work: the bot's file check, a copy into `sent/<date>/` for a file outside the files folder, `takeToolFiles` (today `takeToolImages`) on the activation's next message, and clickable chips replacing the `BotOtherFiles` pills for the bot's own files. Other devices read them through `bots.chat.file` as they are. | 1 | `src/mms/bots/chat/toolImages.ts`, `projection.ts`, `bots/grants/compile.ts`, `shared/bots/personal/manifest.ts`, `appTools/handedFiles.ts`, `renderer/components/bots/BotImages.tsx` | A bot engine test hands a file from the scratch folder and one from an allowed folder (copied, on the row's `attachments`) and is refused one outside them; a bot chat renderer test clicks the chip |
| 3 | **Opening where the chip is.** A `HandedFilesHost` per surface (thread, bot chat, Chats); handed-file chips and text file links both open through it, so no file click switches the sidebar or the active thread. | 1 (2 for the bot host; it can land before 2 with the thread and Chats hosts only) | `renderer/utils/chatLinks.ts`, `renderer/components/handedFiles/`, `markdown.tsx`, `BotChatView.tsx`, `botFilesHost.ts` | Renderer tests: a click in a thread, a bot chat and Chats opens in place, and the sidebar mode stays |
| 4 | **Threads of another computer.** `thread.handedFile { threadId, messageId, fileId, offset, length }`, gated by the stored reply, checked against the record; a read-only viewer and Save as… for remote chips; "Changed since" and "No longer there" states for every chip. | 1 | `src/mms/protocol/handlers.ts`, `gitAccess.ts`, `shared/bridge/routed.ts`, `renderer/components/handedFiles/` | A handler test reads a handed file by reply and id, refuses an id the reply doesn't hold, refuses a swapped link and reports a gone file. Not checked without a second computer: the flow across two machines, run by hand before merge |
| 5 | **Guidance and notices.** One instruction line for threads and bots; a subagent's result notice names its handed files so a parent can hand them on; the tool step shows the chips while the turn runs. | 1 (2 for the bot line) | `src/mms/run/mcp/instructions.ts`, `src/mms/bots/instructions.ts`, subagent notice code, the `files_attach` tool row | Guidance snapshot tests; a notice test |
| 6 | **Later, on real use.** Retire most of the path rescue in `botPaths.ts`; option D if models keep writing paths; copies for threads if handed files go missing with worktrees. | 2–5 | — | Decided then |

Once slice 1 merges, slices 2 and 4 share no files and can run side by side. Slices 3 and 4 both change the chip component, so one follows the other; 5 follows 1 and 2.

Not checked anywhere without real models: whether each runtime (Claude, Codex, Pi, OpenCode, Gemini) calls the tool when asked to hand a file. Try one real turn per runtime after slice 5.
