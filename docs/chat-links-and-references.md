# Chat links and references

## File links emitted by agents

Use this canonical Markdown target to open a file in Mousse's **Files** view:

```text
mousse-file://open?path=<URL-encoded-path>&line=<1-based-line>&column=<1-based-column>
```

Example:

```markdown
[Open the parser](mousse-file://open?path=C%3A%5Cwork%5Capp%5Csrc%5Cparser.ts&line=42&column=7)
```

`line` and `column` are optional. Paths may be absolute Windows/POSIX paths or paths relative to the active project. Mousse also recognizes common agent output such as `src/parser.ts#L42C7` and `C:\work\app\src\parser.ts:42:7`. File activation is delivered through:

```ts
window.dispatchEvent(new CustomEvent('mousse:open-file', {
  detail: { path, line, column, threadId, projectId }
}))
```

## Thread links

A link to a Mousse thread uses this target:

```text
mousse://thread/<threadId>
mousse://thread/<node>:<threadId>
```

The second form names a thread of another of the user's computers by its node id (`nod_…`) and its id there, as the merged lists do (`src/shared/threadRef.ts`). `parseThreadLink` in `src/shared/threadLink.ts` is the one parser. The thread tools (`thread_create`, `thread_list`, `thread_search`, …) return the link as `link`, so an agent can put it in its reply, bare, as `<…>` or as `[text](mousse://thread/<id>)`. On a computer that has another of the user's computers, a link to a thread of its own carries its own node too, so it still names that thread when it is pasted on another computer; the computer it names reads it as its own plain id (the thread tools, a chip, a click). A link that names a computer keeps it in every message, queued message, reply and run result that crosses to another computer, whichever computer it names; only a plain link is qualified on the way, with the computer that wrote it (`src/shared/bridge/routedIds.ts`). In a message sent from here, a plain link to a thread here becomes `cmp_<this computer>:<id>` for a computer paired on the new networking, which names this one by an id of its own, and `<node>:<id>` for one of the old networking (`outgoingThreadId`); a link whose id no thread here has stays as written. The threads a message references (its references block and "Thread ID" lines) are named the same way.

`thread_read` takes the link as well as the id. A plain id that no thread here has, from a thread that is not private, is looked up in the lists the user's other computers share with this one (`MergedLists.locate`; no computer is asked): a plain link written before links carried their computer is read on the computer that lists it, through the same checks as its qualified id. It is looked up only once the call may read threads at all (a bot's grant allows `thread_read`; never a definition's run). A thread here always wins, a private one too; a link or id that names this computer stays here, whatever another computer lists; an id two computers list is refused with both only where the checks would refuse it for not being here; and an id no computer lists is refused in the same words as a thread here the caller may not read. That computer answers alike for a thread it never had, one it keeps private and one deleted there, so its refusal is `remote_thread_not_found`. For a thread this computer launched there it is `remote_thread_gone`: no longer shared, deleted there or made private, which this computer cannot tell apart; a watch on it ends, and says so in those words.

An agent's reply (a thread's or a bot's), and a person's sent message, draws every thread link as a chip in place, in the flow of the text: the thread's title (or the link's own text, when it has some), and its live status from the thread list (Working, Waiting, Needs you, Paused, Done, Archived; nothing for a quiet thread). A click switches the main view to that thread in the same window; the window's thread history records the switch, so Back returns to the thread with the chip. The chip also says when the thread cannot be reached. One this window does not list says why, and a click repeats it in a toast instead of opening anything; a listed thread whose computer is not connected still opens, as its sidebar row does, with what it last said:

| The window | The chip says |
|---|---|
| Lists the thread | Its title and status |
| Lists it, but its computer is not connected, or stopped sharing its threads | Its title, and "<computer> is offline" or "is not sharing" |
| Does not list it, and the id names a computer that is not connected (or unknown), or stopped sharing | "A thread on another computer", and why |
| Does not list it otherwise | "A thread", struck through, "Deleted" |

Only links become chips, including a thread link alone inside inline code. A thread id written in prose, a code block, or inline code with other text around the link stays text.

When an agent starts a thread with `thread_create`, Mousse writes a note in the agent's thread's record with a `launchedThread` field (`ChatMessage.launchedThread`): the new thread, and the model, mode and place it chose. The chat does not show the note, because the agent's reply names and links the new thread; agents that read the thread (`thread_read`) see it. The new thread shows "Started by an agent in «title»" at its top (`ThreadStartedByBar`), whose title opens the launching thread; a launcher that is no longer listed is named without a link.

HTTP(S) links open in a new Mousse built-in browser tab. Unsafe and unsupported schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `mailto:`, and `tel:`) are not navigated.

## Drag references

Internal drag sources use MIME type `application/x-mousse-reference` with JSON:

```ts
{
  kind: 'file' | 'project' | 'thread' | 'terminal' | 'browser' | 'agent',
  title: string,
  path?: string,
  threadId?: string,
  projectId?: string,
  tabId?: string,       // terminal/browser tab
  sessionId?: string,   // terminal/agent PTY
  url?: string,         // browser (HTTP(S) or about:blank)
  agentId?: string,
  cwd?: string,
  // metadataPath is daemon-produced; drag sources must not fabricate it
}
```

The composer validates this untrusted payload, displays a removable blue titled link, and permits an attachment-only send. References are persisted per profile/thread. Sent messages contain a hidden, reconstructable reference block plus human-readable path/session context for the model.

