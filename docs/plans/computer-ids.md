# Computer ids and references that mean the same thing everywhere

A thread link, bot tag or saved origin written on one of the owner's devices opens the same thing on every other device that can reach it. Each computer gets a stable id of its own that survives a network key replacement, and every reference names its computer by that id.

**Status:** design, decided. Nothing built yet. Tracking issue #3183. Written against `origin/master` at `73e102029` (15 Dec 2026), mousse-net at its pin `5b50337`, and the phone app (`mousse-agent/mousse-client`, branch `main`) at `e203c92`. Find code by name, not line. Mousse is on nightly builds and has a handful of users: this is a clean break. Every device, phones included, updates; old saved references are rewritten once; no long-lived compatibility layer stays.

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
3. **Re-pair never brings back old access.** A re-pair reuses the surviving side's row today, with its grant and policy (`pairing.ts` `joined` and `owe`). A ceremony now always makes a fresh row and retires the old one, each row pins the other side's enrollment, and Remove fences a pairing before pruning it.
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
| **Computer id** | `cmp_` + the first 130 bits of sha256 of the computer's Ed25519 public key, in the lowercase base32 of other ids (26 characters) | `src/mms/identity/computer.ts`; the key pair in `<profile>/computer-identity.json` (owner-only permissions) | yes, it is public |
| **Endpoint** | the helper's P-256 key, private half in the OS keyring | the helper, unchanged | yes |
| **Pairing** | `net_engine_peers.local_id`, still `nod_…`, typed `PairingId` | `netEngine/store.ts` | never |

The computer key sits in profile data beside the threads it names, not in the keyring. Losing the keyring replaces the endpoint and keeps the computer id. Restoring a profile backup restores the id with the threads.

- The id is also written to the net database the first time it is made. If that record exists and the key file is missing or unreadable, networking stops with "This computer's identity file is missing", and Devices offers **Start as a new computer**. A key is never made silently over an existing one.
- A copied profile is the same computer. When one peer sees the same computer id proven from two endpoints at once, it uses neither for the newer binding and Devices says "Two computers say they are <name>". Start as a new computer on one of them fixes it.
- A phone makes its own computer key in app-private storage and proves it the same way.

### Proving an id: the hello

`mousse.hello` (`session/client.ts` `hello`, `session/host.ts`) gains these fields. The endpoints come from the authenticated connection, never from the message.

```
initiator → responder  hello        { …today's fields, computer, computerKey, challenge: Ci, enrollment: { mine: Ei, yours: Er | null } }
responder → initiator  hello        { …today's fields, computer, computerKey, challenge: Cr, enrollment: { mine: Er, yours: Ei | null }, proof: sign_R(T, 'responder') }
initiator → responder  hello.proof  { proof: sign_I(T, 'initiator') }
responder → initiator  hello.ok     {}

T = "mousse-computer-proof/1" with length-framed: initiator endpoint, responder endpoint,
    initiator computer, responder computer, Ci, Cr, Ei, Er; then the signer's role.
```

Challenges are 32 random bytes, fresh per hello. A receiver checks that the key hashes to the claimed id, that the proof verifies over T, that the id is not its own, and that the row's pinned computer and enrollment (if any) match. Then it pins them. A failed check closes the connection and marks the row with the reason Devices shows.

**No stream other than `mousse.hello` (and pairback, which rides it) is served on a connection before its hello is proven.** Tunnels and bot views wait too.

### Enrollments: re-pair never restores access

- Every pairing ceremony, on both sides (`pairing.ts` `joined` and `owe`), makes a **new** row with a fresh random `own_enrollment`. A row this computer already holds for the same endpoint or computer is retired through the Remove path, with its grant, `net_node_policy`, device access, phone bot offers, outbox and streams. The new row's access is what the ceremony picked.
- The first proven hello on a row pins the other side's enrollment. It may pin only when this row has no peer enrollment yet and the other side's `yours` is empty or matches this row's own. After that, a different `mine`, or a `yours` that isn't this row's, fences the row as `needs_pairing`: nothing but a new ceremony uses it again.
- **Remove and fence order:** the row stops serving first (every gate checks it), then calls, subscriptions and outbox entries keyed to that pairing are cancelled, then the row is pruned. Work in flight is keyed by pairing id, never by computer id, so a delayed reply or queued send can't cross into a new pairing.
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

