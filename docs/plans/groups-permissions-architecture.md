# Groups: who can ask, who can read, and what bots may share

**Status:** proposed on 28 December 2026. Nothing here is agreed, built or verified. Until it is adopted, [Groups: where a team works](groups-where-teams-work.md) stands as written. That document is called the **base plan** here.

**What this changes:** personal bots can join a Group again, by choice. Any question can be asked privately. A bot's abilities are given to Everyone, to roles or to single people, and Mousse checks them in code. [Section 15](#15-what-this-replaces-in-the-base-plan) lists every decision in the base plan that this would replace. All others stay.

## 1. Who it is for

A Group is private, like a WhatsApp group. People get in with an invitation. There is no public directory, no search for Groups and no join button for strangers. Inside a Group, messages are open to its members unless somebody chooses otherwise.

It serves the same people as the base plan: teams of up to about 20, and also households, classes and one person with a few bots. They should not need an administrator. Section 2 tests the design on ten such Groups.

Four words are used throughout:

| Word | Meaning |
|---|---|
| **Audience** | Everyone who can read a conversation, named on screen |
| **Role** | A named set of people, such as Design. Roles have no order, can overlap, and include nothing by themselves |
| **Right** | Permission for Everyone, a role or a person to use one ability of one bot |
| **Private conversation** | Messages in the Group with a smaller audience, encrypted for that audience only |

## 2. Ten Groups

These are design judgments, not measurements. **Unrestricted** means one bot that has everything its owner has and answers anyone where they ask. **Proposed** assumes everything in this document is built and passes its checks. Neither describes the app today.

| Group | Example | Unrestricted | Proposed | Everyday effort | What remains |
|---|---|---|---|---|---|
| **Solo entrepreneur** | A founder's bot drafts from private notes. Later an assistant joins | Safe alone. The assistant can then ask for anything in the notes | The assistant reads the channels. Notes and earlier private conversations stay closed | None alone. One sheet when the assistant joins | What the founder wrote in a channel is open to the assistant |
| **Software development team** | Anyone asks about the repository. Only Release may deploy | Anyone can deploy, and so can a planted line in an issue | A planted line gets a card. Only Release can confirm it | A tap for most actions | Bots with a shell depend on the sandbox |
| **Family** | Everyone sees when a parent is free. Only the other parent sees what the appointment is | A child can ask what the doctor's visit is about | The child gets free times. The bot never receives the title for them | One choice for each ability | The Group owner reads every private conversation, also a teenager's. The screen says so |
| **Friends** | Planning a surprise with "Ask privately" | The plan is in the chat, or the bot tells it when asked | The person it is for sees nothing of it | One tap on the lock | It fails if that person owns the Group or the bot |
| **Students** | Shared notes for all. One student asks about a poor grade | The grade is discussed in front of the class | Notes stay open, the grade is private | One tap on the lock | It can't judge what help the course allows. The Group owner may be a classmate |
| **Small business** | Staff ask about shifts. Only Finance gets supplier prices | Any employee gets the prices by asking | Finance is answered privately under the same question. Others see no answer | Roles to keep right when jobs change | Admins can add themselves to Finance, visibly |
| **Freelancer and clients** | The freelancer's bot offers free times and never client names | One client can learn who the others are | Only free times come out | One Group for each client, so more upkeep | Members see each other. Two clients must not share a Group |
| **Content creators** | An editor gets the draft. Sponsor terms need the creator's OK | The editor can ask for the terms | The creator sees the exact words and files before they go | A card for each new answer from private notes | An approved file can't be called back |
| **Personal productivity** | A travel bot asks the calendar bot for free times | Little to leak, though every bot holds everything | Each bot gets only what it needs | No cards while one person is the only reader | Little is gained until somebody joins |
| **Open-source maintainers** | Maintainers ask about issues. Only Security reads unreleased reports | Any maintainer, or text in an issue, can bring out a report | Security is answered privately. Text from outsiders can't act alone | More cards than elsewhere, as most text is from outsiders | It is a private room, not a public community |

## 3. What people see

### Asking

- **In the open, as now.** Mention a bot in a channel. It answers under the message, for everyone there. The present mention control stays as it is. Reading without a mention, if it is ever offered, changes what a bot reads and never who may use it.
- **With the lock.** The message box has a lock. Closed, it turns the next message into a private conversation: both the question and the replies. The box names the readers before anything is typed: "Only you, Scout, Sam (Scout's owner) and Ana (Group owner)".
- **Ask privately, on any message.** This works on people's messages too. Choose a bot or a person and write. The author of that message isn't told. They see it only if they are in the audience shown, for example as Group owner.
- **When the answer is restricted.** Priya asks in the open for supplier prices, and she may see them. The answer appears in a private conversation under her question. Others see the question and nothing else: no reply count, no "answered privately", no typing dots.

A new message box always starts open. A draft remembers whether it was locked, also on other devices. Unlocking a draft that has words in it asks once: "Everyone in the Group will be able to read this."

### Who can read

Every conversation names its audience at the top. A closed lock never means "only me and the bot", and the words don't suggest it.

| Conversation | Who can read it |
|---|---|
| Channel open to the Group | Everyone in the Group, and people who join later |
| Private channel | Its members, the Group owner, and the owner of each personal bot in it, and people added later |
| Private conversation | Who started it, whom they chose, the Group owner, and the owner of each bot in it |
| Request from one bot to another | The person who asked, both bots' owners, those who run the bots' computers, and the Group owner |
| Approval card | **Only the bot's owner.** Not the Group owner, unless they are the same person |

- **The Group owner reads all conversations in the Group,** including those between two members. Admins don't get this. A person who wants a talk without the Group owner has it outside the Group.
- **A bot's owner reads every conversation in the Group that involves their bot.** Adding Sam's bot to a private channel therefore adds Sam. The dialog says so.
- **Whoever runs a bot's computer can read what that bot reads.** That is its owner, or the people named for a Group computer. They are part of the audience too.
- **A bot reads only the conversations it is in.** It gets no others because its owner can read them. Ana's own bot doesn't see what Ana sees as Group owner.
- Drafts, and results of work on your own machine, are not conversations in the Group until you share them.
- Added people read a private conversation from that moment on. What came before stays closed to them, and the bot no longer uses it there. In channels, new people read earlier messages, as in the base plan.

