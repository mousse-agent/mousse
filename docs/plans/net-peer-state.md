# Shared per-peer state (routes, grants, dial state, identity)

**Status:** final design plan after round-3 re-check (ready to build after push).  
**Repos:** `mousse-net` (`mousse-net-io`, `mousse-net-core`, `mousse-helper`), `mousse` (desktop), `mousse-client` (phone app), `mousse-plus` (no change required beyond `#222`).  
**Baseline:** `mousse` `origin/master` (`48a2d9ffd`), `mousse-net` `origin/main` (`f954ffb`, includes `#160`), `mousse-client` `origin/main` (`857e7919`), `mousse-plus` `main` (`2a24def`). All four ship together with no backward compatibility for older builds.

Terms follow [docs/GLOSSARY.md](../GLOSSARY.md). Related plans: [computer-ids.md](computer-ids.md) (`computer_id` and Rule 7 `replace`) and `docs/plans/plus-device-replace.md` (PR `#3662`, `device_mark`).

### Goals and product principle

- Give per-peer networking state one durable owner (`mousse-net-io`), shared by `mousse-helper` and the phone's `mousse-phone-net`, with desktop and phone keeping no duplicate copies.
- **No Plus-only or `owner`-only connection ways:** Mousse ID / Plus only adds automatic discovery and pairing, managed relays, and uptime. No connection way (`lan`, `tailnet`, `public`, `quic`, `tunnel`, `ssh`, `relay`) or feature may be limited to Plus / Mousse ID devices or require an `account` source or `owner` role. In particular, direct QUIC works for devices you pair yourself and over your own self-hosted relay, governed only by `ways` and Reach settings — Slice 3 removes the `role == "owner"` gate in `app/quic.rs:419-421, 515-517` (`punches_for`).

### Decisions of 2026-12-22

These replace anything below, and in the older account design, that says otherwise.

- **D1. Mousse ID is only a convenience.** It adds three things: devices that are signed in find each other and link by themselves, Mousse's own relay, and one yes for a phone counting on every computer. Nothing else may need it. Direct QUIC works over any relay, and the owner of a self-hosted relay can turn it off.
- **D2. An outage never cuts a linked device off.** This replaces the 24-hour limit and the "online first after every start" rule.
  - The last verified signed device list is kept on disk. After a restart, and past its 24 hours, every device on it that this computer already let in keeps its access over the same network, Tailscale, a tunnel, the internet and an own relay. Only what Mousse's servers carry (the Mousse relay, finding new devices) stops, and it comes back by itself.
  - A list past its time lets nothing new in and raises nobody's access. Only a newer signed list, a sign-out here or Remove here ends a link.
  - A removal travels without the servers too: two computers of the account exchange the signed list when they connect, and the newer one wins on both. An older list never replaces a newer one.
  - Nobody is asked anything. After 30 days without a fresh list, the page says so in one quiet line.
  - What this accepts: a device removed on the website can still reach a computer over the local network until that computer hears of it, from the servers or from another computer of the account.
- **D3. One device is one entry, on every computer and on the account.**
  - A device that signs in again after losing its keys replaces its old entry by itself (device mark). No question, unless the old entry is in use at the same moment: then they are two devices, and both stay.
  - Signing in to Mousse ID on a device that is already paired by hand (a phone with a tunnel, say) adds Mousse ID's ways to the entry that is there. Its own ways, access and name stay. Signing out takes only what Mousse ID added.
  - If two entries can't be joined, the page says which one is old and offers to remove it, in plain words.
- **D4. An end reaches the other side.** Signing out, unlinking and Remove end the link on both sides. The other side drops the entry by itself: at once when it can be reached, otherwise as soon as the two or the servers next meet. It never stays there as an offline device. Turning off one direction leaves the other working; a phone has one direction, so ending it is a Remove.
- **D5. Nothing old blocks pairing.** Pairing a device again always works, whatever either side still holds about it, and leaves one entry.
- **D6. People read sentences, never codes.** No error shows an internal name such as `pairing_failed`. A refusal for version says which of the two to update.
  A pairing asked for here that comes to nothing (a no, a link that is over) leaves no device, and why stays at the top
  of the page until it is read.
- **D7. Nobody is asked about a relay.**
  - Two devices linked by Mousse ID use the Mousse relay. Another relay one of them has is never offered; it can be picked under Add a way.
  - A device paired by hand may be reached over the relay it names, without a question, because pairing it was the decision. That relay is used for that device only, and dialled only when no direct way answers. This computer registers only at its own relays, so knowing several devices with a relay each costs nothing while idle.
  - Turning the relay way off for a device stops this, and a new offer doesn't turn it on again.
- **D8. A way is on or off for both directions.** Neither side uses a way that is off, on connections either of them made (mousse-net #172). There is no state for "off in one direction".
  - Every way a computer has on is open to every device paired with it, except the ones turned off for that device. The way a device was paired over is not a limit on it, so adding Tailscale later just works.
  - Paired computers tell each other their Tailscale, public and tunnel addresses, and use them by themselves: turning a way on at both ends is all it takes. An address a device no longer names goes; one the owner typed stays. A way off on either computer is off the page of both.
- **D9. Devices pair once more after this update, and only after this one.** The old records are not carried over. The app says so in one sentence and shows what to do; devices on Mousse ID come back by signing in. From then on the stored format has a version, and every later update carries it over.
- **D10. A state nobody can reach is not built.** Every state on the page has a way in and a way out that a person can take.
- **D11. Pairing never asks about bots.** The lists of devices per bot below were replaced by `docs/plans/access-by-person.md`: a bot is private or it isn't.
  - Letting a device in asks one thing: its access. It starts with the bots whose owner chose "All my devices", and no others.
  - A bot says who may use it: only this computer (the start), all my devices (devices paired later too), or chosen devices. New bot asks it once, in one row.
  - A device's card shows its bots as one row ("None", "2 of 5", "All"). It opens one list with a switch per bot, so sharing a bot never takes a visit to each bot's settings. Both places change the same list. What a device may do with its bots follows its access: chat with them, or with Full control also set them up. There is no second setting that could say something else.
  - A private bot is in neither list.
  - Lowering a device's access, or removing it, while its threads run here asks first: let them finish, stop them, or cancel. Turning it off always stops them, so that asks only: stop them, or cancel. Threads an agent of that device started here count too. Nothing changes until that is answered.
- **D12. There is one Remove.** It means "I don't want this device any more", and it happens in the app.
  - A device paired by hand: Remove ends it here and on the device. When other computers of this owner have it too, one tick, on from the start, names them: "Also from Studio PC and Laptop".
  - A device on the Mousse ID: Remove takes it off the Mousse ID, so it is gone from every computer. Any computer signed in to that Mousse ID may do it; the website isn't needed.
  - The result says which computers couldn't be reached, and they drop it by themselves later (D4).
  - Stopping something without removing the device is what the two switches are for. There is no Forget, no Unlink, no "remove here" next to "remove there", and no separate block.
- **D13. Merged only when the tests use the real thing.** Before the engine or the desktop change merges, a run with the real helper and the real app, on two computers and a phone, passes every journey below. A test with the fake helper alone doesn't count for them. Each journey ends by reading what **both** sides list.
  1. Pair by code, by QR and over SSH. One entry on each side.
  2. Remove on one side: gone on both. Pair again at once: works, one entry.
  3. Remove while the other is off: gone there once it's back. Pair again: works.
  4. Turn one direction off: the other still works, also after a restart of both.
  5. Turn a way off, and add it again: neither side uses it in between, also after a restart.
  6. Sign in to Mousse ID on a pair made by hand: same entry, more ways. Sign out: the entry and its own ways are still there.
  7. Sign out on one of two computers linked by Mousse ID alone: the other drops it.
  8. Lose the keys on one device and sign in again: one entry, the new one.
  9. The Mousse servers unreachable for longer than a day, with a restart in between: linked devices still work on the same network.
  10. Every refusal the engine can give shows a sentence, never a code.
  11. The update itself: an old profile starts, says the devices need pairing once more, and pairs.

---

## 1. The problem and bugs

Per-peer state is split across desktop SQLite, desktop JSON files, desktop in-memory caches, phone-only route files and `localStorage`, and six separate helper files. Writers replace whole lists instead of mutating one entry, tombstones outlive pairings, account grants overwrite local pairing grants, and the UI reads stale copies or drops error reasons.

Every bug below was observed on desktop `.368` between a Linux PC (AppImage) and a Mac mini (plus a phone), and checked against the default branches and read-only state/logs on both machines.

### Route bugs (R1–R5)

| ID | Symptom | Root cause |
|---|---|---|
| **R1** | An SSH route the helper never accepted shows on a device's row; probing it fails with `"route is not approved for this peer"`. | `src/mms/netEngine/NetEngineService.ts:1659-1661` writes `row.ssh` to `net_engine_peers` before `peer.addresses.set`. `peer.addresses.set` (`crates/mousse-helper/src/app/paths.rs:1530, 1562-1563`) calls `shared.ssh.bind(fields)` before checking peer existence and does not accept `automatic` account computers (unlike `peer.route.remove` at `paths.rs:738-741`), failing with `no_peer`. Desktop keeps `row.ssh`, derives `sshRoute` (`NetEngineService.ts:2306`), probes it (`NetEngineService.ts:3461`), and `path_choice.rs:148-175` (`approved()`) refuses it. |
| **R2** | Pairing drops an existing SSH route. | `src/mms/netEngine/pairing.ts:2055-2056` (`offer()`) calls `peer.addresses.set` with `routes: addresses`, omitting `ownerRoutes(row, addresses)` (`NetEngineService.ts:4043-4053`). Because `peer.addresses.set` replaces the whole list (`paths.rs:1567-1573`), any caller that forgets one class wipes it. `src/mms/netEngine/ssh/add.ts:355` likewise hand-rolls its own list. |
| **R3** | A route removed earlier blocks a new pairing over that route after a restart. | `peer.route.remove` (`paths.rs:743-759`) writes `source: "removed"` in `approvals.json`, strips from `PeerRecord.addresses`, and clears a matching `last_route`, leaving `PeerRecord.routes` untouched. `ApprovalStore::remove_identity` (`crates/mousse-net-io/src/store.rs:1056-1066`) keeps `removed` tombstones across `peer.forget` and `grant.remove`. `join_routes` / `finish_link` (`crates/mousse-helper/src/peer.rs:599, 764-775`) re-adds the reached route into `peers.json` without lifting its tombstone; after restart, `Allowed::allows` (`paths.rs:326-341`) rejects it. Confirmed live on the PC: `peers.json` lists `tcp://100.89.27.27:57989` in `routes` and `last_route` while `approvals.json` tombstones it. |
| **R4** | Routes the other computer doesn't allow still show a **Use this route** button. | Grants are host-local (`grants.json`); `HostEvent::RouteRefused` is only logged on the host (`crates/mousse-helper/src/app/pairing.rs:1580-1589`). Desktop learns `route_not_allowed` only reactively on `path.try` (`NetEngineService.ts:3501`) and displays `<device> doesn't allow this way` (`src/renderer/components/netEngine/engineRows.ts:783`), but `src/renderer/components/netEngine/RoutesPanel.tsx:107-108` offers **Use this route** for every key in `choice.checks`, and `chooseRoute` (`NetEngineService.ts:3542-3565`) does not block it. |
| **R5** | `"Couldn't connect from here"` hides every check error, including `bad_route`, with no hint. | `NetEngineService.ts:3489-3502` collapses every `path.try` error except `busy`, `no_candidates`, and `route_not_allowed` into bare `check.failed = true`, dropping `code` and `reason`. `engineRows.ts:785-790` prints `"Couldn't connect from here"` and runs `delete row.reason`. |

### End-to-end test bugs (A–E)

| ID | Symptom | Root cause |
|---|---|---|
| **A** | Mac's **Pair with SSH** to the PC (1) closes silently on **Connect** with no error and leaves the row unusable (`"no longer accepts"` or `"in-only"`), and (2) the Routes card shows `SSH · animatrix@192.168.0.9 · Failed` with **no error text**. | Three root causes verified in `B-mac-pair-ssh-repro.mp4` (`00:06`→`00:24`), `B-mac-after-ssh-continue.png`, `B-mac-ssh-direct-after-remove.png`, and Mac's `net.db`: (1) **Over-broad fast path in `sshConnect`:** `NetEngineService.ts:1650` checks only `paired && paired.state === 'connected' && paired.source !== 'ssh'` — not `accepted()`, `ways !== 'in'`, or `!stoppedUsing`. When the PC had removed the Mac (`notAccepted`) or the Mac ran **Stop using** (`ways: 'in'`, `stoppedUsing: true`), **Connect** skipped `prepare` (`sshAdd().connect`), called `setAddresses` (with no probe), returned, and `SshAddSteps.tsx:85` called `onDone()` to close the modal silently. (2) **Stale `row.ssh` survives `endOut`:** `pairing.ts:2520-2545` (`endOut`) clears `addresses`/`offered`/`approved`/`share`/`link` on **Stop using**, never `row.ssh` (Mac's `net.db` kept `ssh.routeId: "7fd6026d..."` on `ways: "in"`, `stopped_using: "true"`). (3) **Silent `Failed` SSH row:** the underlying failure was `mousse-net` `#160` (`O_NONBLOCK` on AppImage stdin, now merged at `f954ffb`), and `engineRows.ts:762-763` marks `sshParked`/unreachable SSH rows `state: 'failed'` with `reason` in the tooltip only and no visible `why` text (while `checkRoutes` skips them at `engineRows.ts:772-774`). Separate path defect: `sshError` (`src/mms/netEngine/ssh/add.ts:117-124`) keeps `details.reason` for unknown codes while replacing the message with `"didn't answer as expected."`. *Note:* `origin/master` has no fast path after **Continue** or **Trust and continue** — if a build still closes before **Connect**, capture its renderer console separately. |
| **B** | Mac kept showing `"animatrix-k no longer accepts this computer · Remove it here, then pair again"` after the PC re-paired over SSH. | `notAccepted` is a desktop in-memory `Set<NodeId>` (`pairing.ts:186-187`), overlaid with `!row.ssh?.removed` (`NetEngineService.ts:2285`). Mac `helper.log:1711, 1723` hit `not_authorized` → `notAccepted.add`. When PC re-paired over SSH, PC connected inbound (`Mac helper.log:1726`). `notAccepted.delete` only fires on outbound `clientReady`, `steps`, `retired`, `endOut`, or `removing` — never on renewed authorization in the refused direction. |
| **C** | Turning Tailscale off on the Mac left PC↔Mac on Tailscale for 84+ s until a helper restart. | `grant.set_ways` **does** close live inbound connections on the removed way immediately (`pairing/roles.rs:65` → `host.rs:3339-3395` → `grants.rs:915` `unbind_where` → `host.rs:685-690`; confirmed in PC `helper.log:1614` closing with `route_not_allowed`). What stayed up in Mac `helper.log:1758-1790` was Mac's **outbound** connection to PC (`tcp://100.100.163.83:38753`), because `grants.json.ways` enforces inbound only (and PC's client rides that outbound connection back as `reversed: true`), and turning `tailnet` off in Reach (`crates/mousse-helper/src/app/routes.rs:103-118`) only saves `routes.json` and returns `restart_needed: true` without tearing down live listeners or outbound connections. |
| **D** | After **Remove route** on the chosen route, Routes says `"Your route is unavailable. Using automatic selection until it reconnects."` | `peer.route.remove` (`paths.rs:703-774`) never clears `route-preference-<fp>.json`; only `forget_peer` (`app/pairing.rs:1445`) calls `path_choice::forget` (`path_choice.rs:106`). `RoutesPanel.tsx:78-84` prints that message whenever `choice.preferred` is set and `!selected`. |
| **E** | Header tooltip shows the old Tailscale address while on LAN, and **Access here** says `"via Tailscale"` while the inbound connection is LAN. | Two display bugs: (1) `EngineDevicesSection.tsx:687` sets `howDetail: engineAddresses(device)`, which prints `device.addresses` (stored manual list, `engineRows.ts:526-527`) instead of the active connection's address — and `NetEngineService.ts:2253, 2315` also suppresses `routeAddress` when `dialledThere` is true. (2) `EngineDevicesSection.tsx:639, 737` passes `engineWhereWithLink(device)` — derived from `sessions.inUse(node)` (`sessions.ts:266-273`), which prefers outbound — into `<AccessPanel>` instead of `device.inbound.route`. Also, `inbound()` (`NetEngineService.ts:3522-3528`) picks the first matching entry in `openRoutes()` instead of the active non-draining inbound connection. |

