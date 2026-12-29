# Add a bot from any of your computers

**Decided: option A** (consent on the asking computer, no prompt on the bot's computer). Let the owner add, from any computer signed in to their Mousse ID, a personal bot that lives on another of their computers. The bot keeps running, and keeps its keys, on the computer it lives on. This adds two routed calls on the bot's computer and changes one rule in [remote bots](remote-bots.md): adding a bot to a Group from another computer is no longer kept to the bot computer's own window. For this one action, verified ownership is enough: it needs neither Full bot access nor the bot being shared with the asking computer.

## The problem

"Add your bot" lists only the bots stored on the computer showing the sheet:

- `personalBotStore` builds the choices from `chat.list()` of this profile only (`src/mms/groups/abilities/personal.ts`), and `GroupPersonalBots.prepare` refuses any other `mousseBotId`.
- After admission, the responder starts on the computer that admitted the bot (`livePersonal.ts`, `GroupResponders.admitted`). The Group records that computer as the bot's runner and its key stays there ([membership across devices](group-membership-across-devices.md) §4.5).
- Group permission calls accept local windows only (`registerPermissions.ts`, `ROUTED_LOCAL_METHODS`).

So the bot has to be admitted on the computer it lives on. The bots of the owner's other computers are already known here: `bots.remote.list` and `RemoteBotRegistry` list them with the computer's name and whether it is offline, and update when computers come and go.

The spinner and "The Group server is busy right now" are a separate defect, owned by the Group latency work: the client's limit of 8 calls in flight refuses with `busy`. This plan does not change that limit, and it must not add load to it.

## What the owner sees

- The sheet shows this computer's bots first, as today, then "On your other computers", grouped by computer. Local bots never wait for the other computers.
- Each row has the bot's face and name. When two bots have the same name, the row adds the computer's name. When two computers have the same name, it adds the start of the computer ID.
- Each of the owner's other computers on the same Mousse ID is asked for its list (`groups.computer.personal.list`) as the sheet opens, and its rows appear as its answer comes. Bots already shared with this computer show at once from the Bots list, before that answer. Nothing waits for an offline computer.
- A computer that is offline keeps its last known rows, greyed out ("AGIbook is offline"). Rows update as soon as that changes, with no polling.
- A row can be chosen only once its computer has answered the list call, which it does only for a computer of the same account. The Bots list alone does not prove that.
- A bot already in the Group is not listed, wherever it lives.
- Choosing a remote bot reads its permission template and choices (skills, calendars) from that computer. Add then sends the request there, and the sheet shows "Adding on AGIbook…" until the answer comes back.

## The calls

Version 1 of two routed calls, offered by the bot's computer (B) to the asking computer (A) only:

1. `groups.computer.personal.list { groupId }`: B's own `groups.personal.list` answer (snapshot ID, roles version, template, joinable bots), read under B's Group session. Public bot fields only. Private bots and a caller whose bot access is Off get nothing. These checks run again at commit and before delivery.
2. `groups.computer.personal.add`: the same input as `groups.personal.add`, including `opId`. B runs its own native admission, signed with its own key, so B becomes the runner and starts the responder. It answers `added` with the bot ID, `refused` with a safe reason, or `unknown`.
3. A status read reuses `add` with the same `opId`: an identical retry returns the current state from the journal and never adds twice.

The calls are plain rows of neither `ROUTED_METHODS` nor the phone calls. They follow the phone admission gate ([groups-phone-admission](groups-phone-admission.md)) with "computer" in place of "phone".

## Authority

B offers and answers the calls only while all of these hold, checked on every call, again at commit, and again before the answer is delivered:

- **Same account, verified.** A is in B's `account.devices` with an account grant, proven by the `mousse.hello` computer proof. A supplied member, computer or account ID is never taken as evidence. A computer of another Mousse ID, even if paired, is not offered the calls, and its rows say "Signed in with a different Mousse ID".
- **No explicit restriction.** Full bot access and the bot's own Devices list are not required: a new device starts at Use and each bot at its own computer only, so requiring them would hide every bot by default. What the owner set on purpose still holds: a device whose bot access on B is Off is refused, and a private bot is neither listed nor added. The caller acts for itself: no agent, bot or intermediate device (`startedFrom` empty), and not a phone (phones keep [their own flow](groups-phone-admission.md)).
- **Minimal disclosure.** The list gives bot ID, name and public look only, plus the permission template. Admission gives A nothing more: it does not open the bot's chat, files or memory to A, which still follow the bot's Devices and A's bot access level.
- **Group rights on B.** B's own Group session is current for the same Group, member and stay as A's, and B's own rights allow the add (only the owner admits a personal bot, [D7](groups-access-decisions.md)). If B isn't in the Group yet, the row says "AGIbook isn't in this Group yet" (see below).
- **Binding.** Each request is bound to A's device and pairing, A's account grant, B's profile and owner login, the Group, the membership period and B's signing device. Losing any of them (revoked pairing, A taken off the Mousse ID, bot access set to Off, the bot made private, sign-out on either side, a changed login, leaving the Group) aborts what is open and discards late replies. A new grant does not inherit an old request.

## Consent

On A, the owner sees the same sheet as for a local bot, built from B's template, and the facts it already shows ("You read every conversation here that it is in…"). Their Add on A, bound to the sheet's digest and B's snapshot ID, is the consent. B rejects a request whose snapshot or roles version changed and never refreshes consent silently.

**Options considered:**

- **A. Consent on the asking computer (chosen).** With Full bot access and the same verified account, B admits without a prompt. No trip to the other computer. The trust this takes: B cannot tell a person's Add on A from a request A sends by itself. The digest proves the choices did not change, not that a person saw them. A compromised computer with Full bot access on B can therefore add B's bots to Groups the owner is in, within the owner's own rights there. Because Full access is not required, this reaches any computer on the owner's Mousse ID. The limits: only the owner's own Groups and rights, only bots not made private, never a computer set to Off, and taking A off the Mousse ID or setting it to Off ends it.
- **B. Confirm on the bot's computer, as phones do.** Safer against a compromised computer that has Full access, but it forces a switch of computer, which this work is meant to remove.

## Cached rows

The sheet keeps the answers of `groups.computer.personal.list` in memory only, keyed by profile and signed-in Mousse ID. They are dropped on sign-out, on an account switch, when a computer is taken off the Mousse ID or revoked, and for a computer set to Off or a bot made private, the moment the list says so.

The first fill comes from the Bots list, whose copy is on disk per profile (`RemoteBotRegistry`, `bots/` in the profile folder). It already drops a computer's bots, with their copies on disk, when that computer refuses or leaves the owner's computers. Not yet verified: that a Mousse ID sign-out or account switch counts as leaving, since the registry keeps computers it can't know at that moment. Slice 3 checks this and adds a test. If it doesn't, the sheet ignores Bots list rows for computers that are not current same-account computers.

## Retries and recovery

- A saves the exact submitted request (the choices, `opId`, snapshot ID and computer) durably before sending. If that save fails, nothing is sent. After a restart, A resends that same request, so B's journal answers it as an identical retry. The saved request is deleted once a terminal answer is shown.
- B reuses the phone admission owner journal: the ID and the intent digest are reserved with the caller binding before admission. An identical retry returns the current state, and a changed intent under the same ID conflicts. It shares that journal's rules: one pending add per bot from each asking device, each reserved for ten minutes and checked again at confirm and commit. Its old cap of three pending adds in all is being removed in the bundled Groups client (mousse-spaces `groups-no-limits-client`); the desktop picks that up with the next `SPACES_COMMIT`.
- If B goes offline mid-add, A shows `unknown` and keeps the ID. When `PeerDirectory` reports B back, A sends the same request once. A never moves the add to another computer.

## When the bot's computer is not in the Group

**Not supported today; needs a Groups server change.** In the Groups server (mousse-spaces, read at origin/main 3089b15):

- A personal bot's runner must be one of the owner's member devices: `bots.runner` is a foreign key to `devices(id, member_id)` (`crates/spaces-store/src/schema.sql`), and `bot.approve` makes the approving device the runner (`crates/spaces-store/src/apply.rs`). A bot key alone is never a runner.
- A runner device is an ordinary member device: it reads everything the owner reads, and private conversation keys are sealed to member devices only ("a bot reads on its owner's devices", `crates/spaces-store/src/private.rs`). Bot replies are stored under the runner device's key (`crates/spaces-store/src/bots.rs`).
- Devices have no reduced scope. A same-Mousse ID computer joins only by auto-bind as a full member device (`source='account'`), and auto-bind is off by default on the server (`MOUSSE_SPACES_AUTO_BIND_DEVICES`).

So the calls above work only when B is already one of the owner's devices in that Group. When it is not, the row says "AGIbook isn't in this Group yet" and nothing is enrolled: B never becomes a member device as a side effect of adding a bot.

**Proposed server change (separate approval, Rust, mousse-spaces and the bundled client):** a delegated runner.

1. A new owner-signed record `bot.runner` {group, owner, bot ID, bot public key, runner endpoint}, signed by one of the owner's member devices (A), behind a new feature flag next to `FEATURE_PERSONAL`. It reuses the signed binding format in `crates/spaces-core/src/wire/bot_keys.rs`.
2. `bots.runner` may be empty for a delegated bot, with a `bot_runners` row instead. Such a bot is active only while its owner is an active member with at least one unrevoked device. `bot.approve` never overwrites a delegated runner.
3. B holds only the bot key and logs in with purpose `bot`, which already reaches only the bot's channels and private conversations (`view.rs`, `private.rs`). The hosted login should also require the bot pass's endpoint to match the recorded runner.
4. Replies are stored under the bot's own key, not a runner device's.
5. Private conversations seal to a bot seal key, never to B, so B reads only what the bot is in.
6. Revocation: `bot.remove` as today; unlinking B from the Mousse ID disables bots whose runner endpoint is B (`revoke_endpoint_in`); the owner leaving disables them; a new owner action ends the delegation.
7. On the desktop: `groups.personal.add` gains an optional runner target. A's native helper signs the record with B's bot public key, which B sends in the list answer, instead of generating a key. B needs a bot-only runtime that holds the key.

**Plus side, checked (mousse-plus main 367d8c5): no change needed.** Plus tracks membership per person, so every linked device of the account resolves to the same person. It already signs a `bot` pass (300 s, `device_key_hash` = the bot key's hash) for any linked device of that account, without letting that device in as the person (`admit_space_endpoint` marks it `admitted = false`). The pass needs the bot key to be in the roster report as one of the owner's bots, and the node checks that the caller holds the key. Unlinking the device revokes it. So the only blocker is on the node: `bot.register` ties a bot key to one of the owner's member devices.

- Optional: to pin a bot to one computer, the bot check in Plus's migration 0036 (lines 170-173) would need an endpoint column on `space_bots`. Without it, any linked device of the account that holds the bot key gets the pass.
- Gaps: no end-to-end HTTP test of a bot pass resolve, and `issuer/pass.rs:22` still calls `bot` "reserved".
- Still unknown: whether the personal activation hold must land first.

**Alternative: relay through the asking computer (no server change).** A, a member device, admits the bot as its own runner and holds the bot's Group key. B keeps the bot itself (model, instructions, memory, tools). A passes each mention to B over the existing bridge (`callBot`) and posts B's answer under the bot.

| | Bot-only runner (server change) | Relay through A |
|---|---|---|
| Server change | Yes: new record, schema, login and seal key in mousse-spaces (Rust); Plus already signs the bot pass | None |
| Where the Group key lives | B | A |
| Who must be online for the bot to answer | B | A and B |
| What B can read in the Group | Only what the bot is in | Nothing; A already reads it all |
| Private conversations | Sealed to a new bot seal key | Read on A, as today; the text the bot needs goes to B over the bridge |
| Revocation | New: unlink B or end the delegation | Today's: unlinking A disables the bot (`disable_orphans`); taking B off the Mousse ID also ends the bridge |
| Enrolls a device implicitly | No | No |
| Duplicate answers | One runner | One runner (A); B answers only what A relays |

**Recommendation:** ship the in-Group case now (B already one of the owner's devices). For a computer outside the Group, the relay works with no server change, but the bot depends on A staying online, and its Group key sits on A rather than with the bot. The bot-only runner keeps everything on B and needs only the mousse-spaces change, since Plus already supports it. Both need the owner's approval before any work starts; neither is built here.

## Load

The remote list is a bridge call to the other computer, not a Group server call. It never takes a place in the permission read queue or in the Group client's limit of calls in flight on A. On B, admission uses B's own Group client like a local add.

## Slices

1. Discovery: B's bots in the sheet, read from `bots.remote.list`, with the names, duplicates and offline states above, and the owner's bots in the Group that live elsewhere (`joinedElsewhere`, on the desktop list only, never in a phone's). Kept as a draft until slice 3, so no build ships rows that can't be added.
2. On B: the two calls, the gate, the journal binding and their focused tests (wrong account, a same-account computer at Use with the bot never shared with it (allowed), bot access Off, a private bot, B not in the Group, revocation mid-add, sign-out, identical and changed retries, late reply after a change).
3. On A: the sheet sends a remote add, the durable saved request, a list call to each same-account computer, rows selectable only once that computer answered, recovery when B comes back, and the screenshot.

## Release evidence

- Two Windows computers with the same Mousse ID, against a Plus Group: add a bot of B from A. One visible bot, B is its runner, it answers from B, its key stays on B.
- Repeat with B offline, B coming back mid-add, A revoked during the add, a sign-out on each side, a computer with another Mousse ID, two computers with the same name and two bots with the same name.
- Drop the answer after commit and recover the same bot ID on retry.

This proposal needs the owner's approval of the consent option before slices 2 and 3 start.
