# Access by person

What people and their computers may do on yours: four levels, given to a person, checked in one place. It replaces the per-device switches and every limit that follows a turn around.

**Status:** approved, being built. Written against `origin/master` at `47b992f5d1` (25 Dec 2026), section 8 against `855ae19cb1`. Find code by name, not line. Terms are the [glossary](../GLOSSARY.md)'s.

## 1. The problem

A thread on the PC runs in Full access. Its owner writes one message in it from the Mac, and that turn asks before every command. Nobody chose that. The Mac's limit on the PC was still at its first value, Auto-accept edits, and it was laid over the turn without a word.

That is one case of a general fault. Today a computer gives each other device five switches: work, terminal, editor, a highest permission mode, and which threads its agents may change. The highest mode then has to follow the work: into the turn, its subagents, its goal, its scheduled jobs, the queue, bots and wake-ups. Each of these is a place to forget it, and some do:

| What happens today | Why |
|---|---|
| A message from the Mac runs with less than the thread has, and nothing says so | The limit narrows the turn |
| The turn after a subagent's result runs with Full access again | A wake-up carries no limit ([#2241](https://github.com/mousse-agent/mousse/issues/2241)) |
| A subagent started in that turn stays limited for good, also when the owner is back | The limit was stored as the subagent's own mode |
| A goal keeps the old limit after the owner changed it | Copied once (#2241) |
| The Mac can lower a thread's mode and then can't raise it again | Its limit applies to the raise only |
| Limit "Ask", terminal switch on: a full shell anyway | The switches don't know each other |
| Turning one switch off quietly ends the right to update that computer | Full control means "all five match exactly" |
| The Mac is one of the owner's own computers and is treated like a stranger's | Access belongs to the device, and nobody ever asks whose it is |

The code that carries this is spread over 76 files in `src` (439 lines name a limit, a reach or a bot level) and 82 test files.

## 2. What we want

**What a turn may do on a computer is what that computer's owner gave the person who started the turn.**

| Level | On my computer they can |
|---|---|
| **Off** | Do nothing. Both sides know the other exists. Tries are logged |
| **Read-only** | Read threads and chats, in all projects |
| **Read-only, picked projects** | The same, only in what I tick |
| **Full** | Everything I can, in every project |

- I am always Full on my own computers. Everyone else gets what I choose.
- "Threads and chats" are the ones in projects and those in no project. Conversations with my personal bots are not among them.
- Read-only can't write to a thread, answer a question, approve, stop, or talk to a bot.
- There is no "Full, but only this project". Full means commands run as me, and nothing on a normal computer keeps those inside one folder. We would be promising a wall that isn't there.
- There is nothing in between. Something is allowed, or it is refused. It never quietly runs with less.
- Nobody is asked to approve single requests between computers. People who are asked often say yes without reading, so it would protect little and cost a lot.
- A refusal says whose choice it was and what to do next: "The owner lets you read on this computer. Ask for Full, or start this from your own computer."

### What the cases look like then

PC is mine. The Mac's profile is my partner's: I have Full there, and they are Read-only on the PC.

| Case | Result |
|---|---|
| I write in a PC thread from my own laptop | Same as sitting at the PC |
| My PC thread starts a thread on the Mac | Runs. I have Full there |
| That Mac thread needs something from the PC | It asks the PC thread that started it. That one answers, with everything it can do |
| My partner writes in that Mac thread | The turn is theirs. It runs on the Mac, and can't ask my PC thread |
| I write in it again | The turn is mine, and it can ask again |
| My partner stops it | It is stopped. I continue it with a message |
| My partner's own Mac thread wants to know what an old PC thread did | It reads that thread, if I ticked its project |
| My partner's agent sends work to a PC thread | Refused |
| Sam has Full on my Mac. My Mac has Full on my PC | Sam's turns on the Mac reach no other computer |

## 3. Rules that must hold

Each gets an automated test.

1. A person who isn't Full on a computer changes nothing there, whichever way it comes: a call, a live view, a tunnel, a saved result, an agent, a bot.
2. Anything not listed as reading needs Full, and what isn't listed at all can't be opened from outside.
3. Only I change who may do what on my computer, from one of my own computers. Somebody with Full can't, and neither can an account, a server or the other side.
4. **A computer reaches another one only for its own owner.** Work or a call that comes from somebody else ends on the computer it came to. So does work whose starter isn't known.
5. With picked projects, nothing of the others leaves the computer: no name, title, count, search hit or live update. What can't be placed is left out.
6. A turn runs in its thread's mode. If that isn't possible, it is refused and nothing starts.
7. Work of two people is never mixed into one turn.
8. Taking a level away, or giving the device to somebody else, ends what that person has going at once: open views and terminals, running turns, queued messages, goals, schedules, and the "Always allow" rules they made. Whoever gets the device is given no answer that was saved for the person before. Saying for the first time whose a device is ends nothing.
9. Everything works without an account.
10. Every change and every refusal is logged where it arrived: which computer, whose, which thread. The same refusal again within the hour writes nothing, so nobody can make this computer write at every call. A thread in a project somebody may not see is answered as one that isn't there, and that isn't logged as a refusal.

## 4. Two questions we keep apart

**Who is acting, on one computer? The profile says.** Each profile already has its own key and its own pairings (`computer-identity/key.json`, `net.db`), so two people with a profile each on one Mac are two callers. Two people in one profile are one person to Mousse.

Profiles keep honest people apart. They are no wall: all profiles of one macOS user share one Mousse service and one set of files, so an agent in one can get at the other. Two people who don't trust each other need two user accounts on that computer. The dialog where Full is chosen says so.

**Which computers are the same person? The owner says, when pairing.** Each paired computer is "mine" or a named someone else's. A Mousse ID can fill in "mine", and the owner still presses Allow once, as for phones today.

[Groups](groups-where-teams-work.md) answers the second question with a signed list of a person's devices, because servers and people who never met have to agree on it. Here only the owner of one computer has to know. So this plan neither uses nor waits for that list. If it is there later, it can fill in the same answer.

## 5. How it works

### People

```
net_person       id, name, level (off | read | full), projects (null = all)
net_node_person  node, person
```

`me` is a fixed row, always Full. The two tables replace `net_node_policy`. A computer nobody has placed is Off. Several pairings with the same computer share one answer, as `pairingsOf` groups them today. A lost laptop of mine is removed on its own, and my other computers keep working.

### One gate

`checkNodePolicy` is passed by all calls and saved results, on both networks. It is not passed by the bot streams, the bot browser, the tunnels, files sent in parts and the exchange of access itself: those read the switches on their own, and nothing logs what they refuse. So the gate takes a name instead of a method, and everything another computer can open goes through it first:

```ts
function gate(node: NodeId, name: string): Person {
  const person = personOf(node)                          // nobody = Off
  if (HANDSHAKE.has(name)) return person                 // knowing each other, asking for access
  if (!REACHABLE.has(name)) throw refused(person, name)  // not for other computers, at any level
  if (OWNER_ONLY.has(name) ? person.isMe : person.level === 'full') return person
  if (person.level === 'read' && READS.has(name)) return person
  throw refused(person, name)                            // logs it
}
```

- `READS` is one short list: the thread list, search in it, one thread's messages with their pictures and files, its runs, subagents, tasks and applets, project names, the two live views of those, and the next page of a long answer. Everything else is refused below Full, also what a device may see today: pull requests, usage, automations, providers, quick actions, storage, settings, browser views, speech.
- `REACHABLE` is every method and stream declared for other computers, as each has to be today. What only the old network uses isn't in it for the new one.
- `OWNER_ONLY` is changing people, levels and pairings.
- This one table replaces the ten access classes over some 300 methods, the engine's own list (`allowlist.ts`), and the separate checks for bots and streams.
- A read is never stored as a result to be asked for again. A retry reads anew, so an old answer can't outlive the access.
- Behind the gate nothing knows about devices or limits. What got through does what the owner's own call does.

A test walks everything the two networks can open and fails on a name that skipped the gate.

### What a reader gets

Leaving rows out isn't enough, because rows carry more than they show. Below Full a reader gets one fixed, small set of fields, and the snapshot, the lists, search and live changes all use it:

- **Project:** id, name, order. Not its folder, repository or settings.
- **Thread:** id, title, project, times, whether it is working, what it says and what is attached. Not its folder, its queue, what waits for approval or was answered, secrets, or which bot started it.
- **Never:** bots, models, devices, Groups, news about files and the workspace.

**Picked projects** then come down to one question, `sees(person, thread)`, asked where a call names a thread, right after its parameters are checked, and per reader in the lists, search and live changes (`ForReader`), removals included. It is `otherComputersSee`, the check used in eleven places today, with the person added. A subagent follows the thread at the top of its family. If that one can't be found, the thread is hidden; today it shows. "No project" is a line to tick like any project.

### Who started it

Every piece of work gets a `starter` when it is accepted, on the first record that holds it: a queued message, a goal, a schedule, a note, something that woke a bot. The run it becomes takes it from there. `RunStore.createRun` is where every run is made, with seven callers, and it requires one.

- Typed here: me. From another computer: that computer's person.
- Work that comes from a run (a subagent, a wake-up, a continuation): the same as that run.
- A waiting message that somebody else edits is theirs.
- None that can be read: unknown. It goes on here and can't leave.

What is stored is the computer it came from. Whose that is gets looked up each time, so it follows the owner's answer when that changes.

It replaces `run.sent_from` and the search back through runs in `deviceRuns.ts`. Whether a person or an agent wrote a message stays a mark of its own (`sentByOwner`, the agent's mark), since "Always allow" rules answer only for a person's turn.

It decides three things:

1. **Whether the turn starts.** It doesn't if its starter isn't Full here any more.
2. **What may be put together.** A message, note or wake-up joins a running turn only if both have the same starter. Results that wait are handed over per starter. A goal goes on only in turns of whoever set it. That closes both halves of #2241.
3. **Whether it may leave this computer.** There is one way to get a connection to another computer for work, and it takes the `starter`: `mayLeave(starter)` is asked there, and nothing else can make one. So whoever adds a way out can't forget the question. Everything that leaves today goes through it: the agents' port (`RemoteComputersPort`), the bots' port (`otherComputersBots`), the retries and followers behind them, a Stop that is passed on to threads started elsewhere, what bots carry between two computers (`BotCarrier`), a phone's speech request, and the copies of other computers' lists that agents may read. My phone and my other computers are me, so what they ask for goes on as today. For anyone else it ends here.

Nothing about the person has to travel between computers, and no computer has to understand another one's list of people.

### Taking access away

One function, `revokePerson`, does all of rule 8. Today six listeners and `deviceCleanup.ts` share the work, and nobody ends goals and schedules. A device's new person is saved together with a mark (`net_unfinished_handovers`), which goes once the work of the one before has ended; a start that finds one ends that work before any turn, wake-up or schedule starts, networking on or off. Until it has ended, also when a step fails, that device's work waits and it may only read; it is tried again after 1, 5 and then every 30 minutes, and at each start. Everybody else's work goes on. Looking for the editor programs of the person before takes a while, so only a new editor connection of the device waits for that, and a retry of it touches nothing else. Changing a level or a tick closes the person's open views and drops pages kept for them. A view opened again starts from its full state: the place where the reader had stopped no longer counts, or it would only be sent what changed since. Work of others that I had started there ends the same way, and messages waiting for my computer are dropped, if I lose Full on theirs.

### Asking the thread that started you

This is how work I started elsewhere gets something from my own computer. The Mac thread uses `message_parent`, which works for subagents today and is extended to threads started from another computer:

1. The message is kept in the Mac thread's own log. The live list the Mac sends the PC names it in a short list of its own, "waiting for you", beside the thread rows. Those stop at 5,000 and leave out old archived threads.
2. The PC's service follows that list also with no window open (`MergedLists`), and gets it whole after a reconnect. It finds the thread among those it started (`remote_launches`, `remote_subagents`) and reads the message.
3. It puts the message into the PC thread's inbox as a quoted note, under an id made from the computer, thread and message, so it arrives once. Then it tells the Mac that it has it, and the Mac takes it off the list. The answer goes back as an ordinary message.

The Mac needs no right on the PC for this. If the thread here is gone, the Mac's thread is told so. The tool is there only in turns with the same starter as the thread's first one.

A thread I opened by hand on somebody else's computer has no thread to ask, so it gets nothing from my computers. It is told so, with the way on: "Start this from a thread on your PC." Opening a thread on my PC for it is no answer: with no work of mine behind it, whatever the other computer sends would be the whole task. On my own computers the question doesn't come up. There the thread is mine, and it reaches my PC directly.

### A turn runs in its thread's mode

**The mode is chosen when a thread starts and stays.** To go on in another mode, fork the thread. Existing threads get the mode they have now written into them once, also those that follow the profile's default. A subagent or new thread gets the mode of the thread that makes it. A schedule that opens a new thread each time holds the mode for those, and it can be edited there.

Then two things still lower a turn quietly, and both become refusals:

- **An agent in a stricter thread sends work to a looser one:** "That thread may do more than this one." Results, and stopping what you started, always go through. A note that would start a turn counts as work.
- **The model's agent doesn't have the thread's mode**, such as Auto. Today the nearest stricter mode is used. The picker offers only modes the chosen model has, and changing a thread to a model without its mode is refused with that reason.

After that a mode is written in one place, the thread. No message, queue entry, goal or wake-up carries one, and nothing looks up a thread's parents to find it.

### What the owner sees

- **Pairing** asks one question first, "Whose is it?": **Mine**, or **Someone else's** with a name (or somebody already on the list). It names the profile that is being paired. For someone else it asks what they may do: Off, Read-only (all projects, or ticked ones), Full. Nothing is chosen beforehand. Full says what it is: "They can run anything on this computer as you, and reach your other computers from it."
- **Settings, Devices** shows my computers together, then each person as one row with their level and their computers. The page with single switches goes. The activity list is shown per person.
- **Lowering someone** says what ends, before it is saved: "Stops 2 turns and 1 schedule." It replaces today's question whether running work may finish.
- **A refusal** has the way on in it: "Ask for Full", or for a mode, "Fork in Full access". The first uses the way to ask for access that exists, and the separate request for editor connections goes.
- **A turn somebody else started** shows their name on it, on the message and on its approvals.
- **The mode in the composer** opens a small menu to fork into another one. It says what stays behind: running subagents and the pull request link.

## 6. What was rejected

- **Signing the first message and letting it open doors later.** This was the starting idea: the Mac thread carries my signature, so the PC gives it my rights. A signature proves that I asked for something once. It can't prove that what the Mac asks for now is what I meant. Whoever controls the Mac could take it from a running thread and use it for anything on my PC. SSH agent forwarding has the same problem. A signature over one exact request would be safe, but my PC has to make it at that moment, so it is the same as asking my PC.
- **Sending along who started the turn, and letting the far side decide.** The first version of this plan. Each computer has its own list of people, so they would need a shared one. It protects no better, since the sending computer has to be honest either way.
- **Keeping the limits and fixing each leak.** Each new way to start a turn is a new place to forget.
- **Full access for one project.** Shells of threads have no sandbox. The one for bots has a gap on the Mac ([#3881](https://github.com/mousse-agent/mousse/issues/3881)). It can come once a wall is proven.
- **Changing people and levels only at the computer itself.** Proposed, since it deletes the most. But a server without a screen is set up from one of my other computers, and there I am still me.
- **Deleting what bots carry between two computers.** Proposed for the same reason. It works for its owner, and `mayLeave` stops it for anyone else.
- **Letting a person define their own mix.** That is the page with switches again.
- **Asking me before each request from somebody else's computer is carried out.** It would let a thread I opened there by hand reach my PC. But a question that comes often is answered with yes, and a trick in an ordinary result would get past it anyway.
- **A model that judges each request.** It is good at catching an agent's mistakes, and Auto already does that inside a turn where the agent has such a mode. It is no wall against a person who tries until something gets through, so it can't decide who may do what. Nothing here needs a model of our own.
- **A signed pass that lets the other computer in for a day.** It works with nobody there, also for threads opened by hand. But it lies on a computer somebody else controls, and it opens everything on mine.

## 7. What it doesn't protect against

- **Full is Full.** Someone with Full on my Mac can run commands as me there, so also use my Mac's key to reach my PC, or the `mousse` command. Rule 4 holds as long as they stay inside Mousse. Give Full only to someone you would hand the unlocked computer to.
- **One macOS user is one person to macOS.** Two people who share it can't be kept out of each other's files by Mousse, only by a user account each (section 4). Of all that was asked for, this and the point above are what the plan does not reach.
- **What a Mac thread writes back can carry a trick.** The PC thread that started it runs with Full access and reads it. It arrives quoted, as data, like every result from elsewhere. That lowers the risk and doesn't remove it.
- **Reading is reading.** Whoever can read a project can read what its threads already contain, also things an agent fetched from elsewhere.

## 8. The work

Six pull requests here and two for the phone app (`mousse-client`). Each one leaves the default branch safe to use. There is no long-lived branch beside it.

```text
1 One gate ─────────────────┐
                            ├─ 3 The starter decides ─┐
2 Write down the starter ───┘                         ├─ 4 People, four levels ─┬─ 5 The mode stays
Prepared from the start: the reader's view, the phone ┘   with the phone app    │   with the phone app
                                                                                └─ 6 Ask the thread that started you
```

The order is what makes it safe: work from others stops leaving a computer (3) before my computers get Full on each other (4).

| | Pull request | Needs | Gone after it | Shown by |
|---|---|---|---|---|
| 1 | **One gate.** Everything another computer can open goes through it, refusals are logged there, reads aren't stored. Who may do what stays as it is | nothing | The checks beside the gate, the engine's own list of methods | A test walks everything the two networks can open, as a blocked device, and nothing opens. A name that skips the gate fails it |
| 2 | **Write down who started it.** `starter` on every queued message, goal, schedule, note, wake-up and run. Nothing is decided by it yet | nothing | nothing | All seven places that make a run, a restart in between, an edited queued message. Leaving it out doesn't build |
| 3 | **The starter decides.** What may start, what may be put together, what may leave, and `revokePerson`. Until 4, "me" is this computer and my phones | 1, 2 | `run.sent_from`, the searches back through runs, `deviceCleanup.ts` and the six listeners | Three profiles: Sam, Full on the second, reaches nothing on the third, by thread, bot, goal, wake-up or Stop. Blocked, Sam's turn, goal and schedule end |
| 4 | **People and four levels.** The two tables, `READS`, what a reader gets, picked projects, pairing, the Devices page, the question for computers already paired. Every limit that comes from a device goes with it, saved ones too | 3 | The switches, "Custom", "Work on threads", ten access classes, device limits, agent reach, bot levels, each bot's list of devices, the editor request, `net_node_policy` | Real builds, a second profile paired as each kind. A recording of all that is sent to a reader has only the listed fields, and never a name, title or id from a project that isn't ticked. The case in section 1 runs in the thread's own mode |
| 5 | **The mode stays, and nothing lowers a turn** | 4 | `setPermissionMode` everywhere, following the default, looking up parents, every mode a message, queue entry, goal or wake-up carries | Start, and fork into another mode. A stricter thread sends work to a looser one: refused, in words. So is a model without the mode. A job stricter than its thread is paused, says why, and is never raised |
| 6 | **Ask the thread that started you** | 4 | nothing | The Mac thread asks, the PC thread answers. After my partner writes there the tool is gone, after I write it is back. PC off and on again: it arrives once |

- 4 is one pull request because its parts are one switch: who may do what comes either from the device or from the person. It has one owner, who takes in the reader's view that is prepared beside 1 and 2.
- 5 and 6 can run side by side. `appTools/thread.ts` belongs to 6, everything else they share to 5.
- 4 and 5 each merge right after the phone app's half, once both were tried together. There is no support for older versions.
- Numbers taken: 43 for the run database (2), 3 for the network database (4), and in the routed contract `threads.create` 10 and `thread.fork` 6 (5).

### The shared pieces

Settled before anyone starts, so nobody waits. Each lands with the first pull request that uses it.

```ts
// src/shared/accessByPerson.ts
export const ME = 'me'
export type PersonId = string
/** null = all projects. A null inside the list = threads in no project. */
export type ProjectScope = readonly (string | null)[] | null
export interface Person {
  readonly id: PersonId
  readonly name: string
  readonly level: 'off' | 'read' | 'full'
  readonly projects: ProjectScope
}

/** Where work came from: typed here, another computer, or not known. Whose that computer is gets looked up. */
export type Starter = 'local' | 'unknown' | NodeId

export type ReaderProject = Pick<Project, 'id' | 'name' | 'order'>
export type ReaderThread = Pick<Thread, 'id' | 'name' | 'projectId' | 'createdAt' | 'updatedAt'> & { working: boolean }
export type ReaderAttachment = { id: string; name: string; mime: string; size: number }
export type ReaderMessage = Pick<ChatMessage, 'id' | 'role' | 'content' | 'timestamp'> & { attachments?: readonly ReaderAttachment[] }
export interface ReaderLists {
  kind: 'reader'
  projects: readonly ReaderProject[]
  threads: readonly ReaderThread[]
}

// src/mms/access/PersonAccess.ts
export interface PersonAccess {
  personOf(node: NodeId): Person
  /** Throws a refusal and logs it. `network` says which of the two networks the name came over. */
  gate(node: NodeId, name: string, network: 'net' | 'engine'): Person
  sees(person: Person, threadId: string): boolean
  mayStart(starter: Starter): boolean
  /** Compares the people behind two starters, not their computers. `unknown` matches only `unknown`. */
  sameStarter(a: Starter, b: Starter): boolean
  mayLeave(starter: Starter): boolean
  revokePerson(change: AccessChange): Promise<void>
}
export interface AccessChange {
  before: Person
  /** null: the pairing is gone. */
  after: Person | null
  nodes: readonly NodeId[]
}

/** The one way out. Only the place that puts the bridge together holds a client without a starter. */
export interface WorkExit {
  forStarter(starter: Starter): WorkClients
}
```

- `RunRecord` and the input of `RunStore.createRun` get `starter: Starter`, without a default.
- `WorkClients` holds the agents' port, the bots' port, the other computers' lists, what bots carry, and speech. Each call asks `mayLeave` when it is made, not when the client was handed out.
- What a reader gets is written out field by field. A full record is never copied and cut down.
- `gate` in 1 answers from today's settings and returns nothing; `Person` comes with 4.

```sql
-- 2: run database, step 43. Rows from before it don't know who started them.
ALTER TABLE runs ADD COLUMN starter TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE inbox ADD COLUMN starter TEXT NOT NULL DEFAULT 'unknown';

-- 4: network database, step 3
CREATE TABLE net_person(
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  level TEXT NOT NULL CHECK(level IN ('off','read','full')),
  projects TEXT CHECK(projects IS NULL OR (level='read' AND json_valid(projects) AND json_type(projects)='array')),
  CHECK(id!='me' OR level='full')
) STRICT;
CREATE TABLE net_node_person(node TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES net_person(id)) STRICT;
ALTER TABLE bridge_audit ADD COLUMN person TEXT;
ALTER TABLE bridge_audit ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
DROP TABLE net_node_policy;
```

The network database refuses any layout but its own when it opens (`checkSchema`), and has never had an update. So 4 brings the first one: check that the old layout is exactly step 2, change it in the same transaction, and check that the result equals a new one.

### Computers already paired, once, at the update to 4

All of them are shown on one page: "Whose are these?" Until the owner answers, nobody is taken for me. The owner answers at that computer, in its window or with `mousse-cli`, so a server without a screen is claimed over SSH:

- One that may run Full access turns today, phones included, stays Full. It could run any command already.
- A blocked one stays Off. If the switch that lets other devices work here is off, all of them become Off: today it stops their reading too.
- Any other becomes Read-only. This is the default pairing of today, so most people will see it, and one press on "Mine" gives it Full.
- Older goals and schedules don't say who made them. One with a device's limit came from another computer: it is paused with a note, and whoever resumes it is its starter. One without counts as unknown: it goes on here, and can't use other computers until I edit or resume it.
- Queued messages with a limit are few and short-lived. One in a stricter mode than its thread's is not sent: a note in the thread says so and gives the text back.

**Size.** The 18 files that hold the machinery today have 3,034 lines. With what goes in the other 58, most of all in `OrchestratorService.ts` and `BotEngine.ts`, and each bot's list of devices, about 3,300 lines go. New code (people and their pages, the starter on every record, the reader's fields and projects, ending access, asking back) is about 1,900. So Mousse should end at least 1,000 lines smaller. These are estimates without the phone app. Each pull request says its own numbers, and after the sixth the sum has to be below today's.

## 9. What people lose

- "Work on threads" without a shell, the default level today.
- Changing the mode in the middle of a thread. Almost every other product allows it, so forking has to be one step. "Always allow" rules in a thread stay.
- With Read-only: talking to bots, usage, automations, pull request pages, speech, watching the browser. Today's "View and chat" had them.
- Choosing, per bot, which devices see it. My computers see my bots, and so does anyone with Full. A private bot stays private, and one that some device with Full was left out of becomes private.
- Different access for two of my own computers. A computer I trust less has to be put under another person.
- A device lowering its own access, and one switch that turns all devices off. Setting people to Off or turning the network off does it.
- Letting running work finish when access is taken away. It ends.
- Agents in a stricter thread giving work to a looser one.
- A thread opened by hand on somebody else's computer reaching mine. It has to be started from a thread of mine.
- A mode of its own for a schedule that writes into an existing thread. It runs in that thread's mode. One that opens new threads keeps its own.

## 10. Beside this plan

- **Groups, shared threads.** A link in a channel shares one thread read only, which fits. "Give control" of one thread doesn't exist here: control of a thread in Full access is Full on the computer. Work package 20 there has to say so.
- **[#866](https://github.com/mousse-agent/mousse/issues/866)** says "no viewer levels" and "anyone in a thread answers approvals". This plan has a read level, and only Full answers. The issue needs an update. The plans it links are no longer in the repository.
- **[#2964](https://github.com/mousse-agent/mousse/issues/2964)**, an agent elsewhere posing as a person: the mark stops being a limit and is a label. An agent of another computer still can't answer approvals, and that still rests on the mark.
- **"Make private" for a project** is a separate wish and works on top.

## 11. How we know it is done

1. Every row of the second table in section 2 is played on real builds with three profiles, and recorded.
2. The tests of section 3 pass, and those of rules 1 and 2 walk everything that can be opened instead of a chosen few.
3. A search for a device limit, a reach, a ceiling or a bot level in `src` finds nothing.
4. The case this began with: a message from my Mac to a Full access thread runs like one typed at the PC.