### Identity, Plus, and unpair bugs (I1–I7)

| ID | Symptom | Root cause |
|---|---|---|
| **I1** | After a peer loses its keys, this computer keeps dialing the dead endpoint every 60 s with no key-change warning. | `Step1Failures::report` (`crates/mousse-net-io/src/caller.rs:2429-2434`) discards `CertError::PinMismatch`. `keep_connected`'s `refused()` (`paths.rs:1825-1840`) only parks on `not_authorized`, `grant_revoked`, or SSH `needs_owner()`, so `Connection refused`, timeouts, and `PinMismatch` retry forever. Desktop only models *its own* `key_replaced` (`src/mms/netEngine/store.ts:813-835`), never a *peer's* changed key. (mDNS intentionally omits identity metadata for privacy, `discovery.rs:1-10, 114-121`.) |
| **I2** | Account computers become unreachable whenever Plus is slow, returns HTTP 520, or restarts. | `find_peer` (`paths.rs:1244-1275`) synthesizes an account peer with empty `routes`/`addresses`/`offered` and `last_route` from volatile `Core.automatic_last_route` (`app/mod.rs:368`). `account.json` omits the verified device list envelope (`plus/account.rs:86-114`). `sync_slots` (`plus/account.rs:2050-2060`) gates both writes and deletes on a live `account.ticket(link)` from the current run, leaving `"slots": []` on Plus errors, and outbound relay calls get account material only from the in-memory `account.pairs` list (`plus/account.rs:1098`, `app/relay.rs:1594-1608, 1767-1784`). |
| **I3** | Empty dial error `"no candidate answered as this host ()"`. | `caller.rs:1962-1970` formats `taken` unconditionally even when empty. `NetEngineService.ts:3496` regex-matches `/no candidate answered as this host \(\)/i`. |
| **I4** | Account sync revokes a live local pairing grant (`grant_revoked`), breaking `mousse-keys` enrollment. | `GrantTable` holds one `GrantSource` per identity. `sync_account_with_computers` (`crates/mousse-net-core/src/grants.rs:1224-1234`) calls `self.remove(id)` on a `Local` grant when `automatic()` returns true. `plus/account.rs:2384-2398` defines `automatic()` by checking only `PeerStore` (not `grants.json`), so one-way pairings and half-removed pairings get overwritten. `relay.rs:1627-1669` (`keys_allowed`) then refuses `mousse-keys` because the single slot is `Account`. |
| **I5** | Unpairing takes two menu items (`Stop using X…` and `Stop X using this computer…`), and `"Remove on all my hosts…"` shows even when disabled. | `EngineDevicesSection.tsx:307, 523-532` splits removal whenever both directions exist. `EngineDevicesSection.tsx:516-522, 1509` shows `"Remove on all my hosts…"` whenever `removable.length && status?.identity && !retired`, even when `removal.plan` (`src/mms/netEngine/plus.ts:661`) returns no owned hosts. |
| **I6** | With only a self-hosted relay (no Plus), PC↔Mac works only when Mac dials in; PC's dial back fails with `"no candidate answered as this host ()"`. | Confirmed live with `208.84.103.64:7460`: Mac dialed PC over the relay and PC accepted (`local/helper.log:1775-1776`), yet `app/mod.rs:2089` accepts `mousse-manifest` only on outbound connections (`!inbound`), `relay.rs:1913-1963` sends manifests only from host to caller, `app/mod.rs:2092` accepts `mousse-keys` only on inbound, and `relay.rs:1802-1909` (`ensure_keys`) runs only on outbound (skipping `automatic`). So PC never learned Mac's manifest route **and** had no return relay enrollment to dial back over it. |
| **I7** | Signed-out computer still advertises a Plus hosted relay (`208.84.103.64:7443`), which a signed-out receiver classifies as an unknown `"New relay … Allow?"`. | `hosted::stop_all` (`crates/mousse-helper/src/app/hosted.rs:565-579`) does not clear `hosted.json` or `hosted-leases.json` on sign-out, and an in-flight `hosted::step` (`hosted.rs:756`) or lease callback (`hosted.rs:1183`) can recreate them. `hosted::manifest_routes()` (`hosted.rs:410-423`) skips its endpoint-match check when `linked_endpoint(shared)` is `None`, so `relay.rs:1999` keeps emitting the stale hosted relay. A signed-out receiver has no fleet (`hosted.rs:460-482`), so `relay_kind()` (`relay.rs:182-198`) classifies it as `RelayKind::Other`. |

---

## 2. Today's copies of per-peer state

