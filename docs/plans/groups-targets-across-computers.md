# Targets and tasks for bots on your other computers

**Status:** a design for the owner to decide. Nothing in sections 3 and 4 is built, and no Rust starts before the owner's yes.
Section 2 is written on a branch that is held (`groups-shared-tasks-identity`) and was never run. Read against mousse-spaces
`059d0229`, the pinned Groups client. The authors of bot mention limits and of guarded messages agreed the server side of
sections 3 and 4 (section 6).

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

**Recommended:** the bot's own key signs each call (section 3), and the Group's server chooses the one holder (section 4).
Until both are there, section 2 holds.

## 2. Until then: refuse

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

**What this leaves open,** and section 4 closes: two computers that set up in the same few seconds can both hear "none", and
both keep some.

## 3. Proof by the bot's key

Each bot in a Group has a key that only the computer that runs it holds. The Group's server gives out the public key with a
binding that the running device signed, and only while that device still runs the bot (`bot.bind`, `bot.keys`). The client
checks that binding against the owner's own devices, so the server's word alone makes no key count.

### One call

1. The asking computer says what it wants to do: the bot, the method, a digest of the whole request and its operation ID.
2. The keeping computer answers with a challenge: 32 random bytes and a time, 60 seconds ahead on its own clock. It keeps
   the challenge in memory with everything from step 1 and the pairing it came over.
3. The asking computer's Groups client signs, with the bot's key, one fixed record.
4. The call goes out with the signature. The keeping computer **first takes the challenge out of its memory**, whatever comes
   next, so a second use finds none. Then it checks each field against what it kept, reads the bot's key anew, and checks
   the signature.
5. The checks that hold for every bot follow: its place, the views, the reporting lines, the revision. Right before a write
   the pairing, Full access and the bot's place are looked at once more.

### What is signed

| Field | Why |
|---|---|
| Purpose and version, with a signing purpose of its own | It can't be used as a message or a command of the Group, nor those as a proof |
| The Group | Not for another Group |
| The bot, and the key of the device that runs it | Not for another bot, nor after the bot moved |
| The keeping device's key | Not at another holder |
| Both computers' proven IDs, and a digest of the pairing | A computer can't pass on a proof made elsewhere: the one that signed has to be the one that asks |
| The method, a digest of the request, the operation ID | Not for another call, nor for the same one with other content |
| The challenge and when it ends | Once, and soon |

The signature is the one that Groups use everywhere: ECDSA P-256 with SHA-256 over the canonical record. No new
cryptography. The client signs only this record, from fields that it checks, and never bytes it is handed.

**A read** has no operation ID of its own, so it gets a random one. **A try after a lost answer** takes a new challenge and
keeps its operation ID: the challenge stops a copy, the operation ID stops a second change. **A restart** of the keeping
computer forgets all challenges, and what was on its way is asked again.

### Bounds

At most 32 open challenges for each asking computer, and the oldest goes first. They live in memory only. A call costs one
more round trip between the computers, and one read of the bot's key.

### Limits

- **Not in every Group.** The server gives out bot keys only to a client that takes part in private conversations, and never
  in a Group whose first record names a keeper: there keys come through the log that the keeper confirms. In those Groups
  the proof can't be checked, and section 2 stays. Changing that is a security change of its own.
- It proves that this computer runs this bot. It does not prove what made the bot ask. Which person's words began a turn is
  the origin that handoffs carry, and that stays with the computer that runs the bot.
- Whoever controls the computer that runs a bot can act as that bot. That is so today, in every channel the bot is in.
- The keeping computer needs the Group's server for each call. Without it, it refuses.

## 4. One holder, chosen by the Group's server

For each owner in a Group, the server keeps one row: **the device that keeps the targets, and a number that grows with each
change of it**. The server learns no target, task, title or bot of it. Each change is one command, signed by one of that
owner's devices and done in one transaction, so of two at the same moment one wins and the other is told so.