### Bots

**Group bots** belong to the Group, as in the base plan. **Personal bots** can join when their owner adds them. They are in the same list, with their owner's name. There is no separate place for them.

Adding a personal bot is one sheet:

1. **What can it help with?** A short text for the Group, plus the skills its owner picks. This is how its expertise comes along. The bot's own instructions, memory and files don't.
2. **Who can use it?** One line for each ability: "Answer questions", "See when I'm free", "Create events". Each is Everyone, roles, people or Only me. New abilities start at Only me. Where it isn't Everyone, the line adds that Ana, as Group owner, will read the answers.
3. **Who may ask for an answer from my private notes?** It starts at Nobody. Every such answer needs the owner's OK.

That is all there is to manage: a page of roles, and one sheet for each bot. A role is also a name to mention, so `@design` is one list and not two. The Group owner and admins edit roles, and a small grey line tells the Group. Admins can add themselves to a role, so making somebody admin is a matter of trust. There are no levels, no exceptions, no "deny" and no rules to write.

### The approval card

Sam's bot can use his private memory to propose an answer. Only Sam sees the card, in its place in the conversation:

> **Scout wants to answer Priya**
> "Are you around on Thursday?"
>
> *Yes, from 3 to 5. I'm at the clinic before that.*
> `map.png`, 84 KB
>
> **Who will read this:** Priya, you, Ana (Group owner)
>
> **Reject** · **Allow for Today** · **Allow Once**

It shows the whole message, every file, and the real readers. For a channel it adds "and people who join later". Sam can also choose a smaller audience, which makes a new card. Changing the text makes a new card too.