| Copy | Location | What it stores | Who writes it |
|---|---|---|---|
| Desktop peer row | `net.db` `net_engine_peers` (`store.ts:347`) | `addresses` (incl. `"quic"` sentinel), `approved`, `offered`, `ssh`, `share`, `ways`, `stopped_using` | `NetEngineService.ts:1305, 1659, 1979, 1985, 2008, 2036`; `pairing.ts:897, 1228, 1753, 1862, 2056, 2066, 2534, 2538` (`endOut` leaves `row.ssh`); `ssh/add.ts:318, 366, 436` |
| Desktop relay dismissals | `relay-dismissed.json` (`NetEngineService.ts:862-895`) | Dismissed / stopped relay destinations | `NetEngineService.ts:823, 839, 1964` |
| Desktop refusal & park flags | `pairing.ts:187, 189, 191` (`notAccepted`, `outsideWindow`, `parked`) + `row.ssh.removed` | Remote refusals, cert-window failures, SSH login park | `pairing.ts:922, 1093, 2322` (+ clears); `ssh/add.ts:318` |
| Desktop in-memory caches | `routeChecks`, `relayView`, `autoAllowed`, `refusals`, `EngineGrantWays.ways` | 60 s probe results + preference; relay view + auto-allow status; version refusals; mirror of `grants.list[].ways` | `NetEngineService.ts:323, 325, 351, 357, 1280, 3466-3513`; `grantWays.ts:19-137` |
| Phone route preferences & tombstones | `caller-relay/<hex>/routes.json` (`mousse-client` `native/mousse-phone-net/src/session_routes.rs:93-117`) | `manual`, `added`, `disabled`, `removed` (phone's own disable/tombstone sets) | `mousse-phone-net` directly (phone does **not** run `mousse-helper`) |
| Phone account computer cache | `localStorage` `mousse.accountComputers` (`mousse-client` `src/connection/accountComputers.ts:7, 54, 76`) | Connected account computer identities and names | Phone JS (because phone engine keeps none across starts) |
| Helper peer record | `<state>/peers.json` (`mousse-net-io/src/store.rs:804-866`) | `routes` (hints), `addresses` (owner), `offered`, `last_route` (omits `quic` and tombstones) | `peer.add`, `join_routes`/`finish_link`, `peer.addresses.set`, `peer.route.remove`, `forget_address`, `note_route`, `peer.forget` |
| Helper approvals & tombstones | `<state>/approvals.json` (`store.rs:961-1075`) | Positive (`ticket`, `owner` incl. `quic` & `ssh://`, `manifest`) and negative (`removed`) mixed in one list | `peer.addresses.set`, `peer.route.remove`, `peer.relay.allow`/`disallow`, `join`/`finish_link`/`replay_completion`, `forget_address`, `drop_completions`, `direct.rs:427` |
| Helper SSH route files | `<state>/ssh/<route_id>.{conf,json}` + `known_hosts` (`ssh.rs:275, 764-780`) | Target, `selector`, `shell` (no `identity` back-ref) | `ssh.resolve`/`trust`/`bind`/`forget` (not cleaned up by `peer.forget`) |
| Helper route preference | `<state>/route-preference-<fp>.json` (`path_choice.rs:85-146`) | Pinned `Choice` | `path.preference`, `path.try {activate: true}`; deleted only by `peer.forget` |
| Helper relay peer state | `<state>/relay-peers.json` (`relay_store.rs:156-190`) | `salt`, sealed `pair_secret`, `manifest`, `sequence`, `ticket_routes`, sealed `join_tag`, pairing numbers (no account-peer exclusion) | Relay enrollment, manifest receiver |
| Helper volatile account state | `Core.automatic`, `Core.automatic_last_route`, `account.pairs` | Automatic peer identities, last route, verified caller secrets (in memory only) | `paths::sync_automatic`, `record_reached_route`, `plus/account.rs` |
| Helper grants | `<state>/grants.json` (`store.rs:489`) | Inbound `ways` and single `source` (`local` only; account grants excluded on write per `store.rs:407-413`) | `grant.add`, `grant.set_ways`, `grant.remove` |
| Helper account & hosted state | `account.json`, `hosted.json`, `hosted-leases.json` | Checkpoint (no verified list bytes); hosted relay endpoints/leases (not cleared on sign-out) | `plus/account.rs`, `app/hosted.rs` |
| Helper own Reach config | `<state>/routes.json` (`mousse-net-io/src/routes.rs:252`) | This computer's own listeners/tunnels (`public`/`tunnels` update lists without restart; `lan`/`tailnet`/`port`/`forward_to` return `restart_needed`) | `routes.config`, `routes.managed_tunnel` |

---

## 3. Target model

### 3.1 Shared store in `mousse-net-io` (used by both helper and phone)

The phone (`mousse-client`) embeds `mousse-net-core`, `mousse-net-io`, and `mousse-plus-client` directly (`native/mousse-phone-net/Cargo.toml:49-52`); it never runs `mousse-helper`. Therefore, the unified per-peer store and its state-transition rules live in **`mousse-net-io`**, and both `mousse-helper` and `mousse-phone-net` call it directly.

One locked record per peer endpoint in `peers.json` (plus the existing `Denial` table and the signed `computer_id` binding from [computer-ids.md](computer-ids.md)):

- **Routes (all peers, paired and account):** map keyed by canonical destination (including `quic` as an explicit entry, and `ssh://mousse-<route_id>` carrying its `{ route_id, selector, shell }` binding inline; `<route_id>.conf` + `known_hosts` stay only as `ssh` CLI artifacts tagged with `identity` and garbage-collected on `peer.route.remove` / `peer.unpair` / startup):
  - `source`: `owner` | `ticket` | `manifest` | `pairback_offered`
  - `status`: `active` | `disabled` | `offered` | `dismissed` | `removed`
    - `active`: listed and dialable.
    - `disabled` (phone `RouteEdit::Disable`, `session_routes.rs:146-186, 245-261`): durable across restarts and re-pairs, **stays listed**, can be re-enabled back to `active`, and is **never** dialed.
    - `offered`: suggested by a ticket/pairback/manifest, not dialed until approved (`peer.route.use_offered`).
    - `dismissed`: user dismissed an unadded offer (replaces `relay-dismissed.json`).
    - `removed`: tombstone — hidden, never dialed, never re-offered unless explicitly re-added or reached by a new pairing (`#159` invariant). Carries `refused_op_ids` (the `op_id`s of any in-flight/prior add refused when this removal committed) and a monotonic `route_gen` floor.
  - `way`: `lan` | `tailnet` | `public` | `quic` | `tunnel` | `ssh` | `relay`
  - `last_error`: optional `{ code, reason, at, key_fp? }`
  - `ms`: optional last measured RTT
  - `last_good_at`: optional Unix seconds
- **Recent route-op ledger (`applied_ops`) & generation floors:** bounded ring/map of `{ op_id, destination, outcome, applied_at }` on the peer record for returning identical outcomes on immediate lost-reply retries, paired with **monotonic `peer_gen` and per-route `route_gen` floors** (never reset on unpair or re-pair). Every `peer.route.add` request must carry the caller's `(op_id, peer_gen, route_gen)` captured from its view / start of the add; the helper never substitutes fresh generations on a retry. Even if `applied_ops` evicts an entry, a delayed retry's stale `(peer_gen, route_gen)` fails with `stale_route` instead of mutating state (see §3.3).
- **Chosen route (`preferred`):** stored on the same peer record (no `route-preference-<fp>.json`). Value is a canonical destination, `"lan"` (automatic mDNS LAN discovery with no fixed address), or `null`. Removing, disabling, or disallowing a route clears `preferred` atomically if it matched.
- **Last-good route (`last_route`):** stored on the same peer record for **both** paired and account peers; cleared atomically when that route is removed, disabled, or disallowed.
- **Tombstones & replay fences:** `status: "removed"` lives inside the peer record's `routes` map (never in a separate `approvals.json`). A peer record deleted by `peer.unpair` / `peer.forget` **retains a minimal tombstone-only entry** carrying: (a) the monotonic `peer_gen` floor, (b) `routes` entries with `status: "removed"` (with `refused_op_ids` and per-route `route_gen` floor) or `status: "disabled"`, preserving `store.rs:1056-1066`'s rule that removed routes survive unpair and re-pair. Under `peers.lock`, `peer.unpair` / `peer.forget` also keeps `app/pairing.rs:1428-1446`'s replay fences: bumps `peer_gen`, calls `core.void_joins(identity)`, drops `CompletionStore` records (`drop_completions`), and settles pending ticket marks. Pairing over a removed route transitions only that one reached entry to `active` under `peers.lock`; completion replay checks its `pairing` number so an **older** completion can never lift a later removal.
- **Per-peer allowed `ways`:** stored **once**, keyed by peer `identity`, on the peer record in `peers.json` (never duplicated in `grants.json`). Both `GrantTable` (inbound check) and the caller (outbound check) read this single table, so outbound-only, inbound-only, dual-source, and account peers all work uniformly without requiring a `GrantId`.
- **Dial state (`dial_state`):** owned by the runtime keeper / `MobileSessions`, covering `{ kind: "ready" | "dialling" | "parked", why?, reason?, routes_tried?, missing?, at }`:
  - `why`: `no_routes` | `pin_mismatch` | `not_authorized` | `grant_revoked` | `outside_window` | `version_mismatch` | `ssh_auth_denied` | `ssh_host_key_changed` | `ssh_host_key_unknown` | `unreachable` | `timeout`.
  - **Per-route `PinMismatch` & restart/unpark/clear rules (Sol R6):**
    - `PinMismatch` is persisted **per route** in `peers.json` (`last_error: { code: "pin_mismatch", key_fp, at }`).
    - Peer `dial_state` enters `parked { why: "pin_mismatch", routes_tried }` only when **no** healthy route answers as the pinned key and at least one route returned `pin_mismatch`. A subsequent relay failure (`unreachable`/`timeout`/`no_routes`) must **never** overwrite `pin_mismatch`.
    - **Across restart:** startup loads per-route `last_error`. If at least one route has no `pin_mismatch` and is eligible, the keeper dials those normally; if every eligible route has `pin_mismatch`, the peer starts `parked { why: "pin_mismatch" }` (does **not** silently unpark and hammer the dead endpoint every 60 s).
    - **What may retry a `pin_mismatch` route:** only (a) explicit user Retry, (b) `peer.route.add` / route edit on that destination, or (c) a network-interface/IP/DNS change (`net_gen` bump — e.g. DHCP moved the IP to another host). Generic `Reset`, unrelated `PathUp`, or backoff timers (`app/paths.rs:1778-1809`) do **not** retry a `pin_mismatch` route.
    - **What clears `pin_mismatch`:** only (a) an authenticated TLS/peer proof matching the **pinned** endpoint key on that route (clears that route's `last_error` and unparks the peer), or (b) a completed re-pair ceremony replacing the endpoint/enrollment (`peer_gen` bump, retiring the old entry). Late results from an older `peer_gen` are discarded.
  - **Refusal clearing requires renewed authorization in the refused direction (Sol R8):** an inbound connection opening never clears an outbound `not_authorized` / `grant_revoked` park, and an explicit user **Retry** restarts the dial attempt **while keeping the refusal recorded and displayed**. Outbound refusal clears **only** on (a) a successful authenticated outbound dial against the peer's grant, or (b) a completed re-pair ceremony establishing outbound authorization. Inbound revocation clears only when a new inbound grant is created.
- **Relay material:** `relay-peers.json` retains sealed `pair_secret`, `salt`, `sequence`, sealed `join_tag`, and pairing numbers (all keyed by endpoint). Route entries from tickets and manifests live in `peers.json`.
- **Mousse-relay auto-allow:** moves into the helper using the existing relay trust rule; dismissed offers live as `status: "dismissed"` in `peers.json`.

**Desktop owns zero copies:**
- `net_engine_peers` keeps only `localId`, `endpoint`, `computer`, `ownEnrollment`, `name`, `state`, and in-flight pairing/SSH-add ceremony state (`ssh_requested`, `routeId` until `peer.route.add` commits, `removed` ceremony-stop flag). Drop `addresses`, `approved`, `offered`, and post-add `ssh` route fields.
- Delete `relay-dismissed.json`, `pairing.ts`'s `notAccepted`, `outsideWindow`, and `parked` maps, post-add `row.ssh.removed`, `EngineGrantWays`, `NetEngineService.relayView`, `autoAllowed`, `refusals`, `routeChecks`, `dropRemoved()`, `ownerRoutes()`, and `/no candidate answered as this host \(\)/i`.
- **SSH trust/unpark without `row.ssh` (Sol R8):** when `ssh.trust` succeeds, the **helper** finds every peer in `peers.json` whose inline `ssh.route_id == routeId` (or whose `<route_id>.conf` resolves to the same hostname), unparks their `ssh_host_key_unknown` / `ssh_host_key_changed` `dial_state`, and emits `peer.routes.changed`. Desktop's `trusted` callback (`NetEngineService.ts:1623-1628`) only unparks any in-flight `ssh_requested` ceremony matching `routeId` — it never reads `row.ssh` on committed rows.
- Update `bridge/peers.ts:250` and `NetEngineService.ts:2211, 2435, 2700, 3368` to read helper `dial_state`, `sources`, and `ways`.

**Phone owns zero duplicate copies:**
- Delete `caller-relay/<hex>/routes.json` (`session_routes.rs:93-117`) and `localStorage` `mousse.accountComputers` (`src/connection/accountComputers.ts:7, 54, 76`).
- `mousse-phone-net` reads/writes the shared `mousse-net-io` `PeerStore` directly (including `status: "disabled"`).

### 3.2 Two distinct sub-grants & authorization per direction (Neon A2/A3, Sol R3)

`local` and `account` stay **two separate sub-grants** in `GrantTable`, each with its own `GrantId`, `role`, `expires_at`, `authorizing_owner`, `enrollment`, and `revision`:

1. **Single source of truth for account membership:**
   - `grants.json` persists **only `local` sub-grants** (preserving `store.rs:407-413`).
   - `account.json` persists the **last signature-verified signed device list envelope** (bytes, `not_after`, replay checkpoint).
   - On startup, the engine verifies `account.json`'s signature, pin, checkpoint, and `not_after`, derives `account` sub-grants into `GrantTable`, **and rebuilds in-memory `account.pairs`** (so both `sync_slots` writes and outbound relay calls work during a Plus roster outage).

2. **Authorization matrix per direction:**

| Direction / operation | Authorizing source (precedence) | Relay credentials / grant check | What closes when a source ends |
|---|---|---|---|
| **Outbound dial** (this computer → peer) | `local` outbound peer record if present; else derived `account` entry (`account.pairs`) | `app/relay.rs:1594-1608, 1767-1784` picks `pair_secret` / `caller_key` matching that **outbound** source (`local` first, else `account`). | Ending `local` outbound closes outbound connections bound to `local` credentials and falls back to `account` (re-dialing with `account` credentials if valid). Ending `account` closes only outbound connections bound to `account` credentials; `local` outbound stays open. |
| **Inbound admission** (peer → this computer) | Live `local` `GrantId` if present; else live `account` `GrantId` | `serve_peer_stream` (`app/mod.rs:1867-1875`) checks the specific `GrantId` bound to that connection. `keys_allowed` (`app/relay.rs:1627-1669`) accepts `mousse-keys` whenever a live `local` `GrantId` exists. | Revoking/replacing `local` `GrantId` closes only inbound connections bound to that `GrantId`; falls back to `account` (re-checking role on new admissions). Account expiry/sign-out/Plus Replace closes only inbound connections bound to `account` `GrantId`; `local` inbound stays open. |
| **Reversed streams** (peer calls back over our outbound connection) | Opposite-direction grant in `GrantTable`: live `local` `GrantId` first, else live `account` `GrantId` | `serve_host_stream` (`app/mod.rs:1850-1865`) checks the inbound grant independently of the outbound dial's source (never assumes the outbound source grants inbound). | Revoking the inbound grant closes/refuses reversed streams authorized by that `GrantId` (re-evaluating if another source remains, closing streams if its role is narrower), **without** closing this computer's outbound client. |
| **Block / `Denial`** | Overrides all sources | Checked before both inbound admission and outbound dial. | Closes **all** inbound, outbound, and reversed connections across both sources immediately. |

   - `sync_account_with_computers` adds, updates, expires, or removes **only** the `account` sub-grant — never calls `self.remove()` on a `local` sub-grant.
   - Rule 7 `replace` revokes **only** the old pairing's specific `local` `GrantId` (never by endpoint!).
   - Remove the `automatic()` `PeerStore` lookup hack (`plus/account.rs:2384-2398`).

3. **Desktop reconciliation rule when `local` and `account` share an endpoint (Neon A2):**
   - Desktop keeps **one row per endpoint** in `net_engine_peers` (replacing `pairing.ts:1922-1943`'s blind prune):
     - **Both `local` and `account`:** account expiry, sign-out, or Plus `computer_binding` change drops only `account` / `computerBinding`. The row keeps its `localId`, `net_node_policy`, nickname, `ownEnrollment`, and all existing thread/bot references.
     - **`account` only:** account expiry or sign-out tears down and prunes the row. **Never prune a `computerBinding` row merely because `automatic.get(row.endpoint)` is `undefined`** (for example after a helper restart before the first verified list loads, or while Plus is unreachable); require an authoritative signal: `signedOut`, a confirmed unlink (`account.status.state === 'signed_out'`, checked during startup recovery too), or a verified active list (`present`) that excludes `row.endpoint`. Same identity and same binding (even with a new grant id) keeps `localId` and policy. A changed binding (account, Plus endpoint id, or agreement key changed) creates a fresh row with default access so local approval never carries across a key change. A wiped device with a new endpoint creates a new row.
     - **`local` only:** Plus sync never prunes or replaces the row; it attaches `account` (`computerBinding`) onto the existing `localId` row, preserving policy and references.

4. **One Remove per device (reconciled account Remove contract):**
   - **Local-only peer (`local`, no `account`):** one **Remove…** calls `peer.unpair { identity }` (removes `local` sub-grant + local peer state + SSH artifacts, cancels queued work, closes live connections, preserves tombstones & replay fences). No split `"Stop using…"` / `"Stop … using this computer…"` items in the primary menu.
   - **Account peer (`account`, with or without `local`):** two honest actions:
     1. **Remove on this computer…** — calls `peer.unpair { identity, block: true }`: removes any `local` sub-grant and local routes, preserves tombstones & replay fences, and writes a **durable `Denial` (Block)** covering that endpoint so the next Plus sync never re-adds it until you pair again or tap **Unblock**.
     2. **Remove from Mousse ID…** — unlinks it via Plus across all account computers (dashboard flow).
   - **`"Remove on all my hosts…"`:** shown only when `removal.plan` (`src/mms/netEngine/plus.ts:661`) returns at least one host where this computer is an owner.

### 3.3 Durable commits, operation identity, and replay (Sol R1)

| Operation | Commit / precondition / fence protocol | Crash & lost-reply behavior |
|---|---|---|
| **`peer.route.add`** | Caller supplies `(op_id, peer_gen, route_gen)` captured from its view / start of the add (plus optional `allow_offline`, default **`false`**; §3.6); the helper **never** fills fresh generations on a retry. First checks `applied_ops` for `op_id`: if present, returns the stored outcome without mutating state. Next checks `refused_op_ids` on the target's `status: "removed"` tombstone (if present, refuses as `stale_route`), then checks that caller's `(peer_gen, route_gen)` match the current record's monotonic floors (mismatch fails with `stale_route` without probing or mutating — so eviction from `applied_ops` or an intervening remove/unpair/re-pair can **never** let a delayed retry re-add the route). Helper captures `policy_gen` before probing. For SSH, probes with an **isolated staged `{ selector, shell }` in memory** without writing `ssh/<id>.json`. On commit under `peers.lock`, rechecks peer existence, `peer_gen`, `route_gen`, `policy_gen`, `ways`, and that the route was not tombstoned while probing (concurrent `remove`/`unpair`/`set_ways` wins and aborts the commit). Writes route + inline SSH binding + clears `removed` (only if not tombstoned after `op_id` started) + bumps `route_gen` + records `op_id` in `applied_ops` in one atomic `peers.json` write, then emits `peer.routes.changed`. A genuinely new add after a removal/re-pair uses a **new `op_id`** and the current `(peer_gen, route_gen)`. | Crash before write: nothing persisted. Crash after write: route, SSH binding, bumped `route_gen`, and `op_id` are durable together. Retry after lost reply returns the recorded outcome (or `stale_route` if evicted or superseded by a later remove/unpair/re-pair). |
| **`peer.route.remove`** | Under `peers.lock`, one atomic `peers.json` write sets `status: "removed"`, bumps `route_gen` (persisted as a floor on the tombstone), records any in-flight/refused `op_id`s in `refused_op_ids`, clears matching `last_route` and `preferred`, and removes inline SSH binding. Afterwards closes live connections on that route (moving traffic to another route if available) and deletes any unreferenced `ssh/<route_id>.conf`. | Crash before write: route stays active. Crash after write: route is removed, `route_gen` floor advances, and preference is cleared; delayed old adds fail `stale_route` / `refused_op_ids`; startup GC deletes orphaned `.conf`. |
| **`peer.unpair`** | Write durable `unpair` intent (`identity`, `local_grant_id?`, `block: bool`) in `peers.json` / `grants-pending.json`. Under `peers.lock`: (1) bump `peer_gen` (persisted as the tombstone-only record's floor — never reset on re-pair), call `core.void_joins(identity)`, call `drop_completions` and settle pending ticket marks (`app/pairing.rs:1428-1446`), (2) close live connections bound to `local` (or all if `block: true`), (3) revoke `local_grant_id` via `revoke.rs`'s journal, (4) if `block: true`, write durable `Denial`, (5) clear active/offered/preferred/`last_route`/SSH fields **while preserving the `peer_gen` floor and `status: "removed"` (with `refused_op_ids` and `route_gen` floor) / `status: "disabled"` entries** (`store.rs:1056-1066`; remove only the non-tombstone fields if no `account` sub-grant remains), (6) clear intent. Desktop runs `teardown` and policy cleanup keyed by `localId` (`pairing.ts:2573`). | Crash at any step: startup sees the pending intent and replays steps 1–6 before dialing or serving that peer. Tombstones, `peer_gen`/`route_gen` floors, `refused_op_ids`, and replay fences survive. |
| **`peer.set_ways`** | Single atomic `peers.json` write updates per-peer `ways` and bumps `policy_gen` (ordered with `Shared::publish`). Then closes matching live inbound, outbound, and reversed connections, cancels matching in-flight dials/reopens, and clears `preferred`/`last_route` if they used a disabled way. | Crash before write: old `ways` stays. Crash after write: new `ways` is authoritative; startup enforces it from the first dial/admit. |
| **`sshConnect` (`NetEngineService.ts:1650`)** | Takes the "add route to existing peer" shortcut **only** when the peer exists in the helper, holds a live outbound-capable authorization, and is not `refused`/`notAccepted`/`in`-only/`stoppedUsing`. Otherwise runs full `prepare` + pairing. **Every** add commits through `peer.route.add` or keeps the modal open showing its typed error (never closes silently). | No stale `row.ssh` can outlive `endOut` / `peer.unpair` or hijack a later **Pair with SSH**. |

### 3.4 Fencing way changes & versioned Reach plans (Sol R2)

One monotonic `policy_gen` (covering per-peer `ways` and global Reach `routes.json`) is checked under a single lock ordering with `Shared::publish`:

1. **Dial start:** filter candidates against current per-peer `ways` and Reach policy.
2. **After DNS resolution (before handshake):** re-check the **resolved IP's actual way** against current policy.
3. **Host admission (`accept_admitted` and QUIC admit):** check arrival way against current per-peer `ways` and Reach policy.
4. **`Shared::publish`:** re-check `policy_gen` and resolved way for **outbound, inbound, `path.reopen`, direct QUIC, and `reversed` rides**. Any mismatch closes the candidate instead of publishing it.

**Versioned live Reach & port-only rebind (`routes.config`, `front.rs:270-360, 589-635`, `serve.rs:256, 407, 976`, `helper/front.ts:18-65, 190-200, 290-335`):**
- `Front` initializes `plan_rev: u64 = 1` at startup and includes `"plan_rev": plan_rev` in `hello.front` (`front.rs:270-285`). `FrontInfo` and `readFront` (`front.ts:18-65`) require `plan_rev`, and `attach()` (`front.ts:190-200`) passes `info.planRev` into `this.plan(...)` so the very first `front.bound` acknowledges `plan_rev: 1`.
- `Front::set_plan` takes `(addrs, listen_port, fixed, plan_rev)` (not `Vec<IpAddr>` alone) and compares all three (`sorted_addrs`, `listen_port`, `fixed`) before returning early — so a **port-only change with the same IPs** triggers a live rebind.
- Every change bumps `plan_rev: u64` and sends `front.plan { plan_rev, addrs, listen_port, fixed }`. `front.ts` echoes that `plan_rev` in `front.bound { plan_rev, bound, unbound, port? }`, and drops any queued older plan's `front.bound` if a newer `front.plan` arrived while awaiting `listenAll`.
- **Port-move and bound-state fencing (N2):** in `bound_op` (`front.rs:589-635`), check `plan_rev == front.current_plan_rev()` **before** sending on `front.links.port_changes` or calling `front.apply_bound` (missing or `> current` returns `bad_request`; `< current` returns `{ re: id, stale: true }` without touching sockets or bound state). The `serve.rs` `port_changes` handler (`serve.rs:885-916`) also re-checks `plan_rev` under the same revision lock before rebinding sockets, calling `endpoint.keep_port`, or calling `front.set_listen_port(moved)`, so a stale fallback port can never move the helper's sockets after a newer plan arrived.
- **Helper-owned sockets on port-only change (`serve.rs:256, 407, 976`):** `split_plan` (`serve.rs:407`) keeps loopback sockets in the helper while sending non-loopback sockets to the front. `reconcile` (`serve.rs:256`) tracks each socket's bound port (`HashMap<IpAddr, (u16, Socket)>`) and rebinds any socket whose bound port differs from target `port` (instead of skipping `sockets.contains_key(&ip)`), moving sockets all-or-none or recording failures in `own_unbound`. `Front::served()` merges `(own_bound, own_unbound)` with `(bound, unbound)`, so `routes.config` reports every bind failure (helper or front) in `unbound`.
- **`routes.config` return states:**
  - `state: "applied"` — every requested listener (helper-owned and front) is confirmed bound at `plan_rev`, and removed listeners + matching live inbound/outbound/reversed connections are closed.
  - `state: "pending"` — `routes.json` is saved, `policy_gen` bumped, disabled listeners/connections are closed immediately, and at least one newly-enabled listener is awaiting `front.bound` for `plan_rev`. Helper emits `routes.updated` once `front.bound` arrives.
  - `state: "unbound"` — helper `reconcile` or `front.bound` for `plan_rev` reported one or more failed addresses (`unbound: [{ addr, code, reason }]`). Saved config keeps the user's intent; failed addresses remain unadvertised until rebound.
- On restart, the helper loads `routes.json` and applies it directly at `plan_rev = 1`.

### 3.5 Plus as discovery, hosted hygiene, and reciprocal relay return path (I2, I6, I7, R5/A6)

- **Plus outage survival (I2):**
  - `account.json` stores the last verified signed device list envelope (`not_after` + checkpoint). On startup, restore both derived `account` sub-grants **and** in-memory `account.pairs`.
  - Split `sync_slots` (`plus/account.rs:2050`): **writes** of this computer's own signed manifest run against any valid non-expired persisted list envelope (with backoff); **deletes** stay strictly gated on a fresh live verified list (`account.ticket(link)`).
  - Direct-first reachability: `last_route` → `owner` routes → `ticket` hints → mDNS (when LAN is on) → cached `manifest` relays → Plus directory slot (last resort).
- **Hosted sign-out hygiene (I7):**
  - Fence every `hosted.rs` write (`step` at `hosted.rs:756`, lease callback at `hosted.rs:1183`, `hosted.json`, `hosted-leases.json`) and manifest publication (`relay.rs:2005`) by `link_gen` (current Plus link generation + endpoint).
  - Sign-out / unlink bumps `link_gen`, sends `Role::Release`, clears `hosted.json` and `hosted-leases.json`, and calls `rebuild_manifest()`.
  - `hosted::manifest_routes()` returns `Vec::new()` whenever `linked_endpoint(shared).is_none()` or `file.endpoint != linked`.
  - Signed-out startup finishes any interrupted cleanup. When a newer manifest omits a previously offered unapproved relay, clear that offer automatically.
- **No-Plus relay return path (I6 — reciprocal authorization):**
  - **Bidirectional `mousse-manifest`** (gated on bumped peer-wire minor `PROTOCOL_MINOR_VERSION = 7` / `RELAY_BIDIR_MINOR = 7`, §4): the outbound caller also sends its signed manifest, and the inbound host (`app/mod.rs:2089`) reads and persists it into `peers.json`.
  - **Trusted relay auto-approval:** if the authenticated peer arrived over a relay this computer already hosts/approves (own relay or already-approved destination), that relay entry from its manifest is marked `active` (not `offered`). Unknown third-party relays stay `offered`.
  - **Reciprocal caller-key enrollment (explicit rule for R5/A6):** receiving a manifest alone never grants return access. On the live inbound session, the receiving host asks the dialing peer to enroll the host's return caller key (`mousse-keys` reverse request gated on `RELAY_BIDIR_MINOR = 7`). Because `shared.host.grant_of(conn.id())` (`mousse-net-io/src/host.rs:784`) reads the host-side gate table and has **no** entry for an outbound connection:
    - The existing **inbound** `serve_keys` (`app/relay.rs:1647`) keeps `shared.host.grant_of(conn.id())`.
    - The new **reverse** `serve_keys` (on the enrolling peer's outbound connection to authenticated `conn.peer()`) looks up the live **`local`** sub-grant by authenticated peer identity (`shared.host.live_local_grant(conn.peer())`, requiring `serving()`, `!is_suspended(g.id)`, `source == Local`, not expired, not blocked by `Denial` — never an `account` sub-grant).
    - Right before saving the enrollment under `shared.relay.io` (same race guard as `app/relay.rs:1666`), the handler **rechecks** that the **same `GrantId`** is still the live `local` grant for `conn.peer()`; if missing, replaced, suspended, expired, or revoked, it refuses with `RefusedStream` / `not_authorized` and saves nothing.
    - **Two-way pairing:** the enrolling peer holds that live `local` grant for this host, accepts enrollment, adds this host to its relay allow-set, and returns its `pair_secret`. This host stores `pair_secret` in `relay-peers.json` and can dial back over that relay with **no Plus**, even after a restart.
    - **One-way pairing (stays one-way):** the enrolling peer holds **no** live `local` grant for this host, refuses with `not_authorized`, stores no allow-set entry, and this host marks no dialable return route and does **not** retry dialing back (the pairing stays honestly one-way).
- **Real `no_routes` text instead of `"()"` (I3):**
  - `dial.failed { why: "no_routes", missing: [...] }` replaces `"no candidate answered as this host ()"`, naming either which ways were tried or why none were known/allowed yet (e.g., `"no routes known yet: LAN is off, no manifest received, no Plus slot"`).

### 3.6 Strict `peer.route.add` default (Decision 1 / Neon A8)

- **`allow_offline` defaults to `false`** across the API, desktop slice, and tests.
- **Synchronous validation failures** (`bad_route`, `forbidden_address`, `needs_relay`, disabled `ways`): save **nothing**, return reason, **never** offer **Save anyway**.
- **Probe hard refusals** (`route_not_allowed`, `pin_mismatch`, `auth_denied`, `ssh_host_key_changed`, `ssh_host_key_unknown`): save **nothing**, return reason, **never** offer **Save anyway**.
- **Transient failures** (`unreachable`, `timeout`): save **nothing** by default, return `{ error, reason, can_save_offline: true }`. The open add form displays the reason and offers **Save anyway**. Clicking **Save anyway** calls `peer.route.add { identity, target, op_id, allow_offline: true }`, which **rechecks** peer existence, route syntax/policy, `ways`, and tombstones (under `peers.lock`), then commits the route with `last_error: { code, reason, at }`.
- Nothing appears in the peer's Routes list unless the probe succeeded or the user explicitly chose **Save anyway**.

### 3.7 Route preference, refusal refresh, and active-route reporting (Sol R7, E)

- **Preference commit order & generation fence (`peer.route.choose`, N3):**
  - Capture `(peer_gen, route_gen, policy_gen, net_gen)` before probing (reversing `app/path_choice.rs:339-370`, which saves `preferred` before trying).
  - Validate & probe the target route **before** committing `preferred`.
  - After the probe succeeds, under `peers.lock` right before writing `preferred` and calling `publish_reached` (matching `app/path_choice.rs:375-395`), **recheck** that all four generations still match, `!shared.removal.is_paused()`, the route's `status == "active"`, and its `way` is still allowed by `ways` and Reach policy. Any mismatch aborts with `stale_route` and leaves `preferred` untouched (so a concurrent `remove` during the probe cannot be undone).
  - If a newly-chosen route returns a fresh hard refusal (`route_not_allowed`, `pin_mismatch`, `bad_route`): do **not** save it as `preferred`; leave the previous `preferred` (or `null`) untouched and return the typed error.
  - If the **already-preferred** route hits a fresh hard refusal during dial or probe: clear `preferred` to `null` (falling back to automatic selection) and record `last_error` on that route so the card shows why it was dropped.
  - Preserves automatic mDNS `"lan"` (no fixed IP), automatic-only QUIC (with no `owner`-role or Plus gate; §1), and callback-override dialing.
- **Refreshing remote `route_not_allowed`:**
  - Routes with `last_error.code == "route_not_allowed"` are re-probed when: (a) the user presses Refresh / Retry / **Use this route**, (b) the Routes card opens (throttled), (c) an inbound session or updated peer `mousse-manifest` arrives, or (d) on a bounded online timer (5 min while reachable on another route). A successful probe clears `last_error` immediately.
- **Selected-connection reporting & handoff commit (N1 blocker — replaces `path.reopened`):**
  - Today's `path.reopened` (`app/changes.rs:90-116`) does real handoff commit work (`shared.caller.reopened(&entry.conn)` at `mousse-net-io/src/caller.rs:1064-1076` making the renewed path current and closing the old path with `PATH_REPLACED`, clearing `entry.reopen = false`, and waking `shared.select.wake.notify_waiters()`).
  - Replace it with **`peer.active.select { identity, conn }`**, preserving the handoff commit:
    - **Validated handoff** (`!entry.inbound && entry.reopen && !entry.conn.is_closing()`): calls `shared.caller.reopened(&entry.conn)`, clears `entry.reopen = false`, wakes `shared.select.wake.notify_waiters()`, updates `active.out` and `last_route`, and emits `peer.routes.changed`. If `Caller::reopened` fails, returns `not_renewed` and leaves `active.out` and `entry.reopen` untouched.
    - **All other selection transitions** (initial path selection, standby promotion, and reversed paths): validates that `conn` is live, matches `identity`, is not closing, and passes `policy_gen`, then records `active.out` (without calling `Caller::reopened` or closing another path with `PATH_REPLACED`) and emits `peer.routes.changed`. Both helper `active.out` and desktop display read that single selected connection; `active.in` tracks the live non-draining inbound connection.
- **Bug E display:** `device.routeAddress` carries `active.out.address` when outbound is in use and `active.in.address` when inbound is in use (removing the `!dialledThere` gate at `NetEngineService.ts:2253, 2315`). Header tooltip (`howDetail`) shows `device.routeAddress`; **Access here** (`<AccessPanel>`) shows `active.in.way`.
- **Bug D:** `RoutesPanel.tsx` prints `"Your route is unavailable. Using automatic selection until it reconnects."` only when `preferred` still names an `active` route in `peers.list`.
- **Bug R5:** replace `check.failed: boolean` with `{ code, reason }` everywhere; never run `delete row.reason`.

### 3.8 Fit with `device_mark` (`#3662`, `mousse-net #161`, `mousse-plus #222`)

No architectural conflict:

| Mechanism | Scope | Solves |
|---|---|---|
| `device_mark` (`#3662`, `mousse-net #161`, `mousse-plus #222`) | Device ↔ Plus (sign-in) | Full wipe (even when `computer-identity/key.json` is lost): atomically replaces old Plus endpoint entry and frees quota. |
| `computer_id` ([computer-ids.md](computer-ids.md)) | Peer ↔ peer (`mousse.hello`) | Endpoint-key loss when profile survives: new pairing proves the same `computer_id` and retires the old row via Rule 7 `replace`. |
| **This plan (`net-peer-state.md`)** | Shared `mousse-net-io` store + helper + desktop + phone | Single owner for routes/ways/dial state/preferences, two-sub-grant coexistence, Plus outage survival, bidirectional live way enforcement, honest UI. |

**Full-wipe + Plus Replace re-pair action (Neon A9):** when a peer that had both `local` and `account` sub-grants wipes everything (new `endpoint` AND new `computer_id`) and uses Plus **Replace**, `device_seq` drops only the old `account` sub-grant, leaving the old `local` pairing behind on a dead endpoint (which may surface as `pin_mismatch`, `unreachable`, or `no_routes { missing: ["slot_not_found"] }`). Therefore, desktop exposes an explicit **Pair again…** action on the old row for **all three** outcomes (`pin_mismatch`, `slot_not_found`, and repeated `unreachable`), passing `replaceTarget: oldLocalId`. That action retires/unpairs `oldLocalId` **only after the new pairing completes** — even if the peer proves a brand-new `computer_id`. Cancelling or failing leaves `oldLocalId` intact.

`device_mark` never leaves the device-to-Plus channel (keeps rule 4 of `#3662`). Rebase `mousse-net` slices after `#161` merges.

---

## 4. Protocol versions, helper API, events, and phone contract

### Explicit protocol bumps
- **Peer-to-peer wire version (`mousse-net-core/src/lib.rs:211`, `control.rs:479`):** bump **`PROTOCOL_MINOR_VERSION` from `6` to `7`** (`const RELAY_BIDIR_MINOR: u64 = 7`), keeping `PUNCH_MIN_MINOR` and `VersionSupport::LOCAL` tied to `PROTOCOL_MINOR_VERSION` per the existing strict single-minor rule (current minor-6 peers do **not** pass). Gate bidirectional `mousse-manifest` and reverse `mousse-keys` enrollment on `conn.minor().unwrap_or(0) >= RELAY_BIDIR_MINOR` (`app/mod.rs:2088-2097`).
- **Helper app-channel version (`app/mod.rs:1493-1507`, `PROTO`):** bump minor separately for the new app-channel ops (`peer.route.*`, `peer.set_ways`, `peer.unpair`, `peer.active.select`, versioned `hello.front` / `front.plan` / `front.bound`, expanded `peers.list`, `peer.routes.changed`, typed `dial.failed`).

### Removed ops (no aliases)
- `peer.addresses.set`
- `peer.relay.allow`, `peer.relay.disallow`
- `approvals.list`
- `grant.set_ways` (replaced by `peer.set_ways`)
- `path.preference` (folded into `peer.route.choose`)
- `path.reopened` (replaced by `peer.active.select`)
- `path.try` stays **only** as an optional helper-internal/debug probe; desktop no longer polls it.

### Retained narrow op (A12)
- **`peer.forget { identity }`** stays strictly for two non-unpair cases: (1) outbound-only cleanup (`pairing.ts:2525` — drops outbound state while leaving an existing inbound grant alone), and (2) SSH rollback (`ssh/add.ts:373` — cleans up a cancelled un-committed `ssh_requested` add). It preserves `status: "removed"` / `"disabled"` entries and replay fences.

### New / updated ops (helper app channel)
- `peer.route.add { identity, target, op_id, peer_gen, route_gen, allow_offline?: false }` — strict by default; caller-supplied `(peer_gen, route_gen)` floors (never refreshed on retry); isolated SSH staging; `op_id` idempotency + tombstone `refused_op_ids`; commit-time precondition check; returns `{ route }` or `{ error, reason, way, can_save_offline? }`.
- `peer.route.remove { identity, destination }` — marks `removed`, bumps `route_gen` floor, records `refused_op_ids`, clears matching `last_route` / `preferred`, cleans inline SSH binding, moves live traffic off.
- `peer.route.use_offered { identity, destination? }` — promotes `offered` → `active`.
- `peer.route.choose { identity, destination | "lan" | null }` — captures `(peer_gen, route_gen, policy_gen, net_gen)`, validates & probes **before** committing `preferred`, rechecks generations and policy under `peers.lock` before write, activates/dials immediately, clears `preferred` on fresh hard refusal of the already-preferred route.
- `peer.set_ways { identity, ways }` — single per-peer `ways` write, bumps `policy_gen`, closes matching live inbound, outbound, and reversed connections, cancels in-flight dials/reopens.
- `peer.unpair { identity, block?: false }` — durable journaled intent removing `local` sub-grant + local peer state (adding durable `Denial` when `block: true`), preserving `peer_gen` / `route_gen` floors, `refused_op_ids`, tombstones, and replay fences.
- `peer.active.select { identity, conn }` — commits validated handoffs via `Caller::reopened` (clearing `entry.reopen`, waking `select.wake`, closing old path with `PATH_REPLACED`), and reports initial path, standby promotion, and reversed paths without running `Caller::reopened`.
- `routes.config` — passes `(addrs, listen_port, fixed, plan_rev)` to `Front::set_plan`, rebinds helper-owned sockets on port change (`serve.rs:256, 407, 976`), closes matching live connections on disabled ways, returns `{ state: "applied" | "pending" | "unbound", plan_rev, routes, unbound, config }` (no `restart_needed`).
- `hello.front` / `front.plan` / `front.bound` — carry `plan_rev: u64` (starting at `1` in `hello.front`); `bound_op` checks `plan_rev == current_plan_rev` before sending on `port_changes` or calling `apply_bound`, and `serve.rs` `port_changes` rechecks `plan_rev` before moving sockets.
- `peers.list` — returns per peer: `identity`, `name`, `sources` (`["local", "account"]`), `role` (effective), `ways`, `blocked`, `dial_state`, `preferred`, `last_route`, `routes` (incl. `quic`, `ssh`, `active`/`disabled`/`offered`/`dismissed`/`removed`, `ms`, `last_error`, `last_good_at`), `active: { out?, in? }`.
- `grants.list` — reports each sub-grant separately with `grant` (`GrantId`), `source` (`"local"` | `"account"`), `role`, `ways` (read from `peers.json`), `revision`, `expires_at`, `computer_binding?`.
- `dial.failed` — typed `why`, `reason`, `missing?` (`lan_off` | `no_manifest` | `slot_not_found` | `plus_unreachable`), `routes_tried?`.
- `peer.routes.changed` — emitted on any route, preference, `ways`, SSH binding, `dial_state`, `last_error`, RTT, or `active` change.

### Phone contract (`mousse-client`, UniFFI + `PEER_SNAPSHOT`)
- `mousse-phone-net` links the updated `mousse-net-io` `PeerStore` directly (including `status: "disabled"`).
- UniFFI `PhoneNetEvents` emits updated `EngineComputersChanged` with `dial_state` / `pin_mismatch` / `sources` / `ways` / `preferred` / `routes`.
- `src/net/engine/contract.ts`: extend `EngineComputerReason` with `'pin_mismatch' | 'no_routes' | 'outside_window' | 'version_mismatch'`; include route `status` (`active | disabled | offered | dismissed | removed`), `source`, and `last_error` in `AlternateRoute`, and `preferred` in `PeerConnectionState` inside `PEER_SNAPSHOT`.

---

## 5. Stored format

### Shared `mousse-net-io` (`mousse-helper` and `mousse-phone-net`)
1. **`peers.json` (new schema):** one entry per peer endpoint (paired, account, or tombstone-only after unpair) holding `routes` (map keyed by canonical destination with `way`, `source`, `status: active | disabled | offered | dismissed | removed`, inline `ssh: { route_id, selector, shell }?`, `ms?`, `last_error?`, `last_good_at?`), `applied_ops`, `last_route`, `preferred`, `ways`, `paired_at`, and optional durable `unpair` intent. Deletes `approvals.json`, `route-preference-<fp>.json`, and phone `caller-relay/<hex>/routes.json`.
2. **`grants.json`:** persists **only `local` sub-grants** (each with its own `GrantId`, `role`, `authorizing_owner`, `enrollment`, `revision`). `ways` is removed from `grants.json`.
3. **`account.json`:** adds the last verified signed device list envelope (bytes, `not_after`, checkpoint).
4. **`ssh/<route_id>.conf` + `known_hosts`:** CLI artifacts only; tagged with `identity` for orphan GC; authoritative binding lives inline in `peers.json`.
5. **`relay-peers.json`:** retains sealed `pair_secret`, `salt`, `sequence`, sealed `join_tag`, and pairing numbers; route metadata moves to `peers.json`.
6. **`hosted.json` / `hosted-leases.json`:** schema unchanged; fenced by `link_gen` and cleared on sign-out/unlink.
7. **`routes.json`:** schema unchanged; applied live with `plan_rev`.

### Desktop (`mousse`)
- `net_engine_peers`: drop `addresses`, `approved`, `offered`, and post-add route fields of `ssh`. Keep pairing/identity and in-flight ceremony journal only.
- Delete `relay-dismissed.json`.

### Phone (`mousse-client`)
- Delete `caller-relay/<hex>/routes.json` and `localStorage` `mousse.accountComputers`.

---

## 6. Impact on existing pairings

**Clean break — no legacy converter.** (Confirmed 2026-12-22, for this update only: see D9.) Per the no-backward-compatibility decision and Neon A11 / Sol R10, old `approvals.json`, `route-preference-<fp>.json`, and phone `caller-relay/<hex>/routes.json` are not converted; existing machines pair once again after updating. Endpoint keys in the OS keyring and `computer-identity/key.json` are untouched, so `computer_id` stays the same and existing thread/bot references recover after re-pairing.

---

## 7. Open PR dispositions

| PR | Disposition | Reason |
|---|---|---|
| **mousse-net #160** (`fix/pipe-stdin-blocking`) | **Already merged (`f954ffb`)** | Fixed Linux AppImage `O_NONBLOCK` bug. |
| **mousse #3663** (`phone-bot-access-one-click`) | **Already merged (`c781c4c2b`)** | Unrelated one-click phone bot-access UI. |
| **mousse-net #159** (`fix/repair-lifts-route-tombstone`) | **Fold into Slice 1c** | Core rule (pairing over a removed route lifts only that route's `removed` state under `peers.lock`, guarded against older completions) belongs in the route cutover. Its `"no route to try"` text is replaced by typed `no_routes` in Slice 1d. |
| **mousse #3659** (`ssh-route-kept-by-helper`, draft) | **Split: keep 2 small fixes, drop the rest** | Keep CLI double-`SHA256:` fix (`src/cli/commands/netEngine.ts:649`) and `started.pairing.accepted()` guard in `sshConnect` (Slice 4). Drop `resendSshRoutes()` (preserves dual ownership) and `bad_route → missing` wording hack. `ownerRoutes()` and `sshConnect` ordering are superseded by `peer.route.add`. |
| **mousse #3665** (`refuse-route-not-allowed`) | **Keep UX, replace mechanism** | Drop desktop's write → `path.try` → rollback (`tryNewRoute` + `sendAddresses`). Keep `WAY_WORDS`, refusal copy, `off`/`reason` rendering, hidden/disabled **Use this route**, and `waysHere`, re-pointed at strict `peer.route.add` (`allow_offline: false` + **Save anyway**) in Slice 5. |

---

## 8. PR slices in mergeable order

`mousse` and `mousse-client` pin `mousse-net` by commit (`native/net-helper/ENGINE_COMMIT`, `native/mousse-phone-net/Cargo.toml:49-52`), so `mousse-net` Slices 1a–3 merge ahead of the pin bump. Desktop Slice 5 and phone Slice 6 then pin the same tested `mousse-net` SHA.

### `mousse-net`
- **Slice 0:** Merge `#161` (`device-mark`). (`#160` is already merged at `f954ffb`.)
- **Slice 1a (Medium): Shared `mousse-net-io` store and durability**
  - Unified `peers.json` schema (incl. `active`/`disabled`/`offered`/`dismissed`/`removed` with `refused_op_ids`, inline SSH binding, `applied_ops` op-id ledger, monotonic `peer_gen` / `route_gen` floors, `last_route`, `preferred`, single per-peer `ways`, durable `unpair` intent, tombstone-only retention on unpair/forget, replay fences).
  - Unit and crash-point tests for `op_id` idempotency, tombstones surviving `peer.unpair`/`peer.forget`, and stale completion replay; existing production entry points remain untouched until 1c.
- **Slice 1b (Medium): Grant sources and directional authorization**
  - Separate `local` and `account` sub-grants (`GrantId`, `role`, `expires_at`, `authorizing_owner`, `enrollment`, `revision`); `local` persisted in `grants.json`, `account` derived in memory.
  - Per-direction authorization matrix (outbound credentials, inbound admission, reversed `serve_host_stream`), `keys_allowed` checks live `local` sub-grant, source-specific teardown.
  - Tests proving one-way pairing stays one-way and `local` traffic survives `account` expiry/sign-out.
- **Slice 1c (Medium): Route and unpair cutover + `peer.set_ways`**
  - Switch helper to new `peers.json`, fold in `#159` invariant, bump helper app-channel `PROTO` minor.
  - Atomic `peer.route.{add (allow_offline: false default, isolated SSH staging), remove, use_offered, choose}`, `peer.unpair` (durable intent + `Denial`), narrow `peer.forget` (outbound-only + SSH rollback).
  - `peer.set_ways` + `policy_gen` fencing at dial start, post-DNS resolved IP, host/QUIC admit, and `Shared::publish` (incl. reopen, QUIC, reversed rides).
  - Delete `approvals.json`, `route-preference-<fp>.json`, `peer.addresses.set`, `peer.relay.*`, `approvals.list`, `grant.set_ways`, `path.preference`.
- **Slice 1d (Small–Medium): Typed dial state and route reporting**
  - Typed `dial.failed` (`no_routes` with real text + `missing`), per-route `PinMismatch` (restart, retry triggers, clearing rules), `route_not_allowed` refresh, helper RTT/probe refresh & Mousse-relay auto-allow.
  - `peer.active.select` (replacing `path.reopened`): preserves `Caller::reopened` handoff commit (`entry.reopen = false`, `select.wake.notify_waiters()`, `PATH_REPLACED`) for validated handoffs, and records initial path, standby promotion, and reversed paths.
  - `ssh.trust` helper-side unpark using inline `ssh.route_id` / hostname; expanded `peers.list` + `peer.routes.changed`.
- **Slice 2 (Medium): Plus outage survival and hosted cleanup**
  - Persist verified signed device list envelope in `account.json`; restore derived `account` sub-grants **and** `account.pairs` on startup.
  - Split `sync_slots`: writes from non-expired persisted list, deletes strictly gated on live `account.ticket`.
  - `link_gen`-fenced hosted writes + sign-out/unlink cleanup of `hosted.json` / `hosted-leases.json` + signed-out startup finish + `manifest_routes() -> []` when signed out (I7); clear stale unapproved relay offers.
- **Slice 3 (Medium): Two-way relay wire change & live Reach**
  - Bump `PROTOCOL_MINOR_VERSION` from `6` to `7` (`RELAY_BIDIR_MINOR = 7`, keeping `PUNCH_MIN_MINOR` and `VersionSupport::LOCAL` tied to it): bidirectional `mousse-manifest` + reverse `mousse-keys` enrollment (looking up and rechecking live `local` sub-grant by authenticated `conn.peer()`) + trusted-relay auto-approval with no Plus (I6).
  - Remove the `role == "owner"` gate in `app/quic.rs:419-421, 515-517` (`punches_for`) so direct QUIC works for any paired device (including over a self-hosted relay), governed only by `ways` and Reach settings.
  - Versioned `hello.front` (`plan_rev = 1`), `Front::set_plan` taking `(addrs, listen_port, fixed, plan_rev)`, `bound_op` and `serve.rs` `port_changes` fencing both port moves and `apply_bound` by `plan_rev`, helper-owned socket rebinding in `serve.rs:256, 407, 976` on port change with merged `unbound` reporting, `routes.config` returning `applied | pending | unbound`, and closing matching live connections on disabled ways (no `restart_needed`).

### `mousse` (desktop)
- **Slice 4 (Small, standalone before pin bump):** CLI double-`SHA256:` fix + `started.pairing.accepted()` guard in `sshConnect` (from `#3659`) + `sshError` preserving raw error detail/reason for `remote_failed` and unknown codes (partial A).
- **Slice 5 (Large, atomic pin-bump slice):**
  - Pin `mousse-net` post-Slice 3.
  - Switch `NetEngineService.ts`, `pairing.ts`, `ssh/add.ts`, `bridge/peers.ts`, `helper/front.ts` (echo `plan_rev`), `RoutesPanel.tsx`, `EngineDevicesSection.tsx`, `engineRows.ts` together.
  - Replace route/way/unpair calls with `peer.route.*` (`allow_offline: false` default + **Save anyway** in open form), `peer.set_ways`, `peer.unpair`, `peer.active.select` (initial, handoff, standby promotion, reversed).
  - Delete desktop mirrors: `addresses`/`approved`/`offered`/post-add `ssh`, `relay-dismissed.json`, `notAccepted`, `outsideWindow`, `parked`, `EngineGrantWays`, `relayView`, `autoAllowed`, `refusals`, `routeChecks`, `dropRemoved()`, `ownerRoutes()`, empty-`()` regex.
  - **Bidirectional way UI (Decision 2, `RoutesPanel.tsx:213-217, 241-265`):** heading `"Allowed ways with <device>"`, updated `aria-label`s, action copy (`"Disconnects both directions on <way> now"`), in-use indicator covering inbound/outbound/reversed, and **show the controls for outbound-only devices too**.
  - One-row reconciliation when `local` and `account` share an endpoint (A2); explicit **Pair again…** on `pin_mismatch`, `slot_not_found`, and repeated `unreachable` retiring old row only after new pairing completes (A9).
  - Fold in `#3665` UX (`WAY_WORDS`, `waysHere`, refusal copy, no **Use** on refused/errored routes), typed errors (no `delete row.reason`, visible `why` on failed/parked SSH rows), removed `preferred` fix (D), live `routeAddress` (incl. inbound) tooltip + inbound-only **Access here** (E), Bug A `sshConnect`/`endOut` fixes, One Remove + `removal.plan` (I5), additive grant notice (I4).

### `mousse-client` (phone)
- **Slice 6 (Medium, pins same `mousse-net` SHA as Slice 5):**
  - Pin `mousse-net` post-Slice 3 in `native/mousse-phone-net/Cargo.toml`.
  - Switch `identity.rs`, `session.rs`, `session_routes.rs` to shared `mousse-net-io` `PeerStore` (using `status: "disabled"` for `RouteEdit::Disable` / `Enable`) and `account.json` persisted list; delete `caller-relay/<hex>/routes.json` and `localStorage` `mousse.accountComputers`.
  - Update UniFFI `PhoneNetEvents` and `src/net/engine/contract.ts` (`PEER_SNAPSHOT`, `EngineComputerReason` with `pin_mismatch` / `no_routes` / `outside_window` / `version_mismatch`, route `status` / `source` / `last_error`, `preferred`).

### `mousse-plus`
- `#222` (`device-replace`) is merged. One change for D3: a match replaces the old entry without asking, unless that entry is connected at that moment.

---

## 9. Regression test per bug

| Bug | Test that proves it can't come back |
|---|---|
| **R1** | Helper test: `peer.route.add` with `(op_id, peer_gen, route_gen)` commits (bumping `route_gen`), drop reply, run `peer.route.remove`, retry with same `(op_id, peer_gen, route_gen)` → returns `stale_route` / original outcome and leaves route `removed`; force `applied_ops` eviction and unpair/re-pair before retrying the old tuple → still rejected (`stale_route` / `refused_op_ids`); nonexistent peer returns `no_peer` with no `ssh/<id>.conf` write; hold probe, run `remove`/`unpair`/`set_ways` off, release probe → commit aborts; crash at each durable step leaves consistent state. |
| **R2** | Helper + desktop test: `hello.front` starts at `plan_rev = 1` and `attach()` sends `front.bound` with `plan_rev = 1`; `off → on` Reach sequence with first `front.bound` carrying a fallback `port` delayed → `bound_op` and `serve.rs` `port_changes` reject the stale `plan_rev` before moving the port or calling `apply_bound`; `routes.config` returns `pending` then `applied`/`unbound` accurately; **port-only change with same IPs** rebinds both helper-owned sockets (`serve.rs:256, 407, 976`) and front sockets, reporting any helper-socket bind failure in `unbound`. |
| **R3** | Helper restart test: remove route, `peer.unpair`, re-pair over that route, kill and restart helper, dial → succeeds and route `status` is `active`; replay an **older** completion record → does **not** lift a later removal; new ceremony lifts only the route it reached. |
| **R4** | Helper + renderer test: `peer.route.add` (default `allow_offline: false`) on disallowed way returns `route_not_allowed`, saves nothing, and never offers **Save anyway**; way turned off later hides **Use this route**; `peer.route.choose` revalidates and rejects without saving over `preferred`; peer turns way back on → refresh clears `route_not_allowed`. |
| **R5** | Real-probe end-to-end test: `bad_route` and `timeout` probe errors each surface their distinct code/reason and never render `"Couldn't connect from here"` or delete `reason`. |
| **A** | `sshAddApp.test.ts` + renderer test: (1) `sshConnect` skips fast path and runs full `prepare` on `in`-only, `stoppedUsing`, or `notAccepted` peers; (2) `endOut` / `peer.unpair` leaves no leftover SSH binding; (3) `peer.route.add` failure keeps the modal open with its error; (4) `engineRows.ts` shows visible `why` text on failed/parked SSH rows (never bare `Failed`); (5) `sshError` preserves raw detail/reason for `remote_failed`, unknown codes, and nested remote errors. |
| **B** | Helper + desktop test: `dial.failed { why: "not_authorized" }` parks outbound; opening an inbound session does **not** clear it; explicit Retry restarts the dial attempt while **keeping** the refusal displayed/recorded; only authenticated outbound proof or completed re-pair clears it; late old refusal from prior `peer_gen` is ignored; `ssh.trust` unparks committed route via inline `ssh.route_id` without `row.ssh`. |
| **C** | Two-helper test: inbound + outbound/reversed on Tailscale; `peer.set_ways` dropping `tailnet` closes both directions immediately and fences in-flight dial, post-DNS hostname, reopen, QUIC, and reversed rides; `routes.config { tailnet: false }` closes listener live; port-only change rebinds both helper and front sockets; failed `front.bound` or own-socket bind reports `unbound`. |
| **D** | Helper + renderer test: choose route X (also test `"lan"` automatic mDNS and QUIC automatic-only), remove X → `preferred: null`, no `"until it reconnects"` banner; fresh hard refusal on already-preferred route clears `preferred`; remove X while `peer.route.choose` probe is in flight → commit sees changed `route_gen` / `policy_gen` under `peers.lock`, returns `stale_route`, and leaves `preferred` untouched (N3). |
| **E** | Renderer + service test: `peer.active.select` on a validated handoff calls `Caller::reopened`, clears `entry.reopen`, wakes `select.wake`, and closes the old path with `PATH_REPLACED` (N1); initial path, standby promotion, and reversed path update `active.out` without closing another path; distinct stored `addresses` vs live `routeAddress` (never blank on inbound); **Access here** reads active non-draining inbound way. |
| **I1** | Helper + desktop test: `pin_mismatch` on one route with another healthy route does not park; relay failure does not overwrite `pin_mismatch`; restart keeps `pin_mismatch` parked; generic `Reset`/`PathUp` does not retry it; `net_gen`/route edit/Retry does; authenticated proof or completed re-pair clears it; **Pair again…** on `pin_mismatch`/`slot_not_found`/`unreachable` retires old row only after new pairing completes (even with a new `computer_id`, A9). |
| **I2** | Helper restart test: (a) roster-only HTTP 520 with slot service up → slot write succeeds from non-expired persisted list while slot delete stays blocked; (b) full Plus outage with cached working route → account peer keeps `account` sub-grant, `last_route`, manifest, and `account.pairs`, and reconnects. |
| **I3** | Helper test: zero eligible candidates emits `dial.failed { why: "no_routes", missing: [...] }` with real text (never `"()"`), distinct from timeout. |
| **I4** | Helper + desktop test: (1) local inbound grant + account-only outbound → relay credentials use `account`, reversed streams check inbound `local` grant independently; (2) account expiry closes only `account`-bound connections/streams and keeps `local` row, policy, and references intact (A2); (3) local removal falls back to `account` with role re-checked; (4) `local`-only row gets `account` attached in place. |
| **I5** | Renderer + helper test: two-way local pairing shows one **Remove…**; `"Remove on all my hosts…"` follows `removal.plan`; account peer's **Remove on this computer…** writes durable `Denial` surviving Plus resync until re-pair or Unblock. |
| **I6** | Two-helper test with no Plus and empty slot: (1) **two-way pairing** — Mac dials PC over self-hosted relay with empty PC manifest and no return enrollment → PC receives `mousse-manifest`, reverse `serve_keys` on Mac verifies Mac's live `local` grant for PC by identity and rechecks same `GrantId` before saving, PC restarts and dials Mac back; (2) **one-way pairing** — Mac holds no live `local` grant for PC, refuses return enrollment (`not_authorized`), PC stores no return route and stays inbound-only; (3) **minor-6 peer** is refused by `PROTOCOL_MINOR_VERSION = 7`; (4) **direct QUIC** succeeds for a non-`owner` local pairing over a self-hosted relay (no Plus). |
| **I7** | Helper test: sign out while hosted `step` / lease callback is in flight → `link_gen` fence prevents recreating `hosted.json`/`hosted-leases.json`; restart/relink finishes cleanup; `manifest_routes()` returns `[]` when signed out; newer manifest omitting an unapproved relay clears its offer. |
| **A8** | Helper + renderer test: `peer.route.add` defaults `allow_offline: false`; hard refusal saves nothing and hides **Save anyway**; `unreachable`/`timeout` saves nothing and shows **Save anyway**; clicking **Save anyway** rechecks peer/route/policy and saves with `last_error` (appearing in list only then). |
| **Phone (A1)** | `mousse-phone-net` test via phone bridge: shared `PeerStore` persists `active`, `disabled` (listed, re-enableable, never dialed), and `removed` without `caller-relay/<hex>/routes.json`; `PEER_SNAPSHOT` reports `pin_mismatch` and `no_routes` without `localStorage` account caches. |

---

## 10. Review response (round 2 & round 3 re-check)

### Round 3 (final plan round)

| Finding | Plan section resolving it | Concrete rule added |
|---|---|---|
| **R1** (ledger eviction & tombstone-only retry) | §3.1, §3.3, §4, §8 (Slice 1a), §9 (R1) | `peer.route.add` requires caller-supplied `(op_id, peer_gen, route_gen)` (helper never refreshes generations on retry). `remove` bumps `route_gen` and saves `refused_op_ids`; `unpair` keeps monotonic `peer_gen` / `route_gen` floors and `refused_op_ids` on the tombstone-only record. |
| **R2 & N2** (`hello.front` revision & port-move fence) | §3.4, §4, §8 (Slice 3), §9 (R2) | `hello.front` carries `plan_rev = 1` and `attach()` (`front.ts:190-200`) passes it to `this.plan(...)`. `bound_op` (`front.rs:589-635`) checks `plan_rev == current_plan_rev` before sending on `port_changes` or calling `apply_bound`; `serve.rs` `port_changes` rechecks `plan_rev` before moving sockets. |
| **R5/A6** (reverse `serve_keys` grant lookup) | §3.5, §8 (Slice 3), §9 (I6) | Inbound `serve_keys` keeps `grant_of(conn.id())` (`host.rs:784`); reverse `serve_keys` on the enrolling peer's outbound connection looks up the live `local` sub-grant by authenticated `conn.peer()` and rechecks the same `GrantId` under `shared.relay.io` before saving (`app/relay.rs:1647, 1666`). |
| **R8** (Retry keeps refusal) | §3.1, §9 (B) | Removed Retry from refusal-clearing triggers. Retry restarts the attempt while keeping the refusal until authenticated outbound proof or a completed re-pair clears it. |
| **Active route reporting & N1** (blocker: real handoff commit) | §3.7, §4, §8 (Slice 1d), §9 (E) | `peer.active.select` keeps the real handoff commit (`Caller::reopened` at `caller.rs:1064-1076`, clearing `entry.reopen`, waking `select.wake`, closing old path with `PATH_REPLACED` per `app/changes.rs:90-116`) for validated handoffs; other transitions only report `active.out`. |
| **Port-only Reach** (helper's own sockets) | §3.4, §4, §8 (Slice 3), §9 (R2, C) | `reconcile` (`serve.rs:256`) tracks bound port per socket and rebinds sockets whose port changed (alongside `split_plan` at `serve.rs:407`); `Front::served()` merges `own_unbound` and front `unbound` into `routes.config`. |
| **Protocol bump** (wire minor > 6) | §3.5, §4, §8 (Slice 3), §9 (I6) | Bumped `PROTOCOL_MINOR_VERSION` from `6` to `7` (`RELAY_BIDIR_MINOR = 7`, `mousse-net-core/src/lib.rs:211`, `control.rs:479`), distinct from helper app-channel `PROTO` minor. |
| **N3** (`preferred` generation recheck after probe) | §3.7, §4, §9 (D) | `peer.route.choose` captures `(peer_gen, route_gen, policy_gen, net_gen)` before probing and rechecks all four plus `status == "active"`, `ways`, and `!removal.is_paused()` under `peers.lock` before writing `preferred` (`app/path_choice.rs:375-395`). |
| **Product principle** (no Plus-only / `owner`-only ways) | §1 (Goals), §3.7, §8 (Slice 3), §9 (I6) | Added explicit principle that Plus/Mousse ID adds only automatic discovery/pairing, managed relays, and uptime. Flagged and assigned Slice 3 to remove the `role == "owner"` gate in `app/quic.rs:419-421, 515-517` (`punches_for`). |

### Round 2 (previous re-check, already resolved)

| Finding | Plan section resolving it | Concrete rule added |
|---|---|---|
| **R1** (lost-reply retry & unpair replay fences) | §3.3, §4, §9 (R1) | Added `op_id` + `applied_ops` replay ledger so lost-response retries return original outcome and never undo a later `remove`; `peer.unpair` preserves `status: "removed"`/`"disabled"` entries (`store.rs:1056-1066`) and keeps `peer_gen`/`void_joins`/`drop_completions`/settle fences (`app/pairing.rs:1428-1446`). |
| **R2** (async `front.bound` ack & port-only rebind) | §3.4, §4, §8 (Slice 3, 5), §9 (R2) | Added `plan_rev: u64` on `front.plan` and `front.bound` (`apply_bound` ignores stale revisions); defined `routes.config` return states (`applied | pending | unbound`); `Front::set_plan` takes `(addrs, listen_port, fixed, plan_rev)` so port-only changes rebind. |
| **R3** (per-direction authorization) | §3.2, §9 (I4) | Explicit matrix separating outbound dial credentials (`app/relay.rs:1594-1608, 1767-1784`), inbound admission (`serve_peer_stream`), reversed streams (`serve_host_stream`, `app/mod.rs:1850-1865`), and `Denial`, with exact close/fallback behavior per source. |
| **R5 / A6** (reciprocal authorization for I6) | §3.5, §4, §8 (Slice 3), §9 (I6) | Receiving host requests return enrollment over the live inbound session; enrolling peer checks its own grant for the host (`app/relay.rs:1647-1669`). Two-way succeeds; one-way refuses with `not_authorized` and stays inbound-only. Both tested. |
| **R6** (`PinMismatch` across restart, retry, clear) | §3.1, §9 (I1) | Persisted per route; restart restores `parked` if all eligible routes mismatch; generic `Reset`/`PathUp`/timers don't retry it (only Retry, route edit, or `net_gen`); clears only on authenticated pinned proof or completed re-pair. |
| **R7** (preference commit order & refusal refresh) | §3.7, §9 (R4, D) | Probes/validates **before** saving `preferred` (reversing `app/path_choice.rs:339-370`); fresh hard refusal on already-preferred route clears `preferred` to `null`; bounded refresh triggers re-probe `route_not_allowed` routes. |
| **R8** (direction-specific refusal clear & SSH unpark) | §3.1, §9 (B) | Inbound session never clears outbound refusal; clears only on outbound auth proof, completed re-pair, or user Retry. `ssh.trust` unparks committed peers inside the helper using inline `ssh.route_id` / hostname (no `row.ssh`). |
| **A2** (desktop reconciliation rule) | §3.2, §9 (I4) | One row per endpoint: dual-source keeps `localId`/policy/references on account expiry/rebind; account-only prunes on expiry and updates `computerBinding` in place on same-endpoint rebind; local-only attaches `account` in place. |
| **A8 / Decision 1** (`allow_offline: false` default) | §3.6, §4, §8 (Slice 1c, 5), §9 (A8) | Defaults `allow_offline: false` everywhere. Hard refusals save nothing and hide **Save anyway**; `unreachable`/`timeout` save nothing and offer **Save anyway** (which rechecks peer/route/policy and saves with `last_error`). |
| **A9** (explicit re-pair for `unreachable`/`slot_not_found`) | §3.8, §8 (Slice 5), §9 (I1) | **Pair again…** shown on `pin_mismatch`, `slot_not_found`, and repeated `unreachable` with `replaceTarget: oldLocalId`, retiring old row only after new pairing completes (even with a new `computer_id`). |
| **A12** (settle `peer.forget`) | §4, §8 (Slice 1c) | Kept narrowly for outbound-only cleanup (`pairing.ts:2525`) and SSH rollback (`ssh/add.ts:373`), preserving tombstones and replay fences. |
| **Active route reporting** (should) | §3.7, §4, §8 (Slice 1d, 5), §9 (E) | Replaced `path.reopened` ack with explicit `peer.active.select { identity, conn }` covering initial selection, handoff, standby promotion, and reversed paths. |
| **Phone route Disable** (should) | §3.1, §4, §5, §8 (Slice 1a, 6), §9 (Phone) | Added `status: "disabled"` to shared `mousse-net-io` store: durable, stays listed, re-enableable, never dialed. |
| **Port-only Reach rebind** (should) | §3.4, §8 (Slice 3), §9 (R2) | `Front::set_plan` takes `(addrs, listen_port, fixed, plan_rev)` and compares all three before returning early. |
| **Protocol bump naming** (note) | §4, §8 (Slice 1c, 3) | Named separately: peer-wire `RELAY_BIDIR_MINOR` (bumped to `PROTOCOL_MINOR_VERSION = 7` in Round 3; was `2` in Round 2) vs helper app-channel `PROTO` minor (`app/mod.rs:1493-1507`). |
| **Decision 2** (bidirectional ways UI) | §3.4, §8 (Slice 5) | Slice 5 explicitly updates heading, `aria-label`s, action copy, in-use indicator, and renders controls for outbound-only devices too (`RoutesPanel.tsx:213-217, 241-265`). |
| **Re-slice Slice 1** | §8 | Split into `mousse-net` Slices 1a (store & durability), 1b (grant sources & directional auth), 1c (route/unpair cutover + `peer.set_ways`), and 1d (typed dial state & reporting); Slices 2 and 3 remain separate PRs. |

---

## 11. Risks and open questions

- **Bidirectional per-device `ways` UX:** turning off `tailnet` on a device's Routes card kills both inbound and outbound Tailscale traffic with that device. Copy must clearly cover **both directions**.
- **Live `port` / `forward_to` rebind:** drops existing TCP connections on the replaced listener while `front.plan` rebinds at the new `plan_rev`; bind failures surface in `unbound`.
- **Stale account list safety:** slot writes from a persisted list envelope must strictly verify signature, epoch, `not_after`, and monotonic deadline, and must never relax the fresh-list gate on slot deletions.
- **Crash-point tests:** folding `approvals.json` into `peers.json` requires updating `mousse-net`'s `CompletionRecord` crash-point tests (`link-done-saved`, `replay-after-removal`, `done-pin-only`, `relay-replay-after-forget`) in Slice 1a/1c.
- **Any pre-Connect Bug A close:** `origin/master` closes on **Connect** via `NetEngineService.ts:1650` (confirmed in `B-mac-pair-ssh-repro.mp4`); if a build still closes straight after **Continue** or **Trust and continue**, capture its renderer console separately.
