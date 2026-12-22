# Group channels in desktop Chats

Open **Chats** in a profile already enrolled in a Group. Expand its name under
**Groups** and select a channel. The name and info buttons open the Group and
channel details. **Refresh Groups** reloads membership, channels and unread counts.

The desktop checks for Group support when Chats first appears. The client must
support all five operations (`groups.list`, `groups.info`, `groups.channels.info`,
`groups.open` and `groups.send`). The existing local chats and **Open a Space**
remain available without enrollment. Local group creation stays separate.
Enrollment, invitations, Group settings changes and bot commands are outside
this adapter.

## Reading and sending

- The channel opens at the latest page of up to 12 messages. **Refresh messages**
  checks for newer messages after the last confirmed sequence. Use it to see
  changes made elsewhere. The current view keeps up to 240 messages. Older
  history cannot be requested through this interface.
- If a refresh cannot cover the gap, the existing messages stay visible.
  **Show latest** explicitly starts over at the latest page.
- Send plain text with Enter or the send button. Shift+Enter adds a line break.
  Messages must fit in 16 KiB of UTF-8 and contain at least one character
  outside Unicode White_Space. Valid text is sent without trimming or normalization.
  Admin-only channels hide the composer for members.
- **Refresh Groups** and switching channels keep unsent drafts in memory for
  the same window, profile, Group, member and channel. Losing access or posting
  rights clears the affected draft. Restoring access does not bring it back.
  Sending moves the text out of the draft and into the pending message.
- When delivery is uncertain, **Retry send** reuses the original text, channel
  and message ID. Reconnecting does not send anything. **Dismiss** forgets the
  local retry and cannot retract a message that already arrived.
- The retry is held in memory for this window, profile, membership and channel.
  A profile switch or window close ends that recovery. Reconnecting reloads
  access before showing the channel again.

## What a bot can use in a Group

Each of your bots starts with no tools in a Group. **Group info > Your bots here > Tools** lets you switch on, for that Group only:

- **Web**: search and open pages.
- **Folders**: read the folders you allowed the bot one by one. Never its own files folder, which holds files from your private chat with it, and not offered to a bot that may use the whole computer.
- **A connected app**: read it. Only tools the app itself marks as read-only work there. Any other, and any that asks you first, is refused, and an app that marks none is not listed.

Only what the bot may already use is listed, and only on the computer it lives on. The choice is kept in `groups/bot-bindings.json` and read again at every call (`BotEngine.groupHolds`), so switching a tool off, taking a person off, or removing the bot stops the next call of an answer already being written. Threads, memory, secrets, jobs, commands, the browser and asking you for permission are never available in a Group.

## Checking the integration

Use a disposable enrolled profile with a compatible native client and a second
unenrolled profile. In the first, open a restricted channel and send a unique
line. Confirm it appears once on a second client after refresh. Interrupt a
send after acceptance and before its receipt, reconnect, then retry manually.
Check the same message appears only once. Switch profiles during a read and
check that the other profile shows only its own chats. Repeat after removing
channel access and confirm the restricted history stays hidden.