## Rules the code must keep

1. A computer id is the hash of its computer key. Only the holder of that key can prove it, and every proof binds both endpoints, both ids and two fresh challenges.
2. A reference to a thing on any computer is the same string on every device: `cmp_<id>:<local id>`. Nothing rewrites it in transit.
3. A bare id exists only inside the stores of the computer that owns the thing. Every edge sends and receives refs.
4. Every registered method and event declares its reference fields. The edge codec reads only those declarations.
5. No stream other than the hello is served before the hello is proven.
6. Name state keys on computer id; access state keys on pairing id. Only `computers.ts` maps one to the other.
7. A pairing ceremony always makes a new row on both sides and retires any older row for the same computer with its access. A row accepts only the enrollment it pinned.
8. Work in flight is keyed by pairing id, and Remove fences a pairing before it cancels its work and prunes it.
9. A failed lookup answers from the closed set above. "Not connected" comes only from the pairing join.
10. A peer on an older protocol gets the helper's "update needed" refusal.
11. After the removal release, no code reads `nod_`-qualified references.

## The flows

1. **Pair** (link, SSH, LAN): ceremony as today, then the first hello proves both ids and pins both enrollments. No other computer is told anything.
2. **Click a link on B in A's thread:** the text arrives as stored. `resolve` picks local, B's pairing with A, or B's pairing with C. If B isn't paired with C: "This is on a computer this device isn't connected to."
3. **The owner writes on B, stored on A:** the composer inserts refs; A stores them as sent; B, C and a phone read the same bytes.
4. **Agent tools** return refs, for local threads too. They accept refs, and a bare id only when it exists on this computer. Copied ids work anywhere.
5. **A bot on A starts a thread on C:** A records `cmp_C:<id>`; B opens it through its own pairing with C.
6. **Copy and paste:** the link is absolute, so it survives other apps and other computers.
7. **Remove, then pair again:** Remove fences and prunes the pairing and its access, and keeps the `known_computers` name. The new pairing proves the same id, so references work again. Access is what the new ceremony picked.
8. **Key replaced:** see Enrollments above.
9. **Rename:** changes the nickname or `known_computers.name` only.
10. **Update:** an old build is refused by the helper with "update needed".
11. **Phones:** the app makes its own computer key, proves it in hello, parses the same refs and picks its session by computer id.
12. **Failure:** the closed set of outcomes.

## Rollout: identity, the version cut, references, removal

Mousse keeps no compatibility between nightly builds: every device runs the same version, as in the other plans here. The one break that needs care is identity. A build that can't prove an id must be told to update, not fail with a generic error, and the reference slices need every peer to have a proven id.

- **Identity (slices 1–8, P1):** a hello proof is checked when the peer sends one. A peer that sends none is an older build and works as today.
- **The version cut (slice 9):** mousse-net minor 6 (its own PR and helper release), the desktop pin (`native/net-helper/ENGINE_COMMIT`), the phone pin (`native/mousse-phone-net/Cargo.toml`), and the proof required. Desktop and phone ship it together. From here an old build gets "update needed".
- **References (slices 10–12):** every peer has a proven id, so these need no gates. The migration job runs from slice 12.
- **Removal (slice 13):** the next release after every device reports `pending: 0` in Devices, or when the owner decides to drop what is left. Leftovers become plain text (below). Then delete `src/mms/refMigration/`, the alias table and the `ref-aliases` hello field, `threadRef.ts`, the qualifying half of `routedIds.ts`, the mapping in `botIds.ts`, `nodeOfEndpoint`, and every use of the old networking's self id for references.

**Accepted risk before the cut:** a re-pair done while one side still runs a build from before slice 5 reuses that side's row, as today.

## The migration

Runs in the daemon as a resumable job in `src/mms/refMigration/`, the only code that reads `nod_`-qualified references.

### Aliases

Table `legacy_alias(legacy_id, computer, source)`. Legacy ids are random and minted by one computer each, so one table serves every writer.