Project/thread references are resolved in the daemon for the active profile with `ChatReferenceMetadataResolver`: a thread reference gets the thread's live title and no file path; a project reference points to the active profile's actual `projects.json`. A thread of another computer (a qualified id) is not resolved here. Renderer code must not infer profile storage paths. The composer resolves these references before attachment and again before send; a profile/thread change invalidates an in-flight result.

## Thread references

Right-click a thread wherever it shows (a sidebar row, a Nest row, a subagent card, a thread chip, a thread a bot started) and choose **Copy reference**: it copies the thread's link, `mousse://thread/<id>` (with `<node>:` for a thread of another computer, and for a thread of this one while the user has another computer). Pasting it into a composer shows the thread's chip at the caret, in the line being typed: its title, a status dot, and "· <computer>" for a thread of another computer. A click opens the thread; the × on hover, or Backspace after it, removes it. A link typed and followed by a space or new line, dropped, or in a draft that opens gets the chip too; a thread this computer does not list stays link text. The text box holds a stand-in token for the chip (`src/renderer/lib/composerThreadChips.ts`), the same glyphs the input backdrop draws as the chip, so the caret, selection, undo and input methods stay the text box's own; the sent text, a copied selection and the bot chat's send get the exact link back. The sent message draws it as the thread's chip in place (`promptSegments`), and the agent gets the link in the text and reads it with its thread tools. Dragging a sidebar thread onto the composer adds a thread pill instead.

Typing `#` in an agent thread's or a bot chat's composer (at the start of the text, or after a space or an opening bracket or quote) lists the owner's threads by title in the same list `@` uses (`src/renderer/lib/threadTags.ts`). The threads the window lists show at once, every computer's, then a title-only search (`threads.search` with `titlesOnly`) adds older and archived ones from this computer and from each other computer that answers within 2 seconds; the line under the rows names the computers not searched ("Not searched: Laptop (offline)"). Each row reads "<project> · <computer>" with "Archived", "offline" or "not sharing" at the end; a thread on an offline computer is still picked. A thread the chat may not point at is greyed with why: a private thread from a shared thread or a bot chat, and, from a private thread, a thread of another computer. A pick leaves the same chip a pasted link makes, with a link that carries the thread's computer, as one edit undo takes back. An issue number (`#123`), a colour (`#fff`), a heading (`# Title`), `C#`, `page#top` and anything in code never open the list. Agents and bots are told to pass the id in the link to `thread_read` as it is (`THREAD_TAG_GUIDANCE` in `src/shared/threadLink.ts`).

The agent gets the thread by reference, never its transcript. In a thread chat, a pill goes into the message's `[Mousse references]` block as the thread's title, `Link` and `Thread ID`, and a line telling the agent to read it with `thread_read`, as far as the request needs:

| `thread_read` view | Holds |
|---|---|
| `summary` | Title, project, model, status, when its last turn completed, its linked pull request, how many messages; none of its content |
| `recent` | Its last turns (3 by default, `turns` up to 10): each prompt, one line per step before the final answer, and the final answer, trimmed; `fromIndex` says where to page the full messages from |
| `messages` | The full transcript, paged |

In a bot chat, a pasted link shows as its chip where it was pasted and is sent as the link there, and each pill is sent as the thread's link on a line of its own, which the chat draws as the thread's chip; the bot reads it the same way with "use your threads", and asks for that permission without it. A bot of another computer takes no pills: a thread dragged onto its composer goes into the text as its link's chip, as a `#` pick leaves it, with this computer's node, so that computer finds it (`dropThreadsAsLinks`).

In a bot of another computer's message, a plain link is read as that computer's thread, unless this window lists no thread of that computer by the id but lists one elsewhere (here, or on a third computer), which it then names: a bot also writes the plain id of a thread it read on another computer (`chatThreadId` in `src/renderer/components/bots/BotFiles.tsx`). The Open of a step that names a thread follows the same rule.

The usual reach applies to every view. A private thread can be referenced only from a private thread, and a bot is never given a private thread; the composer refuses one with one line, and a refused paste is not inserted (`pastedThreadRefusal`). A bot reads a subagent as far as it reaches the thread that started it. A thread of another computer is read there, as that computer allows.

Pill activation is resource-first: projects open the Files view, threads select their chat, terminals select their owning thread/view/session, agent references (from older versions) open their owning thread, browser references open an internal browser tab, and only file references dispatch `mousse:open-file`.

## Where a quote is from

Text selected in a thread and replied to goes in the message as a Markdown quote. When the composer knows where it was selected, the message ends with a `[Mousse references]` block of its own with no references in it (`quoteSourcesNote`, `src/shared/quoteSources.ts`). It gives the agent one line for each quote: the message id, the UTF-16 range in that message's text as shown, and up to 80 characters shown on either side. So the same words quoted from two places are not the same to the agent. Every app hides the block, as it does any other.

- A quote with no known place is told nothing of, never a guess: one typed by hand, one from another thread, or one whose words the message quotes more often than the composer had pills for.
- A quote answered with (Reply on a whole message) is told by its message id.
- An answer to an agent's question, and a slash command, go without the note.
- Drafts keep the selected words and range. Neighbouring words stay in memory and are absent after a reload.
- The computer running the thread hides the note from queue readers. It keeps the note on edit only while the quotes stay the same. Remote senders omit the note unless that computer offers `queue.edit` version 3 or later.
- Search index version 3 rebuilds older caches that may contain a note.
- Bots get the same lines through `bots.chat.send` instead (`docs/bots.md`, Replies).