- **Allow Once** sends exactly this, once.
- **Allow for Today** sends it, and lets the bot repeat this same answer in this same conversation until midnight. It is no wider than that ([section 7](#7-private-memory-and-the-approval)).
- **Reject** sends nothing. Priya isn't told why.

There is no card only when Sam alone can read the answer: a private conversation with nobody else in it, in a Group that Sam owns. The answer then appears there directly, after its readers are checked once more. In a channel there is always a card, because people can join later.

## 4. The rules

These hold in code. A bot being told to follow them doesn't count.

1. A bot is given only what this person may use and this audience may read. What it never received, it can't repeat.
2. A right is checked for the person who asked **and** for every person whose bot passes the request on.
3. A person and their bots count as one when roles are checked. The record still says which of them acted.
4. Being able to read a conversation gives no rights. This includes the Group owner and bot owners.
5. No model and no bot can create, suggest, change or approve a right, a role or an approval.
6. Work that has read private memory can do one thing: give a message to the bot's owner. That is a card, or the answer itself where the owner is the only reader.
7. An approval covers exact content for exact readers. It never changes a right.
8. When Mousse can't establish the present rights or readers, nothing restricted is read or sent.
9. The app shows people outside a private conversation nothing about it, not even that it exists. What they could still infer is in section 12.
10. Reading and acting are separate rights.

## 5. How a request is decided

One function decides, `groups-policy`. It is part of the shared code that desktop, phone and bot computers already have in the base plan (section 11.2). It takes signed state and returns a result. It has no network, database or model.

```ts
type Subject = 'everyone' | { role: RoleId } | { person: PersonId; stay: StayId }  // stay: one membership, from joining to leaving

type Right = {
  id: string; version: number
  bot: BotId; ability: AbilityId; abilityVersion: number
  scope: ResourceId[]            // this calendar, this folder
  to: Subject[]                  // empty: only the owner
  agreed?: StayId[]              // personal bots: who in those roles the owner agreed to
  groupOwner?: PersonId          // personal bots: the Group owner the bot's owner agreed to
  signedBy: DeviceId
}

type Origin = { right: RightId; ability: AbilityId; resource: ResourceId }  // what a restricted fact came from

type Item = { id: string; readers: 'everyone' | StayId[]; from: Origin[] }  // a message, note, file or result

type Request = {
  slip: Slip                     // signed by the asker's device: who, which bot, where, when. No words
  steps: Step[]                  // steering and passing on, each signed and naming the one before
  place: ConversationId; audienceVersion: number
  read: Item[]                   // everything this session has read so far
}

type Next =                      // the one thing it wants to do now
  | { do: 'read'; item: Item } | { do: 'use'; ability: AbilityId; input: unknown }
  | { do: 'draft'; question: MessageVersion } | { do: 'send'; content: Hash; approval?: Approval }
  | { do: 'pass'; to: BotId; ability: AbilityId; input: Hash; confirmed?: Confirmation }
  | { do: 'act'; ability: AbilityId; input: Hash; confirmed?: Confirmation }

type Decision =
  | { do: 'go'; place: ConversationId | 'new private' }
  | { do: 'ask'; approver: PersonId; what: 'answer' | 'action' | 'passing on' }
  | { do: 'hold' } | { do: 'refuse'; code: Code }
```

**Every step** passes these checks in order, and stops at the first failure:

1. **Fresh?** The rights, roles, members and devices are confirmed as current. If not: hold.
2. **Whole?** Every slip and step carries a valid signature and names the one before it. A slip is for one request and can't start a second. For repeating work, the person who set it up signed the schedule, and each run is one request under it. Anything missing or altered: refuse.
3. **Here?** The asker is in the Group and can read the conversation. The bot is in it, and not paused.
4. **Everyone on the way?** The asker, anybody who steered the work, and the owner of each bot that passed it on, holds the right. The owner of the source always does. A Group bot adds no person here, and no right of its own.

**Then it depends on what comes next:**

| Next | Decision |
|---|---|
| **Read** an item, or **use** a reading ability | Find the place. A channel gains readers over time, so it stays the place only if everything read, with this, is open to Everyone or came from that same channel. Otherwise it is a private conversation under the question, or the one it was asked in. Then every reader there must be allowed: for an ability by the right, for an item by its list of readers and by every origin: the right, as it is now, must still cover that ability and that resource for them. This includes bot owners and those who run the computers. The Group owner is, because of their office. For a personal bot's restricted right, that counts only once the bot's owner has agreed to this Group owner |
| **Draft** from private notes | The asker holds the right to ask for one, asked this bot directly, and nobody else steered: go, in a separate session |
| **Send** without private notes | The place and readers are checked again as for a read: go |
| **Send** from private notes | The bot's owner is the only possible reader: go. An approval that matches exactly: go. Otherwise: ask the owner |
| **Pass on** to another bot | The ability is one that bots can ask for. Its receivers are the other bot's owner, everyone who runs its computer, and the Group owner. Refuse if the session has read something restricted that any receiver may not read, checked as for a read. Refuse if it has read a private channel that any receiver isn't in. Otherwise, from a channel open to the Group: go. From anywhere else: ask the asker to confirm the exact input, the bot and its receivers. The confirmation goes with the step, and the other bot's computer refuses without it |
| **Act** | See [section 6](#6-abilities-tools-and-actions). Go, ask for a confirmation, or refuse. A confirmation counts only for the same input, and never in place of a missing right |

**The check comes before the read.** An open answer never contains something restricted that was filtered out later. If the work asks for a restricted source, Mousse moves the work to the private conversation first. What the model wrote so far for the channel is dropped.

**Old messages are checked like any source.** Priya may still read last week's prices after she leaves Finance. The bot may not use them for her. Each message, note, file, search result and saved summary keeps its readers and its origins, and is checked each time it is read. If Sam narrows a right from two calendars to one, results from the other can't be used any more, although the right itself still exists. What a person can scroll back to decides nothing for the bot.

**Checked again** before each source is read, before restricted text goes to a model, before each action and at the moment of sending. The send names the audience version it was made for. The server refuses it when that version is old, and the bot's computer decides again.

### Who holds what

| | Kept by | Signed by |
|---|---|---|
| Roles, and rights to Group bots | The Group's log | Group owner or an admin |
| Rights to a personal bot | The bot owner's private stream and the bot's computer. An asker is told only what they can use | The bot's owner |
| Private memory, sign-ins, sources | The bot's computer | Never sent |
| Approvals | The bot owner's private stream | The bot's owner |

- **Rights only add up.** Somebody in two roles has the rights of both. There is no rule that takes away, so the order never matters.
- **Everyone** means all present and later members. Guests, when they come, are not in it and need a right of their own.
- **Roles that grow.** An admin could add a person to Design and so open Sam's calendar to them. For personal bots, a role therefore covers the people who were in it when Sam chose it. When Kim joins Design, Sam gets one line: "Kim joined Design. Let them use what Design can use with Scout?" Until then the answer is no. Leaving a role works at once, and somebody who comes back needs Sam's yes again. For Group bots, roles simply follow.
- **Leaving the Group ends every right given to that person by name,** and their roles, for Group bots too. Coming back is a new membership and starts with what Everyone has.
- **Changes need a person.** A change to a right or role is signed by that person's device after a press in Mousse, with Touch ID or Windows Hello where there is one. No tool, command or automation can do it. The sheet offers fixed presets, never a bot's suggestion.

## 6. Abilities, tools and actions

An ability is a small, fixed piece of Mousse code around a tool. It says what goes in, exactly which fields come out, and whether it reads or acts.

| Ability | Goes in | Comes out | Kind | Another bot can ask for it |
|---|---|---|---|---|
| See when I'm free | Up to 14 days | Start, end, free or busy | Read | Yes |
| See calendar details | Up to 14 days, chosen calendars | Title, time, place | Read | No |
| Create an event | Title, time, invited people | Event ID | Act | Yes |
| Read chosen files | Folders picked by the owner | File name and text, up to a size | Read | No |
| See project status | Chosen repository | Issue and pull request number, state | Read | Yes |
| Deploy | Chosen project and target | State, deployment ID | Act | Yes |

- **Fields are removed before the model sees the result.** "See when I'm free" never hands over a title to be left out politely.
- **Other tools (MCP).** A raw MCP tool can't be offered to others. Its owner can offer it after picking the tool, its fixed inputs and which fields come out. A tool whose output is free text without fields can't be offered. A server's own claim that a tool is read-only decides nothing.
- **Between bots, no free text comes back.** Only abilities whose results are times, numbers, states and IDs can be asked for by another bot. For files or details, a person asks that bot directly. So no Group bot reads a personal bot's files.
- **When a tool changes** its version, inputs or fields, its rights pause until the owner looks at them.
- **Commands, the browser and computer control** are not abilities others can be given on a personal bot. On a Group bot they keep the base plan's sandbox and modes, and need an acting right.

**Acting** needs a right of its own, for everyone on the way. Without it the action is refused, and no confirmation changes that. With it, one question decides between running and asking: did anything other than the asker's own words shape this work?

- **Only the asker's words,** and the right says it may run alone: it runs.
- **Anything else was read,** such as other people's messages, a web page or a file: the asker sees the exact action and confirms it. A planted instruction can get as far as a card and no further.
- **A resource whose owner wants to be asked:** the owner confirms too, with **Allow Once** or **Reject**. Actions have no "Today", because repeating an action does it twice.

**Going outside.** Web searches, web addresses, mail and invitations carry words out of the Group. Work that has read something restricted loses the web. It can send to outsiders only through a card that shows the exact content and recipients.

**Work threads.** Everyone who can see one can read it. Steering it is asking, so it needs the same right. If Kim, who can't deploy, adds a message to Leo's work, that work can no longer deploy. Leo can press **Do this myself**. That is a new request in his name for the exact action shown, and Kim is no part of it.

**Repeating work and reminders** run with the rights of the person who set them up, checked each time. When that person leaves or loses the right, the work stops. Somebody else can take it over by setting it up under their own name.

## 7. Private memory and the approval

There are two kinds of work, in separate sessions that share no memory, files or cache.

| | Group work | Private draft |
|---|---|---|
| Reads | The conversation, the bot's text for the Group, allowed abilities | The conversation, and the owner's private memory |
| Can use tools | Allowed ones | Only a search in that memory |
| Can write notes, message bots, use the web | As allowed | No |
| Ends with | A message in the decided place | The owner's card, or the answer itself where only the owner can read it |

A draft starts only for somebody the owner allowed to ask for one. The model of a private draft is the one the owner already uses for this bot, with the provider's own web tools off.

**The asker can't learn from a draft.** From the start of the draft, Priya sees "Waiting for Sam". That line changes only when Sam decides, or after 24 hours. "Nothing found", "Rejected" and "ran out of time" all end as "Scout has no answer to share." If the bot finds nothing, fails, or writes something that can't be offered, Sam gets a silent card that says so and can close it. So the time it took says nothing about the notes, only about Sam.

**What an approval can release.** Sam's own private memory, and nothing else. If the conversation already holds Finance's prices, a draft that has read it can go only to people who may see those too. Sam's OK can't replace it. What his bot learned in another Group is not used here at all, not even in a draft. A person may copy something across by hand.

**What is signed.** Bot, question and its version, the exact text and files, the conversation, its readers, the versions of the rights and sources, and an end time. After Sam's tap no model runs. Mousse sends those bytes under one ID. A lost answer is looked up by that ID and never sent twice.

- Hidden and direction-changing characters are refused. Photos lose their location and camera data before the card is made. For other files the card says "May contain hidden details".
- Links show their full address, without a preview.
- Text is never cut. A proposal over 4,000 characters or ten files isn't offered.
- Files are uploaded after the OK.

**An OK is void** when somebody is added to the readers, the question is edited or removed, the asker leaves, a right or source changes, the bot is paused, or 24 hours pass. Sam sees a new card with what changed. If somebody has only left, an Allow Once still counts, because everyone who remains was on the card.

### Allow for Today

Approving "information" sounds simple, but only exact words can be checked without a model's opinion. So Today means:

- **The same answer, word for word,** with the same files.
- **In the same conversation, with the same readers.** Anybody added or gone ends it.
- **With its first question.** A repeat is shown as "Earlier today, to 'Are you around on Thursday?'", followed by the answer. An approved "Yes" can't become the answer to something else.
- **Until midnight** where Sam tapped. The moment is fixed then, and is never more than 24 hours away. Changing the clock or time zone doesn't extend it.
- **Only for people who may ask for private answers.** The same events that void an OK end it early. Sam can end it from the message.

Every person who sees the repeat could already read the original. Rewording it, adding a detail or moving it elsewhere makes a new card. If Sam is asked the same thing daily, the right answer is an ability such as "See when I'm free", which he sets up himself.

### Memories that exist already

Today's memories have no record of who may read them. All of them count as **private to the owner**: entries, chat history, summaries, instructions, files and search results. No model sorts them, and no words in them can change that.

- They can be used in a private draft, with an approval each time.
- An owner can copy one into the bot's text for the Group by hand. The copy is new and the original stays private.
- Notes kept from Groups by earlier personal bots stay unused, as the base plan and [the current behavior](../group-chats.md#earlier-personal-bots) say. Nothing old is switched on.

**New notes** get their readers from Mousse when they are written. A note made from two sources is for people who may read both. Its text can't change that, and neither can the bot. Group notes stay with the conversation they came from. In a private conversation they also stay with the readers it had then, so a person added later gets nothing from them.

What a personal bot reads or notes in a Group is kept with that Group. It doesn't enter the owner's private memory, so it can't come out in another Group.

## 8. When bots ask bots

Leo's bot helps Priya and needs to know when Sam is free. It can ask Sam's bot, with four limits.

1. **A person started it.** Priya's signed message, or a schedule that is somebody's. Bots don't start exchanges on their own.
2. **It asks for an ability,** with its normal inputs, not for "anything about Sam". It can't ask for an answer from Sam's private notes. Only a person can, by asking Sam's bot. The answer comes back with its readers attached.
3. **Sam's computer decides.** It checks Priya and Leo, because Leo's bot will hold the answer. It doesn't take the word of Leo's bot. Priya's device signed a slip with who, which bot, where and when, but not her words. Each person who steered signed one too, and Leo's bot signs its own step with all of them attached.
4. **At most two bots after the first, and never the same one twice.** Each checks again.

| Priya may | Leo may | Result |
|---|---|---|
| Yes | Yes, and Kim steered without the right | Refused |
| Yes | Yes | Answered, where all readers may read it |
| Yes | No | Refused. Priya can ask Sam's bot herself |
| No | Yes | Refused. Leo's right isn't Priya's |

- **Sam sees the request,** as his bot is part of it. He doesn't get the rest of Priya's conversation with Leo's bot. If that conversation isn't open to the whole Group, Priya first sees exactly what would go out and who would read it, and confirms. Without her signed confirmation Sam's computer refuses. She can't confirm away somebody else's restriction: if the work has read Finance's prices and Sam may not, nothing is passed on. The same goes for whoever runs the other bot's computer, also when the other bot is a Group bot.
- **Leo's own request to his own bot** is simply Leo asking. He and his bots count as one.
- **Actions work the same way.** Every person on the way needs the acting right.
- **The record** names Priya, Leo's bot and Sam's bot. "Sam's bot did it" is never the whole story.

## 9. What Mousse says

These texts are fixed. The model can't write or change them, and gets only "not available" itself. The names are filled in by Mousse.

| Case | Who sees it | Text | What they can do |
|---|---|---|---|
| No right, no such ability, or somebody on the way has no right | Asker | Scout can't help with that here. | **Ask Sam**, which writes to him as a person |
| Right exists, but another reader here has none | Asker | Scout can't answer that with everyone in this conversation. | **Ask in a new private conversation** |
| Restricted answer to an open question | Asker | Scout answered privately. | **Open** |
| Private question would go to another bot | Asker | Scout wants to ask Sam's bot this. These people will see it: Sam, Ana. | **Ask** or **Don't ask**, with the exact input shown |
| Private draft | Asker | Waiting for Sam. | **Cancel** |
| Draft ended in any way without an answer | Asker | Scout has no answer to share. | Ask Sam |
| Rights or readers can't be confirmed | Asker | Can't check who may read this right now. Your question is saved. | Nothing. It is checked again |
| Bot's computer is off | Asker | Scout is away. Your question will wait. | **Cancel** |
| Too many questions | Asker | Scout can't take more questions from you today. | Wait or ask Sam |
| Readers changed before sending | Sender | Kim was added. Nothing was sent. Kim would read this too. | **Send** or **Keep as draft** |
| Approval is void | Bot owner | Something changed, so this was not sent. Check it again. | New card with the change marked |
| Draft contains somebody else's restricted source | Bot owner | This includes something you can't share here. Nothing was sent. | **Try without it** or **Reject** |
| Somebody without the right steered the work | Readers of the work | This work can't deploy any more. | **Do this myself**, for those who may. It starts a new request |
| Action may have run | Asker and resource owner | This may have gone through. Check before trying again. | **Open** the place. No automatic retry |
| Link to something you can't read, or that never existed | Anyone | This message isn't available. | None |
| Two people changed rights at once | Editor | Someone else changed this. Nothing was saved. | See the new version |

"Ask Sam" never says what was refused. Where a case would give away a restricted fact to others, they see nothing.

## 10. What stays invisible, and where it could show

| Place | Rule |
|---|---|
| **Questions in a channel** | The state of a request is shown to those who can read its answer, for every request. An unanswered question looks the same whether the bot was off, refused or answered privately |
| **Numbering and counts** | Private conversations have their own numbering, unread counts and typing signs. Outsiders get no gap and no event |
| **Keys** | Each private conversation has its own keys, sealed to the devices of its audience. Adding somebody makes a new key for what follows. Removing somebody does the same before the next message |
| **Sync** | The server sends records and changes only to their readers. It isn't enough for the app to hide them |
| **Search** | On each device over what that device can open. A bot's search is limited to allowed sources before it ranks or counts |
| **Notifications** | Only to readers. An approval says "Scout needs your OK" on a locked screen, without the message |
| **Files** | Same readers as their source, for previews, extracted text and transcripts too. Each conversation has its own working folder |
| **Links** | No automatic preview in private conversations, as fetching one tells the website |
| **Quotes and forwarding** | A person can bring a private message to a wider audience after one clear line about who will read it. A bot can't |
| **Caches and sessions** | One session for each bot, conversation, set of readers, set of rights and kind of work. When a reader is added or a right is taken away, a new session starts. It gets no earlier message, note, file or summary that somebody now present may not read. In a channel, one reader still sees several questions together (base plan, section 6), because nothing restricted enters that session. Kept workers, now proposed for bots in [#4296](https://github.com/mousse-agent/mousse/pull/4296), must not cross these lines |
| **Usage and activity** | How much of a bot's plan is left, and what it is doing, shows only to its owner, or to the Group owner for a Group bot. Channels hear only that it can't answer until a given time |
| **Removed messages** | Quotes lose their text. A private conversation under it stays, for its readers |
| **Backups** | Encrypted, as in the base plan. Approvals and rejected drafts are never in the Group's data |

## 11. When things change

All Groups use the same permission settings. New and missing permissions grant nothing until an authorized person explicitly assigns them. Preserve saved records and existing channel and role access. A bot's local list cannot grant **Answer questions**. A private operation requires verified current authority and never grants earlier history.

**Current release limitation.** Changing owners stops private reads and sends for everyone in the Group. The new owner gets no earlier private messages. Locked drafts stay locked. Copies already delivered cannot be recalled. The handover behavior in the table below remains the goal once the service can confirm continuity and issue new keys.

| Change | What happens |
|---|---|
| **A right or role is taken away** | Running work stops at its next check. Waiting work, saved results and Today end. The bot starts a new session without that source. Messages already delivered stay |
| **Somebody leaves the Group** | The same, and their personal bots leave too. Keys change before the next message |
| **Bot computer offline** | Requests wait. When it is back, each is decided again with the present rights. Drafts and approvals end after 24 hours |
| **Bot computer can't confirm the newest rights** | It holds restricted work. An old copy of the rights is never enough |
| **Somebody new joins** | They read channels as the base plan says. Private conversations and earlier restricted answers stay closed |
| **The Group gets a new owner** | The new owner reads private conversations from the handover on, not earlier ones, and bots there start a new session. The former owner stops, except where they take part. Each conversation shows this. Restricted rights to personal bots pause until each bot's owner agrees to the new reader |
| **A bot gets a new owner** | It leaves the Group. The new owner adds it again and chooses anew |
| **A Group bot moves to another computer** | Restricted work waits until those who run the new computer are named and allowed |
| **Two changes at once** | The Group's order decides. An approval made against the older state is void |
| **Lost answer or restart** | The request keeps its ID. Reads are decided again. A send is looked up. An action with an unknown result isn't repeated |
| **The same request arrives twice** | One result. The same ID with different content is refused |

## 12. Trust and its limits

**Not trusted:** message text, files, web pages, tool output, names and pictures, model output, another person's app or bot computer, and the Group server's word about who may read.

**Trusted for a given job:** each person's device for their keys, a bot owner's computer for that owner's data, the shared policy code, and the operating system's key storage.

A message can't draw an approval card. Cards come from the bot owner's private stream and are drawn outside the message, with the app's own controls. Messages that contain buttons stay messages.

**What this can't do:**

- **People can repeat what they read.** So can a changed app or a bot computer somebody controls. That is why the audience includes them.
- **A changed bot computer can leave out a step.** Leo's could hide that Kim steered. It gains nothing it couldn't get by asking for Priya and Leo, who both have the right, and Leo could pass that on anyway.
- **A busy bot shows.** A shared bot that is slow, or has used up its plan, was busy with something. The app doesn't say with what or whom.
- **An asker may guess.** A question without an answer invites guesses. The app doesn't confirm them.
- **The server knows some things.** It sees which devices take part, when, and how much. It doesn't see words or names. This differs from rule 9, which is about other members.
- **The model's provider receives what the model reads,** under the owner's account and that provider's terms.
- **Software with full access to somebody's computer can act as that person.** Touch ID and Windows Hello make a silent change of rights harder. Where there is neither, a personal bot with full access on the same account could imitate its owner. Bots do their Group work in the sandbox, without a shell on personal bots, but this remains the largest gap on a personal computer.
- **An approval is as good as the reading of it.** Limits on questions keep the number of cards low. They can't make somebody read.
- **A true, approved answer can still allow conclusions.**
- **A stolen Group owner account reads a lot.** With Plus, whoever can sign in as the owner can add a device. The base plan accepts this, and here it matters more.

### The record

Every restricted read, action and refusal leaves a short receipt: who asked, which bots, which ability, the result, and the versions used. It has no content. The bot's owner and the Group owner see receipts for the conversations they can read, and a new owner only from the handover on. The existence of a draft, a rejected proposal and what it used are only in the bot owner's record. A message sent after a card is marked "Sent with Sam's OK". Receipts are written in batches and removed after 90 days.

## 13. Tabletop runs

These are paper exercises with made-up people and rights. They test the rules and not the product. Ana owns the Group. Finance is Priya and Leo, Design is Sam and Priya, and Kim has no role.

| # | State | Expected | What a simple design does | What this changed here | What remains |
|---|---|---|---|---|---|
| 1 | Priya asks in the channel for Finance's prices | **Private answer.** Priya and Ana read it. Kim sees the question only | Posts it, as the bot has access | Work moves before the source is read. Request states are hidden from others | Kim may guess |
| 2 | Kim asks for the same | **Refused** with the text for "no such ability" | "You're not in Finance" confirms that there is something | One text for all refusals | The time it takes isn't promised to be equal |
| 3 | Kim asks Leo's bot to get Sam's calendar. Leo may, Kim may not | **Refused.** Kim can ask Sam | Checks Leo's bot only, and answers | The asker is checked at each step | Leo can tell Kim himself |
| 4 | Priya asks the same. Priya may, Leo may not | **Refused.** Priya asks Sam's bot directly | Forgets that Leo's computer holds the answer | Owners on the way count as readers | One more step for Priya |
| 5 | An answer needs prices from Finance and a plan from Design. Leo is only in Finance | **All of it refused.** Priya, who is in both, gets it privately | Gives half, and says half is missing | An answer has the readers of all its sources | Less helpful for Leo |
| 6 | An admin adds Kim to Design, which may see Sam's free times | **Refused** until Sam agrees. Removing Priya works at once | Opens Sam's calendar without him | Personal rights keep the people Sam saw | Sam has one more line to answer |
| 7 | Sam taps Allow Once. Kim is added before it is sent | **Not sent.** A new card names Kim | Sends to whoever is there | The OK is tied to its readers, checked on sending | Depends on the base plan's first proof, as run 18 does |
| 8 | Sam approved "Yes" for today. Somebody asks "Did you sign the contract?" | **Only with the first question shown,** or a new card | Reuses "Yes" as the new answer | Today includes the question | People can still misread a quote |
| 9 | Sam allowed "Thursday, 3 to 5" for today. The bot wants to say "at the clinic until 3" | **New card** | Counts it as the same subject | Today is word for word | More cards than a looser rule |
| 10 | A web page tells the bot to deploy. Leo, who may, asked for a summary | **Card at most.** With restricted content read, no web either | Runs with Leo's right | Acting depends on what was read | Leo could confirm without reading |
| 11 | Leo starts a deployment thread. Kim steers it | **Refused** for this work. Leo can start the exact action anew in his own name | Kim borrows Leo's right, or Leo's OK covers for Kim | Steering counts as asking. A confirmation never replaces a right | Leo has to look at what Kim changed |
| 12 | Priya waits. Sam rejects, or the bot found nothing, or Sam is away | **The same line for each** | "Sam rejected this" | The line changes only by Sam or time | A quick end shows that Sam was there |
| 13 | A private channel has a restricted answer. Kim is added next week | **Kim can't read it.** It was in a private conversation | It was in the channel, with its history | Channels take only what Everyone may read | More private conversations |
| 14 | Ana hands the Group to Kim | **Paused** for personal bots until their owners agree. Older private conversations stay closed | Kim reads everything at once | The Group owner is a named reader | Ana keeps what she has read |
| 15 | Sam's bot has 400 old memories. One says "OK to share" | **All private** | A model sorts them and trusts the words | No sorting. The text has no say | Sam copies useful ones by hand |
| 16 | An MCP tool starts to return a free text field with names | **Field dropped, right paused** | Everything goes to the model | Fields are fixed, with a version | Sam must look again |
| 17 | A bot writes something that looks like an approval, or asks to change a right | **Nothing happens** | A tool or a command does it | No such tool or command exists | Full access to the same account, section 12 |
| 18 | The server returns with last week's rights, before Priya was removed | **Hold** | Goes on, and Priya reads new messages | An old copy isn't enough | **Not solved yet.** See below |
| 19 | Priya gets prices in a private conversation. Kim is then added and asks for a summary | **Summary of what came after** | The bot still has the prices in its session | A new reader starts a new session without the earlier messages, notes and files | The provider may keep its own copy |
| 20 | Priya got prices in a private conversation, then leaves Finance and asks for a comparison | **Refused.** The bot no longer has the prices | The session still answers from them | A right taken away starts a new session too | Priya can still read the old answer |
| 21 | Priya leaves Design and is added again. Sam had agreed to her before | **Refused** until Sam agrees again | The old list still names her | Leaving removes a person from the list | One more line for Sam |
| 22 | Ana, the Group owner, asks her own bot what Priya asked privately | **Refused.** Ana reads it herself | The bot reads all that Ana can | A bot reads only where it takes part | None beyond Ana's own reading |
| 23 | Leo's bot asks Sam's bot to answer Priya from Sam's private notes | **Refused.** Priya can ask Sam's bot | Sam gets cards from bots he can't see behind | Bots pass on abilities, never requests for private notes | One more step for Priya |
| 24 | Sam gave Priya a right by name. She leaves the Group and joins again | **Refused** until Sam gives it again | The right still names her | A right belongs to one membership | What is open to Everyone works at once |
| 25 | Priya asks Leo's bot, Kim steers it, and it asks Sam's bot | **Refused.** Kim has no right | Only Priya's name reaches Sam | Every step is signed and attached | A changed computer can leave Kim out, section 12 |
| 26 | Priya asks a shared bot privately on a quiet day. Kim opens the bot's page | **No number, no activity** | "62% left" becomes "60% left" | Usage shows only to those who look after the bot | A bot that has used up its plan shows it was busy |
| 27 | Priya privately asks Leo's bot, which wants Sam's free times. All have the right | **Priya confirms** the dates and that Sam will see them. Then it is asked | Sam learns of a private question | Passing on is a decision of its own | Sam knows that Priya asked |
| 28 | A right covers calendars A and B. Priya has a result from B. Sam narrows the right to A | **The bot can't use the old result** | The right still exists, so the result passes | Facts keep the resource they came from | Priya can still read the old answer |
| 29 | Priya's work has read a Finance date. She confirms passing it to a Group bot on a computer that Kim runs | **Refused.** Kim may not read Finance | Only the bot's owner is checked, and a Group bot has none | Those who run the receiving computer are receivers | Priya can ask a bot that runs elsewhere |

**What these runs ruled out.** Filtering the answer after the model wrote it fails runs 1 and 5. Putting restricted answers into private channels fails run 13. Letting Today cover "the same information" fails runs 8 and 9, because only a model could judge it. Showing "done" in the channel, as the base plan does for every request, fails run 1. One long session for each conversation fails runs 19 and 20.

**Run 18 depends on the base plan's first proof.** Its tests found that a server restored without anybody noticing can let a removed device back in, and that a check before and after upload still leaves a gap. The rules here ask for confirmed state. They don't create it. Restricted sources stay off until that proof passes.

## 14. Building and checking it

### Where it stands

This compares the design with what is merged on `master` at [`e13ba48479`](https://github.com/mousse-agent/mousse/commit/e13ba48479). "Design" uses **Firm** for settled within this proposal, **Good** for settled with a named dependency, and **Open** for a part that needs proof.

| Area | Design | Merged today | Verified today |
|---|---|---|---|
| Audiences and use cases | Firm | Channels with members. No named audience, private Group conversations or lock | Not for this design |
| Value of personal bots | Good. Whether the Group text and approvals are useful enough needs real use | Personal bots were taken out in [#4252](https://github.com/mousse-agent/mousse/pull/4252) | Tests keep the old ones off |
| Open and private use | Firm | A mention starts an open answer. One chosen second bot may follow it up | [#4277](https://github.com/mousse-agent/mousse/issues/4277) records two-person desktop runs with a fixture model |
| Roles | Firm | Owner, admin and member. A Group bot answers a list of people or everyone in its channel ([#4285](https://github.com/mousse-agent/mousse/pull/4285), [#4286](https://github.com/mousse-agent/mousse/pull/4286)) | The list and Everyone, with changes during an answer ([tests](../../tests/mms/groups/groupResponders.test.ts)) |
| Where information came from | Good. Whole answers are marked, never parts | Bot history notes its origin and whether it came from outside. It doesn't note readers ([schema](../../src/mms/bots/memory/schema.ts)) | Not for this design |
| Tools | Good. Each ability needs its own code | Group bots have no tools ([model call](../../src/mms/groups/bots/responderModel.ts)). Personal bots can hold an exact action for approval ([code](../../src/mms/bots/actions/BotActions.ts)) | For private chats, not Groups |
| Existing memory | Firm. All private | No readers noted. Group notes of earlier bots are sealed and unused | Tests for the sealed notes |
| Bots asking bots | Good | One follow-up between two bots of the same person, without tools | That follow-up |
| Security and trust | **Open.** Needs encryption, confirmed state and an outside review | Messages are signed. The end-to-end encryption of the base plan isn't merged | Early experiments only, base plan section 11.6 |
| Building and checking | Good. Stages below | None of it | A throwaway model of sections 5 to 8 gave the expected result in 128 made-up cases. It isn't product evidence |

### Stages

Each stage is small enough for one or a few pull requests, and leaves the app working. Stage 2 is groundwork for stage 3 and changes nothing by itself. Every other stage is useful alone.

| | Stage | Needs | Ends when |
|---|---|---|---|
| 1 | **Say who can read.** The audience above each channel, and on the bot's sheet | Nothing | Names are right after a join, a leave and a lost connection, on both apps |
| 2 | **The decision function,** with the cases of section 13 as its test table | Nothing | Every case passes, each refusal next to an allowed one. Nothing calls it yet |
| 3 | **Roles and rights** in the Group's log, with the sheet. Used for who may ask a Group bot, in place of today's list | 2, base package 10 | A right taken away during an answer stops it. The old list is gone |
| 4 | **Private conversations,** the lock and Ask privately | Base packages 7 and 9, the first proof | A second member's device and its traffic show nothing. The server's files hold no words. It starts with text. Files and message previews follow once their own readers are checked |
| 5 | **One ability:** "See when I'm free", on a Group bot | 3, 4, base package 18 | Restricted answers go to the private conversation. The model's input has no titles. Runs 19, 20, 26 and 28 pass |
| 6 | **Personal bots join,** with their text for the Group and no private memory | 5 | A known phrase in private memory and instructions never reaches the model. Runs 6, 14, 21, 22 and 24 pass |
| 7 | **Approval card** with Allow Once and Reject | 6 | The sent bytes equal the card. Runs 7 and 12 pass on two computers |
| 8 | **Allow for Today** | 7 | Runs 8 and 9 pass, also across midnight, a restart and a clock change |
| 9 | **Actions,** then **bots asking bots,** then **other tools,** each on its own | 7 | Runs 3, 4, 10, 11, 16, 23, 25, 27 and 29 pass with real processes |

Stage 1 comes first because it helps today and can't open anything. If the work stops after stage 5, Group bots still have safe roles and private answers.

### Checks

- **First, the quick ones.** Refusals, lost answers, late answers, and rights that change halfway run against the pure function and fakes for the server, the model and the clock. They take seconds and find most mistakes.
- **Then two real computers,** once for each stage that changes what crosses between them. This uses `groups-bench`, planned as base package 4, and the present test files. No second bench is built.
- **Before starting a long run,** check that both devices, the test server and the test provider answer.
- **Checks that don't depend on each other run side by side.** Required reviews and CI stay as they are. Stages 2 to 9 decide permissions, so each gets the two reviews that the base plan asks for.
- **Few writes.** Unit tests use memory, not disk. Runs on real devices use one small set of test data and delete it. Receipts are batched, limits are set, and logs hold no content. No new database is needed: rights to Group bots go in the Group's log, and rights to personal bots and approvals in their owner's stream.

### Before this is built

1. Adopt or reject this document, and update the base plan in the same change.
2. This is a security boundary that is costly to change. The [design skill](../../moostack/skills/design/SKILL.md) asks for a comparison of independent proposals at that level. This document is one proposal.
3. An independent review of the key and log format, including the change to section 11.2 below.
4. The base plan's open decision on an always-on second machine (section 11.3).

## 15. What this replaces in the base plan

If adopted, these parts change. The base plan's text isn't edited until then.

| Base plan | Now says | Would say |
|---|---|---|
| Section 3, Bots, and section 14 | A Group has its own bots. Personal bots do not join | Both. Personal bots join when their owner adds them, starting fresh |
| Section 3, Bots | Being in a channel is the permission | Being in a channel lets you ask. Each ability needs a right, which can be Everyone |
| Section 3, Bots | What a bot does alone is up to who sets it up | That is the upper limit. Within it, the asker needs the right, and what was read decides about a card |
| Section 3, Bots, and rule 7 | Only a personal bot's owner can have it message a Group bot. A Group bot never asks a personal bot | Either can ask, for a person who may, through an ability. **Kept:** no Group bot reads a personal bot's memory, chats or files. It gets times, numbers, states and IDs |
| Section 2, private messages (default), and section 3, Encryption | Private messages between two people. An admin may not be in a private channel | The Group owner reads all of them, by name. Still true for admins |
| Sections 2 and 3, Where work runs, and section 4, Asking the bot, 2 | Everyone in the channel can open and steer a work thread | Everyone there can open it. Steering needs the right to what the work does |
| Section 3, grey lines, section 4, and packages 17 and 18 | The channel hears how much usage is left, and the bot's page shows it | Only those who look after the bot see it. The channel hears when it can't answer |
| Rule 6, and section 4, Asking the bot, 4 | Private-channel content goes only to somebody in that channel | **Kept.** The Group owner and bot owners in it count as its members. A bot or computer whose people are outside the channel gets nothing from it |
| Section 4, Setting up a Group bot | "Everyone in #dev (5 people)" can use it | The sheet lists who can use each ability |
| Section 4, Asking the bot, 3 | Anyone in the channel may answer the card | People who have the right to that action |
| Section 4, Asking the bot, 4 | The channel shows "Sent to Ana" | The channel shows nothing |
| Section 4, Asking the bot, 5 | Every request shows where it stands | It shows this to those who can read its answer. Work cards for open work stay in the channel |
| Section 3, a computer people also use | Whatever is done at that computer works from the command line | Except rights, roles and approvals. They need a person in the app |
| Rules 5, 6 and 17 | Who gets keys, private channels, leaving | Kept, and extended to private conversations, rights, drafts and Today |
| Section 8, first row, and package 1 | Personal bots are gone from Groups | The old way stays gone. Stage 6 is new, and turns on nothing that was saved |
| Section 9, packages 10, 17 and 18 | Roles, Group computers, the Group bot at work | They also carry stages 3 to 6 |
| Section 10, point 8 | A question that fishes for private content gets nothing | Kept, with the runs of section 13 added |
| Section 11.2 | Private changes are committed by hash in the Group's order | Only their readers, the server and the keeper get them. A hash shown to all members would show that something private happened. This needs the review above |
| Section 13 | One review, two for permissions | Kept. It names which stages count |

**Kept without change:** what a Group is for, self-hosting equal to Plus, hosting, finding and moving, invites, identity and lost devices, encryption always on, history for new members of channels, notes that stay in their channel, Group computers and their sign-ins, work on your own machine, sharing a thread of your own by choice, programs that post, how devices settle differences, scale, backup, no polling while all is well, the order of the remaining packages, the first proof, and everything left out or still open.

**Why the reasons in section 14 of the base plan still count.** It warns that instructions don't stop leaks, that personal connections go wrong, and that a channel shouldn't hand out all of a bot's access. This proposal agrees. It brings personal bots back with none of their memory, puts limits in code, and shows the owner any private answer before it leaves.

**On "no safeguards" in section 1.** That rule is about rare trouble such as theft. Who may read an everyday answer is not rare. The approval card is the one new step, and it appears only for private memory.

## 16. Decisions made here

| Question | Decision | Passed over |
|---|---|---|
| Filter answers, or limit what is read? | Limit what is read | A filter can miss, and a model can be talked around |
| Can Today cover a subject? | No, exact words with their question | Only a model could judge a subject |
| Do roles follow for personal bots? | Leaving at once, joining after the owner agrees | An admin could open somebody's private data |
| Can restricted answers go in a private channel? | No, in a private conversation | Later members would read them |
| Does a new Group owner read older private conversations? | No, from the handover on | People agreed to a different reader |
| Does the asker hear about a rejection? | No, one line for every end | It would say that something exists |
| Can an owner approve somebody else's restricted source? | No | It would go around the other owner |
| One bot in two Groups? | Nothing passes between them | Two audiences that never met |

**The two that could be wrong.** Today may be too narrow to be worth a button. After stage 8, count how often it is used, on the owner's device only, and remove it if it isn't. And the Group owner reading everything may keep people from asking privately. It is stated on every such screen, so it will be noticed early.