| Source | Gives |
|---|---|
| This computer's old networking self id, read straight from `net_identity_state` (no `src/mms/net/` code) | `nod_<self>` → this computer |
| Each of this computer's pairing rows, once its hello is proven | the row's `local_id` → the peer's computer id |
| Old endpoints (`computerKey` in bot data) | through the same rows |
| Peers' alias tables, sent in hello from slice 8 until the removal (`ref-aliases`) | each peer's self id and its pairing ids |

- Peer aliases are taken only from pairings at owner level.
- The first answer for a legacy id is kept. A later different answer is refused and reported in Devices ("2 old links may name the wrong computer"), never applied silently.

### What a bare id meant

Bare ids at rest meant different computers depending on the field. The migration reads each one by its field:

| Where | A bare id means |
|---|---|
| A thread's messages, queue and drafts, written on this computer by the person or an agent | this computer |
| A message another computer sent (`sentFrom`, or `AgentOrigin.from`, names it) | that computer (text was never rewritten on the way out: `unqualifyRoutedParams` skips text keys) |
| A bot chat: the bot's own messages | this computer |
| A bot chat: the owner's messages | the computer the owner wrote from |
| A bot chat: a message from a thread of another computer (`fromThread` qualified), or another bot's quoted message | that computer |
| `startedFrom.projectId` | `startedFrom.node` (the asking computer) |
| `AgentOrigin.from.thread`, `from.run` | `from.node` |

The migration slice checks each row of this table against the code and against a real profile copy before it rewrites anything. A field whose writer can't be told is pending, never guessed.

### Rewrite

