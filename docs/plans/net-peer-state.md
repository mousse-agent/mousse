# Shared per-peer state (routes, grants, dial state, identity)

**Status:** revised design plan after Sol and Neon reviews (ready for re-review before implementation).  
**Repos:** `mousse-net` (`mousse-net-io`, `mousse-net-core`, `mousse-helper`), `mousse` (desktop), `mousse-client` (phone app), `mousse-plus` (no change required beyond `#222`).  
**Baseline:** `mousse` `origin/master` (`51d91535c`), `mousse-net` `origin/main` (`e7b772d`), `mousse-client` `origin/main` (`857e7919`), `mousse-plus` `main` (`2a24def`). All four ship together with no backward compatibility for older builds.

Terms follow [docs/GLOSSARY.md](../GLOSSARY.md). Related plans: [computer-ids.md](computer-ids.md) (`computer_id` and Rule 7 `replace`) and `docs/plans/plus-device-replace.md` (PR `#3662`, `device_mark`).

---

## 1. The problem and bugs

Per-peer state is split across desktop SQLite, desktop JSON files, desktop in-memory caches, phone-only route files and `localStorage`, and six separate helper files. Writers replace whole lists instead of mutating one entry, tombstones outlive pairings, account grants overwrite local pairing grants, and the UI reads stale copies or drops error reasons.

Every bug below was observed on desktop `.368` between a Linux PC (AppImage) and a Mac mini (plus a phone), and checked against the default branches and read-only state/logs on both machines.

### Route bugs (R1–R5)

| ID | Symptom | Root cause |
|---|---|---|
| **R1** | An SSH route the helper never accepted shows on a device's row; probing it fails with `"route is not approved for this peer"`. | `src/mms/netEngine/NetEngineService.ts:1659-1661` writes `row.ssh` to `net_engine_peers` before `peer.addresses.set`. `peer.addresses.set` (`crates/mousse-helper/src/app/paths.rs:1530, 1562-1563`) calls `shared.ssh.bind(fields)` before checking peer existence and does not accept `automatic` account computers (unlike `peer.route.remove` at `paths.rs:738-741`), failing with `no_peer`. Desktop keeps `row.ssh`, derives `sshRoute` (`NetEngineService.ts:2306`), probes it (`NetEngineService.ts:3461`), and `path_choice.rs:148-175` (`approved()`) refuses it. |
| **R2** | Pairing drops an existing SSH route. | `src/mms/netEngine/pairing.ts:2055-2056` (`offer()`) calls `peer.addresses.set` with `routes: addresses`, omitting `ownerRoutes(row, addresses)` (`NetEngineService.ts:4043-4053`). Because `peer.addresses.set` replaces the whole list (`paths.rs:1567-1573`), any caller that forgets one class wipes it. `src/mms/netEngine/ssh/add.ts:355` likewise hand-rolls its own list. |
| **R3** | A route removed earlier blocks a new pairing over that route after a restart. | `peer.route.remove` (`paths.rs:743-759`) writes `source: "removed"` in `approvals.json`, strips from `PeerRecord.addresses`, and clears a matching `last_route`, leaving `PeerRecord.routes` untouched. `ApprovalStore::remove_identity` (`crates/mousse-net-io/src/store.rs:1059-1066`) keeps `removed` tombstones across `peer.forget` and `grant.remove`. `join_routes` / `finish_link` (`crates/mousse-helper/src/peer.rs:599, 764-775`) re-adds the reached route into `peers.json` without lifting its tombstone; after restart, `Allowed::allows` (`paths.rs:326-341`) rejects it. Confirmed live on the PC: `peers.json` lists `tcp://100.89.27.27:57989` in `routes` and `last_route` while `approvals.json` tombstones it. |
| **R4** | Routes the other computer doesn't allow still show a **Use this route** button. | Grants are host-local (`grants.json`); `HostEvent::RouteRefused` is only logged on the host (`crates/mousse-helper/src/app/pairing.rs:1580-1589`). Desktop learns `route_not_allowed` only reactively on `path.try` (`NetEngineService.ts:3501`) and displays `<device> doesn't allow this way` (`src/renderer/components/netEngine/engineRows.ts:783`), but `src/renderer/components/netEngine/RoutesPanel.tsx:107-108` offers **Use this route** for every key in `choice.checks`, and `chooseRoute` (`NetEngineService.ts:3542-3565`) does not block it. |
| **R5** | `"Couldn't connect from here"` hides every check error, including `bad_route`, with no hint. | `NetEngineService.ts:3489-3502` collapses every `path.try` error except `busy`, `no_candidates`, and `route_not_allowed` into bare `check.failed = true`, dropping `code` and `reason`. `engineRows.ts:785-790` prints `"Couldn't connect from here"` and runs `delete row.reason`. |

### End-to-end test bugs (A–E)

| ID | Symptom | Root cause |
|---|---|---|
| **A** | Mac's **Pair with SSH** to the PC (1) closes silently on **Connect** with no error and leaves the row unusable (`"no longer accepts"` or `"in-only"`), and (2) the Routes card shows `SSH · animatrix@192.168.0.9 · Failed` with **no error text**. | Three root causes verified in `B-mac-pair-ssh-repro.mp4` (`00:06`→`00:24`), `B-mac-after-ssh-continue.png`, `B-mac-ssh-direct-after-remove.png`, and Mac's `net.db`: (1) **Over-broad fast path in `sshConnect`:** `NetEngineService.ts:1650` checks only `paired && paired.state === 'connected' && paired.source !== 'ssh'` — **not** `accepted()`, `ways !== 'in'`, or `!stoppedUsing`. When the PC had removed the Mac (`notAccepted`) or the Mac ran **Stop using** (`ways: 'in'`, `stoppedUsing: true`), **Connect** skipped `prepare` (`sshAdd().connect`), called `setAddresses` (with no probe), returned, and `SshAddSteps.tsx:85` called `onDone()` to close the modal silently. (2) **Stale `row.ssh` survives `endOut`:** `pairing.ts:2520-2545` (`endOut`) clears `addresses`/`offered`/`approved`/`share`/`link` on **Stop using**, **never `row.ssh`** (Mac's `net.db` kept `ssh.routeId: "7fd6026d..."` on `ways: "in"`, `stopped_using: "true"`). (3) **Silent `Failed` SSH row:** the underlying failure is `mousse-net` `#160` (`O_NONBLOCK` on AppImage stdin), and `engineRows.ts:762-763` marks `sshParked`/unreachable SSH rows `state: 'failed'` with `reason` in the tooltip only and **no visible `why` text** (while `checkRoutes` skips them at `engineRows.ts:772-774`). Separate path defect: `sshError` (`src/mms/netEngine/ssh/add.ts:117-124`) keeps `details.reason` for unknown codes while replacing the message with `"didn't answer as expected."`. *Note:* `origin/master` has no fast path after **Continue** or **Trust and continue** — `B-mac-pair-ssh-repro.mp4` shows Continue → Trust → Profile → Connect → silent close; if a build still closes before **Connect**, capture its renderer console separately. |
| **B** | Mac kept showing `"animatrix-k no longer accepts this computer · Remove it here, then pair again"` after the PC re-paired over SSH. | `notAccepted` is a desktop in-memory `Set<NodeId>` (`pairing.ts:186-187`), overlaid with `!row.ssh?.removed` (`NetEngineService.ts:2285`). Mac `helper.log:1711, 1723` hit `not_authorized` → `notAccepted.add`. When PC re-paired over SSH, PC connected inbound (`Mac helper.log:1726`). `notAccepted.delete` only fires on outbound `clientReady`, `steps`, `retired`, `endOut`, or `removing` — never on a completed re-pair or usable authenticated session replacing the refused direction. |
| **C** | Turning Tailscale off on the Mac left PC↔Mac on Tailscale for 84+ s until a helper restart. | `grant.set_ways` **does** close live inbound connections on the removed way immediately (`pairing/roles.rs:65` → `host.rs:3339-3395` → `grants.rs:915` `unbind_where` → `host.rs:685-690`; confirmed in PC `helper.log:1614` closing with `route_not_allowed`). What stayed up in Mac `helper.log:1758-1790` was Mac's **outbound** connection to PC (`tcp://100.100.163.83:38753`), because `grants.json.ways` enforces inbound only (and PC's client rides that outbound connection back as `reversed: true`), and turning `tailnet` off in Reach (`crates/mousse-helper/src/app/routes.rs:103-118`) only saves `routes.json` and returns `restart_needed: true` without tearing down live listeners or outbound connections. |
| **D** | After **Remove route** on the chosen route, Routes says `"Your route is unavailable. Using automatic selection until it reconnects."` | `peer.route.remove` (`paths.rs:703-774`) never clears `route-preference-<fp>.json`; only `forget_peer` (`app/pairing.rs:1445`) calls `path_choice::forget` (`path_choice.rs:106`). `RoutesPanel.tsx:78-84` prints that message whenever `choice.preferred` is set and `!selected`. |
| **E** | Header tooltip shows the old Tailscale address while on LAN, and **Access here** says `"via Tailscale"` while the inbound connection is LAN. | Two display bugs: (1) `EngineDevicesSection.tsx:687` sets `howDetail: engineAddresses(device)`, which prints `device.addresses` (stored manual list, `engineRows.ts:526-527`) instead of the active connection's address — and `NetEngineService.ts:2253, 2315` also suppresses `routeAddress` when `dialledThere` is true. (2) `EngineDevicesSection.tsx:639, 737` passes `engineWhereWithLink(device)` — derived from `sessions.inUse(node)` (`sessions.ts:266-273`), which prefers outbound — into `<AccessPanel>` instead of `device.inbound.route`. Also, `inbound()` (`NetEngineService.ts:3522-3528`) picks the first matching entry in `openRoutes()` instead of the active non-draining inbound connection. |

