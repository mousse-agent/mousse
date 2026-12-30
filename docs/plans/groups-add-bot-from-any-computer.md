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
- **Group rights on B.** B's own Group session is current for the same Group, member and stay as A's, and B's own rights allow the add (only the owner admits a personal bot, [D7](groups-access-decisions.md)). B is normally in the Group already through account-wide membership (below); if it hasn't joined yet, it answers `not_in_group`.
- **Binding.** Each request is bound to A's device and pairing, A's account grant, B's profile and owner login, the Group, the membership period and B's signing device. Losing any of them (revoked pairing, A taken off the Mousse ID, bot access set to Off, the bot made private, sign-out on either side, a changed login, leaving the Group) aborts what is open and discards late replies. A new grant does not inherit an old request.

## Consent

On A, the owner sees the same sheet as for a local bot, built from B's template, and the facts it already shows ("You read every conversation here that it is in…"). Their Add on A, bound to the sheet's digest and B's snapshot ID, is the consent. B rejects a request whose snapshot or roles version changed and never refreshes consent silently.

**Options considered:**

- **A. Consent on the asking computer (chosen).** With the same verified account, B admits without a prompt; Full bot access is not needed. No trip to the other computer. A's Add also takes the same system confirmation as a local add. The trust this takes: B cannot tell a person's Add on A from a request A sends by itself. The digest proves the choices did not change, not that a person saw them. A compromised computer on the owner's Mousse ID can therefore add B's bots to Groups the owner is in, within the owner's own rights there. The limits: only the owner's own Groups and rights, only bots not made private, never a computer set to Off, and taking A off the Mousse ID or setting it to Off ends it.
- **B. Confirm on the bot's computer, as phones do.** Safer against a compromised computer on the same account, but it forces a switch of computer, which this work is meant to remove.

## Cached rows

The sheet keeps the answers of `groups.computer.personal.list` (through A's local `groups.computers.bots.list`) in memory only, keyed by profile and signed-in Mousse ID. They are dropped on sign-out, on an account switch, when a computer is taken off the Mousse ID or revoked, and for a computer set to Off or a bot made private, the moment the list says so.

The first fill comes from the Bots list, whose copy is on disk per profile (`RemoteBotRegistry`, `bots/` in the profile folder). It already drops a computer's bots, with their copies on disk, when that computer refuses or leaves the owner's computers. The registry can also list computers that are not the owner's (manual pairings) and keeps computers it can't know at that moment, so the sheet shows Bots list rows only for computers A's main process currently confirms as same-account (`groups.computers.list`), and never lets them be chosen before that computer answered.


## Retries and recovery

- A saves the exact submitted request (the choices, `opId`, snapshot ID and computer) durably before sending. If that save fails, nothing is sent. After a restart, A resends that same request, so B's journal answers it as an identical retry. The saved request is deleted once a terminal answer is shown.
- B reuses the phone admission owner journal: the ID and the intent digest are reserved with the caller binding before admission. An identical retry returns the current state, and a changed intent under the same ID conflicts. It shares that journal's rules: one pending add per bot from each asking device, each reserved for ten minutes and checked again at confirm and commit. Its old cap of three pending adds in all is being removed in the bundled Groups client (mousse-spaces `groups-no-limits-client`); the desktop picks that up with the next `SPACES_COMMIT`.
- If B goes offline mid-add, A shows `unknown` and keeps the ID. When `PeerDirectory` reports B back, A sends the same request once. A never moves the add to another computer.

## The bot's computer is in the Group already

Group membership belongs to the Mousse ID. In hosted (Plus) Groups, joining on one computer includes every computer signed in to that Mousse ID, as the same member with the same roles and channel access, with no extra join or approval. That is built and merged in all three repositories, as read at mousse origin/master 9337398, mousse-spaces origin/main 3089b15 and mousse-plus main 367d8c5:

- **Plus** signs every device of the account with the same person, and `admit_space_endpoint` lets a new device of that person in while the account's Group sync is on. Sync is on by default; turning it off on the dashboard is the owner's explicit opt-out and is kept. Plus forces node auto-bind on for managed nodes.
- **The desktop** hears of the account's Groups from Plus's events (`ManagedHosted` `heardFromPlus` → `catchUp`, also on reconnect and link change), reads `/v1/spaces/list`, and joins each listed Group by itself (`joinListed` → `groups.info`). The bundled client creates this computer's own key and the node binds it to the one active member with that person (`open_or_bind_tx`), adding no member.
- **This computer's bots** start once it is bound: the Group list change wakes the responders (`MmsProfileServices.ts`, `groupResponders.wake`).
- **Sign-out, unlinking, leave and removal** keep their meaning. Sign-out clears this computer's Group data (`groups.hosted.clear`). Unlinking revokes only that device, within one pass lifetime (≤300 s). Leaving or being removed acts on the person and all their devices and bots.

So B is normally a member device before anyone opens the sheet, and the calls above run there. B answers `not_in_group` only while it hasn't joined yet: still syncing (a Group joined on A reaches B after the host's next roster report), Group sync turned off for the account, or a self-hosted Group (no Mousse ID there; devices are paired by hand). The row says so: "AGIbook is still joining this Group", or "AGIbook isn't in this Group". Adding a bot never joins or enrolls B by itself.

