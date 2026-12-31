# Computer ids and references that mean the same thing everywhere

A thread link, bot tag or saved origin written on one of the owner's devices opens the same thing on every other device that can reach it. Each computer gets a stable id of its own that survives a network key replacement, and every reference names its computer by that id.

**Status:** design, decided, and reviewed once (GPT 6.2 Sol, high) with its findings folded in. Tracking issue #3183. Written against `origin/master` at `73e102029` (15 Dec 2026), mousse-net at its pin `5b50337`, and the phone app (`mousse-agent/mousse-client`, branch `main`) at `e203c92`. Find code by name, not line. Mousse is on nightly builds and has a handful of users: this is a clean break. Every device, phones included, updates; old saved references are rewritten once; no long-lived compatibility layer stays.

## The problem

A reference only means the right thing on the computer that wrote it. Read anywhere else, a link opens nothing and says "Another computer is not connected", even for a thread on the reading computer.

At the root, the networking engine has no shared, stable name for a computer, and no name for itself. A reference is built as "computer id + local id", and the computer id is the writer's private pairing id (`newId('node')` per pairing row in `netEngine/store.ts`), which means something different on every computer. Measured on three paired computers: the PC calls the laptop `nod_5j7s…`; the laptop calls itself `nod_2wmv…` and the PC `nod_555n…`; the PC's own id `nod_3sgq…` (the old networking's self id) is known to no other computer. Every hop has to rewrite references (`routedIds.ts`, `botIds.ts`), and text that crosses outside a listed path (tool output, clipboard, bot chats, a third computer) breaks.

## The decision

The design went to a council at level 3 (`moostack/skills/design`). Three proposals:

- **A:** computer id from the endpoint key, with a device key pinned later. Both judges ruled it out: migrated computers get ids derived from the old endpoint, which a new peer cannot check after a keychain loss, so it needs a second verification rule forever.
- **B:** a profile key, plus a new public number for every thread, bot and project, and a one-time offline conversion with every device frozen, manifests gathered and signed off by the owner.
- **C:** a profile key whose hash is the computer id; references are absolute (`cmp_<id>:<local id>`); local ids stay as they are; old links are fixed as each device connects during the update.

The judges split, each for the proposal from its own model family. The owner chose **C as the base, with four grafts from B**:

1. **Helper protocol bump (minor 4 → 6).** Old builds show "update needed" only from the helper's version refusals (`NetEngineService.ts`, `version-refusals`), never from a daemon hello error. Minor 6 accepts 5 and 6 and refuses 4, so every old build, phones included, gets the existing notice.
2. **A fresh mutual challenge in the hello proof, and no streams before it.** C's static signature over one endpoint could be replayed by anyone holding an old endpoint key. Both sides now sign a transcript with both endpoints, both computer ids and two fresh challenges. Inbound streams attach before hello today (`session/host.ts` `accept`, `sessions.ts`); they now wait for it.
3. **Re-pair never brings back an old grant.** A re-pair reuses the surviving side's row today, with its grant and policy (`pairing.ts` `joined` and `owe`). A ceremony now always makes a fresh row and retires the old one, each row pins the other side's enrollment, and Remove fences a pairing before pruning it. (It first dropped the access the owner chose too. That took a chosen level away without anyone choosing so, and it stays now: see Enrollments.)
4. **Typed reference declarations, and per-field migration rules.** C kept a hand-maintained list of outgoing id fields. Each method and event now declares its reference fields as a required part of its registration. The migration reads a bare id by what that field meant (some bare links meant the writer's computer, not the storing one), and leftovers become plain text with a note instead of a fake computer id.

Not taken from B, and why:

- **New public numbers for every thread.** `cmp_<id>:<local id>` is already unique everywhere, derived ids such as `native-<scope>-<agentId>` included. A second name joined by an index in every store adds crash and corruption risk for no gain.
- **The frozen, owner-signed offline conversion.** It stalls when one device isn't at hand, and every user would have to run it. C's alias exchange recovers the links that need another computer's knowledge (about 53 on the PC need the laptop) as soon as the two connect during the update. About 17 links name pairing rows already swept; they become leftovers.
- **Links written under a computer's old row from before a key replacement** stay unresolved unless a peer still holds that row. B's owner-verified succession would recover them; it is not worth the ceremony for this count.

**Revisit if:** a user has devices that cannot all update together (then a real compatibility window is needed); Spaces need references that hide which computer holds a thread (then the computer part becomes a per-space alias); or the leftover count on real profiles is large (then add an owner-approved alias import).

## The shape

### Three things, each with one owner

| Thing | What it is | Owner | Leaves the computer? |
|---|---|---|---|
| **Computer id** | `cmp_` + the first 130 bits of sha256 of the computer's Ed25519 public key, in the lowercase base32 of other ids (26 characters) | `src/mms/identity/computer.ts`; the key pair in `<profile>/computer-identity/key.json`, in a folder private to this account (`privateAcl.ts`, so Windows is covered too) | yes, it is public |
| **Endpoint** | the helper's P-256 key, private half in the OS keyring | the helper, unchanged | yes |
| **Pairing** | `net_engine_peers.local_id`, still `nod_…`, typed `PairingId` | `netEngine/store.ts` | never |

The computer key sits in profile data beside the threads it names, not in the keyring. Losing the keyring replaces the endpoint and keeps the computer id. Restoring a profile backup restores the id with the threads.

- The key is loaded, or made, at profile startup, whether networking is on or off. Copy link and the edge codec need this computer's id with networking off, and the engine's start returns early in that case (`NetEngineService` start). The id is exposed on its own, not only through `net.status`.
- The id is also written to the net database the first time it is made. If that record exists and the key file is missing or unreadable, networking stops with "This computer's identity file is missing". A key is never made silently over an existing one.
- A copied profile is the same computer. When one peer sees the same computer id proven from two endpoints at once, it uses neither for the newer binding and Devices says "Two computers say they are <name>". Pairing again needs nothing of its own: the usual pairing flow makes a fresh pairing (rule 7).
- A phone makes its own computer key in app-private storage and proves it the same way.

### Proving an id: the hello

`mousse.hello` (`session/client.ts` `hello`, `session/host.ts`) gains these fields. The endpoints come from the authenticated connection, never from the message.

```
initiator → responder  hello        { …today's fields, computer, computerKey, challenge: Ci, enrollment: { mine: Ei, yours: Er | null } }
responder → initiator  hello        { …today's fields, computer, computerKey, challenge: Cr, enrollment: { mine: Er, yours: Ei | null }, proof: sign_R(T, 'responder') }
initiator → responder  hello.proof  { proof: sign_I(T, 'initiator') }
responder → initiator  hello.ok     {}

T = "mousse-computer-proof/1" with length-framed: initiator endpoint, responder endpoint,
    initiator computer, responder computer, Ci, Cr, Ei, Er, the initiator's yours,
    the responder's yours (empty when null); then the signer's role.
```

Challenges are 32 random bytes, fresh per hello. A receiver checks that the key hashes to the claimed id, that the proof verifies over T, that the id is not its own, and that the row's pinned computer and enrollment (if any) match (pin rules under Enrollments). Then it pins them. A failed check closes the connection and marks the row with the reason Devices shows.

**A plain reply says the id without proving it.** A phone let in by the account alone has no enrollment to sign, so its hello stays plain. Every reply carries `computerId`, this computer's public id, so such a phone can name it in references. It is a label, never a proof: nothing is pinned or let in by it, and an id another computer proved wins over it. It is not called `computer`, which beside no key and challenge reads as a malformed proof.

**Nothing but the handshake is served before the hello is proven.** The gate is by message and connection state, not by stream label: the `mousse.hello` label also carries `access.open`, access messages and pairback today (`session/host.ts` `route`). Before proof, a connection accepts only `hello` and `hello.proof` on one channel. After proof, access and pairback are admitted under the row's current grant, and pairback checks its receipt against the current ceremony. Tunnels and bot views wait too.

### Enrollments: re-pair never restores a grant, and keeps the access its owner chose

- Every row has a random `own_enrollment`. Existing rows get one at upgrade, on desktop (slice 3) and on the phone (P1), before any hello signs enrollments.
- Every pairing ceremony, on both sides, makes a **new** row with a fresh `own_enrollment`, through one receipt-keyed `replace` operation shared by link, IP and SSH pairing (`pairing.ts` `joined`, `owe` and the SSH conversion in `letIn`, which today updates the existing row). Remove's cleanup can't be reused for this. It revokes every grant for the endpoint (`finishRemoval`) and forgets the peer by endpoint, and the helper's `grant.add` hands back the live grant an endpoint already has. Either would undo the new pairing. `replace` works in this order:
  1. A retry with the same receipt resumes the same new row.
  2. A new receipt first fences the old row for that endpoint or computer, so it stops serving.
  3. It then removes the old row's grant by its grant id, so the next `grant.add` makes a fresh one.
  4. It adds the new grant and publishes the new row, with the access the ceremony picked, else the one its owner had chosen for that device.
  5. Last, it prunes the old row's policy, device access, phone bot offers, outbox and streams by pairing id. Nothing in this cleanup matches by endpoint.
- **A join that only adds using a computer takes nothing away.** Pair with IP never asks the joining owner whether the host may use this computer, so a row that lets the host in goes on, both ways, with its access. A code read without "Also let" does the same for what the Mousse ID let in. What only the Mousse ID let in (`accountOnly`) still ends with it: at sign-out, or when the account lists that computer no more. The access its owner chose for it is kept then as below, and lets nothing in by itself.
- **Which access is kept, and for whom.** It is copied to the new row in the write that makes it (`EnginePeerStore.add`), so nothing is served under another one in between. It is found by the network key the device proves on every connection, or by the computer id its hello proves; a name or an address never finds one. An access picked in the ceremony stands, and when it is less than before, the row notes what the device had (`had_access`) and Devices says so, unless it was picked in that device's own Allow, which shows the level it has. Leaving the Mousse ID account, a changed binding there and turning automatic computers off keep it for the return of a computer that was let in automatically; for one let in by an Allow, what is kept is no more than the default, and less when its owner gave it less. Remove deletes it, wherever it was kept, and so does a refusal by the account, unless the device is let in by a pairing made by hand; only a block outlives them, with nothing of the level.
- **A helper record nothing uses goes.** The helper links a computer of the Mousse ID by itself only while it holds no record (`peers.json`) of it, since a record is a pairing made by hand. Versions up to 23 December 2026 left one when a computer let in by an Allow signed out, and it then stayed out for good. Once the rows are written, the app forgets such a record: the account lists that computer, no row uses it, no pairing is under way, and nobody removed it here (`forgetUnused` in `pairing.ts`).
- The first proven hello on a row pins the other side's enrollment, as a compare-and-set on the same row generation that is still serving. It may pin only when this row has no peer enrollment yet and the other side's `yours` is empty or matches this row's own.
- After a pin, a different `mine` fences the row as `needs_pairing`, and so does a `yours` that names another enrollment. Nothing but a new ceremony uses the row again. A `yours` that is empty while `mine` matches the pin is accepted: the other side dropped before it committed its pin, and it pins now. Tests cut the connection on both sides of `hello.ok`.
- **Remove and fence order:** the row stops serving first (every gate checks it), then calls, subscriptions and outbox entries keyed to that pairing are cancelled, then the row is pruned. Work in flight is keyed by pairing id, never by computer id, so a delayed reply or queued send can't cross into a new pairing.
- **A hello stands for one pairing.** Its proof signs both enrollments, so it is never carried over to a new pairing. The helper closes the connections the other computer dialled when the grant they came in under goes. The ones this computer dialled stay up for its own calls, so the other computer, which calls back over them, ends its use of each when it hears its grant went, and says hello again (`grantGone` in `helper/connections.ts`).
- **After a key replacement:** the computer key is intact, so the id is the same. The peers' old rows can't connect (the helper authenticates endpoints) and ask to pair again, as today. The new pairing proves the same id under the new endpoint, the old row for that computer is retired, and every reference to it works again with no stored text changed.

### Two key spaces

One module, `netEngine/computers.ts`, joins them: `pairingOf(computer)` and `computerOf(pairing)`. Nothing else maps one to the other.

- **Keyed by computer id** (public, the same everywhere): `startedFrom`, `sentFrom`, `AgentOrigin.from`, `startedByBot`, `remote_subagents.runsOn`, device nicknames, bot marks, `bot_actions.answered_device`, `remote_lists_cache`, `remote_thread_order`, renderer state, and a new `known_computers(computer, name, last_seen)` table that survives Remove (names for display, never for routing).
- **Keyed by pairing id** (private): `net_node_policy`, grants, streams, outboxes, `device-access.json`, `phone-bot-offers.json`.

### The reference

`src/shared/ref.ts` replaces `src/shared/threadRef.ts`:

- `Ref = { computer: ComputerId, id: string }`, `parseRef`, `formatRef`, branded `RefString`.
- Text forms: `mousse://thread/cmp_<26>:<id>`, `mousse://bot/cmp_<26>:<id>`, `Thread ID: cmp_<26>:<id>`, and the same inside `[Mousse references data="…"]`.
- A bare id does not parse as a ref, and neither does `nod_…:<id>`. The kind (thread, bot, project, job) comes from the field or the link path, as now.
- `src/shared/threadLink.ts` `threadLink()` takes a `Ref`.

### Boundaries

- **Storage (the owner):** bare ids, unchanged. Thread folders stay named by thread id.
- **The daemon edge:** one codec at the protocol dispatcher, for every client alike: window, CLI, phone, agent tools, another computer.
  - In: a ref naming this computer becomes bare; a ref naming another computer goes to the router.
  - Out: every declared reference field gets this computer's id.
  - The codec reads **only** the declarations (next section).
- **Declarations:** every method registration and every event carries `refs`: the paths of its reference fields and their kind, which one is the `target` (selects the computer), which are `pointer`s (may name any computer: `startedFrom`, `AgentOrigin.from`, `runsOn`, a bot's launched thread), and which are `text` (links inside are refs at rest). `refs: 'none'` is explicit. The registration type requires it, so a new method that forgets fails to compile. The field lists in `routedIds.ts` move into these declarations. `tests/net/bridge/routed/ids.test.ts` stays as the backstop: it walks real results and events and fails on a bare id where a ref belongs.
- **Text:** absolute at rest, never rewritten in transit. Writers only hold refs (composer, copy link, bot tags, reference blocks). Two places stamp a bare link someone typed, with the writer's computer: the edge-in for declared `text` fields a client sends, and message append for what an agent writes.
- **The router (the asking computer):** `resolve(ref)` returns `here`, a pairing, or a reason. Calls and results pass unchanged. One ingress check: every declared reference field in a result from pairing P names P's computer, except `pointer` fields.
- **Renderer and phone:** hold refs only. "Local" is `ref.computer === status.computer`.
- **Bot data:** carries `computer` instead of `computerKey`; `botIds.ts`'s endpoint mapping goes.

### Honest failures

`resolve` has a closed set of outcomes, each with its own sentence:

| Outcome | Says |
|---|---|
| deleted here | "This thread was deleted." |
| offline | "<name> is offline." |
| needs pairing | "<name> needs to be paired again." |
| removed | "<name> was removed from this device." |
| unknown computer | "This is on a computer this device isn't connected to." |
| owner answered `not_found` | "Deleted, or <name> doesn't share it with this device." (the owner answers the same for absent, private and no access) |

"Not connected" can only come from the pairing join, never from the form of the string.

The owner's side of `not_found` (slice 6) covers lifecycle records too. `threads.get` can answer `deleting: true` today, and inventory can succeed on a trashed record. Both use a folder-only privacy check (`localOnlyThreads.ts`), which misses a descendant that is private through its root (`threadLineage.ts`). The owner answers `not_found` for absent, unshared, private and private-descendant refs, whether the thread is active, in trash or being deleted. Deletion and trash detail go only to a caller that can see the thread.

## Rules the code must keep

1. A computer id is the hash of its computer key. Only the holder of that key can prove it, and every proof binds both endpoints, both ids and two fresh challenges.
2. A reference to a thing on any computer is the same string on every device: `cmp_<id>:<local id>`. Nothing rewrites it in transit.
3. A bare id exists only inside the stores of the computer that owns the thing. Every edge sends and receives refs.
4. Every registered method and event declares its reference fields. The edge codec reads only those declarations.
5. Nothing but the hello handshake is served before the hello is proven. The gate checks the message, not the stream label.
6. Name state keys on computer id; access state keys on pairing id. Only `computers.ts` maps one to the other.
7. A pairing ceremony always makes a new row on both sides through `replace`, and retires any older row for the same computer with its grant, by pairing id and grant id, never by endpoint. A row accepts only the enrollment it pinned.
8. Work in flight is keyed by pairing id, and Remove fences a pairing before it cancels its work and prunes it.
9. A failed lookup answers from the closed set above. "Not connected" comes only from the pairing join.
10. A peer on an older protocol gets "update needed": from the helper before slice 9's build, from the hello's `proto` number after it.
11. After the removal release, no code reads `nod_`-qualified references.

## The flows

1. **Pair** (link, SSH, LAN): ceremony as today, then the first hello proves both ids and pins both enrollments. No other computer is told anything.
2. **Click a link on B in A's thread:** the text arrives as stored. `resolve` picks local, B's pairing with A, or B's pairing with C. If B isn't paired with C: "This is on a computer this device isn't connected to."
3. **The owner writes on B, stored on A:** the composer inserts refs; A stores them as sent; B, C and a phone read the same bytes.
4. **Agent tools** return refs, for local threads too. They accept refs, and a bare id only when it exists on this computer. Copied ids work anywhere.
5. **A bot on A starts a thread on C:** A records `cmp_C:<id>`; B opens it through its own pairing with C.
6. **Copy and paste:** the link is absolute, so it survives other apps and other computers.
7. **Remove, then pair again:** Remove fences and prunes the pairing and its access, and keeps the `known_computers` name. The new pairing proves the same id, so references work again. Access is what the new ceremony picked, else the default. Paired again without a Remove, it keeps what it had.
8. **Key replaced:** see Enrollments above.
9. **Rename:** changes the nickname or `known_computers.name` only.
10. **Update:** an old build is refused by the helper with "update needed".
11. **Phones:** the app makes its own computer key, proves it in hello, parses the same refs and picks its session by computer id.
12. **Failure:** the closed set of outcomes.

## Rollout: identity, the version cut, references, removal

Mousse keeps no compatibility between nightly builds: every device runs the same version, as in the other plans here. The one break that needs care is identity. A build that can't prove an id must be told to update, not fail with a generic error, and the reference slices need every peer to have a proven id.

- **Identity (slices 1–8, P1):** a hello proof is checked when the peer sends one. A peer that sends none is an older build and works as today.
- **The version cut (slice 9):** mousse-net minor 6 (its own PR and helper release), the desktop pin (`native/net-helper/ENGINE_COMMIT`), the phone pin (`native/mousse-phone-net/Cargo.toml`), and the proof required. Desktop and phone ship it together. From here an old build gets "update needed".
  - **Minor 5 is never released.** The helper accepts one minor back, so minor 6 refuses 4 but accepts 5. A build at 5 without the proof would get past the helper and fail at the daemon with a generic error.
  - **Later cuts use the hello.** Slice 9 also adds `proto: <n>` to the hello. A peer whose number differs gets a hello refusal `update_needed` naming the device that is behind, and every build from slice 9 on shows it as the same notice. Later wire changes raise `proto` instead of needing a helper release.
- **References (slices 10–12):** every peer has a proven id, so these need no gates. Slice 11 changes the reference wire format (phones forward bare ids to the owner today, `routedSession.ts`), so it raises `proto`. The migration job runs from slice 12.
- **Removal (slice 13):** the next release after every device reports `done` with `pending: 0` for every store in Devices, or when the owner decides to drop what is left. Leftovers become plain text (below). Then delete `src/mms/refMigration/`, the alias table and the `ref-aliases` hello field, `threadRef.ts`, the qualifying half of `routedIds.ts`, the mapping in `botIds.ts`, `nodeOfEndpoint`, and every use of the old networking's self id for references.

**Accepted risk before the cut:** a re-pair done while one side still runs a build from before slice 5 reuses that side's row, as today.

## The migration

Runs in the daemon as a resumable job in `src/mms/refMigration/`, the only code that reads `nod_`-qualified references.

### Aliases

Table `legacy_alias(legacy_id, computer, source)`. Legacy ids are random and minted by one computer each, so one table serves every writer.

| Source | Gives |
|---|---|
| This computer's old networking self id, read straight from `net_identity_state` (no `src/mms/net/` code) | `nod_<self>` → this computer |
| Each of this computer's pairing rows, written when its hello is first proven (slice 3) | the row's `local_id` and endpoint → the peer's computer id |
| Old endpoints (`computerKey` in bot data) | through the same rows |
| Peers' alias tables, sent after a proven hello from slice 8 until the removal (`ref-aliases`) | each peer's self id and its pairing ids |

- Slice 3 creates the table and writes a pairing row's alias at its first proof, so the mapping outlives the row. Without that, slice 5's `replace` could retire a proven row and the next startup sweep of tombstones (`store.ts`) would lose its `nod_` mapping before slice 8 reads it.
- Peer aliases are taken only from a pairing whose effective access is Full control, read from that row's policy. `EngineCaller.role` can't be used: it is always `owner` today (`NetEngineService.callerOf`).
- The first answer for a legacy id is kept. A later different answer is refused and reported in Devices ("2 old links may name the wrong computer"), never applied silently.

### What a bare id meant

Bare ids at rest meant different computers depending on the field, the text form and the path the text came by. Text another computer sent went through `outgoingMessageText` (thread messages, steers and bot sends, `BotRouter`), which treats the two text forms differently:

- **Structured references** (reference blocks and their `Thread ID:` and `Project ID:` lines) that named the receiver were made bare (`outgoingReferenceId`), so a bare one at rest means the receiving computer.
- **Thread links** that were plain were qualified with the writer when the writer had a self id (`linkId`), so a bare one at rest means the writer.

The migration reads each id by its field and form:

| Where | Form | A bare id means |
|---|---|---|
| A thread's messages, queue and drafts, written on this computer by the person or an agent | any | this computer |
| A message another computer sent (`sentFrom`, or `AgentOrigin.from`, names it) | structured reference | this computer (the receiver) |
| A message another computer sent | thread link | the sender |
| A bot chat: the bot's own messages | any | this computer |
| A bot chat: the owner's messages, with the writer's computer recorded | structured reference / thread link | this computer / that writer |
| A bot chat: the owner's messages with no writer recorded | any | pending |
| A bot chat: a message from a thread of another computer (`fromThread` qualified), or another bot's quoted message | thread link | that computer |
| The same | structured reference | read by its send path as above; pending where the path can't be told |
| `startedFrom.projectId` | field | `startedFrom.node` (the asking computer) |
| `AgentOrigin.from.thread`, `from.run` | field | `from.node` |

The migration slice checks each row of this table against the code, including when each rewrite in `outgoingMessageText` started, and against a real profile copy before it rewrites anything. A row whose writer or path can't be told is pending, never guessed.

### Rewrite

Each store has a cursor in `ref_migration(store, cursor, done, pending)`. Threads live in separate databases and some still in JSON files (`ThreadDataStore`, `threadDb`), so a batch can't share one transaction with its cursor. A batch writes its store first and then advances the cursor. A crash between the two replays the batch, which changes nothing the second time (the rewrite is idempotent, below). It covers:

- **Message text, queues, drafts, bot chats:** thread links, bot tags, reference blocks, `Thread ID:` and `Project ID:` lines. `nod_X:id` becomes `cmp_…:id` when X is known; a bare id becomes a ref by the table above.
- **Records and bot data:** the name-state list under "Two key spaces". Renderer state is re-keyed by the window on first start.
- **Caches** are dropped and fetched again. Audit rows are mapped where known.
- **Access state is not touched:** it stays on pairing ids.

### Rerun, interruption, agreement

- The rewrite is a pure function, and new refs have another prefix, so a second pass changes nothing.
- Unknown ids stay as they are and are counted in `pending`. A new alias reruns only those.
- Devices on each computer shows `{done, pending}` for itself and what each peer reports in hello.
- All devices agree without talking it over: each legacy id was minted by one computer, and the target is a key hash.
- Provider sessions may still hold old ids. Until the removal, the tool edge maps them through the alias table; after it, a tool given one answers "list threads again".

### Leftovers

The removal release turns every reference still pending into plain text: the label stays and the link goes, with "(old link, no longer available)". The originals go to `<profile>/ref-migration-leftovers.jsonl` (thread, message, original text), so nothing is lost. No placeholder computer id is made.

## Slices

Every slice merges alone and leaves `master` working. Numbers are the order of the tracking issue's checklist; slices with no shared files and no dependency run in parallel. Each slice says its tier in its PR. Each PR gets one review (GPT 6.2 Sol, high) before merge.

| # | Slice | Depends on | Main files | Verified by |
|---|---|---|---|---|
| 1 | **Computer key and id.** Create or load the key at profile startup, networking on or off; id derivation; the id exposed on its own and in `net.status.computer`; id recorded in the net database; missing-file refusal. Nothing uses it yet. | none | `src/mms/identity/computer.ts`, profile startup, net status, `tests/identity/computer.test.ts` | Same id across restarts and after a simulated keyring loss; id available with networking off; id matches its key; missing file with a recorded id refuses; file is owner-only |
| 2 | **`ref.ts`.** `Ref`, `parseRef`, `formatRef`, `RefString`, link and tag forms. Pure, unused. | none | `src/shared/ref.ts`, `tests/refs/ref.test.ts` | Round trips; bare and `nod_` forms refused; shared test vectors in `test-vectors/` for the phone |
| 3 | **Hello proof.** Fields, transcript, sign and verify; `own_enrollment` on every row, backfilled for existing rows; `net_engine_peers.computer` with one serving row per computer; `computers.ts`; the `legacy_alias` table, written at each row's first proof; the gate by message (only the handshake before proof; access and pairback after). A peer that sends no proof works as today until slice 9. | 1 | `netEngine/session/{client,host}.ts`, `netEngine/sessions.ts`, new `netEngine/computerProof.ts`, `netEngine/computers.ts`, `netEngine/store.ts` | Proof accepted; wrong endpoint, replayed proof, own id and key/id mismatch refused; `access.open` and pairback before proof refused; an upgraded existing row proves; the alias survives the row's removal; a peer with no proof still works |
| 4 | **Resolve and known computers.** `resolve(ref)` with the closed outcomes and sentences; `known_computers`; Devices shows "Two computers say they are…". | 2, 3 | `netEngine/computers.ts`, Devices section, `tests/refs/resolve.test.ts` | Three in-process computers: written on A, stored on B, opened on C; every outcome's sentence |
| 5 | **Enrollments and re-pair isolation.** The receipt-keyed `replace` for link, IP and SSH pairing (SSH conversion included); enrollment pins in hello as a compare-and-set; fence, cancel, prune on Remove. Waits for #3180 (it changes `pairing.ts`). | 3, #3180 | `netEngine/pairing.ts`, `netEngine/store.ts`, `netEngine/session/*` | Same-endpoint re-pair keeps the new grant and moves the old policy to the new row; a retried receipt resumes its row; references work after Remove and re-pair; a cut on either side of `hello.ok` doesn't fence a healthy pairing; mismatched enrollment fences; a queued send to the old pairing is dropped |
| 6 | **Thin slice: copy a link, open it anywhere.** Copy link writes a ref; link click goes through `resolve`; the router takes a `cmp_` target; the owner's `not_found` covers lifecycle records and private descendants (Honest failures); `mousse-cli threads get <ref>`. | 1, 2, 4 | renderer copy-link and link click, `ThreadRouter.ts`, `OwnerRoutes.ts`, `threadLink.ts`, CLI | Absent, unshared, private and private-descendant refs answer the same across active, trash and deletion; with networking off, a copied link pastes and opens locally; then on the PC and the laptop: a link copied on the PC opens on the laptop, and opens locally pasted on the PC |
| 7 | **Reference declarations.** `refs` required on every method and event registration; the `routedIds.ts` lists move into them; today's router reads the declarations. No behavior change. | none | method registrations across `src/mms`, `routedIds.ts`, the registry type | `tests/net/bridge/routed/ids.test.ts` unchanged and passing; `--typecheck all` |
| 8 | **Migration framework and dry run.** `refMigration/` reading the alias table slice 3 fills, plus the other sources; the `ref-aliases` exchange after a proven hello, from Full-control pairings only; per-store cursors, the field table as pure rewrite functions, and `scripts/ref-migration-check.mjs <profile copy>`. Not run on live data. | 2, 3, 5 | `src/mms/refMigration/`, `scripts/ref-migration-check.mjs` | Rewrite functions tested per field row; the check on a copy of the PC's profile prints `legacy`, `resolved`, `pending` and is unchanged on a second run |
| P1 | **Phone: key, proof, refs** (in `mousse-client`). Computer key in app-private storage; `own_enrollment` made in native pairing (`pairing.rs`) and backfilled for existing pairings; hello proof; parse refs and pick the session by computer id; the shared test vectors. | 2, 3 | `src/net/engine/client.ts`, `src/net/engine/routedSession.ts`, `native/mousse-phone-net/src/pairing.rs`, native key storage | Vectors pass; on a real phone: an existing pairing upgrades and proves, a new one pairs and proves, a ref link from a desktop thread opens |
| 9 | **The version cut.** mousse-net minor 6 (its own PR and helper release; minor 5 skipped), desktop pin, phone pin (P2 in `mousse-client`), proof required, and the hello's `proto` number with its `update_needed` refusal on both platforms. | 3, 5, P1, #3180 | `native/net-helper/ENGINE_COMMIT`, mousse-net core, phone `Cargo.toml`, hello | An old build gets "update needed"; a peer with no proof is refused; a `proto` mismatch shows "update needed" on both sides; an upgraded existing pairing and a new one both connect on the PC, the laptop and the phone |
| 10 | **The edge codec, local clients.** The codec at the dispatcher stamps and strips refs for the window, CLI and agent tools; every local-facing result, snapshot and event names other computers by computer id, including those `BotRouter` and `mergedLists` qualify with their own codecs today; the wire between computers stays as it is; the renderer holds refs only and re-keys its saved state; tools return refs. | 6, 7, 9 | `src/mms/protocol`, dispatcher, `routedIds.ts`, `BotRouter.ts`, `mergedLists.ts`, renderer thread stores and routes, agent tool layer | ids corpus test with "no bare id leaves the edge"; renderer tests for the touched stores; a real-build click through threads, links and the sidebar |
| 11 | **The edge codec between computers.** Owners stamp their own refs, phones' sessions included; the router passes calls and results unchanged and runs the ingress check; raises `proto`. Old transcript text (bare and `nod_` links) is still presented as today until slice 13, so links work while the migration hasn't reached them. | 10 | `src/mms/bridge/routed/*`, `routedIds.ts`, phone bridge methods | Three in-process computers with a third-computer link in a result; the ingress check refuses a wrong computer; an old transcript link still opens; a slice 9 phone and a slice 11 desktop show "update needed", both ways round |
| 12 | **Writers, bot data and name state on refs; migration on.** Composer, bot tags, reference blocks and `Thread ID:` lines write refs; the two stampers; bot data carries `computer`; name-state records and nicknames keyed by computer id; each store's rewrite registered; the job runs; Devices shows `{done, pending}`. | 8, 11 | composer, `botLink.ts`, `botIds.ts`, `BotRouter.ts`, thread records, bot stores, `refMigration/` | Per-store tests; bot chat across three computers; the job on a copy of each real profile, then a second run changes nothing |
| 13 | **Removal.** Leftovers to plain text and the leftovers file; stop presenting old transcript text; delete the list under "Rollout". | 12, every device `done` with `pending: 0`, or the owner's go | `refMigration/`, `threadRef.ts`, `routedIds.ts`, `botIds.ts` | `rg -n "nod_" src` finds only pairing ids; full suite |

Slices 1, 2 and 7 start in parallel. Slices 10–12 are the largest; an implementer who finds one won't fit a day re-cuts it in the tracking issue first, keeping each piece mergeable alone. The glossary's **Qualified id** entry is replaced by **Computer id** and **Reference** in slice 10, when the window starts showing them.

**Removing the old networking (`src/mms/net/`)** is its own issue after slice 13. It also has to replace the old self's `user` that `NetEngineService.callerOf` reads, and the authority bootstrap and renewal paths.

## Not checkable without hardware

- Key file survival across a keychain reset on macOS and Windows (slice 1 simulates it on Linux).
- The phone end to end (P1, slice 12): needs a real Android device on the new build.
- Three real computers for the third-computer flows (slices 10–12); in-process three-computer tests cover them first.