| Command | Holds when | Then |
|---|---|---|
| **Claim** | Nobody holds them, or the holder's device is not an active device of an active owner any more, and the number is the one the asker saw | This device keeps them. The number grows |
| **Release** | This device keeps them | Nobody does. The number grows |
| **Take over** | The number is the one the owner was shown | This device keeps them. The number grows |

A bot's key and other members, admins too, can do none of these. A person sees only their own row. A repeat with the same
operation ID gets the first answer; the same ID with another request is refused. It changes no Group revision, so no answer
under way is cancelled.

**No word of a change is sent.** What the server can send to a Group reaches all its members, though not what changed. So a
computer reads the row at start, when it can reach the Group again, after its own change, and with each call that uses it. A
computer that still asks a former holder is refused there, and reads the row again.

**Setting up.** Claim first, then save the targets. If Mousse stops in between, this computer is the holder with nothing
kept, and Try again goes on from there. The other computer's setup is refused with `kept_elsewhere`, however close the two
were. The questions to other computers in section 2 are then not needed.

**In use.** The keeping computer already reads the Group from the server for each call. It reads its row with it, and answers
only while it is the holder, under the number it knows. So a former holder can't go on, on or off line.

### Letting go

- **Release** is the owner's, from the keeping computer. It says how many targets and tasks will be deleted. The server is
  told first, and the file goes once it confirmed. If Mousse stops in between, the file is not used any more and goes at the
  next start.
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
- Nothing brings the old targets back but the old computer.

### What an offline computer finds when it returns

| It was | It finds | Then |
|---|---|---|
| Holder, and nobody took over | Its own row, the same number | It goes on. Other computers' bots can ask again |
| Holder, and another took over | Another device, a higher number | It answers nobody and changes nothing. Its bots ask the new holder. Its file stays closed on the disk, and the owner is told once: look at it, or delete it. **Nothing is merged by itself** |
| Holder, and its device was removed | No access | As for any removed device: its Group data goes |
| Not holder, with a setup half done | A row of another device | Its setup says `kept_elsewhere` |
| Not holder | The row as it is now | It asks that holder |

A write that the old holder had begun in the very moment of a take-over can still reach its own disk. It is in the file that
nobody uses, and changes nothing for the new holder.

### Limits

- Needs a server that has these commands. The client lists them only then. On an older one section 2 stays.
- **Computers that kept targets before.** The first one that claims becomes the holder. If two had some, the second one is
  told, and stops as in the table above.
- **A server that was restored from a backup** may give an earlier number than a computer knows. That computer refuses, and
  the owner has to take over. It never takes the lower number as the newer one. The backup may also bring back a holder's
  device that was removed since. A plain claim is then refused, and a take-over works.
- An older Mousse knows nothing of the row and goes on with its own bots. It serves no other computer.
- **Self-hosted Groups** need no Mousse ID for this. There each computer is a user of its own, so each has its own row and
  its own targets, as now. Only devices that were added to one user share a row.

## 5. If it fails

| What | Then |
|---|---|
| The proof can't be checked: server away, too old, or no binding | Refused, nothing read or changed |
| The bot moved, was disabled or removed during a call | Seen right before the write. Nothing is written |
| The proof or access ended after the write | "Not known". The same operation, with a new challenge, settles it |
| The keeping computer is off | The bot says that it can't read targets now. Never an old copy |
| The server can't be reached | No claim, no take-over, and the holder answers nobody |

## 6. One shape with the other server changes

