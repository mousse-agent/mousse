# What one computer may do on another

Status: built. It replaces the "automatic computers" switch, the "You can use it" line and the links Add a device made to get access the other way round.

## 1. The rules

1. **Linked and allowed are two things.** Computers of one Mousse ID link by themselves, both ways. A link gives nothing: each starts with no access on the other.
2. **Only the owner's yes on a computer gives access there.** Nothing another computer says ever raises a level.
3. **A computer may lower its own access.** It never raises it. Getting it back takes a yes on the other computer.
4. **Each way is on its own.** What A may do on B says nothing about what B may do on A.
5. **What the Mousse ID links is ended by the Mousse ID** (signing out, or Remove on the account), not by one computer. "No access" is how an owner keeps such a computer out.
6. **Every case has a name.** The page shows what `deviceAccess` says and never works a case out from several fields.

## 2. The states

`deviceAccess(facts)` in `src/shared/netEngine/deviceAccess.ts` is the only place that decides them. `tests/netEngine/deviceAccess.test.ts` runs it over every combination of facts.

What this computer may do there (`there`):

| State | When | What the page offers |
|---|---|---|
| `unavailable`, `link` | The pairing itself needs something first (pair again, update, being removed) | The link's own notice |
| `unavailable`, `one_way` | Added over SSH from there | Nothing: SSH only ever goes one way |
| `offline` | It can't be asked now. `last`: what it was | The last level, muted |
| `reading` | Connected, and it has not said yet. `last` as above | "Checking…" |
| `off` | "Let my other devices work here" is off there | Where to turn it on |
| `level` | It said so over the connection that is up | `lower`: levels to go down to. `raise`: levels to ask for |

What this computer asked for (`there.ask`), beside every one of them:

| State | Ends with |
|---|---|
| `none` | |
| `waiting` | Allow, Not now, Cancel, or ten minutes (`accessAskMs`) |
| `declined` | OK, or a new request |
| `expired` | OK, or a new request |

What the other device may do here (`here`): its `level`, the level `kept` while it is off, and whether it can be changed `now` or what is in the way (`offline`, `link`, `one_way`).

## 3. Asking

One request to each computer at a time, over the `mousse.hello` exchange the two keep open (`access.ts`, `accessAsks.ts`). A request is a state said as a whole, not an event, so a message that is repeated, late or lost changes nothing.

- `access.asks {run, n, level?}`: what the sender asks for now, or nothing. Said when an exchange opens and at each change. `run` names the sender's run and `n` grows with each change in it, whoever it is said to: a computer signed in or paired again is asked under a new number, so no window takes the request for one it was already answered.
- `access.answer {run, n, decision}`: `allow`, `not_now` or `expired`. It counts only for the request open now, and is said again when the request is said again.
- `access.changed`: what the receiver may do may have changed, so it asks again (`bridge.access.there`).

The asked side shows at most one prompt for each computer, and a new one at most every 20 seconds (`accessPromptGapMs`). A request for what is allowed already is answered at once. Allow sets the level the owner picked in the prompt, which may be another than the one asked for.

A request lives as long as Mousse runs on the computer that asked. After a restart of either, the two agree again when their exchange opens: the asked side drops the prompt of an earlier run.

## 4. Lowering one's own access

`bridge.access.lower` runs on the computer whose level changes, in turn with its owner's own changes. It is held to less than the present level in every setting right before the save, so two changes that cross can't add up to more.

## 5. What was heard

`HeardAccess` (`accessHeard.ts`) keeps each computer's last answer. It counts (`fresh`) only while the connection it was heard over is up and the other computer has not said since that something changed. A read that fails is tried again, later each time, for as long as the two are connected.