**Self-hosted Groups without a verified Mousse ID link** (owner decision with mousse-spaces #156): each device is a separate user there. Nothing is shared across computers: no membership, roles, permissions or bots, even when display names match. Only an explicit, verified Mousse ID link enables account-wide behaviour. In this work that holds by construction: such Groups have no `spaceId`, so A offers no other computers' rows for them (neither from the calls nor from the Bots list), and B resolves a `spaceId` only through its hosted Group map, so it can never match one. When Plus or the network is down, nothing falls back to a looser check: B still needs a live permission session for that Group.

A bot-only runner and relaying through A were considered for a computer outside the Group, and are not planned: with account-wide membership there is no such computer, except by the owner's opt-out or on a self-hosted server.

**Gaps found, tracked separately (not in this work):**
- mousse-spaces: an invite redeemed on a computer whose person is already a member leaves a pending request that can never be approved. It should answer "already a member" so the client opens the Group instead.
- mousse-spaces: after a leave on A, B's joined row lingers in B's list (access is refused) until a login denial or a clear.
- Plus: a join reaches the account's other devices only after the next roster report; touching the account's Groups event on join would make it seconds.

## Load

The remote list is a bridge call to the other computer, not a Group server call. It never takes a place in the permission read queue or in the Group client's limit of calls in flight on A. On B, admission uses B's own Group client like a local add.

## Slices

1. Discovery: B's bots in the sheet, read from `bots.remote.list`, with the names, duplicates and offline states above, and the owner's bots in the Group that live elsewhere (`joinedElsewhere`, on the desktop list only, never in a phone's). Kept as a draft until slice 3, so no build ships rows that can't be added.
2. On B: the two calls, the gate, the journal binding and their focused tests (wrong account, a same-account computer at Use with the bot never shared with it (allowed), bot access Off, a private bot, B not in the Group, revocation mid-add, sign-out, identical and changed retries, late reply after a change).
3. On A: local-window-only `groups.computers.list`, `groups.computers.bots.list`, `groups.computers.bots.add` and `groups.computers.pending.list`; the request saved to the profile before sending (`groups/pending-computer-adds.json`), resent once when B comes back, cleared on a terminal answer, sign-out, account switch or unlink; the sheet's remote rows, wording and Try again; and the screenshot.

## Release evidence

- Two Windows computers with the same Mousse ID, against a Plus Group: add a bot of B from A. One visible bot, B is its runner, it answers from B, its key stays on B.
- Repeat with B offline, B coming back mid-add, A revoked during the add, a sign-out on each side, a computer with another Mousse ID, two computers with the same name and two bots with the same name.
- Drop the answer after commit and recover the same bot ID on retry.

Decided: consent option A, ownership without Full access or per-bot sharing, explicit Off and private bots refused, account-wide membership with the dashboard Group sync opt-out kept. The architecture still needs the owner's approval before merge.