Two other changes to mousse-spaces wait for the same review: limits on which bots a bot may start (`bot-mention-limits`), and
messages that go out only at the revision that was checked (`reply-audience-revision`,
[mousse-spaces #309](https://github.com/mousse-agent/mousse-spaces/pull/309)): a bot's reply, and the owner's own posts such as
scheduled summaries. Agreed with both authors:

| | Mention limits | Holder | Bot's proof |
|---|---|---|---|
| **Who may** | A device of the bot's owner. No bot, no admin | A device of the owner. No bot, no admin | Whoever holds the bot's key |
| **Against an old view** | `expectedVersion`, for each Group and owner | The same, with a number of its own, so a new limit never stops a claim | The challenge |
| **Repeats** | `opId`: the first answer, or `id_conflict` | The same | New challenge, same operation |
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

**Order:** the holder first. It is useful by itself, as it closes the gap between two setups. The proof comes second, and only
it opens targets to bots on other computers. Neither needs the other two changes.

## 7. Tests that would prove it

All on hosted runs. "Real" is two apps and a real Group server, as in `scripts/groups-bench`.

| Claim | Test | Where |
|---|---|---|
| A name gives nothing | A same-account computer with Full names a bot it does not run: refused, with no hint of the bot's targets | Desktop, real |
| Only for this call | A good proof with one field changed, once for each field in section 3: refused | Client |
| Only once | The same proof twice, one after the other and at the same moment: at most one is taken | Desktop |
| Also when it was wrong | A bad signature, then the right one for the same challenge: refused | Desktop |
| Only soon | One that ends in 60 seconds, used after 61, also with the asking clock wrong by an hour: refused | Desktop |
| Not passed on | A third computer sends a proof that the bot's computer made: refused | Real |
| Not another thing | A proof sent as a Group command or message, and each of those as a proof: refused | Client, server |
| Ends with the bot | The bot moves, is removed, or its device is revoked, before the call and between proof and write | Real |
| One change | The answer is lost and the same operation comes with a new challenge: one task | Desktop, real |
| Restart | The keeping computer restarts between challenge and call: refused, then the next try works | Desktop |
| One holder | Many claims at one moment from two devices: one wins, each other one is told, over many rounds | Server |
| Lost answer to a claim | The same operation again: the same row and number. With another request: refused | Server, client |
| Only the owner | A bot's key, an admin, another member and a revoked device try each command: refused, and none can read the row | Server |
| Setup stops half way | Mousse stops after the claim and before the save: Try again finishes, and no other computer can keep some | Desktop |
| Removed with its owner | The owner leaves, or the Group is reset: the row and its receipts are gone | Server |
| A Group that exists | The commands on a Group file that already has used operation IDs of mutes: they work | Server |
| One ID, one use | An operation ID of a mute, then for a claim from the same device, and the other way: refused | Server |
| Groups with a keeper | The proof is refused as not supported, nothing is asked twice, and section 2 holds | Client, server |
| Suspended | The holder's account is suspended for a time: a claim is refused, a take-over works, and without one it goes on afterwards | Server |
| Gone for good | The holder's device is revoked: a claim works. It is only off: a claim is refused, a take-over with the number shown works, with an old number not | Server, real |
| Comes back | A former holder returns after a take-over: it answers nobody, writes nothing and merges nothing | Real |
| Backup | A server restored to an earlier number: the holder refuses. One restored with a removed holder's device back: a claim is refused, a take-over works | Server, real |
| Older versions | A server without the commands, and an older app beside a new one: section 2 holds, nothing opens | Client, real |
| Self-hosted | Two computers as two users: a row each, neither sees the other's | Server, real |
| No answers cancelled | A claim while a bot answers: the answer goes out | Server |

Before the proof ships, its record and the place of the challenge need a security review of their own.

## 8. Questions for the owner

1. **Proof by the bot's key** (section 3)? It does not reach Groups with a keeper: there, bots on other computers stay
   without targets. Recommended: yes.
2. **The Group's server chooses the holder** (section 4)? It learns which of your devices keeps targets, and nothing about
   them. Recommended: yes, and first.
3. **A holder that is lost:** only your own choice on another computer, with a system check, and it starts empty.
   Recommended: yes. The other way is a time after which it counts as gone, and then a long holiday would lose targets.
4. **Until then** bots on other computers stay without targets, and a setup waits for a computer that can't confirm.
   Recommended: yes.

**Considered and left out:** the owner naming which computer acts for which bot. It needs no Rust, but it proves nothing about
who runs the bot, and it stays after the reason for it is gone.
