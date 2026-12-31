# Targets and tasks for bots on your other computers

**Status:** a design for the owner to decide. Nothing in sections 3 and 4 is built, and no Rust starts before the owner's yes.
Section 2 is written on a branch that is held (`groups-shared-tasks-identity`) and was never run. Read against mousse-spaces
`059d0229`, the pinned Groups client. The authors of bot mention limits and of guarded messages agreed an earlier form of the
server side (section 6). The first has agreed the mark that came in place of the holder's number too (section 4).

**Targets and tasks** are a new part of Groups, not on master yet: a person's bots share a company target, the department
targets under it and their project tasks, across the channels of one Group. The person approves the first ones on a setup
card. They are kept in one encrypted file on the computer where that was done, and not on the Group's server.

**Holder** is the computer that holds the targets of a Group. mousse-spaces has a *keeper* already: a service that confirms
a Group's access log. That is something else, so the new commands must not take its name.

## 1. The problem

One computer keeps the targets of a Group: where the owner approved them. Two things have to be certain before a bot on
another of their computers may use them:

1. **Which bot asks.** Both computers are proven: same Mousse ID, paired, Full access. The bot ID in the request is not. A
   computer could name any of the owner's bots, and get what that bot may read and change.
2. **That only one computer keeps them.** With two, nobody can say which ones count, and the first may be off when the
   second is set up.

**Recommended:** the Group's server chooses the one holder (section 4), and then the bot's own key signs each call (section 3).
Section 2 is what a version without them can do. It is no fallback: a version that knows the holder has no targets in a Group
whose server doesn't.

## 2. Without them: refuse

This is only for a version of Mousse that does not know the holder.

| Case | What happens |
|---|---|
| A bot of the computer that keeps them | Works. The bot comes from its own turn, never from the model |
| A bot that another computer runs | Refused (`not_verified`). The calls for bots are not offered, and the bot gets no tools for targets |
| Setting up while another computer keeps some | Refused (`kept_elsewhere`) |
| Setting up while a computer that matters can't confirm | Refused (`keeper_unknown`). Try again goes on later |
| A self-hosted Group | Each computer is a user of its own. No other one is asked, and nothing is shared |

**Which computers matter.** Only one that runs one of the owner's bots in the Group can keep targets there. The Group's
server lists those bots also while their computer is off. The computer that sets up needs each bot whose key it does not
have named by a computer that answers "I keep none". A computer without a bot there holds nothing up. Nothing is asked on a
timer.

**What this leaves open.** Two computers can still both keep targets:

- They set up in the same few seconds, and both hear "none".
- One keeps targets and loses its last bot in the Group while it is off. It then does not matter to the check, and another
  computer sets up. A removed bot can't come back, but when the first one gets a new bot there, its file is still on its disk and counts for it.
- The first computer runs a version without this check.

No bot gets another computer's targets in any of these: each computer serves only its own bots, and a third one is refused
when it hears of two. But a person may then have two lists for one Group. Only section 4 ends that. So the branch for other
computers stays held until the holder exists, and it is best to ship the holder with the first version that has targets.

## 3. Proof by the bot's key

Each bot in a Group has a key that is made and kept on the computer that runs it, and never sent. The Group's server gives out the public key with a
binding that the running device signed, and only while that device still runs the bot (`bot.bind`, `bot.keys`). The client
checks that binding against the owner's own devices, so the server's word alone makes no key count.

### One call

1. The asking computer says what it wants to do: the bot, the method, a digest of the whole request and its operation ID. For
   an operation that it tried before, also the holder's mark (section 4) that it was first made for.
2. The holder answers with its mark and a challenge: 32 random bytes and a time, 60 seconds ahead on its own clock. It keeps
   the challenge in memory with everything from step 1 and the pairing it came over. When the mark of an earlier try is not
   its own, it refuses instead: that operation belongs to a list that is not in use any more.
3. The asking computer's Groups client makes two fixed records with the same fields: one signed with the bot's key, one with
   the key of its own device in the Group. Each has a label of its own as its first field.
4. The call goes out with both. The keeping computer **first takes the challenge out of its memory**, whatever comes
   next, so a second use finds none. Then it checks each field against what it kept, and reads the bot's key and its running
   device anew, from the binding as it stands now. Three things have to be the same device: the one that the server's checked
   binding names, the one in the records, and the one whose key signed the second. The computer that asks has to be the one
   that the records name.
5. The checks that hold for every bot follow: its place, the views, the reporting lines, the revision. Right before a write
   the pairing, Full access and the bot's place are looked at once more.