### Identity, Plus, and unpair bugs (I1–I7)

| ID | Symptom | Root cause |
|---|---|---|
| **I1** | After a peer loses its keys, this computer keeps dialing the dead endpoint every 60 s with no key-change warning. | `Step1Failures::report` (`crates/mousse-net-io/src/caller.rs:2429-2434`) discards `CertError::PinMismatch`. `keep_connected`'s `refused()` (`paths.rs:1825-1840`) only parks on `not_authorized`, `grant_revoked`, or SSH `needs_owner()`, so `Connection refused`, timeouts, and `PinMismatch` retry forever. Desktop only models *its own* `key_replaced` (`src/mms/netEngine/store.ts:813-835`), never a *peer's* changed key. (mDNS intentionally omits identity metadata for privacy, `discovery.rs:1-10, 114-121`.) |
| **I2** | Account computers become unreachable whenever Plus is slow, returns HTTP 520, or restarts. | `find_peer` (`paths.rs:1244-1275`) synthesizes an account peer with empty `routes`/`addresses`/`offered` and `last_route` from volatile `Core.automatic_last_route` (`app/mod.rs:368`). `account.json` omits the verified device list envelope (`plus/account.rs:86-114`). `sync_slots` (`plus/account.rs:2050-2060`) gates both writes and deletes on a live `account.ticket(link)` from the current run, leaving `"slots": []` on Plus errors, and outbound relay calls get account material only from the in-memory `account.pairs` list (`plus/account.rs:1098`, `app/relay.rs:1594, 1767`). |
| **I3** | Empty dial error `"no candidate answered as this host ()"`. | `caller.rs:1962-1970` formats `taken` unconditionally even when empty. `NetEngineService.ts:3496` regex-matches `/no candidate answered as this host \(\)/i`. |
| **I4** | Account sync revokes a live local pairing grant (`grant_revoked`), breaking `mousse-keys` enrollment. | `GrantTable` holds one `GrantSource` per identity. `sync_account_with_computers` (`crates/mousse-net-core/src/grants.rs:1224-1234`) calls `self.remove(id)` on a `Local` grant when `automatic()` returns true. `plus/account.rs:2384-2398` defines `automatic()` by checking only `PeerStore` (not `grants.json`), so one-way pairings and half-removed pairings get overwritten. `relay.rs:1627-1655` (`keys_allowed`) then refuses `mousse-keys` because the single slot is `Account`. |
| **I5** | Unpairing takes two menu items (`Stop using X…` and `Stop X using this computer…`), and `"Remove on all my hosts…"` shows even when disabled. | `EngineDevicesSection.tsx:307, 523-532` splits removal whenever both directions exist. `EngineDevicesSection.tsx:516-522, 1509` shows `"Remove on all my hosts…"` whenever `removable.length && status?.identity && !retired`, even when `removal.plan` (`src/mms/netEngine/plus.ts:661`) returns no owned hosts. |
| **I6** | With only a self-hosted relay (no Plus), PC↔Mac works only when Mac dials in; PC's dial back fails with `"no candidate answered as this host ()"`. | Confirmed live with `208.84.103.64:7460`: Mac dialed PC over the relay and PC accepted (`local/helper.log:1775-1776`), yet `app/mod.rs:2089` accepts `mousse-manifest` only on outbound connections (`!inbound`), `relay.rs:1913-1963` sends manifests only from host to caller, `app/mod.rs:2092` accepts `mousse-keys` only on inbound, and `relay.rs:1802-1909` (`ensure_keys`) runs only on outbound (skipping `automatic`). So PC never learned Mac's manifest route **and** had no return relay enrollment to dial back over it. |
| **I7** | Signed-out computer still advertises a Plus hosted relay (`208.84.103.64:7443`), which a signed-out receiver classifies as an unknown `"New relay … Allow?"`. | `hosted::stop_all` (`crates/mousse-helper/src/app/hosted.rs:565-579`) does not clear `hosted.json` or `hosted-leases.json` on sign-out, and an in-flight `hosted::step` (`hosted.rs:756`) or lease callback (`hosted.rs:1183`) can recreate them. `hosted::manifest_routes()` (`hosted.rs:410-423`) skips its endpoint-match check when `linked_endpoint(shared)` is `None`, so `relay.rs:1999` keeps emitting the stale hosted relay. A signed-out receiver has no fleet (`hosted.rs:460-482`), so `relay_kind()` (`relay.rs:182-198`) classifies it as `RelayKind::Other`. |

---

## 2. Today's copies of per-peer state

