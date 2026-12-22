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

- The channel opens at the latest page of up to 12 messages and keeps itself up to
  date; there is nothing to press. Live updates bring new messages. While they do
  not cover the channel it is read again every 10 seconds, and after a failed read
  again with growing pauses of up to 30 seconds. The current view keeps up to 240
  messages. Older history cannot be requested through this interface.
- When more is new than one page holds, the channel starts over at the latest page.
- New messages scroll into view only at the end of the channel, or after sending one.
  Otherwise the message being read stays in place.
- Send plain text with Enter or the send button. Shift+Enter adds a line break.
  Messages must fit in 16 KiB of UTF-8 and contain at least one character
  outside Unicode White_Space. Valid text is sent without trimming or normalization.
  Admin-only channels hide the composer for members. Groups carry no files yet.
- **Refresh Groups** and switching channels keep unsent drafts in memory for
  the same window, profile, Group, member and channel. Losing access or posting
  rights clears the affected draft. Restoring access does not bring it back.
- A sent message shows in the channel at once and leaves the composer free for the
  next one. The outbox (`src/renderer/stores/groupOutbox.ts`) delivers each
  channel's messages in order, one at a time, also after switching channels.
- A small clock in the bubble's corner shows that a message is on its way, as in bot
  chats. It goes when the server confirms the message. When an attempt gets no clear
  answer it is repeated quietly for about 30 seconds. Every attempt uses the same
  message ID, which the Group's client answers with the first receipt, so a message
  is never sent twice.
- A refused message, or one those attempts could not deliver, says **Not sent**, or
  **May not have been sent** when an attempt could have arrived. **Retry** sends the
  same message again. **Remove** takes it off the screen and cannot retract one that
  arrived.
- After a disconnect, a restart of the Group's client or an account change, nothing is
  sent until the Groups were listed again. Messages for a channel that list leaves out
  wait, and go out only if it is listed again in time. Each window has to list them itself.
  A message given up in a channel that is not open shows a notice.
- The server's copy replaces the message by its ID from the receipt. Read back before
  the receipt, it is matched by its text, sender and a later sequence than when it was
  written, for display only: the message still counts as unconfirmed, and one that failed
  is always shown.
- The outbox is held in memory for this window and profile and is never written to
  disk. Closing the window with a message still on its way asks once to close again;
  closing then loses it. After a switch to another profile its messages wait in memory
  until this window is back in the profile. After 30 seconds they need **Retry**.
- The Group's client (mousse-spaces) keeps its own copy of each message it is given, so
  that a repeated ID gets the first receipt. This copy is on disk in the profile.

## Checking the integration

Use a disposable enrolled profile with a compatible native client and a second
unenrolled profile. In the first, open a restricted channel and send a unique
line. Confirm it appears once on a second client after refresh. Interrupt a
send after acceptance and before its receipt, and reconnect.
Check the same message appears only once. Switch profiles during a read and
check that the other profile shows only its own chats. Repeat after removing
channel access and confirm the restricted history stays hidden.