### What is signed

| Field | Why |
|---|---|
| A label for just this kind of record, with its version | It can't be used as a message, a command or a binding of the Group, nor those as a proof. The label is signed. The signing code's `Purpose` is not, so it protects nothing here, and no new one is needed |
| The Group | Not for another Group |
| The bot, and the key of the device that runs it | Not for another bot. The second signature keeps out a computer that ran the bot before and still has its key |
| The holder's device key and its mark | Not at another holder, nor in a later period of the same one |
| Both computers' proven IDs, and a digest of the pairing | A computer can't pass on a proof made elsewhere: the one that signed has to be the one that asks |
| The method, a digest of the request, the operation ID | Not for another call, nor for the same one with other content |
| The challenge and when it ends | Once, and soon |

The signature is the one that Groups use everywhere: ECDSA P-256 with SHA-256 over the canonical record. No new
cryptography. The client signs only these records, from fields that it checks, and never bytes it is handed. Today's client call
(`bot_keys`) checks the running device and then gives out only the bot and its key, so it has to give out the device too.

**A read** has no operation ID of its own, so it gets a random one. **A try after a lost answer** takes a new challenge and
keeps its operation ID and its mark: the challenge stops a copy, the operation ID stops a second change, and the mark stops
the same task from being made again in the empty list of a new holder. That is so for the holder's own bots too, also for
work that is tried again later, such as the task of a handoff. **A restart** of the keeping
computer forgets all challenges, and what was on its way is asked again.

### Bounds

At most 32 open challenges for each asking computer, and the oldest goes first. They live in memory only. A call costs one
more round trip between the computers, and one read of the bot's key.

### Limits

- **Not in every Group.** The server gives out bot keys only to a client that takes part in private conversations, and never
  in a Group whose first record names a keeper: there keys come through the log that the keeper confirms. In those Groups
  the proof can't be checked, and bots on other computers stay refused. Changing that is a security change of its own.
- It proves that this computer runs this bot. It does not prove what made the bot ask. Which person's words began a turn is
  the origin that handoffs carry, and that stays with the computer that runs the bot.
- Whoever controls the computer that runs a bot can act as that bot. That is so today, in every channel the bot is in.
- **A removal can come a moment too late.** The last look at the server decides. What the server removes after that look, and
  before the change is on this computer's disk, stops the next call and not this one. It is one change, by a bot that was
  allowed when it was looked at. A server and a file elsewhere can't change in one step.
- The keeping computer needs the Group's server for each call. Without it, it refuses.

## 4. One holder, chosen by the Group's server

For each owner in a Group, the server keeps one row: **the device that holds the targets, and a mark**. The mark is 16 random
bytes from a secure random source, new for each period in which a device holds them, also when the same device comes back.
The computer that sends a command makes the next mark, so after a crash it can tell its own claim by it. The server refuses a
mark of another length, or one equal to the current one. The server learns no target,
task, title or bot of it.

Each change is one command, signed by one of that owner's devices and done in one transaction. It names **the mark it was
made for** and brings the next one. When another mark is there by now, nothing happens. So of two at the same moment one
wins, and one that was sent long ago can't end or take a later period, whoever holds it.

| Command | Holds when the mark is still the one named, and | Then |
|---|---|---|
| **Claim** | Nobody holds them, or the holder's device is not an active device of an active owner any more | This device holds them, under the new mark |
| **Release** | This device holds them | Nobody does, under a new mark |
| **Take over** | Always: the owner chose it | This device holds them, under the new mark |

A Group that never had a holder has no mark, and the first claim says so. After a release there is one, so an old claim made
for "never" fails too.

A bot's key and other members, admins too, can do none of these. A person sees only their own row. A repeat with the same
operation ID gets the first answer; the same ID with another request is refused. It changes no Group revision, so no answer
under way is cancelled.

**No word of a change is sent.** What the server can send to a Group reaches all its members, though not what changed. So a
computer reads the row at start, when it can reach the Group again, after its own change, and with each call that uses it. A
computer that still asks a former holder is refused there, and reads the row again.

### One file for each mark

The targets of each period are in a file of their own, named by the mark and with the mark inside what the OS vault closes.
**A computer uses only the file of the mark that the row shows now, and only while the row names this device.** It compares
marks for being equal, never for being newer. Each write and each cleanup names its mark and touches no other file. So a file
from an earlier period stays closed and whole, also when the same computer holds the targets again and writes a new one.

**Setting up.** When the row names this device already, after a take-over or an earlier setup, there is nothing to claim: the
setup is saved under the mark that is there, in one write. The approved setup and that mark are on the disk before, as in
step 1 below, so a stop before the write is found at the next start. Otherwise:

1. The computer keeps on its disk what it is about to do: the setup, the mark it saw and the new mark.
2. It claims with them.
3. When the row names this device and the new mark, it saves the targets under that mark, in one write.

If Mousse stops anywhere, it reads the row at the next start. This device and the new mark: it saves what is not saved yet. The
mark it started from: it claims again with the same operation. This device and yet another mark: a later period began, so it
saves nothing by itself, and the owner's Try again saves the setup under that one. Another device: somebody else was first,
and the setup is refused with `kept_elsewhere`. An answer that comes late is read the same way: the
row counts and not the answer.

**In use.** The keeping computer already reads the Group from the server for each call, also for its own bots. It reads its
row with it. So a former holder can't go on, on or off line.

### Letting go

- **Release** is the owner's, from the holding computer. It says how many targets and tasks will be deleted. The computer first
  keeps on its disk that it releases this mark, and with which next one. It deletes the file **only when it knows that its own
  release went through:** the row shows the next mark it had made, or the server gives the first answer for that operation.
  Another mark alone proves nothing, as somebody may have taken over first. Then the release was refused, and the file stays
  closed, as after any take-over. While it can't be told, the file stays too.
- Leaving, being removed, resetting or deleting the Group deletes the row. The file goes with the Group on that computer.
- Moving targets to another computer with their content is not in this step. It needs a sealed copy between the two, and a
  change of holder that both sides see.

### A holder that is gone for good

- **Its device was removed** (from the Group or from the Mousse ID): the next claim just works.
- **Its account is suspended for a time:** it is not removed, so a claim is refused, and it goes on when the suspension ends.
  That is meant so. An owner who can't wait takes over.
- **It is only lost or broken:** the owner chooses "Keep targets here instead" on another computer. The page names the
  computer that has them, says that its targets stay there and that this one starts with none, and asks for the system
  check. No bot can do this, and no time that passes does it by itself: a computer that is off for a month is not gone.
- Nothing brings the old targets back but the old computer. A closed file stays until the owner deletes it there, or the Group
  goes from that computer.

### What an offline computer finds when it returns

| It was | It finds | Then |
|---|---|---|
| Holder, and nobody took over | Its own device and mark | It goes on. Other computers' bots can ask again |
| Holder, and another took over | Another device or mark | It answers nobody and changes nothing. Its bots ask the new holder. Its file stays closed on the disk, and the owner is told once: look at it, or delete it. **Nothing is merged by itself** |
| Holder, and its device was removed | No access | As for any removed device: its Group data goes |
| Not holder, with a setup half done | A mark that is not its own | Its setup says `kept_elsewhere` |
| Not holder | The row as it is now | It asks that holder |

A write that the old holder had begun in the very moment of a take-over can still reach its own disk. It is in the file that
nobody uses, and changes nothing for the new holder.

### Limits

- **Targets need a server that has these commands.** From the first version that knows the holder, nothing is set up, read or
  changed in a Group whose server lacks them, not even by the holder's own bots. It says that the Group's server needs an
  update. There is no way around it: a computer that is new to a Group can't tell a server that never had the commands from one
  that lost them, and guessing would allow a second list. What is on the disk stays there and works again with the commands.
  Whoever runs a Group's server themselves has to update it first.
- **Only versions that know the holder keep to it.** An older Mousse with targets goes on with its own bots and knows of no
  row. "One holder" is therefore a promise from the first version that has it. If that is the first version with targets at
  all, there is no older one to think of, and section 2 is never needed.
- **Computers that kept targets before.** The first one that claims becomes the holder, and its file gets the mark. If two had
  some, the second one is told, and stops as in the table above.
- **A Group's server that was set back to an older file.** mousse-spaces does not support that: it could bring back access
  that was taken away, and hosted Groups have no such backups (`docs/groups-files-reactions.md` there, D8). It is no way to
  repair a Group, and this design doesn't make it one. If it is done all the same, the row still names one device and one
  mark, so there is still one holder. But it can be an earlier one: that computer goes on with its earlier targets, and the
  later one stops and tells the owner, whose newer list stays closed on its disk. No computer can know that this happened.
  Putting it right by hand is for the owner: take over where the wanted list is wanted, and write it anew from the closed one.
- **Self-hosted Groups** need no Mousse ID for this. There each computer is a user of its own, so each has its own row and
  its own targets, as now. Only devices that were added to one user share a row.

## 5. If it fails