One transaction per batch, with a cursor per store in `ref_migration(store, cursor, done, pending)`:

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
| 1 | **Computer key and id.** Create or load the key; id derivation; id recorded in the net database; missing-file refusal; `net.status.computer`. Nothing uses it yet. | none | `src/mms/identity/computer.ts`, net status, `tests/identity/computer.test.ts` | Same id across restarts and after a simulated keyring loss; id matches its key; missing file with a recorded id refuses; file is owner-only |
| 2 | **`ref.ts`.** `Ref`, `parseRef`, `formatRef`, `RefString`, link and tag forms. Pure, unused. | none | `src/shared/ref.ts`, `tests/refs/ref.test.ts` | Round trips; bare and `nod_` forms refused; shared test vectors in `test-vectors/` for the phone |
| 3 | **Hello proof.** Fields, transcript, sign and verify; `net_engine_peers.computer` with one serving row per computer; `computers.ts`; streams wait for hello. A peer that sends no proof works as today until slice 9. | 1 | `netEngine/session/{client,host}.ts`, `netEngine/sessions.ts`, new `netEngine/computerProof.ts`, `netEngine/computers.ts`, `netEngine/store.ts` | Proof accepted; wrong endpoint, replayed proof, own id and key/id mismatch refused; a stream before hello waits; a peer with no proof still works |
| 4 | **Resolve and known computers.** `resolve(ref)` with the closed outcomes and sentences; `known_computers`; Devices shows "Two computers say they are…" and **Start as a new computer**. | 2, 3 | `netEngine/computers.ts`, Devices section, `tests/refs/resolve.test.ts` | Three in-process computers: written on A, stored on B, opened on C; every outcome's sentence |
| 5 | **Enrollments and re-pair isolation.** Fresh rows in `joined` and `owe`, retire the old row with its access; enrollment pins in hello; fence, cancel, prune on Remove. Waits for #3180 (it changes `pairing.ts`). | 3, #3180 | `netEngine/pairing.ts`, `netEngine/store.ts`, `netEngine/session/*` | Remove then re-pair: old policy gone, references work; mismatched enrollment fences; a queued send to the old pairing is dropped |
| 6 | **Thin slice: copy a link, open it anywhere.** Copy link writes a ref; link click goes through `resolve`; the router takes a `cmp_` target; `mousse-cli threads get <ref>`. | 2, 4 | renderer copy-link and link click, `ThreadRouter.ts`, `threadLink.ts`, CLI | Tests, then on the PC and the laptop: a link copied on the PC opens on the laptop, and opens locally pasted on the PC |
| 7 | **Reference declarations.** `refs` required on every method and event registration; the `routedIds.ts` lists move into them; today's router reads the declarations. No behavior change. | none | method registrations across `src/mms`, `routedIds.ts`, the registry type | `tests/net/bridge/routed/ids.test.ts` unchanged and passing; `--typecheck all` |
| 8 | **Migration framework and dry run.** `refMigration/` with the alias table and sources, the `ref-aliases` hello exchange, per-store cursors, the field table as pure rewrite functions, and `scripts/ref-migration-check.mjs <profile copy>`. Not run on live data. | 3, 2 | `src/mms/refMigration/`, `scripts/ref-migration-check.mjs` | Rewrite functions tested per field row; the check on a copy of the PC's profile prints `legacy`, `resolved`, `pending` and is unchanged on a second run |
| P1 | **Phone: key, proof, refs** (in `mousse-client`). Computer key in app-private storage; hello proof; parse refs and pick the session by computer id; the shared test vectors. | 2, 3 | `src/net/engine/client.ts`, `src/net/engine/routedSession.ts`, native key storage | Vectors pass; on a real phone: pair, prove, open a ref link from a desktop thread |
| 9 | **The version cut.** mousse-net minor 6 (its own PR and helper release), desktop pin, phone pin (P2 in `mousse-client`), proof required. | 3, 5, P1, #3180 | `native/net-helper/ENGINE_COMMIT`, mousse-net core, phone `Cargo.toml`, hello | An old build gets "update needed"; a peer with no proof is refused; PC, laptop and phone connect |
| 10 | **The edge codec, local clients.** The codec at the dispatcher stamps and strips refs for the window, CLI and agent tools; the router names other computers' results by computer id instead of pairing id; the renderer holds refs only and re-keys its saved state; tools return refs. | 6, 7, 9 | `src/mms/protocol`, dispatcher, `routedIds.ts`, renderer thread stores and routes, agent tool layer | ids corpus test with "no bare id leaves the edge"; renderer tests for the touched stores; a real-build click through threads, links and the sidebar |
| 11 | **The edge codec between computers.** Owners stamp their own refs, phones' sessions included; the router passes calls and results unchanged and runs the ingress check; transcript text is no longer rewritten. | 10 | `src/mms/bridge/routed/*`, `routedIds.ts`, phone bridge methods | Three in-process computers with a third-computer link in a result; the ingress check refuses a wrong computer |
| 12 | **Writers, bot data and name state on refs; migration on.** Composer, bot tags, reference blocks and `Thread ID:` lines write refs; the two stampers; bot data carries `computer`; name-state records and nicknames keyed by computer id; each store's rewrite registered; the job runs; Devices shows `{done, pending}`. | 8, 11 | composer, `botLink.ts`, `botIds.ts`, `BotRouter.ts`, thread records, bot stores, `refMigration/` | Per-store tests; bot chat across three computers; the job on a copy of each real profile, then a second run changes nothing |
| 13 | **Removal.** Leftovers to plain text and the leftovers file; delete the list under "Rollout". | 12, every device at `pending: 0` or the owner's go | `refMigration/`, `threadRef.ts`, `routedIds.ts`, `botIds.ts` | `rg -n "nod_" src` finds only pairing ids; full suite |

Slices 1, 2 and 7 start in parallel. Slices 10–12 are the largest; an implementer who finds one won't fit a day re-cuts it in the tracking issue first, keeping each piece mergeable alone. The glossary's **Qualified id** entry is replaced by **Computer id** and **Reference** in slice 10, when the window starts showing them.

**Removing the old networking (`src/mms/net/`)** is its own issue after slice 13. It also has to replace the old self's `user` that `NetEngineService.callerOf` reads, and the authority bootstrap and renewal paths.

## Not checkable without hardware

- Key file survival across a keychain reset on macOS and Windows (slice 1 simulates it on Linux).
- The phone end to end (P1, slice 12): needs a real Android device on the new build.
- Three real computers for the third-computer flows (slices 10–12); in-process three-computer tests cover them first.