| Copy | Location | What it stores | Who writes it |
|---|---|---|---|
| Desktop peer row | `net.db` `net_engine_peers` (`store.ts:347`) | `addresses` (incl. `"quic"` sentinel), `approved`, `offered`, `ssh`, `share`, `ways`, `stopped_using` | `NetEngineService.ts:1305, 1659, 1979, 1985, 2008, 2036`; `pairing.ts:897, 1228, 1753, 1862, 2056, 2066, 2534, 2538`; `ssh/add.ts:318, 366, 436` |
| Desktop relay dismissals | `relay-dismissed.json` (`NetEngineService.ts:862-895`) | Dismissed / stopped relay destinations | `NetEngineService.ts:823, 839, 1964` |
| Desktop refusal & park flags | `pairing.ts:187, 189, 191` (`notAccepted`, `outsideWindow`, `parked`) + `row.ssh.removed` | Remote refusals, cert-window failures, SSH login park | `pairing.ts:922, 1093, 2322` (+ clears); `ssh/add.ts:318` |
| Desktop in-memory caches | `routeChecks`, `relayView`, `autoAllowed`, `refusals`, `EngineGrantWays.ways` | 60 s probe results + preference; relay view + auto-allow status; version refusals; mirror of `grants.list[].ways` | `NetEngineService.ts:323, 325, 351, 357, 1280, 3466-3513`; `grantWays.ts:19-137` |
| Phone route preferences & tombstones | `caller-relay/<hex>/routes.json` (`mousse-client` `native/mousse-phone-net/src/session_routes.rs:93-117`) | `manual`, `added`, `disabled`, `removed` (phone's own tombstone set) | `mousse-phone-net` directly (phone does **not** run `mousse-helper`) |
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

The phone (`mousse-client`) embeds `mousse-net-core`, `mousse-net-io`, and `mousse-plus-client` directly (`native/mousse-phone-net/Cargo.toml:49-52`); it never runs `mousse-helper`. Therefore, the unified per-peer store and its state-transition rules live in **`mousse-net-io`** (where `PeerStore`, `GrantStore`, and `ApprovalStore` already live), and both `mousse-helper` and `mousse-phone-net` call it directly.

One locked record per peer endpoint in `peers.json` (plus the existing `Denial` table for blocked endpoints and the signed `computer_id` binding from [computer-ids.md](computer-ids.md)):

- **Routes (all peers, paired and account):** map keyed by canonical destination (including `quic` as an explicit entry, and `ssh://mousse-<route_id>` carrying its `{ selector, shell }` binding inline; `<route_id>.conf` + `known_hosts` stay only as `ssh` CLI artifacts tagged with `identity` and garbage-collected on `peer.route.remove` / `peer.unpair` / startup):
  - `source`: `owner` | `ticket` | `manifest` | `pairback_offered`
  - `status`: `active` | `offered` | `dismissed` | `removed`
  - `way`: `lan` | `tailnet` | `public` | `quic` | `tunnel` | `ssh` | `relay`
  - `last_error`: optional `{ code, reason, at }`
  - `ms`: optional last measured RTT
  - `last_good_at`: optional Unix seconds
- **Chosen route (`preferred`):** stored on the same peer record (no `route-preference-<fp>.json`). Value is a canonical destination, `"lan"` (automatic mDNS LAN discovery with no fixed address), or `null`. Removing or disallowing a route clears `preferred` atomically if it matched.
- **Last-good route (`last_route`):** stored on the same peer record for **both** paired and account peers; cleared atomically when that route is removed or disallowed.
- **Tombstones:** represented purely as `status: "removed"` on the route entry — a route can never be both active/`last_route` and tombstoned. Pairing over a removed route transitions that one reached entry to `active` under `peers.lock` (folding in `mousse-net` `#159`). Completion replay checks the completion's `pairing` generation so an **older** completion can never lift a later removal.
- **Per-peer allowed `ways`:** stored **once**, keyed by peer `identity`, on the peer record in `peers.json` (never duplicated in `grants.json`). Both `GrantTable` (inbound check) and the caller (outbound check) read this single table, so outbound-only, inbound-only, dual-source, and account peers all work uniformly without requiring a `GrantId`.
- **Dial state (`dial_state`):** owned by the runtime keeper / `MobileSessions`, covering `{ kind: "ready" | "dialling" | "parked", why?, reason?, routes_tried?, missing?, at }`:
  - `why` covers `no_routes`, `pin_mismatch`, `not_authorized`, `grant_revoked`, `outside_window`, `version_mismatch`, `ssh_auth_denied`, `ssh_host_key_changed`, `ssh_host_key_unknown`, `unreachable`, `timeout`.
  - **Per-route `PinMismatch` rule:** `PinMismatch` is first recorded on the specific route's `last_error`. A peer transitions to `dial_state.parked { why: "pin_mismatch", routes_tried }` only when **no** healthy route answers as the pinned key and at least one route returned `PinMismatch` (never overwritten by a subsequent relay failure). A late failure from an older `peer_gen` is discarded after a newer pairing succeeds.
  - Only durable policy/auth facts survive restart; transient network timeouts re-try cleanly after restart without stalling healthy routes.
- **Relay material:** `relay-peers.json` remains the store for sealed `pair_secret`, `salt`, `sequence`, sealed `join_tag`, and pairing numbers (all keyed by endpoint). Its route metadata (`ticket_routes`, decoded manifest route entries) merges into the unified peer record's `routes` map under `peers.lock` so there is one route list per peer.
- **Mousse-relay auto-allow:** moves into the helper using the existing relay trust rule; an unapproved offered relay that a user dismisses becomes `status: "dismissed"` on the peer record (no `relay-dismissed.json`).

**Desktop owns zero copies:**
- `net_engine_peers` keeps only `localId`, `endpoint`, `computer`, `ownEnrollment`, `name`, `state`, and in-flight pairing/SSH-add ceremony fields (`ssh_requested`, `routeId` until `peer.route.add` commits, `removed` ceremony-stop flag). Drop `addresses`, `approved`, `offered`, and post-add `ssh` route fields.
- Delete `relay-dismissed.json`, `pairing.ts`'s `notAccepted`, `outsideWindow`, and `parked` maps, `row.ssh.removed` (post-add use), `EngineGrantWays`, `NetEngineService.relayView`, `autoAllowed`, `refusals`, `routeChecks`, `dropRemoved()`, `ownerRoutes()`, and the `/no candidate answered as this host \(\)/i` regex.
- Update every consumer (`bridge/peers.ts:250`, `NetEngineService.ts:2211, 2435, 2700, 3368`, `pairing.ts:2610`, `ssh/add.ts:316`) to read helper `dial_state`, `sources`, `ways`, and ceremony journal directly.

**Phone owns zero duplicate copies:**
- Delete `caller-relay/<hex>/routes.json` (`session_routes.rs:93-117`) and `localStorage` `mousse.accountComputers` (`src/connection/accountComputers.ts:7, 54, 76`).
- `mousse-phone-net` reads/writes the shared `mousse-net-io` `PeerStore` directly and exposes `pin_mismatch`, `sources`, `ways`, `preferred`, and `last_error` through UniFFI `PhoneNetEvents` and `PEER_SNAPSHOT`.

### 3.2 Two distinct sub-grants (`local` and `account`)

Per Neon A2/A3 and Sol R3, `local` and `account` stay **two separate sub-grants** in `GrantTable`, each with its own `GrantId`, `role`, `expires_at`, `authorizing_owner`, `enrollment`, and `revision`:

1. **Single source of truth for account membership (no duplicate in `grants.json`):**
   - `grants.json` persists **only `local` sub-grants** (preserving the invariant in `store.rs:407-413`).
   - `account.json` persists the **last signature-verified signed device list envelope** (bytes, `not_after`, replay checkpoint).
   - On startup, the engine verifies `account.json`'s envelope signature, pin, checkpoint, and `not_after`, derives `account` sub-grants into `GrantTable`, **and rebuilds the in-memory `account.pairs` list** (so both `sync_slots` writes and outbound relay calls have their account material during a Plus roster outage).
2. **Source precedence & connection binding:**
   - Every connection (inbound, outbound, and reversed) binds explicitly to the authorizing source (`local` or `account`) and, for inbound, its specific `GrantId`.
   - When both exist, **`local` takes precedence** for new connections, `mousse-keys` enrollment (`keys_allowed` checks live `local` sub-grant, never `automatic()` over `PeerStore`), and outbound caller secrets.
   - `sync_account_with_computers` adds, updates, expires, or removes **only** the `account` sub-grant (never calling `self.remove()` on a `local` sub-grant or closing connections bound to `local`).
   - Local removal / Rule 7 `replace` revokes **only** the specific `local` `GrantId` (never by endpoint!). If a valid `account` sub-grant remains, the peer falls back to `account` (re-evaluating role on live sessions; closing/downgrading only if the `account` role is narrower or no source remains).
   - Account expiry, sign-out, or Plus Replace removes **only** the `account` sub-grant and closes **only** connections bound to `account` — `local` connections and `mousse-keys` enrollment keep running untouched.
   - Remove the `automatic()` `PeerStore` lookup hack (`plus/account.rs:2384-2398`).
3. **One Remove per device (reconciled account Remove contract):**
   - **Local-only peer (`local`, no `account`):** one **Remove…** calls `peer.unpair { identity }` (removes `local` sub-grant + peer record + SSH artifacts, cancels queued work, closes live connections). No split `"Stop using…"` / `"Stop … using this computer…"` items in the primary menu.
   - **Account peer (`account`, with or without `local`):** two honest actions:
     1. **Remove on this computer…** — calls `peer.unpair { identity, block: true }`: removes any `local` sub-grant and local routes, and writes a **durable `Denial` (Block)** covering that endpoint so the next Plus sync does **not** bring it back, until the user pairs again or taps **Unblock**.
     2. **Remove from Mousse ID…** — unlinks it via Plus across all account computers (dashboard flow).
   - **`"Remove on all my hosts…"`:** shown only when `removal.plan` (`src/mms/netEngine/plus.ts:661`) returns at least one host where this computer is an owner (not from a peer's `role`).

### 3.3 Durable commits, replay, and crash rules (Sol R1)

Every state mutation uses one durable commit or a replayable intent under `peers.lock`, plus generation checks:

| Operation | Commit / fence protocol | Crash behavior |
|---|---|---|
| **`peer.route.add`** | Capture `(peer_gen, route_gen, policy_gen, way_policy)` before probing. For SSH, probe using an **isolated staged `{ selector, shell }` in memory** without writing `ssh/<id>.json` first. Before committing under `peers.lock`, recheck peer existence, `peer_gen`, `route_gen`, `policy_gen`, `ways`, and that the route was not removed/tombstoned while the probe ran (a concurrent `remove`, `unpair`, or `set_ways` turning that way off wins and aborts the commit). Commit route + inline SSH binding + clear `removed` in one atomic `peers.json` write, then emit `peer.routes.changed`. | Crash before write: nothing persisted. Crash after write: route and SSH binding are durable together. Retry after lost response: idempotent. |
| **`sshConnect` (`NetEngineService.ts:1650`)** | Takes the "add route to existing peer" shortcut **only** when the peer is genuinely accepted and outbound-capable (exists in helper, `sources.local` live, `dial_state` not refused/unaccepted). Any `in`-only, `stoppedUsing`, removed, or unaccepted peer runs full `prepare` + pairing. **Every** add either commits through `peer.route.add` or keeps the modal open showing its typed error (never closes silently on a fast path). | No stale `row.ssh` can outlive `endOut` / `peer.unpair` or hijack a later **Pair with SSH**. |
| **`peer.route.remove`** | Under `peers.lock`, one atomic `peers.json` write sets `status: "removed"`, clears matching `last_route` and `preferred`, removes inline SSH binding. Afterwards close live connections on that route (moving traffic to another route if available) and delete any unreferenced `ssh/<route_id>.conf`. | Crash before write: route stays active. Crash after write: route is removed and preference is already cleared; startup GC removes any orphaned `.conf`. |
| **`peer.unpair`** | Write a durable `unpair` intent (keyed by `identity`, `local_grant_id?`, `block: bool`) in `peers.json` / `grants-pending.json` (reusing `revoke.rs`'s journal). Execute: (1) fence `peer_gen` and close live connections bound to `local` (or all if `block: true`), (2) revoke `local_grant_id` via journaled removal, (3) if `block: true`, write durable `Denial`, (4) clear peer record's `local` routes/preference/SSH bindings (or whole record if no `account` sub-grant remains), (5) clear intent. Desktop runs `teardown` and policy cleanup keyed by `localId` (`pairing.ts:2573`). | Crash at any step: startup sees the pending intent and replays steps 1–5 to completion before dialing or serving that peer. |
| **`peer.set_ways`** | Single atomic `peers.json` write updates per-peer `ways` and bumps `policy_gen` (under the same ordering with `Shared::publish`). Then close matching live inbound, outbound, and reversed connections, cancel matching in-flight dials/reopens, and clear `preferred`/`last_route` if they used a disabled way. | Crash before write: old `ways` stays. Crash after write: new `ways` is authoritative; startup enforces it from the first dial/admit. |

### 3.4 Fencing way changes at dial, admit, and publish (Sol R2)

One monotonic `policy_gen` (covering both per-peer `ways` and global Reach `routes.json`) is checked under a single lock ordering with `Shared::publish`:

1. **Dial start:** filter candidate routes against current per-peer `ways` and Reach policy.
2. **After DNS resolution (before handshake):** re-check the **resolved IP's actual way** against current policy (closes the gap where a hostname resolves onto a disabled way).
3. **Host admission (`accept_admitted` and QUIC admit):** check the arrival way against current per-peer `ways` and Reach policy.
4. **`Shared::publish`:** re-check `policy_gen` and resolved way for **outbound, inbound, `path.reopen`, direct QUIC, and `reversed` rides**. Any mismatch closes the candidate instead of publishing it.

**Live Reach (`routes.config`):**
- Reuse Electron's existing `front.plan` / `front.bound` / `front.mdns` protocol (`src/mms/netEngine/helper/front.ts:224-239, 289-308`, `crates/mousse-helper/src/front.rs:311-337`) — no new `front.ts` command family needed.
- Turning a way **off** commits `routes.json`, bumps `policy_gen`, calls `front.set_plan` / updates `front.mdns`, and closes matching live inbound, outbound, and reversed connections immediately (no `restart_needed`).
- Turning a way **on** commits `routes.json` and calls `front.set_plan`; the route is advertised only once `front.bound` reports success. A bind failure surfaces in `unbound` with its error while keeping the saved config intent. On restart, helper loads `routes.json` and applies it directly.
- Rename per-device way controls in the UI so they clearly state they apply to **both directions** with that device (not `"It may connect here over"`), and note under Reach switches that turning a way off closes connections using it in both directions.

### 3.5 Plus as discovery, hosted hygiene, and bidirectional relay (I2, I6, I7)

- **Plus outage survival (I2):**
  - `account.json` stores the last verified signed device list envelope (`not_after` + checkpoint). On startup, restore both derived `account` sub-grants and in-memory `account.pairs` from it.
  - Split `sync_slots` (`plus/account.rs:2050`): **writes** of this computer's own signed manifest run against any valid non-expired persisted list envelope (with backoff); **deletes** stay strictly gated on a fresh live verified list (`account.ticket(link)`).
  - Direct-first reachability for all peers: `last_route` → `owner` routes → `ticket` hints → mDNS (when LAN is on) → cached `manifest` relays → Plus directory slot (last resort).
- **Hosted sign-out hygiene (I7):**
  - Fence every `hosted.rs` write (`step` at `hosted.rs:756`, lease callback at `hosted.rs:1183`, `hosted.json`, `hosted-leases.json`) and manifest publication (`relay.rs:2005`) by `link_gen` (current Plus link generation + endpoint).
  - Sign-out / unlink bumps `link_gen`, sends `Role::Release`, clears `hosted.json` and `hosted-leases.json`, and calls `rebuild_manifest()`.
  - `hosted::manifest_routes()` returns `Vec::new()` whenever `linked_endpoint(shared).is_none()` or `file.endpoint != linked`.
  - Signed-out startup finishes any interrupted cleanup. When a newer manifest omits a previously offered unapproved relay, clear that offer automatically.
- **Dialing back over a relay with no Plus (I6 — intentional wire change):**
  - On every connection (wire `proto` bump), `mousse-manifest` is **bidirectional**: the outbound caller also sends its signed manifest, and the inbound host (`app/mod.rs:2089`) reads and persists its routes into the peer record under `peers.lock`.
  - **Return-path relay approval & enrollment (no Plus):**
    1. When a peer reaches this computer over a relay this computer already trusts/hosts (own relay or already-approved destination), that relay destination in the peer's manifest is marked `active` for return dialing to that authenticated peer. An unknown third-party relay stays `offered` until approved.
    2. **Caller-key enrollment (`mousse-keys`):** allow the host side of an inbound session (when a `local` sub-grant is active and no `pair_secret` is held yet) to exchange/enroll its return caller key over the live session (bidirectional `mousse-keys` or reverse-enrollment request), so the host is added to the peer's relay allow-set with a valid `pair_secret` even with Plus absent.
- **Real `no_routes` text instead of `"()"` (I3):**
  - `dial.failed { why: "no_routes", missing: [...] }` replaces `"no candidate answered as this host ()"`. Plain text names either which ways were tried or that none were known/allowed yet and why (e.g., `"no routes known yet: LAN is off, no manifest received, no Plus slot"`).

### 3.6 `peer.route.add` offline semantics (Neon A8)

- **Synchronous validation rejects immediately (nothing saved):** `bad_route`, `forbidden_address`, `needs_relay`, disabled `ways`.
- **Probe hard refusals reject immediately (nothing saved):** `route_not_allowed`, `pin_mismatch`, `auth_denied` (and `ssh_host_key_changed` / `ssh_host_key_unknown`).
- **Transient network failures (`unreachable`, `timeout`):** commit the route with `last_error: { code, reason, at }` populated (when `allow_offline` is true, the default for manual address entry) so users can configure a sleeping laptop or pending port forward and see why it isn't connected yet while `keep_connected` retries. Callers wanting strict reachability (e.g., automated checks) pass `allow_offline: false`.

### 3.7 Preserved runtime behavior & honest UI (Sol R7, E)

- **`peer.route.choose { identity, destination | "lan" | null }`** persists `preferred` **and** actively dials/activates it (preserving mDNS `"lan"` with no fixed IP, automatic-only QUIC, and callback-override dialing), revalidating `route_not_allowed` even if cached status looks green.
- **Helper owns route probing/RTT refresh:** standby state, busy retries, periodic RTT refresh, and `last_error` updates run inside the helper and emit `peer.routes.changed` (replacing `NetEngineService.routeChecks`).
- **How the helper knows the active app session (Sol R11):** the desktop already acks `path.reopened` after moving subscriptions (`sessions.ts:117`). The helper records that acked `conn` as `active.out` (and tracks the live non-draining inbound `conn` as `active.in`), exposing both on `peers.list`.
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

**Full-wipe + Plus Replace gap (Neon A9):** when a peer that had both `local` and `account` sub-grants wipes everything (new `endpoint` AND new `computer_id`) and uses Plus **Replace**, `device_seq` drops only the old `account` sub-grant, leaving the old `local` pairing behind on a dead endpoint (which may surface as `pin_mismatch` or `unreachable` / `slot_not_found`, depending on whether anything still answers at its old IP:port). Because `computer-ids.md`'s auto-retire matches only the **same** `computer_id`, the **"Key changed — Pair again"** / re-pair action triggered from an old dead row must explicitly unpair/retire that old row once the new pairing completes, even if the peer's `computer_id` changed.

`device_mark` never leaves the device-to-Plus channel (keeps rule 4 of `#3662`). Code overlap in `mousse-net` (`#160` and `#161` touch `Cargo.toml`, `main.rs`, `Cargo.lock`, `serve.rs`, `plus/mod.rs`) is resolved by landing `#160` and `#161` first.

---

## 4. Helper API, events, and phone contract

### Removed ops (no aliases)
- `peer.addresses.set`
- `peer.relay.allow`, `peer.relay.disallow`
- `approvals.list`
- `grant.set_ways` (replaced by `peer.set_ways`)
- `path.preference` (folded into `peer.route.choose`)
- `path.try` stays **only** as an optional helper-internal/debug probe; desktop no longer polls it.

### New / updated ops (helper app channel)
- `peer.route.add { identity, target, allow_offline?: true }` — validated, isolated SSH staging, atomic commit under `peers.lock`, returns `{ route }` or typed `{ error, reason, way }`.
- `peer.route.remove { identity, destination }` — marks `removed`, clears matching `last_route` / `preferred`, cleans inline SSH binding, moves live traffic off.
- `peer.route.use_offered { identity, destination? }` — promotes `offered` → `active`.
- `peer.route.choose { identity, destination | "lan" | null }` — validates against `status` and `ways`, persists `preferred`, and activates/dials immediately.
- `peer.set_ways { identity, ways }` — single per-peer `ways` write, bumps `policy_gen`, closes matching live inbound, outbound, and reversed connections, cancels in-flight dials/reopens.
- `peer.unpair { identity, block?: false }` — durable journaled intent removing `local` sub-grant + local peer state (and adding durable `Denial` when `block: true`).
- `routes.config` — applies live via existing `front.set_plan` / `front.mdns` + closes matching live inbound, outbound, and reversed connections; no `restart_needed`.
- `peers.list` — returns per peer (paired and account): `identity`, `name`, `sources` (`["local", "account"]`), `role` (effective), `ways`, `blocked`, `dial_state`, `preferred`, `last_route`, `routes` (incl. `quic`, `ssh`, `offered`, `dismissed`, `removed`, `ms`, `last_error`, `last_good_at`), `active: { out?, in? }` (each `{ conn, way, address?, transport, reversed?, ms? }`).
- `grants.list` — reports each sub-grant separately with `grant` (`GrantId`), `source` (`"local"` | `"account"`), `role`, `ways` (read from peer table), `revision`, `expires_at`, `computer_binding?`.
- `dial.failed` — typed `why`, `reason`, `missing?` (`lan_off` | `no_manifest` | `slot_not_found` | `plus_unreachable`), `routes_tried?`.
- `peer.routes.changed` — emitted on any route, preference, `ways`, SSH binding, `dial_state`, `last_error`, RTT, or `active` change.

### Phone contract (`mousse-client`, UniFFI + `PEER_SNAPSHOT`)
- `mousse-phone-net` links the updated `mousse-net-io` `PeerStore` directly (no `mousse-helper`, no app channel ops).
- UniFFI `PhoneNetEvents` emits updated `EngineComputersChanged` with `dial_state` / `pin_mismatch` / `sources` / `ways` / `preferred` / `routes` (replacing `caller-relay/<hex>/routes.json`).
- `src/net/engine/contract.ts`: extend `EngineComputerReason` with `'pin_mismatch' | 'no_routes' | 'outside_window' | 'version_mismatch'`; include route `status` / `source` / `last_error` in `AlternateRoute` and `preferred` in `PeerConnectionState` inside `PEER_SNAPSHOT`.

### Wire protocol
- **Bumps hello `proto`** (allowed; desktop, phone, and Plus ship together): bidirectional `mousse-manifest` and return-path `mousse-keys` enrollment on inbound sessions (for I6).

---

## 5. Stored format

### Shared `mousse-net-io` (`mousse-helper` and `mousse-phone-net`)
1. **`peers.json` (new schema):** one entry per peer endpoint (paired and account) holding `routes` (map keyed by canonical destination with `way`, `source`, `status`, inline `ssh: { route_id, selector, shell }?`, `ms?`, `last_error?`, `last_good_at?`), `last_route`, `preferred`, `ways`, `paired_at`, and optional durable `unpair` intent. Deletes `approvals.json`, `route-preference-<fp>.json`, and phone `caller-relay/<hex>/routes.json`.
2. **`grants.json`:** persists **only `local` sub-grants** (each with its own `GrantId`, `role`, `authorizing_owner`, `enrollment`, `revision`). `ways` is removed from `grants.json` (read from `peers.json` by `identity`).
3. **`account.json`:** adds the last verified signed device list envelope (bytes, `not_after`, checkpoint) as the sole persisted source of `account` membership.
4. **`ssh/<route_id>.conf` + `known_hosts`:** CLI artifacts only; metadata tagged with `identity` for orphan GC; authoritative binding lives inline in `peers.json`.
5. **`relay-peers.json`:** retains sealed `pair_secret`, `salt`, `sequence`, sealed `join_tag`, and pairing numbers; route metadata moves to `peers.json`.
6. **`hosted.json` / `hosted-leases.json`:** schema unchanged; fenced by `link_gen` and cleared on sign-out/unlink.
7. **`routes.json`:** schema unchanged; applied live.

### Desktop (`mousse`)
- `net_engine_peers`: drop `addresses`, `approved`, `offered`, and post-add route fields of `ssh`. Keep pairing/identity and in-flight ceremony journal only.
- Delete `relay-dismissed.json`.

### Phone (`mousse-client`)
- Delete `caller-relay/<hex>/routes.json` and `localStorage` `mousse.accountComputers`.

---

## 6. Impact on existing pairings

**Clean break — no legacy converter.** Per the no-backward-compatibility decision and Neon A11 / Sol R10, old `approvals.json`, `route-preference-<fp>.json`, and phone `caller-relay/<hex>/routes.json` are not converted; existing machines pair once again after updating. Endpoint keys in the OS keyring and `computer-identity/key.json` are untouched, so `computer_id` stays the same and existing thread/bot references recover after re-pairing.

---

## 7. Open PR dispositions

| PR | Disposition | Reason |
|---|---|---|
| **mousse-net #160** (`fix/pipe-stdin-blocking`) | **Merge now (separate)** | Unrelated Linux AppImage `O_NONBLOCK` bug. |
| **mousse-net #159** (`fix/repair-lifts-route-tombstone`) | **Fold into Slice 1** | Core rule (pairing over a removed route lifts only that route's `removed` state under `peers.lock`, guarded against older completions) belongs in the unified store. Its `"no route to try"` text is replaced by typed `no_routes`. |
| **mousse #3659** (`ssh-route-kept-by-helper`, draft) | **Split: keep 2 small fixes, drop the rest** | Keep CLI double-`SHA256:` fix (`src/cli/commands/netEngine.ts:649`) and `started.pairing.accepted()` guard in `sshConnect` (Slice 4). Drop `resendSshRoutes()` (preserves dual ownership) and `bad_route → missing` wording hack. `ownerRoutes()` and `sshConnect` ordering are superseded by `peer.route.add`. |
| **mousse #3665** (`refuse-route-not-allowed`) | **Keep UX, replace mechanism** | Drop desktop's write → `path.try` → rollback (`tryNewRoute` + `sendAddresses`). Keep `WAY_WORDS`, refusal copy, `off`/`reason` rendering, hidden/disabled **Use this route**, and `waysHere`, re-pointed at `peer.route.add` in Slice 5. |
| **mousse #3663** (`phone-bot-access-one-click`) | **Merge independently** | Unrelated one-click phone bot-access UI. |

---

## 8. PR slices in mergeable order

Because `mousse` and `mousse-client` pin `mousse-net` by commit (`native/net-helper/ENGINE_COMMIT`, `native/mousse-phone-net/Cargo.toml:49-52`), `mousse-net` Slices 0–3 can merge to `mousse-net` `main` ahead of the pin bump, and then **desktop Slice 5 and phone Slice 6 bump to the same `mousse-net` commit atomically** (each repo leaving its `main`/`master` building and working).

### `mousse-net`
- **Slice 0 (now):** Merge `#160` (`fix/pipe-stdin-blocking`) and `#161` (`device-mark`).
- **Slice 1 (Large): Shared `mousse-net-io` store + atomic ops + two-sub-grant model + `#159`**
  - Unified `peers.json` in `mousse-net-io` (routes map, inline SSH binding, `last_route`, `preferred`, per-peer `ways`, durable `unpair` intent); delete `approvals.json`, `route-preference-<fp>.json`, `peer.addresses.set`, `peer.relay.*`, `approvals.list`, `grant.set_ways`, `path.preference`.
  - Two distinct sub-grants (`local` persisted in `grants.json`, `account` derived from `account.json`), explicit connection source binding, `keys_allowed` checks live `local` sub-grant, remove `automatic()` `PeerStore` hack.
  - Durable commits and generation checks (`peer_gen`, `route_gen`, `policy_gen`), isolated SSH probe staging, `#159` tombstone-lift invariant (guarded against stale completion replay).
  - `peer.route.{add, remove, use_offered, choose}`, `peer.set_ways`, `peer.unpair` (`block: bool` durable `Denial`).
  - Typed `dial.failed` (`no_routes` with real text + `missing`, per-route `PinMismatch`, `outside_window`, `version_mismatch`), helper-side RTT/probe refresh & Mousse-relay auto-allow, expanded `peers.list` + `peer.routes.changed`, active-session tracking via `path.reopened` ack.
- **Slice 2 (Medium): Plus outage survival, hosted hygiene, and bidirectional relay (`proto` bump)**
  - Persist verified signed device list envelope in `account.json`; restore derived `account` sub-grants **and** `account.pairs` on start.
  - Split `sync_slots`: writes from non-expired persisted list, deletes strictly gated on live `account.ticket`.
  - `link_gen`-fenced hosted writes + sign-out/unlink cleanup of `hosted.json` / `hosted-leases.json` + signed-out startup finish + `manifest_routes()` returns `[]` when signed out (I7); clear stale unapproved relay offers.
  - Bidirectional `mousse-manifest` + inbound-session return-path `mousse-keys` enrollment + auto-approve trusted relay for return dialing with no Plus (I6).
- **Slice 3 (Small–Medium): Immediate bidirectional way enforcement + live Reach**
  - `policy_gen` fencing at dial start, post-DNS resolved IP, host/QUIC admit, and `Shared::publish` (incl. reopen, QUIC, reversed rides).
  - `peer.set_ways` closes matching inbound, outbound, and reversed connections and cancels in-flight dials/reopens.
  - `routes.config` uses existing `front.set_plan` / `front.mdns` + closes matching live connections in both directions; remove `restart_needed`; report bind failures in `unbound`.

### `mousse` (desktop)
- **Slice 4 (Small, standalone before pin bump):** CLI double-`SHA256:` fix + `started.pairing.accepted()` guard in `sshConnect` (from `#3659`) + `sshError` preserving raw error detail/reason for `remote_failed` and unknown codes (partial A).
- **Slice 5 (Large, single atomic pin-bump slice):**
  - Pin `mousse-net` post-Slice 3.
  - Switch `NetEngineService.ts`, `pairing.ts`, `ssh/add.ts`, `bridge/peers.ts`, `RoutesPanel.tsx`, `EngineDevicesSection.tsx`, `engineRows.ts` together so `master` never breaks between commits.
  - Replace all route/way/unpair calls with `peer.route.*`, `peer.set_ways`, `peer.unpair`.
  - Delete desktop mirrors: `addresses`/`approved`/`offered`/post-add `ssh`, `relay-dismissed.json`, `notAccepted`, `outsideWindow`, `parked`, `EngineGrantWays`, `relayView`, `autoAllowed`, `refusals`, `routeChecks`, `dropRemoved()`, `ownerRoutes()`, empty-`()` regex.
  - `sshAddApp.test.ts` + `NetEngineService.ts:1650`: `sshConnect` skips the fast path when a peer is `in`-only, `stoppedUsing`, or `notAccepted`; every failed `peer.route.add` keeps the modal open showing its error.
  - Fold in `#3665` UX (`WAY_WORDS`, `waysHere`, refusal copy, no **Use** on refused/errored routes, `chooseRoute` guard), typed errors (no `delete row.reason`, and visible `why` text on failed/parked SSH rows instead of bare `Failed`), removed `preferred` fix (D), live `routeAddress` (incl. inbound) tooltip + inbound-only **Access here** (E), bidirectional way labels (C).
  - One **Remove…** for local pairings; **Remove on this computer…** (sets durable `Denial`) + **Remove from Mousse ID…** for account peers; `"Remove on all my hosts…"` gated on `removal.plan` (I5).
  - `"Key changed — Pair again"` for `pin_mismatch` (explicitly retiring old row even if new peer has a different `computer_id` after a full wipe + Plus Replace, A9), plus clear copy when removing `local` leaves `account` active (I4).

### `mousse-client` (phone)
- **Slice 6 (Medium, pins same `mousse-net` commit as desktop Slice 5):**
  - Pin `mousse-net` post-Slice 3 in `native/mousse-phone-net/Cargo.toml`.
  - Switch `identity.rs`, `session.rs`, `session_routes.rs` to the shared `mousse-net-io` `PeerStore` and `account.json` persisted list; delete `caller-relay/<hex>/routes.json` and `localStorage` `mousse.accountComputers`.
  - Update UniFFI `PhoneNetEvents` and `src/net/engine/contract.ts` (`PEER_SNAPSHOT`, `EngineComputerReason` with `pin_mismatch` / `no_routes` / `outside_window` / `version_mismatch`, route `status` / `source` / `last_error`, `preferred`).

### `mousse-plus`
- Ship `#222` (`device-replace`) as planned; no extra change required.

---

## 9. Regression test per bug

| Bug | Test that proves it can't come back |
|---|---|
| **R1** | Helper test: `peer.route.add` with an SSH target on an `automatic` account peer and on a nonexistent peer — nonexistent returns `no_peer` with no `ssh/<id>.conf` mutation; failed probe leaves nothing stored; hold probe, run `remove` / `unpair` / `set_ways` off, release probe → commit aborts; crash between durable writes and retry after lost response leave consistent state. |
| **R2** | Helper + desktop test: add SSH route, run pairback offering tailnet route → `peers.list` keeps both and `ssh://mousse-<id>` stays dialable. |
| **R3** | Helper restart test: remove route, `peer.unpair`, re-pair over that route, kill and restart helper, dial → succeeds and route `status` is `active`; replay an **older** completion record → does **not** lift a later removal; new ceremony lifts only the route it reached. |
| **R4** | Helper + renderer test: `peer.route.add` on a way the host omits returns `route_not_allowed` and saves nothing; way turned off later hides **Use this route** and `peer.route.choose` revalidates and rejects it. |
| **R5** | Real-probe end-to-end test (helper → service → renderer): `bad_route` and `timeout` probe errors each surface their distinct code/reason and never render `"Couldn't connect from here"` or delete `reason`. |
| **A** | `sshAddApp.test.ts` + renderer test: (1) `sshConnect` skips fast path and runs full `prepare` on `in`-only, `stoppedUsing`, or `notAccepted` peers; (2) `endOut` / `peer.unpair` leaves no leftover SSH binding; (3) `peer.route.add` failure keeps the modal open with its error; (4) `engineRows.ts` shows visible `why` text on failed/parked SSH rows (never bare `Failed`); (5) `sshError` preserves raw detail/reason for `remote_failed`, unknown codes, and nested remote errors. |
| **B** | Helper + desktop test: `dial.failed { why: "not_authorized" }` sets `dial_state: "parked"`, then a completed re-pair / usable authenticated session clears it; a late old refusal from the prior `peer_gen` arrives after re-pair and is ignored. |
| **C** | Two-helper integration test: connect inbound + outbound/reversed on Tailscale; call `peer.set_ways` dropping `tailnet` → both directions close immediately, in-flight dial/reopen fenced by `policy_gen`, hostname resolving to Tailscale rejected post-DNS, QUIC/reversed rides fenced; call `routes.config { tailnet: false }` → listener closes live (no `restart_needed`) and connections close; simulate failed `front.bound` → reported in `unbound`. |
| **D** | Helper + renderer test: choose route X (and test `"lan"` automatic mDNS preference and QUIC automatic-only), remove X → `preferred: null`, no `"until it reconnects"` banner. |
| **E** | Renderer + service test: distinct stored `addresses` vs live `routeAddress`, active outbound on Tailscale + active non-draining inbound on LAN + draining inbound on Tailscale; also inbound-only and reversed sessions → tooltip shows live `routeAddress` (never blank on inbound), **Access here** shows `"same network"`. |
| **I1** | Helper + desktop test: peer answers at one address with a new key while another route is valid → does not falsely park; mismatch followed by relay failure keeps `pin_mismatch` (not overwritten); mismatch with no healthy route parks and shows `"Key changed — Pair again"`; restart and re-pair (including full wipe with a **new** `computer_id`, A9) retires the old row cleanly. |
| **I2** | Helper restart test: (a) roster-only HTTP 520 with slot service up → slot write succeeds from non-expired persisted list while slot delete stays blocked; (b) full Plus outage with cached working route → account peer keeps `account` sub-grant, `last_route`, manifest, and `account.pairs`, and reconnects. |
| **I3** | Helper test: zero eligible candidates emits `dial.failed { why: "no_routes", missing: [...] }` with real text (never `"()"`), distinct from a real dial timeout. |
| **I4** | Helper test: one-way local pairing + account sync → two distinct sub-grants coexist, no `grant_revoked`, `mousse-keys` succeeds; account expiry/sign-out leaves `local` connections up; local-only removal falls back to `account` with role re-checked. |
| **I5** | Renderer + helper test: two-way local pairing shows one **Remove…** (cancels queued work, cleans policy); `"Remove on all my hosts…"` follows `removal.plan`; account peer's **Remove on this computer…** writes durable `Denial` and survives Plus resync until re-pair or Unblock. |
| **I6** | Two-helper test with no Plus and empty slot: Mac dials PC over self-hosted relay while PC has empty manifest and no return enrollment → PC accepts, receives `mousse-manifest`, enrolls return caller key, restarts, and dials Mac back over that relay. |
| **I7** | Helper test: sign out while a hosted `step` / lease callback is in flight → `link_gen` fence prevents recreating `hosted.json` / `hosted-leases.json`; restart/relink finishes cleanup; `manifest_routes()` returns `[]` when signed out; newer manifest omitting an unapproved relay clears its offer. |
| **Phone (A1)** | `mousse-phone-net` test via phone bridge: shared `PeerStore` persists routes/removed/`preferred` without `caller-relay/<hex>/routes.json`; `PEER_SNAPSHOT` reports `pin_mismatch` and `no_routes` without `localStorage` account caches. |

---

## 10. Review response

| Finding | Decision | Notes / evidence |
|---|---|---|
| **Sol R1** (durable commits, staged SSH probe, unpair intent) | **Accepted** | Added §3.3 table: isolated in-memory SSH probe, commit-time recheck of `peer_gen`/`route_gen`/`policy_gen`/tombstones, inline SSH binding, journaled `unpair` intent, desktop `teardown` preserved. |
| **Sol R2** (fence way changes at dial/DNS/admit/publish, Reach bind failure) | **Accepted** | Added §3.4: single `policy_gen` ordered with `Shared::publish` across dial, post-DNS resolved IP, host/QUIC admit, reopen, QUIC, and reversed rides; explicit `front.bound` failure semantics. |
| **Sol R3** (source-bound connections + account Remove contradiction) | **Accepted** | §3.2 now binds every connection to its authorizing source/`GrantId`, keeps `account` expiry from closing `local` connections, and resolves account **Remove on this computer…** unambiguously to a durable `Denial`. |
| **Sol R4** (restore `account.pairs`, `link_gen`-fence hosted cleanup) | **Accepted** | §3.5 explicitly restores in-memory `account.pairs` from verified `account.json` on start and fences `hosted::step` / lease callbacks / manifest publication by `link_gen`. |
| **Sol R5 + Neon A6** (I6 return enrollment + wire change) | **Accepted** | §3.5 and §4 now explicitly mark I6 as a hello `proto` bump with bidirectional `mousse-manifest`, return-path caller-key enrollment, and trusted-relay auto-approval for return dialing with no Plus. |
| **Sol R6** (per-route `PinMismatch`, relay overwrite, restart/re-pair) | **Accepted** | §3.1 records `PinMismatch` per route first, refuses to let relay failure overwrite it, parks only when no healthy route matches, and fences late results by `peer_gen`. |
| **Sol R7** (preserve `choose` dial, mDNS `"lan"`, helper RTT/refresh) | **Accepted** | §3.7 keeps `peer.route.choose` actively dialing, preserves `"lan"` and QUIC semantics, moves RTT/standby/busy refresh into the helper, and revalidates `route_not_allowed` on choose. |
| **Sol R8** (`notAccepted` / `row.ssh.removed` / `routeId` consumers) | **Accepted** | §3.1 lists `bridge/peers.ts:250` and `NetEngineService.ts` consumers; keeps in-flight SSH ceremony journal separate; transitions B on completed re-pair / usable session with `peer_gen` fencing. |
| **Sol R9 + Neon A1** (phone links `mousse-net-io`, no helper) | **Accepted** | Moved unified store to `mousse-net-io` (shared by helper and `mousse-phone-net`), added phone copies (`caller-relay/<hex>/routes.json`, `localStorage`), rewrote phone slice against UniFFI & `PEER_SNAPSHOT`. |
| **Sol R10** (code claim corrections) | **Accepted** | Fixed `paths.rs:1530`, `paths.rs:754-759` (`last_route`), `relay-peers.json` contents, `grants.list` (`"paired"` today → `"local"` in new API), `front.ts` live `front.plan`, `routes.managed_tunnel` / `routes.config`, `resendSshRoutes` in `#3659` only, and added `accepted()` guard to Slice 4. |
| **Sol R11** (test matrix gaps + `removal.plan`) | **Accepted** | Updated §9 for R3/A/E/I3/I5, used `removal.plan` for `"Remove on all my hosts…"`, defined `active.out` tracking via `path.reopened` ack. *Clarification on `sshError`:* `ssh/add.ts:117-124` does pass unknown codes in `details.reason`, while replacing the displayed message with `"didn't answer as expected."`; Slice 4 fixes the lost detail/message. |
| **Neon A2** (distinct sub-grants) | **Accepted** | §3.2 keeps `local` and `account` as separate sub-grants with distinct `GrantId`, `role`, `expires_at`, `authorizing_owner`, and `enrollment`, with explicit precedence and fallback rules. |
| **Neon A3** (don't persist `account` grants in `grants.json`) | **Accepted** | §3.2 derives `account` sub-grants solely from `account.json`'s verified signed list envelope — one on-disk source of account membership. |
| **Neon A4** (mergeable slice grouping) | **Accepted** | §8 merges `mousse-net` store+API into Slice 1 and desktop pin-bump+UI into Slice 5, with phone Slice 6 pinning the same `mousse-net` commit. |
| **Neon A5** (single `ways`, `peer.set_ways`) | **Accepted** | §3.1/§4 store per-peer `ways` once in `peers.json` keyed by `identity`, replacing `grant.set_ways` with `peer.set_ways` (works for outbound-only peers too). |
| **Neon A7** (missed desktop caches + inbound `routeAddress`) | **Accepted** | §2/§3.1/Slice 5 remove `outsideWindow`, `parked`, `EngineGrantWays`, `relayView`, `autoAllowed`, `refusals`; §3.7 removes the `!dialledThere` gate on `routeAddress`. |
| **Neon A8** (`peer.route.add` offline semantics) | **Accepted** | §3.6 commits transient `unreachable`/`timeout` with `last_error` (`allow_offline: true` default) and rejects hard refusals with nothing saved. |
| **Neon A9** (full wipe + Plus Replace + new `computer_id`) | **Accepted** | §3.8 explicitly retires the old `local` row when re-paired from `"Key changed — Pair again"`, even if the peer has a new `computer_id`. |
| **Neon A10** (`front.ts` already supports `front.plan` / `front.mdns`) | **Accepted** | Verified `front.ts:224-239, 289-308`; removed redundant `front.ts` redesign. |
| **Neon A11** (drop one-shot converter) | **Accepted** | §6 is a clean break (one re-pair, no converter); matches the no-backward-compatibility decision. |
| **Neon A12** (minimal API) | **Accepted** | §4 uses one `peer.unpair`, removes `peer.relay.*` and `approvals.list` outright (no aliases), moves Mousse-relay auto-allow into the helper, and clarifies `path.try`. |

**No findings pushed back** — every factual and architectural finding held up against the code (with the one minor phrasing clarification on `sshError`'s `details.reason` noted under R11).

---

## 11. Risks and open questions

- **Bidirectional per-device `ways` UX:** turning off `tailnet` on a device's Routes card kills *both* inbound and outbound Tailscale traffic with that device. Labels must say **both directions** so it is never mistaken for an inbound-only toggle.
- **Offline `peer.route.add` default:** this revision defaults `allow_offline: true` (save transient `unreachable`/`timeout` with `last_error`, reject hard refusals) per Neon A8. Confirm if strict probe-before-save is preferred instead.
- **Live `port` / `forward_to` rebind:** drops existing TCP connections on the replaced listener while `front.plan` rebinds, and bind failures show in `unbound`.
- **Stale account list safety:** slot writes from a persisted list envelope must strictly verify signature, epoch, `not_after`, and monotonic deadline, and must never relax the fresh-list gate on slot deletions.
- **Bug A fast path:** verified on `origin/master` at `NetEngineService.ts:1650` and in `B-mac-pair-ssh-repro.mp4` (`Connect` skips `prepare`, closes silently, and leaves bare `Failed` text); `endOut` (`pairing.ts:2520-2545`) also leaves `row.ssh` behind. If a build still closes before **Connect** (straight after **Continue** or **Trust and continue**), capture its renderer console separately.
- **Crash-point tests:** folding `approvals.json` into `peers.json` requires updating `mousse-net`'s `CompletionRecord` crash-point tests (`link-done-saved`, `replay-after-removal`, `done-pin-only`, `relay-replay-after-forget`) in Slice 1.
