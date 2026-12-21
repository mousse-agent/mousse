# Helper owns per-peer state (routes, grants, dial state, identity)

**Status:** draft design plan (for review before implementation).  
**Repos:** `mousse-net` (helper and core library), `mousse` (desktop), `mousse-client` (phone app), `mousse-plus` (optional hint only).  
**Baseline:** `mousse` `origin/master` (`51d91535c`), `mousse-net` `origin/main` (`e7b772d`), `mousse-plus` `main` (`2a24def`). All four ship together with no backward compatibility for older builds.

Terms follow [docs/GLOSSARY.md](../GLOSSARY.md). Related plans: [computer-ids.md](computer-ids.md) (`computer_id` and `replace`) and `docs/plans/plus-device-replace.md` (PR #3662, `device_mark`).

---

## 1. The problem and bugs

Per-peer state is split across desktop SQLite, desktop JSON files, desktop in-memory caches, and six separate helper files. Writers replace whole lists instead of mutating one entry, tombstones outlive pairings, account grants overwrite local pairing grants, and the UI reads stale copies or drops error reasons.

Every bug below was observed on desktop `.368` between a Linux PC (AppImage) and a Mac mini, and checked against the default branches and read-only state/logs on both machines.

### Route bugs (R1–R5)

| ID | Symptom | Root cause |
|---|---|---|
| **R1** | An SSH route the helper never accepted shows on a device's row; probing it fails with `"route is not approved for this peer"`. | `src/mms/netEngine/NetEngineService.ts:1659-1661` writes `row.ssh` to `net_engine_peers` before `peer.addresses.set`. `peer.addresses.set` (`crates/mousse-helper/src/app/paths.rs:1525, 1562-1563`) binds `ssh/<id>.json` before checking peer existence and does not accept `automatic` account computers (unlike `peer.route.remove` at `paths.rs:738-741`), failing with `no_peer`. Desktop keeps `row.ssh`, derives `sshRoute` (`NetEngineService.ts:2306`), probes it (`NetEngineService.ts:3461`), and `path_choice.rs:148-175` (`approved()`) refuses it. |
| **R2** | Pairing drops an existing SSH route. | `src/mms/netEngine/pairing.ts:2055-2056` (`offer()`) calls `peer.addresses.set` with `routes: addresses`, omitting `ownerRoutes(row, addresses)` (`NetEngineService.ts:4043-4053`). Because `peer.addresses.set` replaces the whole list (`paths.rs:1567-1573`), any caller that forgets one class wipes it. `src/mms/netEngine/ssh/add.ts:355` likewise hand-rolls its own list. |
| **R3** | A route removed earlier blocks a new pairing over that route after a restart. | `peer.route.remove` (`paths.rs:743-752`) writes `source: "removed"` in `approvals.json` and strips from `PeerRecord.addresses`, leaving `PeerRecord.routes` untouched. `ApprovalStore::remove_identity` (`crates/mousse-net-io/src/store.rs:1059-1066`) keeps `removed` tombstones across `peer.forget` and `grant.remove`. `join_routes` / `finish_link` (`crates/mousse-helper/src/peer.rs:594-608, 764-775`) re-adds the reached route into `peers.json` without lifting its tombstone; after restart, `Allowed::allows` (`paths.rs:326-341`) rejects it. Confirmed live on the PC: `peers.json` lists `tcp://100.89.27.27:57989` in `routes` and `last_route` while `approvals.json` tombstones it. |
| **R4** | Routes the other computer doesn't allow still show a **Use this route** button. | Grants are host-local (`grants.json`); `HostEvent::RouteRefused` is only logged on the host (`crates/mousse-helper/src/app/pairing.rs:1580-1589`). Desktop learns `route_not_allowed` only reactively on `path.try` (`NetEngineService.ts:3501`) and displays `<device> doesn't allow this way` (`src/renderer/components/netEngine/engineRows.ts:783`), but `src/renderer/components/netEngine/RoutesPanel.tsx:107-108` offers **Use this route** for every key in `choice.checks`, and `chooseRoute` (`NetEngineService.ts:3542-3565`) does not block it. |
| **R5** | `"Couldn't connect from here"` hides every check error, including `bad_route`, with no hint. | `NetEngineService.ts:3489-3502` collapses every `path.try` error except `busy`, `no_candidates`, and `route_not_allowed` into bare `check.failed = true`, dropping `code` and `reason`. `engineRows.ts:785-790` prints `"Couldn't connect from here"` and runs `delete row.reason`. |

### End-to-end test bugs (A–E)

| ID | Symptom | Root cause |
|---|---|---|
| **A** | Mac's **Pair with SSH** to the PC closes silently after **Trust and continue** with no error and nothing added. | Connection fails due to `mousse-net` #160 (`O_NONBLOCK` left on stdin in the Linux AppImage; merging separately). On Mac, `ssh/known_hosts` was written at `19:47` and `216dd61bcb303353fe95cf16.json` still has `selector: null, shell: null`, so `ssh.trust` succeeded and `ssh.run` never bound. **The silent close itself is not accounted for by `origin/master`'s `SshAddSteps.tsx`** (`SshAddSteps.tsx:46-73` stays open on `useDaemonCall` rejection, `UseComputerDialog.tsx:110` sets `keepOnBackdrop`, and only `connect()` at line `85` calls `onDone()`): **needs a repro on the real app** to capture the renderer console or exact unmount trigger. Separate defect found in the same path: `src/mms/netEngine/ssh/add.ts:116-123` collapses unknown `ssh.run` error codes to `"Mousse on <host> didn't answer as expected."`, hiding the real failure. |
| **B** | Mac kept showing `"animatrix-k no longer accepts this computer · Remove it here, then pair again"` after the PC re-paired over SSH. | `notAccepted` is a desktop in-memory `Set<NodeId>` (`pairing.ts:186-187`), overlaid with a second flag `!row.ssh?.removed` (`NetEngineService.ts:2285`). Mac `helper.log:1711, 1723` hit `not_authorized` → `notAccepted.add`. When PC re-paired over SSH, PC connected inbound (`Mac helper.log:1726`). `notAccepted.delete` only fires on outbound `clientReady`, `steps`, `retired`, `endOut`, or `removing` — never on inbound connect, `ssh/prepare`, or a new grant. |
| **C** | Turning Tailscale off on the Mac left PC↔Mac on Tailscale for 84+ s until a helper restart. | `grant.set_ways` **does** close live inbound connections on the removed way immediately (`pairing/roles.rs:65` → `host.rs:3339-3395` → `grants.rs:915` `unbind_where` → `host.rs:685-690`; confirmed in PC `helper.log:1614` closing with `route_not_allowed`). What stayed up in Mac `helper.log:1758-1790` was Mac's **outbound** connection to PC (`tcp://100.100.163.83:38753`), because `grants.json.ways` enforces inbound only (and PC's client rides that outbound connection back as `reversed: true`), and turning `tailnet` off in Reach (`crates/mousse-helper/src/app/routes.rs:103-118`) only saves `routes.json` and returns `restart_needed: true` without tearing down live listeners or outbound connections. |
| **D** | After **Remove route** on the chosen route, Routes says `"Your route is unavailable. Using automatic selection until it reconnects."` | `peer.route.remove` (`paths.rs:703-774`) never clears `route-preference-<fp>.json`; only `forget_peer` (`app/pairing.rs:1445`) calls `path_choice::forget` (`path_choice.rs:106`). `RoutesPanel.tsx:78-84` prints that message whenever `choice.preferred` is set and `!selected`. |
| **E** | Header tooltip shows the old Tailscale address while on LAN, and **Access here** says `"via Tailscale"` while the inbound connection is LAN. | Two display bugs: (1) `EngineDevicesSection.tsx:687` sets `howDetail: engineAddresses(device)`, which prints `device.addresses` (stored manual list, `engineRows.ts:526-527`) instead of `device.routeAddress` (live connection's address). (2) `EngineDevicesSection.tsx:639, 737` passes `engineWhereWithLink(device)` — derived from `sessions.inUse(node)` (`sessions.ts:266-273`), which prefers the outbound connection — into `<AccessPanel>` instead of `device.inbound.route`. Also, `inbound()` (`NetEngineService.ts:3522-3528`) picks the first matching entry in `openRoutes()` instead of the active non-draining inbound connection. |

### Identity, Plus, and unpair bugs (I1–I7)

| ID | Symptom | Root cause |
|---|---|---|
| **I1** | After a peer loses its keys, this computer keeps dialing the dead endpoint every 60 s with no key-change warning. | `Step1Failures::report` (`crates/mousse-net-io/src/caller.rs:2429-2434`) discards `CertError::PinMismatch`. `keep_connected`'s `refused()` (`paths.rs:1825-1840`) only parks on `not_authorized`, `grant_revoked`, or SSH `needs_owner()`, so `Connection refused`, timeouts, and `PinMismatch` retry forever. Desktop only models *its own* `key_replaced` (`src/mms/netEngine/store.ts:813-835`), never a *peer's* changed key. (mDNS intentionally omits identity metadata for privacy, `discovery.rs:1-10, 114-121`.) |
| **I2** | Account computers become unreachable whenever Plus is slow, returns HTTP 520, or restarts. | `find_peer` (`paths.rs:1244-1275`) synthesizes an account peer with empty `routes`/`addresses`/`offered` and `last_route` from volatile `Core.automatic_last_route` (`app/mod.rs:368`). Account grants are skipped when writing `grants.json` (`store.rs:407-413`). `account.json` omits the verified device list envelope (`plus/account.rs:86-114`). `sync_slots` (`plus/account.rs:2050-2060`) gates both writes and deletes on a live `account.ticket(link)` from the current run, leaving `"slots": []` on Plus errors. |
| **I3** | Empty dial error `"no candidate answered as this host ()"`. | `caller.rs:1962-1970` formats `taken` unconditionally even when empty. `NetEngineService.ts:3496` regex-matches `/no candidate answered as this host \(\)/i`. |
| **I4** | Account sync revokes a live local pairing grant (`grant_revoked`), breaking `mousse-keys` enrollment. | `GrantTable` holds one `GrantSource` per identity. `sync_account_with_computers` (`crates/mousse-net-core/src/grants.rs:1224-1234`) calls `self.remove(id)` on a `Local` grant when `automatic()` returns true. `plus/account.rs:2384-2398` defines `automatic()` by checking only `PeerStore` (not `grants.json`), so one-way pairings and half-removed pairings get overwritten. `relay.rs:1627-1655` (`keys_allowed`) then refuses `mousse-keys` because the single slot is `Account`. |
| **I5** | Unpairing takes two menu items (`Stop using X…` and `Stop X using this computer…`), and `"Remove on all my hosts…"` shows even when disabled. | `EngineDevicesSection.tsx:307, 523-532` splits removal whenever both directions exist. `EngineDevicesSection.tsx:516-522, 1509` shows `"Remove on all my hosts…"` whenever `removable.length && status?.identity && !retired`, even when this computer holds `role: "work"` and owns zero hosts. |
| **I6** | Peer dialing back over a self-hosted relay fails with `404` / `()` after accepting an inbound connection over that same relay. | Confirmed live with `208.84.103.64:7460`: Mac dialed PC over the relay and PC accepted (`local/helper.log:1775-1776`), yet PC's `relay-peers.json` kept `sequence: 0` (no manifest), `hosted::from_slot` returned 404, and PC had no outbound route back over the relay. |
| **I7** | Signed-out computer still advertises a Plus hosted relay (`208.84.103.64:7443`), which a signed-out receiver classifies as an unknown `"New relay … Allow?"`. | `hosted::stop_all` (`crates/mousse-helper/src/app/hosted.rs:565-579`) does not clear `hosted.json` or `hosted-leases.json` on sign-out. `hosted::manifest_routes()` (`hosted.rs:410-423`) skips its endpoint-match check when `linked_endpoint(shared)` is `None`, so `relay.rs:1999` keeps emitting the stale hosted relay. A signed-out receiver has no fleet (`hosted.rs:460-482`), so `relay_kind()` (`relay.rs:182-198`) classifies it as `RelayKind::Other`. |

---

## 2. Today's copies of per-peer state

| Copy | Location | What it stores | Who writes it |
|---|---|---|---|
| Desktop peer row | `net.db` `net_engine_peers` (`store.ts:347`) | `addresses` (incl. `"quic"` sentinel), `approved`, `offered`, `ssh`, `share`, `ways`, `stopped_using` | `NetEngineService.ts:1305, 1659, 1979, 1985, 2008, 2036`; `pairing.ts:897, 1228, 1753, 1862, 2056, 2066, 2534, 2538`; `ssh/add.ts:318, 366, 436` |
| Desktop relay dismissals | `relay-dismissed.json` (`NetEngineService.ts:862-895`) | Dismissed / stopped relay destinations | `NetEngineService.ts:823, 839, 1964` |
| Desktop refusal flag | `pairing.ts:187` (`notAccepted` Set) + `row.ssh.removed` | Whether remote peer refused this device | `pairing.ts:922, 1093, 2322` (add); `963, 997, 2102, 2353, 2541, 2550` (clear); `ssh/add.ts:318` |
| Desktop in-memory caches | `NetEngineService.routeChecks`, `relayView`, `EngineGrantWays.ways` | 60 s probe results + preference; relay view; mirror of `grants.list[].ways` | `NetEngineService.ts:1280, 3466-3513`; `grantWays.ts:21-90` |
| Helper peer record | `<state>/peers.json` (`mousse-net-io/src/store.rs:804-866`) | `routes` (hints), `addresses` (owner), `offered`, `last_route` (omits `quic` and tombstones) | `peer.add`, `join_routes`/`finish_link`, `peer.addresses.set`, `peer.route.remove`, `forget_address`, `note_route`, `peer.forget` |
| Helper approvals & tombstones | `<state>/approvals.json` (`store.rs:961-1075`) | Positive (`ticket`, `owner` incl. `quic` & `ssh://`, `manifest`) and negative (`removed`) mixed in one list | `peer.addresses.set`, `peer.route.remove`, `peer.relay.allow`/`disallow`, `join`/`finish_link`/`replay_completion`, `forget_address`, `drop_completions`, `direct.rs:427` |
| Helper SSH route files | `<state>/ssh/<route_id>.{conf,json}` + `known_hosts` (`ssh.rs:275, 764-780`) | Target, `selector`, `shell` (no `identity` back-ref) | `ssh.resolve`/`trust`/`bind`/`forget` (not cleaned up by `peer.forget`) |
| Helper route preference | `<state>/route-preference-<fp>.json` (`path_choice.rs:85-146`) | Pinned `Choice` | `path.preference`, `path.try {activate: true}`; deleted only by `peer.forget` |
| Helper relay peer state | `<state>/relay-peers.json` (`relay_store.rs:156-190`) | `ticket_routes`, signed `manifest` (volatile/empty for account peers) | Relay enrollment, manifest receiver |
| Helper volatile account state | `Core.automatic`, `Core.automatic_last_route` (`app/mod.rs:368`) | Automatic peer identities and last route (in memory only) | `paths::sync_automatic`, `record_reached_route` |
| Helper grants | `<state>/grants.json` (`store.rs:489`) | Inbound `ways` and single `source` (`Local` only; account grants excluded on write) | `grant.add`, `grant.set_ways`, `grant.remove` |
| Helper account & hosted state | `account.json`, `hosted.json`, `hosted-leases.json` | Checkpoint (no verified list bytes); hosted relay endpoints/leases (not cleared on sign-out) | `plus/account.rs`, `app/hosted.rs` |
| Helper own Reach config | `<state>/routes.json` (`mousse-net-io/src/routes.rs:252`) | This computer's own listeners/tunnels (`restart_needed` for changes) | `routes.config`, `routes.managed_tunnel` |

**Disagreements that cause bugs:**
- `net_engine_peers.{addresses, approved, offered, ssh}` ↔ helper `peers.json` + `approvals.json` + `ssh/<id>.json` (R1, R2).
- `relay-dismissed.json` ↔ helper `approvals.json` `removed` (partial-failure drift in `removeRoute`).
- `peers.json.{routes, last_route}` ↔ `approvals.json` `removed` (R3, I6).
- `route-preference-<fp>.json` ↔ removed routes (D).
- `pairing.ts` `notAccepted` + `row.ssh.removed` ↔ helper `DialState` + live inbound sessions (B).
- `grants.json` (single slot, `Local` only) ↔ `PeerStore` ↔ Plus account list (I2, I4).
- `hosted.json` / `hosted-leases.json` ↔ signed-out `plus.json` (I7).
- `device.addresses` / `sessions.inUse` ↔ active connection per direction (E).

---

## 3. Target model

### 3.1 One owner: the helper owns all per-peer state

The helper holds every piece of per-peer state inside one locked record per peer endpoint (plus the existing `Denial` table for blocked endpoints and the signed `computer_id` binding from [computer-ids.md](computer-ids.md)):

- **Routes (all peers, paired and account):** one map keyed by canonical destination (including `quic` as a real entry, and `ssh://mousse-<route_id>` carrying its `{selector, shell}` binding):
  - `source`: `owner` | `ticket` | `manifest` | `pairback_offered`
  - `status`: `active` | `offered` | `removed`
  - `way`: `lan` | `tailnet` | `public` | `quic` | `tunnel` | `ssh` | `relay`
  - `last_error`: optional `{ code, reason, at }`
  - `ms`: optional last measured RTT
  - `last_good_at`: optional Unix seconds
- **Chosen route (`preferred`):** lives on the same peer record (no separate `route-preference-<fp>.json`). Removing a route clears `preferred` atomically if it matched.
- **Last-good route (`last_route`):** lives on the same peer record for **both** paired and account peers; cleared atomically when that route is removed or disallowed.
- **Tombstones:** simply `status: "removed"` on the route entry — a route cannot simultaneously be active/`last_route` and tombstoned. Pairing over a removed route transitions that entry to `active` under `peers.lock` (folding in `mousse-net` #159).
- **Dial state (`dial_state`):** `{ kind: "ready" | "dialling" | "parked", why?, reason?, routes_tried? }` owned by `keep_connected`'s `DialState`. `PinMismatch` is preserved in `Step1Failures::report()` and transitions `dial_state` to `parked { why: "pin_mismatch", ... }`. No 60 s silent retries against a dead/changed key.
- **Identity & key change:** the helper tracks each peer's pinned `endpoint` key and surfaces `pin_mismatch` as a typed `DialFailure`. Desktop uses `computer-ids.md`'s existing `hello` proof + `replace` flow to retire the old endpoint row once the peer proves the same `computer_id` on a new pairing. mDNS stays free of `computer_id` / identity metadata.
- **Additive grants (`PeerGrant`):** one record per endpoint with `sources: { local?: LocalAuth, account?: AccountAuth }`, persisted in `grants.json` (removing the old exclusion at `store.rs:407-413`).
  - `sync_account_with_computers` adds, updates, expires, or removes **only** `sources.account`; it never removes `sources.local` or closes its live connections.
  - Local removal drops **only** `sources.local`; removing the grant record happens only when both sources are empty.
  - `Denial` (Block) blocks all sources.
  - `keys_allowed` (`relay.rs:1627`) checks `sources.local.is_some()` (so both sides agree on `mousse-keys` vs derived account keys).
- **SSH bindings:** stored under the peer record (or carrying `identity` and cleaned up atomically by `peer.forget` and `peer.route.remove`). Binding happens **after** validation and peer lookup, never before.

**Desktop owns zero copies:**
- Remove `addresses`, `approved`, `offered`, and post-add route fields of `ssh` from `net_engine_peers` (keep `localId`, `endpoint`, `computer`, `ownEnrollment`, `name`, `state`, and temporary ceremony journal while pairing/SSH-add is in flight).
- Remove `relay-dismissed.json` for removed routes (only UI dismissal of an unadded offer may stay, or live on the helper as `status: "dismissed"`).
- Remove `pairing.ts`'s `notAccepted` Set and `row.ssh.removed`.
- Remove `NetEngineService.routeChecks` polling cache (replaced by helper state + `peer.routes.changed`).
- Remove `resendSshRoutes()`, `dropRemoved()`, `ownerRoutes()`, and the `/no candidate answered as this host \(\)/i` regex.

### 3.2 Way enforcement: immediate and bidirectional

- **Per-device ways (Routes card):** one `ways` set per peer on that computer. Turning a way off via `grant.set_ways` takes effect at once in **both** directions:
  1. Host closes live inbound connections on that way with `ROUTE_NOT_ALLOWED` (existing `unbind_where`).
  2. Helper also closes live **outbound** connections (including `reversed: true` connections riding them) and cancels in-flight dials/reopens on that way, clears `preferred`/`last_route` if they used that way, and switches to another allowed way.
  3. Routes on a disallowed way are rejected at `peer.route.add` and `path.preference` / `chooseRoute` and show no **Use this route** button in the UI.
- **This computer's Reach switches (`routes.config`):** turning a way off (`lan`, `tailnet`, `public`, `tunnels`) takes effect **at once with no `restart_needed`**:
  1. Close the matching live listeners in the helper and Electron's `front.ts` worker (add live add/remove/rebind listener commands to the `front` channel).
  2. Close live inbound **and** outbound connections (and reversed rides) using that way, and stop mDNS browse/advertise when `lan` goes off.
  3. Rebind on `port` or `forward_to` changes live (dropping only connections on the replaced listener).
  - *UI wording check:* rename the per-device section/label so it clearly says the switch governs **both** directions with that device (not `"It may connect here over"`), and note under Reach switches that turning a way off drops connections using it in both directions.

### 3.3 One Remove per device

- **Local-only device (`sources.local`, no `sources.account`):** one **Remove…** action removes both directions together (`peer.forget` + `grant.remove` for `sources.local`, closing live sessions and canceling queued work). Remove the split `"Stop using X…"` / `"Stop X using this computer…"` menu items from the primary menu (one-way control stays only inside advanced limits if ever needed).
- **Account device (has `sources.account`, with or without `sources.local`):** show two honest actions:
  1. **Remove on this computer…** — drops `sources.local` (if any) and sets a local `Denial` (Block) so the next Plus sync never silently re-adds it.
  2. **Remove from Mousse ID…** — unlinks it via Plus across all account computers (existing dashboard flow).
- **`"Remove on all my hosts…"`:** hidden unless this computer holds `role: "owner"` on at least one host.

### 3.4 Plus is a discovery source, not a dependency

- Persist the last verified signed device list envelope (bounded by `not_after` and existing replay checkpoint) inside `account.json`.
- Persist `account` grants in `grants.json` and account peers' `last_route`, `owner` routes, `manifest`, and `removed` entries in the unified peer store.
- Split `sync_slots` (`plus/account.rs:2050`):
  - **Writes** of this computer's own signed manifest may run against any non-expired, signature-verified persisted list envelope (with backoff).
  - **Deletes** remain strictly gated on a fresh live verified list (`account.ticket(link)`), so a stale list never deletes a newly added member's slot.
- Direct-first reachability for all peers: `last_route` → `owner` routes → `ticket` hints → mDNS (when LAN is on) → cached `manifest` relays → Plus directory slot (last resort).
- Ensure `mousse-manifest` is exchanged and persisted on **inbound** sessions too (including over self-hosted relays), fixing I6 so the receiver learns a dialable route back.
- **Sign-out / unlink hygiene (I7):** `hosted::manifest_routes()` returns `Vec::new()` whenever `linked_endpoint(shared).is_none()` (or `file.endpoint != linked`). Sign-out/unlink clears `hosted.json` and `hosted-leases.json` and calls `rebuild_manifest()`. When a newer manifest omits an unapproved offered relay, clear that stale offer automatically.

### 3.5 Honest display and errors

- Replace `check.failed: boolean` with typed `error?: { code, reason }` everywhere (`dial.failed`, `peer.route.add`, route entries in `peers.list`, `engineRows.ts`). Never `delete row.reason`.
- Header tooltip (`howDetail`) displays `device.routeAddress` (the live connection's actual address), not `device.addresses`.
- **Access here** (`<AccessPanel>`) displays `device.inbound.route`, not `device.route`. `inbound()` selects the active non-draining inbound connection rather than the first entry in `openRoutes()`.
- `RoutesPanel.tsx` prints `"Your route is unavailable. Using automatic selection until it reconnects."` only when `preferred` still names an active route in the peer's list.
- `ssh/add.ts` preserves error detail for unknown `ssh.run` failures instead of collapsing them to `"didn't answer as expected."`.

### 3.6 Fit with `device_mark` (`#3662`, `mousse-net #161`, `mousse-plus #222`)

No architectural conflict. The three mechanisms own distinct layers:

| Mechanism | Scope | Solves |
|---|---|---|
| `device_mark` (`#3662`, `mousse-net #161`, `mousse-plus #222`) | Device ↔ Plus (sign-in) | Full wipe (even when `computer-identity/key.json` is lost): atomically replaces the old Plus endpoint entry and frees quota. |
| `computer_id` (`computer-ids.md`) | Peer ↔ peer (`mousse.hello`) | Endpoint-key loss when profile survives: new pairing proves the same `computer_id` and retires the old row via `replace`. |
| **This plan (`net-peer-state.md`)** | Local helper state + UI | One owner for routes/grants/dial state/preferences, Plus outage survival, bidirectional live way enforcement, honest errors. |

Integration rules:
- `device_mark` never leaves the device-to-Plus channel (keeps rule 4 of `#3662`).
- When Plus replaces an endpoint via `#222`, the `device_seq` bump removes only `sources.account` on peers — never clobbering a live `sources.local` pairing. The old endpoint's `dial_state` transitions to `pin_mismatch` (or retires when the new endpoint proves the same `computer_id`).
- **Code overlap only:** `mousse-net #161` touches `crates/mousse-helper/Cargo.toml`, `src/main.rs`, `src/serve.rs`, `src/plus/mod.rs`, `Cargo.lock` (and overlaps `#160` on `Cargo.toml`/`main.rs`/`Cargo.lock`). Rebase helper slices after `#160` and `#161` merge.
- Optional follow-up (not required): Plus may add a non-secret `replaced_endpoint` field to the signed device list entry so peers can show "Replaced in Mousse ID" before a direct reconnect.

---

## 4. Helper API and event changes

### Replaced / removed ops
- **Remove `peer.addresses.set`** (whole-list replacement is the root cause of R1 and R2).
- **Remove separate `path.preference` file semantics** (preference is part of the peer record; keep `peer.route.choose` / updated `path.preference` as a write to `preferred`).
- **Remove `peer.relay.allow` / `peer.relay.disallow`** as separate state paths (make them thin aliases over `peer.route.add` / `peer.route.remove`, or remove once desktop switches).

### New / updated ops
- **`peer.route.add { identity, target, validate?: true }`**
  - Works for both paired and `automatic`/account peers.
  - Validates syntax, address policy, `needs_relay`, and allowed `ways`.
  - When `validate` is true (default), probes the candidate **inside the helper** without writing to the peer store or `ssh/<id>.json` first (no `approved()` chicken-and-egg, no write→probe→rollback race with `keep_connected`).
  - On success, commits the route (plus SSH binding if `target` is SSH), lifts any `removed` status for that destination, updates `peers` atomically under `peers.lock`, and emits `peer.routes.changed`.
  - On failure, leaves stored state untouched and returns typed `{ error, reason, way }` (`route_not_allowed`, `bad_route`, `forbidden_address`, `needs_relay`, `unreachable`, `timeout`, `pin_mismatch`, `auth_denied`, etc.).
- **`peer.route.remove { identity, destination }`**
  - Works for both paired and account peers.
  - Sets `status: "removed"`, clears `last_route` and `preferred` if matching, cleans up SSH binding if unused, moves live traffic off (closing the connection if none remains), and emits `peer.routes.changed`.
- **`peer.route.use_offered { identity, destination? }`** — promotes `offered` → `active` under `peers.lock`.
- **`peer.route.choose { identity, destination | null }`** — refuses `removed`, `offered`, or disallowed-way destinations; persists `preferred` on the peer record; emits `peer.routes.changed`.
- **`peer.forget { identity }`** — also deletes SSH bindings owned by `identity` and drops the peer's routes/preference/grant-local cleanup together under `peers.lock`.
- **`peer.remove_both { identity }` (or `peer.unpair { identity }`)** — atomically removes `PeerRecord` + `sources.local` grant (leaving `sources.account` intact unless blocked via `Denial`), closing live sessions.
- **`routes.config`** — applies changes **live** (including `front.ts` listener add/remove/rebind commands and closing matching inbound+outbound connections); stops returning `restart_needed: true` for `lan`, `tailnet`, `public`, `tunnels`, `port`, or `forward_to`.
- **`peers.list`** — returns for every peer (paired and account):
  - `identity`, `name`, `role`, `sources` (`["local", "account"]`), `ways`, `blocked`
  - `dial_state`: `{ kind: "ready" | "dialling" | "parked", why?, reason?, routes_tried? }`
  - `preferred`: canonical destination or `null`
  - `last_route`: canonical destination or `null`
  - `routes`: array of `{ destination, way, source, status, ssh?, ms?, last_error?: { code, reason, at }, last_good_at? }` (includes `quic`, `ssh`, `offered`, `removed`)
  - `active`: `{ out?: { conn, way, address?, transport, ms? }, in?: { conn, way, address?, transport, reversed, ms? } }`
- **`grants.list`** — returns `sources: ["local", "account"]` and `ways` per grant.
- **`dial.failed` event** — typed `why`: `no_routes` (with `missing`: `lan_off` | `no_manifest` | `slot_not_found` | `plus_unreachable`), `pin_mismatch` (with `routes_tried`), `unreachable` (with `routes_tried`, `last_error`), `host_refused`, `ssh_needs_owner`, `outside_window`, `version_mismatch`.
- **`peer.routes.changed` event** — emitted on any route, preference, SSH binding, `dial_state`, `last_error`, `ways`, or `active` connection change for a peer.

### Wire protocol
No peer-to-peer wire-protocol break is required for R1–R5, A–E, or I1–I7. (`mousse.hello` already carries `computer_id` proof under `computer-ids.md`, and `mousse-manifest` / `mousse-keys` framing is unchanged.) Optional follow-on: push host `grant.ways` on connect / `grant.set_ways` so disallowed routes update proactively without waiting for a probe.

---

## 5. Stored format

### Helper (`mousse-net`)
1. **`peers.json` (new schema, replaces `peers.json` v1 + `approvals.json` + `route-preference-<fp>.json`):**
   - Stores one entry per peer endpoint (paired **and** account, plus denied entries if needed) with `routes` (each `{ destination, way, source, status, ssh?, last_error?, last_good_at? }`), `last_route`, `preferred`, `ways` (outbound restriction synced with grant), and `paired_at`.
   - `approvals.json` and `route-preference-<fp>.json` are deleted.
2. **`grants.json` (new schema):**
   - Replaces single `source` with `sources: { local?: LocalAuth, account?: AccountAuth }`.
   - Persists `account` grants alongside `local` grants. Keeps `ways` and `revision`.
3. **`account.json`:**
   - Adds the last verified signed device list envelope (bytes + `not_after` + checkpoint).
4. **`ssh/<route_id>.json`:**
   - Adds `identity` (owner endpoint hex) so `peer.forget` and `peer.route.remove` can clean up unused route files inside the helper.
5. **`hosted.json` / `hosted-leases.json`:**
   - Schema unchanged; cleared on sign-out/unlink.
6. **`routes.json`:**
   - Schema unchanged; applied live.

### Desktop (`mousse`)
- `net_engine_peers`: drop `addresses`, `approved`, `offered`, and post-add route fields of `ssh` (`routeId`/`selector`/`shell`/`removed`). Keep `localId`, `endpoint`, `computer`, `ownEnrollment`, `name`, `state`, and in-flight pairing/SSH-add ceremony state.
- Drop `relay-dismissed.json` (removed routes are owned by helper `status: "removed"`).

---

## 6. Impact on existing pairings

- **Without a converter:** changing `peers.json`, `grants.json`, and dropping `approvals.json` means existing machines lose their saved peer routes and grants and must **pair again once** after updating. Their OS keyring endpoint key and `computer-identity/key.json` are untouched, so `computer_id` stays the same and existing thread/bot references recover as soon as devices re-pair.
- **With a one-shot converter:** converting the old helper files at startup is cheap (~60–100 lines, runs once when `approvals.json` or `grants.json` v4 exists and no new-schema file exists): map `peers.json` + `approvals.json` → new `peers.json` (`status: active | removed`), fold `route-preference-<fp>.json` → `preferred`, and wrap `grants.json` `source: "local"` → `sources: { local }`. **No re-pair required** if we include that one-shot converter (delete it in the next release after everyone updates, since no long-term compatibility is needed).

Recommendation: include the tiny one-shot converter in `mousse-net` Slice 1 so existing test machines keep working across the upgrade; delete it once rolled out.

---

## 7. Open PR dispositions

| PR | Disposition | Reason |
|---|---|---|
| **mousse-net #160** (`fix/pipe-stdin-blocking`) | **Merge separately now** | Unrelated Linux AppImage `O_NONBLOCK` bug. |
| **mousse-net #159** (`fix/repair-lifts-route-tombstone`) | **Fold in (or merge first, then supersede)** | Its core rule (pairing over a removed route lifts that route's `removed` state under `peers.lock` before completion replay) is right and belongs in Slice 1. Its `"no route to try"` text is superseded by typed `no_routes` in Slice 3. |
| **mousse #3659** (`ssh-route-kept-by-helper`, draft) | **Split: keep 2 small fixes, drop the rest** | **Keep** the CLI double-`SHA256:` fix (`src/cli/commands/netEngine.ts:649`) and `started.pairing.accepted()` guard in `sshConnect`. **Drop** `resendSshRoutes()` (actively preserves dual ownership and re-pushes stale desktop state) and the `bad_route → missing` wording hack. **Superseded** by `peer.route.add`: `pairing.ts` `ownerRoutes()` and `sshConnect` ordering. |
| **mousse #3665** (`refuse-route-not-allowed`) | **Keep UX, replace mechanism** | **Drop** desktop's write → `path.try` → rollback (`tryNewRoute` + `sendAddresses`): it races with `keep_connected` and can leave a refused route persisted on crash. **Keep** the UX (`WAY_WORDS`, refusal copy pointing at Settings → Devices on the other computer, `off`/`reason` rendering, hidden/disabled **Use this route**, `waysHere`) and re-point it at helper `peer.route.add`. |
| **mousse #3663** (`phone-bot-access-one-click`) | **Merge independently** | Unrelated UI fix (one-click Allow / Don't allow for a new phone's bot access). Zero overlap with peer route/grant/identity state. |

---

## 8. PR slices in order

### `mousse-net`
1. **Slice 0 (now):** Merge `#160` (`fix/pipe-stdin-blocking`). Rebase later slices on `#161` (`device-mark`).
2. **Slice 1 (Medium–Large): Unified peer store + additive grants + #159 invariant**
   - `GrantTable`: additive `sources: { local?, account? }`, persist `account` grants, remove `automatic()` `PeerStore` hack, `keys_allowed` checks `sources.local.is_some()`.
   - Unified `peers.json` (routes with `source`/`status` incl. `quic` and `ssh` binding with `identity`, `last_route`, `preferred`); delete `approvals.json` and `route-preference-<fp>.json`; handle `automatic` account peers uniformly.
   - Fold in `#159` (pairing over a removed route transitions it to `active` under `peers.lock`).
   - Persist verified signed device list envelope in `account.json`.
   - Ensure `mousse-manifest` is exchanged and persisted on inbound sessions over relays (I6).
   - Optional cheap one-shot converter for existing test profiles.
3. **Slice 2 (Small): Plus/hosted hygiene**
   - Split `sync_slots`: writes allowed from non-expired verified persisted list; deletes gated on fresh live `account.ticket`.
   - `hosted::manifest_routes()` returns `[]` when signed out; sign-out/unlink clears `hosted.json` and `hosted-leases.json` and rebuilds manifest (I7).
   - Drop stale unapproved relay offers omitted by a newer manifest.
4. **Slice 3 (Medium): Atomic route ops, typed `DialFailure`, `PinMismatch`**
   - Add `peer.route.add` (probe-before-commit, no `approved()` requirement, binds SSH only on commit), `peer.route.remove` (clears `preferred`/`last_route` and unused SSH binding), `peer.route.use_offered`, `peer.route.choose`, `peer.unpair`. Delete `peer.addresses.set`.
   - Keep `CertError::PinMismatch` in `Step1Failures::report()`, emit typed `dial.failed` (`no_routes`, `pin_mismatch`, `unreachable`, etc.), park `pin_mismatch` in `keep_connected`.
   - Expand `peers.list` (`routes`, `preferred`, `dial_state`, `active`, `sources`, `last_error`) and emit `peer.routes.changed`.
5. **Slice 4 (Medium): Immediate bidirectional way enforcement + live Reach**
   - `grant.set_ways` closes matching live outbound (and reversed) connections and cancels dials/reopens in addition to inbound `unbind_where`.
   - `routes.config` applies `lan`/`tailnet`/`public`/`tunnels`/`port`/`forward_to` live via `front` listener commands and closes matching live inbound+outbound connections; remove `restart_needed` for those fields.

### `mousse` (desktop)
6. **Slice 5 (Small, standalone from #3659):** CLI double-`SHA256:` fix + `ssh/add.ts` preserving concrete `ssh.run` error details (partial A).
7. **Slice 6 (Medium): Switch desktop to helper truth**
   - Pin new `mousse-net`.
   - Replace `addAddress`, `removeRoute`, `useOffered`, `sshConnect`, `ssh/add.ts`, `pairing.ts`, and `chooseRoute` with `peer.route.{add, remove, use_offered, choose}` and `peer.unpair`.
   - Support live listener add/remove/rebind in `src/mms/netEngine/helper/front.ts` (for Slice 4).
   - Delete `addresses`/`approved`/`offered`/post-add `ssh` mirrors from `net_engine_peers`, `relay-dismissed.json` (for removed routes), `notAccepted` Set, `row.ssh.removed`, `routeChecks`, `resendSshRoutes()`, `dropRemoved()`, `ownerRoutes()`, and the `no candidate answered` regex.
   - Update `pairing.ts` to read `sources` (`local` vs `account`) and `dial_state`.
8. **Slice 7 (Small–Medium): UI, honest errors, one Remove, direction-explicit route display**
   - Fold in `#3665` UX (`WAY_WORDS`, refusal copy, `off`/`reason`, disabled/hidden **Use this route**, `waysHere`).
   - Replace `check.failed` boolean with typed `{ code, reason }`; stop running `delete row.reason` (R5).
   - Clear `"Using automatic selection until it reconnects."` when route is removed (D).
   - `howDetail` reads `device.routeAddress` (E); `<AccessPanel>` reads `device.inbound.route` (E); `inbound()` picks active non-draining inbound connection (E).
   - Relabel per-device ways as governing both directions with that device; note Reach switches drop matching connections in both directions (C).
   - One **Remove…** for local pairings; **Remove on this computer…** + **Remove from Mousse ID…** for account devices; hide `"Remove on all my hosts…"` unless owning a host (I5).
   - Show `"Key changed — Pair again"` on `pin_mismatch` (I1) and tell the owner when removing `local` leaves `account` active (I4).
   - *Separate task (once repro captured):* Bug A silent close after **Trust and continue**.

### `mousse-client` (phone app)
9. **Slice 8 (Small):** Pin new `mousse-net`; read `sources` (`local`/`account`), typed `dial.failed`, `peers.list` routes + `dial_state`, and `peer.routes.changed`; drop any phone-side route/approval mirrors or `peer.addresses.set` calls.

### `mousse-plus`
10. **None required for this plan.** Ship `#222` (`device-replace`) as planned. Optional follow-up only if adding `replaced_endpoint` to the signed device list entry.

---

## 9. Regression test per bug

| Bug | Test that proves it can't come back |
|---|---|
| **R1** | Helper integration test: `peer.route.add` with an SSH target on an `automatic` account peer and on a nonexistent peer — nonexistent peer returns `no_peer` without creating/binding `ssh/<id>.json`; account peer succeeds atomically; failed probe leaves no route in `peers.list`. |
| **R2** | Helper + desktop test: add an SSH route, then trigger pairback offering a tailnet route (`peer.route.add` / `use_offered`) — assert `peers.list` still contains both routes and `ssh://mousse-<id>` remains dialable. |
| **R3** | Helper restart test (from `#159`): remove a LAN/tailnet route, `peer.forget` + `grant.remove`, re-pair over that same route, kill and restart helper, dial — assert dial succeeds and the route's `status` is `active` (never `removed`). |
| **R4** | Helper test: `peer.route.add` for a way the host's grant omits fails with `route_not_allowed` and stores nothing. Renderer test: a route that later returns `route_not_allowed` shows no **Use this route** menu item, and `chooseRoute` rejects it. |
| **R5** | Renderer + service test: `peers.list` entry with `last_error: { code: "bad_route", reason: "…" }` and `{ code: "timeout", reason: "…" }` renders each distinct hint and never replaces it with `"Couldn't connect from here"` or deletes `reason`. |
| **A** | `sshAddApp.test.ts`: unknown `ssh.run` failure preserves its reason/detail through `sshError`. Real-app repro test to be added once the silent-close trigger on `.368` is captured. |
| **B** | Helper + desktop test: `dial.failed { why: "not_authorized" }` sets `dial_state: "parked"`, then a new inbound SSH pairing / grant clears the parked state so Devices no longer shows `"no longer accepts this computer"`. |
| **C** | Two-helper integration test: connect PC↔Mac on Tailscale (both inbound and outbound/reversed). Call `grant.set_ways` dropping `tailnet` on Mac → assert **both** inbound and outbound Tailscale connections close immediately without restart. Call `routes.config { tailnet: false }` → assert Tailscale listener closes live (no `restart_needed`) and connections using it close in both directions. |
| **D** | Helper + renderer test: choose route X, call `peer.route.remove` for X → assert `peers.list` reports `preferred: null` and `RoutesPanel` does not render `"Using automatic selection until it reconnects."`. |
| **E** | Renderer + service test: device with stored Tailscale address, live outbound on Tailscale, live inbound on LAN (plus a second draining inbound connection on Tailscale) → assert header tooltip shows the live outbound `routeAddress` (not stored `addresses`) and **Access here** shows `"same network"` (from the active non-draining inbound connection). |
| **I1** | Helper + desktop test: peer answers at last-known address with a new key → `dial.failed` reports `why: "pin_mismatch"` (not `"no candidate answered"`), `keep_connected` parks instead of retrying every 60 s, and Devices shows `"Key changed — Pair again"`. |
| **I2** | Helper restart test with Plus stand-in returning HTTP 520: previously verified account peer keeps its `account` grant, `last_route`, and manifest across restart, writes its own manifest slot from the non-expired persisted list, and reconnects without Plus; slot **deletion** still waits for a fresh live list. |
| **I3** | Helper test: peer with zero eligible candidates emits `dial.failed { why: "no_routes", missing: "…" }`, never `"no candidate answered as this host ()"`. |
| **I4** | Helper test: pair one-way (so `sources.local` exists without an outbound row), then sync an account list containing that identity → assert `sources` becomes `["local", "account"]`, no `grant_revoked`, live connections stay open, and `mousse-keys` still succeeds. |
| **I5** | Renderer test: two-way local pairing shows one **Remove…** (not two split items) and hides `"Remove on all my hosts…"` when `role` is `"work"` on all peers; account device shows **Remove on this computer…** and **Remove from Mousse ID…**. |
| **I6** | Two-helper relay test: Mac dials PC over a self-hosted relay while PC has no manifest yet → PC accepts, receives and persists `mousse-manifest` from that inbound session, and can dial Mac back over that relay. |
| **I7** | Helper test: sign out / unlink while `hosted.json` and `hosted-leases.json` exist → both files are cleared, `hosted::manifest_routes()` returns `[]`, and signed manifests omit the old Plus hosted relay; a newer manifest omitting an unapproved relay clears its offer. |

---

## 10. Risks and open questions

- **Bidirectional per-device ways surprise:** turning off `tailnet` on a device's Routes card now kills *this* computer's outbound Tailscale connection to that device as well as incoming ones. The UI must label the switch as applying to **both directions** (not `"It may connect here over"`), so it doesn't look like an inbound-only toggle breaking outbound unexpectedly.
- **Live Reach listener changes on macOS/Windows:** removing `restart_needed` requires `src/mms/netEngine/helper/front.ts` to add, remove, and rebind listeners dynamically without leaking sockets or losing mDNS state. Changing `port` or `forward_to` briefly drops TCP connections on the replaced listener.
- **Offline route add:** strict validate-before-commit refuses adding a valid address while the target computer is asleep or a port forward isn't live yet. Decide in review whether `peer.route.add` fails only on hard refusals (`route_not_allowed`, `bad_route`, `forbidden_address`, `needs_relay`, `pin_mismatch`) or also on `unreachable` / `timeout` (with an optional explicit `"Add anyway"` toggle).
- **Stale account list safety:** allowing slot *writes* from a persisted list envelope must verify signature, epoch, `not_after`, and monotonic deadline strictly, and must never relax the fresh-list gate on slot *deletions*.
- **Bug A silent close:** needs a real-app repro and renderer console output on `.368` before changing `SshAddSteps.tsx` or `UseComputerDialog.tsx`.
- **Crash-point tests:** `mousse-net` has crash-point tests (`link-done-saved`, `replay-after-removal`, `done-pin-only`, `relay-replay-after-forget`) around `CompletionRecord` + `approvals.json`. Folding approvals into `peers.json` requires updating those replay invariants and tests in the same slice.
- **One-shot converter vs clean re-pair:** verify whether keeping the converter (~80 lines, removed in the following release) is worth avoiding a one-time re-pair on existing test machines.