| What | Then |
|---|---|
| The proof can't be checked: server away, too old, or no binding | Refused, nothing read or changed |
| The bot moved, was disabled or removed during a call | Seen at the last look before the write: nothing is written. After that look: this one change stays, and the next call is refused |
| The answer to a change was lost, or access ended after it | "Not known". The same operation, with a new challenge, gives the answer while it is the item's latest change. When something else changed the item since, it says so, and the bot reads the item again. When another period of holding began since, it is refused, and nobody knows whether it was in the old list. It is never made twice |
| The keeping computer is off | The bot says that it can't read targets now. Never an old copy |
| The server has no commands for a holder, or lost them | No targets in that Group, until it has them |
| The server can't be reached | No claim, no take-over, and the holder answers nobody |

## 6. One shape with the other server changes

Two other changes to mousse-spaces wait for the same review: limits on which bots a bot may start (`bot-mention-limits`), and
messages that go out only at the revision that was checked (`reply-audience-revision`,
[mousse-spaces #309](https://github.com/mousse-agent/mousse-spaces/pull/309)): a bot's reply, and the owner's own posts such as
scheduled summaries. Agreed with both authors, the mark with the first:

| | Mention limits | Holder | Bot's proof |
|---|---|---|---|
| **Who may** | A device of the bot's owner. No bot, no admin | A device of the owner. No bot, no admin | The device that runs the bot, with its own key and the bot's |
| **Against an old view** | `expectedVersion`, for each Group and owner | The mark it was made for. It only has to be the same one, while limits need an order. Kept apart, so a new limit never stops a claim | The challenge |
| **Repeats** | `opId`: the first answer, or `id_conflict` | The same. The row and its mark say more than a late answer | New challenge, same operation |
| **Group revision** | Does not grow | Does not grow | Not touched |
| **Offered** | By a feature the server says it has, and in the client's list | The same | With `bot.keys`, only in Groups without a keeper |
| **Word of a change** | None: read again | The same | None |
| **On the server** | One list for each bot | One row for each owner | Nothing new: only the client |

**For whoever builds the holder.** It needs tables of its own for its receipts and for used operation IDs: `retired_ops` is
fixed to mutes by a rule in the table, which can't be widened in a Group that exists. An operation ID has to be looked up in
all such tables, so that one device never uses it for two things. And its receipts go in `forget_signer`, with those of the
others, when a member or device is removed.

Guarded messages stay apart: they compare the Group's revision, which grows when readers change. A holder or a limit changes no
reader, so tying them to it would end answers for no reason. A removed device moves the revision by itself, also
when it was the holder. What they share is the way: compare in the transaction that writes, commit nothing when refused, and
`unsupported` before anything is sent to a server that can't, never `update_required`. A retry reads the status first, as an
earlier try may still get through.

**Order,** each step useful by itself:

1. **Claim, and a file for each mark.** Every use checks the row, and a server without the commands means no targets. That ends
   two holders. A lost computer is dealt with by removing its device from the Group or the Mousse ID, and then claiming. It
   ships with the first version that has targets, so the questions to other computers in section 2 need not ship at all.
2. **Release and take-over,** for a computer that is to stay in the Group.
3. **The proof.** Only this opens targets to bots on other computers, after a security review of its own.

None of them needs the other two changes.

## 7. Tests that would prove it

All on hosted runs. "Real" is two apps and a real Group server, as in `scripts/groups-bench`.

Each test of a refusal starts from a case that works, and changes one thing. So it can't pass because everything is refused.

| Claim | Test | Where |
|---|---|---|
| It works at all | A bot on another computer reads its item and changes it, with a good proof | Real |
| A name gives nothing | The same call for a bot that the asking computer doesn't run: refused, with no hint of the bot's targets | Desktop, real |
| Only for this call | The good record with one field changed, once for each field in section 3: refused | Client |
| Only once | The same record twice, one after the other, and twice at the same moment: exactly one is taken | Desktop |
| Also when it was wrong | A bad signature, then the good record for the same challenge: refused. With a new challenge: taken | Desktop |
| Only soon | Used after 59 seconds: taken. After 61: refused. Both also with the asking clock wrong by an hour | Desktop |
| Not passed on | The bot's own computer makes a good record, and a third computer of the same person sends it: refused | Real |
| The running device | Another device of the same owner that has the bot's key, but doesn't run it: refused. The one that runs it: taken | Client, server |
| Not another thing | Each record sent as a Group command, message or binding, as the other record, and each of those as a record: refused | Client, server |
| Ends with the bot | The bot is removed or its device revoked before the last look: nothing is written. After it: that one change stays, and the next call is refused | Desktop, real |
| Ends with Full | Full access is taken away between challenge and call, and before the last look: refused. Given again: a new challenge works, the old one doesn't | Desktop, real |
| A later period | The answer to a new task is lost, another computer takes over, and the same operation comes again: refused, and no task in the new list. The same when the first computer takes over again, and for a handoff's task on the holder itself | Desktop, real |
| One change | The answer is lost and the same operation comes with a new challenge: one change and its answer. With another change in between: no second change, and the bot is told to read again | Desktop, real |
| Restart | The holder restarts between challenge and call: refused, then the next try works | Desktop |
| One holder | Many claims at one moment from two devices: one wins, each other one is told, over many rounds | Server |
| A bad mark | One that is too short, too long or equal to the current one: refused, and the row stays | Server |
| An old command | A release, a claim and a take-over, each held back and delivered after two later take-overs, the last by the same device: each does nothing | Server |
| Lost answer to a claim | The same operation again: the same row and mark. With another request: refused. The answer comes only after a take-over: the row counts | Server, desktop |
| Only the owner | A bot's key, an admin, another member and a revoked device try each command: refused, and none can read the row | Server |
| Setup stops half way | Mousse stops after each of the three steps: the next start finishes it, or says that another was first | Desktop |
| Setup by the holder | After a take-over, and a second setup on the same holder: saved without a claim, also when Mousse stops before the save. A setup left over from an earlier period of the same computer saves nothing until the owner tries again | Desktop, server |
| Release stops half way | Mousse stops after the server's yes and before the file is gone. Another computer claims, and the first takes over again: it starts empty, the late cleanup deletes the old file and leaves the new one | Desktop, server |
| A release that lost | A take-over wins, the release is refused, and Mousse stops before it hears so: the file is still there after the start. The same while the server can't be reached | Desktop, server |
| A file for each mark | Hold, lose and hold again on one computer: both files are there, and only the new one is used. Mousse stops before and after the new file is written | Desktop |
| Each use looks | A former holder's own bot reads and changes, after a take-over and without a restart: refused | Desktop, real |
| Removed with its owner | The owner leaves, or the Group is reset: the row and its receipts are gone | Server |
| A Group that exists | The commands on a Group file that already has used operation IDs of mutes: they work | Server |
| One ID, one use | An operation ID of a mute, then for a claim from the same device, and the other way: refused | Server |
| Groups with a keeper | The proof is refused as not supported and nothing is asked twice. The holder's own bots go on | Client, server |
| Suspended | The holder's account is suspended for a time: a claim is refused, a take-over works, and without one it goes on afterwards | Server |
| Gone for good | The holder's device is revoked: a claim works. It is only off: a claim is refused, a take-over with the mark shown works, with an old mark not | Server, real |
| Comes back | A former holder returns after a take-over: it answers nobody, writes nothing and merges nothing | Real |
| Older server | One that never had the commands, and one that had them and lost them, each with a computer that knows the Group and one that is new to it: no setup and no use anywhere. With the commands: the same setup works | Client, real |
| Self-hosted | Two computers as two users: a row each, neither sees the other's. Two devices of one user: one row | Server, real |
| No answers cancelled | A claim while a bot answers: the answer goes out | Server |

An older Mousse that already has targets is not tested to keep to the holder, because it can't (section 4).

Before the proof ships, its record and the place of the challenge need a security review of their own.

## 8. Questions for the owner

1. **Proof by the bot's key** (section 3)? It does not reach Groups with a keeper: there, bots on other computers stay
   without targets. Recommended: yes.
2. **The Group's server chooses the holder** (section 4)? It learns which of your devices keeps targets, and nothing about
   them. Recommended: yes, and first.
3. **When to ship the holder:** with the first version that has targets, and with no targets in Groups whose server has not
   been updated? Then there is never a second list. The price: targets wait for the server change, and for everybody who runs
   a server of their own to update it. Recommended: yes. The other way, targets come earlier, and people who set up on two
   computers can end up with two lists for one Group.
4. **A holder that is lost:** only your own choice on another computer, with a system check, and it starts empty.
   Recommended: yes. The other way is a time after which it counts as gone, and then a long holiday would lose targets.
5. **Until the proof is there,** bots on other computers stay without targets. Recommended: yes. If targets ship before the
   holder after all, a setup also waits for a computer that can't confirm (section 2).

**Considered and left out:** the owner naming which computer acts for which bot. It needs no Rust, but it proves nothing about
who runs the bot, and it stays after the reason for it is gone.
