# Files and pictures in chats last

Tracking issue: #2885. This replaces an earlier design here (attachments as raw bytes everywhere, a new thread format and named references to one store). What it drops and what may come later is at the end.

## The problem

A message names a file by its path. When the path is in the temporary folder, or the original is moved, changed or deleted, the file is gone from the chat. That happened to files a person pasted or picked, files another device sent, files an agent handed over, and pictures a reply showed.

## The rule

A file that is part of a chat is copied into that thread's own folder before the chat goes on, and the chat uses the copy.

The copy goes wherever the thread's folder goes: into the trash, back, or away for good. So no list of who uses a file is needed, and no cleanup job that could delete one by mistake: only the person removes them, from archived threads. The cost is that the same file in two threads is stored twice.

- **A person's files** are in `<thread folder>/sent-files/mousse-attachments/<threadId>/<hash>-<name>`.
- **An agent's files** and the pictures its replies show are in `<thread folder>/shown-files/<hash>/<name>`, never changed afterwards.
- **Your other computers** read these copies from the computer that runs the thread, for as long as it lets them. What they keep of them is only to show them sooner, so letting go of it loses nothing.
- One function copies (`src/mms/threadFiles/keepCopy.ts`). It follows links once, opens that one file, and copies what it opened. The copy is on the disk before it gets its name, and before the message is sent. The name comes from the bytes, so a message sent again has the same text.
- **Not copied:** a file in the folder the thread works in, when a person attaches it (the agent is to change the real one); a file in a folder of sign-ins and keys (`sensitiveFolders.ts`); a file over 200 MB; any file when the disk would have less than 1 GB free. These stay a link to the original.
- **Who may:** a path becomes a copy only when a window on this computer asks for that file (`thread.keepFile`). The text of a message never makes Mousse read a file, but for one already in the thread's own folder, when the thread is forked. So another device, the CLI or an agent can name any path and gets nothing.
- The temporary folder is only where a pasted file waits until its message is sent.

## Slices

One pull request each, in this order.

1. **A person's files last.** Pasted, picked, dropped, or sent from another device.
2. **Handed files last.** `files_attach` answers once the copies are on disk, files in the project included, since worktrees go. A click opens the original while it is unchanged, or as the person last saved it in Files, and the kept copy after that, read-only and with no words about it. A file that was too large and is gone says so. Another device is refused what it was refused before: such a file has no copy.
3. **Pictures in replies last.** A picture a reply shows by its path is copied when that block of reply text is complete, so normally before the agent's next command (`shownPictures.ts`). The turn's end waits for the copies, at most 10 seconds. It must be a picture by its bytes, up to 25 MB. The reply records it (`ChatMessage.shownPictures`) as it records a handed file, and it is read by the same rules (`thread.replyImage`), here and from another computer. So a reply keeps showing the picture as it was, also when the agent draws a new one at the same path. A bot's thread keeps none: its chat is where its pictures show. The chat's message keeps them in the bot's files folder the same way (`shown-files/<hash>/<name>`, `keptPictures.ts`), its galleries' too, and names the copy in place of the file.
4. **Forks.** A fork, and a side chat, gets its own copies while it is made (`forkThreadFiles`), so deleting either thread takes nothing from the other. An agent's file never changes, so it is hard-linked, which takes no space, and copied where the disk can't link. A person's file is copied, since either thread's agent may change its own, and the fork's messages name the copy. Without room for the copy they keep naming the source's. The fork's first turn is handed the fork's own messages. Two cases still name the other thread's files to the agent: a provider session that was branched, and work merged back from a fork.
5. **Storage page.** Settings → Storage → Disk usage, by kind, has a row for what these files take ("Files in threads"), and removes them from archived threads and their subagents after a question (`archivedFiles.ts`). An empty file named `removed` stays in the folder, so the tiles of these files say "Removed to free space", here and on another device. These stay: a file put there after its thread was archived (its message is being sent), and one a fork that is not archived is linked to, which would free nothing.

## Dropped from the earlier design

Pictures already rest as raw bytes in `blobs/`, and large files from a phone already travel raw. So these are not needed: a third thread format, `AttachmentRef` references in messages, named clones of blobs, blob cleanup across every store, and adapters for older versions. A thread database marked format 3 is still refused; nothing writes one.

## Left for later

Sending pictures between devices as raw bytes instead of base64, and thumbnails. Only if measured transfers are slow.
