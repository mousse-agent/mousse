# Group membership across devices (Mousse ID)

**Status:** Agreed design plan (updated with owner decisions and GPT 6.2 Sol review fixes) · **Level:** 3 (protocol, storage, and trust boundary across four repos) · **No code changes in this PR**

**Baseline read:** desktop `origin/master` (`a7b6058e7`), `mousse-spaces` (`fac8bb378`), `mousse-plus` (`e9acb37a3`), and `mousse-client` (`8d97c9a9e`). Related work: desktop [#3287](https://github.com/mousse-agent/mousse/issues/3287), [#3397](https://github.com/mousse-agent/mousse/issues/3397), and `mousse-plus/docs/next-gen-mousse-spaces.md`.

---

## 1. Problem and current state

Today, a hosted Group belongs to **one local device key**, not to the person's Mousse ID. If someone creates or joins a hosted Group on their laptop and signs in to the same Mousse ID on a second computer or phone, that Group does not appear, and they cannot open it without enrolling separately.

### Verified today (what already exists vs. what is missing)

| Layer | What exists on the default branch | What is missing |
|---|---|---|
| **Desktop (`mousse`)** | Retired `hosted.json` / `hosted-keys.json` (issue #3287 D3d). Keeps `groups/profile.json` (public issuer keys), `groups/managed.json` (creation journal), `groups/bot-bindings.json` (local bot mapping and `allowed` member IDs), and `groups/client.sqlite` (device and bot secret keys, drafts, local `positions`). `groups.devices` is already a regular `GroupMethod` in `validation.ts` (`MANAGED_OPS` holds internal MMS-only ops). `GroupDevices.tsx` works for private servers only. | Never calls paged `POST /v1/spaces/list` (only `{2: "usage"}`). `EnginePlus` (`netEngine/plus.ts`) does not notify `ManagedHosted` on link change. `validation.ts` uses strict `exact(...)` schemas and `GroupService.ts` kills the child on unknown fields or event shapes. |
| **Plus (`mousse-plus`)** | Account key chain (`GET /v1/account/keys`), signed member statements (`POST /v1/account/member`), and signed device lists (`POST /v1/account/devices`). Per-Space opaque `person_ref` (`plus.space_person_refs`, one per user+Space) and `endpoint_ref` (`plus.space_endpoint_refs`, one per endpoint+Space). `plus.space_members` and `plus.space_bots` fed by `report_space_roster` (`Host::reconcile` polls every 15 s). Paged `POST /v1/spaces/list` and `POST /v1/spaces/resolve` already work for **any** linked endpoint of the owner or a reported member. `api/unlink.rs`, `http/device_unlink.rs`, and `http/account_delete.rs` already wake `Host::send_denials()` and `Supervisor::held` for immediate in-memory `deny`. | No durable `revoke_endpoint` queue or server-side auto-bind feature flag (default OFF). In-memory `deny` alone is capped at `DENY_MAX = 4096` and cannot persist revocations across restarts or purge. After `owner.transfer` + creator leave, `plus.list_spaces`, `resolve_space_pass` (`open`), and `join` resolution still match `creator_user_id`. |
| **Spaces (`mousse-spaces`)** | `space.sqlite` already supports multiple devices per member (`devices(id, member_id, pub, revoked)`), `person_refs(member_id, person_ref)`, `messages(member, author)`, member-scoped `channel_members`, `channel_mutes`, and `role`. `bots` separates `owner` from `runner`. Admin socket already has `deny`/`undeny` by `endpoint_ref` checked on every request (`dispatch.rs`). Private servers already have `groups.devices` (`list`, `approve`, `revoke`, `add`). | `Session::principal` only matches `devices.pub = deviceKey`; a second endpoint holding a valid `open` pass with the same `person_ref` is refused. No `revoked_endpoints` table, no `enrollment_log`, no auto-bind feature flag. `RemoveMember` never deletes from `person_refs`. No durable `revoke_endpoint` admin op, and `admin.rs` lacks `fences`/`changes` to wake idle subscribers. `groups.devices` is listed in `PRIVATE_ONLY`. `Login::Managed*` and `Hosted.key` require raw `SoftwareKey` instead of `SpaceSigner`. `joined` is in-memory only in `mousse-spaces-client`. `positions` live only in `client.sqlite`. `spaces-client/src/live.rs` rejects unknown event kinds. |
| **Phone (`mousse-client`)** | `hosted_session` / `hosted_request` (under `MousseNet`, separate from private-server `MousseGroups`) wraps `Profile::open_hosted(&root, endpoint)` inside `context.noBackupFilesDir/mousse-net/.../groups-<endpoint>/` on Android (`MousseNetUniffiBackend.kt`) and backup-excluded `MousseNet/` on iOS (`MousseNetKeys.swift`). Private Groups already use `PlatformSpacesSigner`; `MousseNetKeys` already uses iOS Secure Enclave (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) and Android Keystore / StrongBox. `scripts/prepare-spaces.mjs` pins `mousse-spaces` at `b7686934…`. | No paged `/v1/spaces/list` sync, no read-only discovery listing, no auto-enrollment on open, no `groups.devices` in `contract.ts`, no synced read positions. **Hosted** device keys sit as raw bytes in `client.sqlite` (`PlatformSpacesSigner` lacks create/delete callbacks). `src/ui/groups/native.ts` hardcodes `writable: false` (so `useGroups.ts` rejects `opId` calls like device `revoke` as `offline`) and has no live `groups.changed` emitter; `PhoneNetEngine` holds a blocking `Mutex` on `hosted`. `unlink`/`sign_out_here` leaves `groups-<endpoint>/` on disk. No APNs/FCM push for Groups. |

**Root cause.** Plus already maps every endpoint of a Mousse ID to the same opaque `person_ref` inside a hosted Space, and `space.sqlite` already models one member with many devices. The missing link is **feature-gated automatic device binding on `open`**, **read-only discovery via `/v1/spaces/list`**, and **transactional unlink-to-node revocation**.

### Flows that must work

1. **Second device signs in:** Alice creates or joins "Atlas" on her Mac. She signs in to the same Mousse ID on her Windows PC (or phone). Atlas appears in her Group list via read-only discovery without enrolling yet; opening it creates and persists a fresh local device key and binds it to her existing member record (when the server-side auto-bind flag is enabled). No private key leaves either device, and others still see one "Alice".
2. **Revoke one device:** Alice opens **Group info → Your devices** on her Mac and removes her lost laptop for Atlas. That laptop loses access immediately; her Mac and phone keep working.
3. **Unlink a device from Mousse ID:** Alice removes her lost phone in account settings (dashboard or self-unlink). Plus stops issuing or renewing passes immediately, sends an immediate in-memory `deny` wake, and enqueues a durable `revoke_endpoint` job that revokes device rows, disables runner bots, and cancels pending enrollments in one SQLite transaction. Her other devices keep working.
4. **Last device unlinked (hosted only):** Alice unlinks her only remaining device from her Mousse ID and signs in on a new computer. She regains her existing member and owner role automatically (when auto-bind is enabled).
5. **Private (self-hosted) Group:** No Mousse ID is involved. Existing `groups.devices` pairing with the 12-hex comparison code and offline owner recovery key stay unchanged.
6. **Undo / failure:** If a network call fails mid-enrollment, the client retries safely with the same persisted local key (idempotent by `(person_ref, endpoint_ref)`). If an unlinked device comes back online, its cached passes are dropped and hosted Groups disappear; local drafts for those Groups are cleared.

### Rules that must hold

1. A device's private signing key is generated locally and never copied to another device, Plus, or a renderer/WebView.
2. In a hosted Group, new enrollments never create a second active `member_id` for the same `person_ref` (enforced inside the `IMMEDIATE` admission transaction; `UNIQUE(person_ref)` is created only when existing data has zero active duplicates). Ambiguous legacy `person_ref`s (>1 active member) withhold auto-bind until resolved.
3. Every action signed by a linked device carries both `member_id` (the person) and `deviceKey` (the signing device).
4. Discovering a Group on a new device never logs in, never enrolls, and never grants access to a channel the member is not in or a Space the member was removed from.
5. Revoking a single device (in one Group or via Mousse ID unlink) stops that mapped device from opening sessions, sending commands, or completing pending join approvals, without affecting the member's other devices. Unmapped legacy rows (`endpoint_ref IS NULL`) are reported distinctly and never claimed as revoked per-device until migrated or removed.
6. Removing the **member** from a Group (or leaving) revokes all of that member's devices and disables all of their bots. Member removal is the Group-wide remedy.
7. Revoking a device that is **not** a bot's runner never disables that bot. Revoking the runner device disables that bot immediately and marks it clearly inactive.
8. Owner and admin roles, channel memberships, mutes, and "Who can mention" lists belong to `member_id`, never to one device.
9. Account/user IDs and raw endpoint UUIDs never enter `space.sqlite` or the client protocol; Spaces uses only Plus's opaque `person_ref` and `endpoint_ref`.
10. Private (standalone) Groups keep their current pairing flow and never accept Plus passes.
11. Auto-bind is gated by a server-side feature flag that defaults to **OFF** so schema, revocation, legacy mapping, and duplicate handling ship safely before enrollment turns on.

### Fixed and free

- **Fixed:** One `mousse-spaces` binary and `mousse.spaces.v1` protocol for hosted and private servers; `SpacePass` v1 format stays backward compatible; `docs/GLOSSARY.md` copy rules (no "Mousse Plus" or internal IDs in Group UI).
- **Out of scope for this plan:** End-to-end encryption (operators can already read hosted messages); automatic migration or merging of duplicate member rows; automatic migration of standalone/private Groups to Mousse IDs; copying personal Mousse bots or local `bot-bindings.json` between computers; a "move bot" action; device labels from Plus; syncing unsent drafts across devices; APNs/FCM push notifications.

---

## 2. Rubric

1. **One owner per piece of state**
2. **Rules kept by structure** (schema/type/single module, not caller discipline)
3. **Fits the next two features** without moving a boundary: (a) synced unread/read position across devices, and (b) moving a Space between two Plus hosts (epoch transition)
4. **Parts replaceable or deletable on their own**
5. **No permanent compatibility layer** without a removal slice
6. **Lost-device recovery:** a user who unlinks their only device can recover on a fresh sign-in without an offline recovery key
7. **Key isolation:** no secret key ever crosses the network or sits on Plus
8. **Blast radius of a Plus `api` process compromise:** whether a forged pass alone can silently enroll a rogue device under a member

---

## 3. Options and decision

| Option | Shape | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|---|
| **A. Plus-pass device binding** *(chosen)* | Plus already signs `SpacePass` with `(personRef, endpointRef, deviceKeyHash)`. On `open` (when the server-side auto-bind flag is enabled), if `deviceKey` is unknown and `pass.purpose == "open"`, `mousse-spaces` checks that exactly one active member owns `pass.personRef`, checks `revoked_endpoints` and `devices.endpoint_ref`, and atomically binds `(endpointRef, deviceKey)` to that `member_id` with an audit log entry. Devices are discovered via paged `POST /v1/spaces/list`. | Met | Met | Met | Met | Met | Met | Met | Partly met |
| **B. Account-signed device binding** | Same discovery and storage as A, plus `mousse-spaces` pins `account_keys`, requires the client to attach the `mousse-plus-devices-v1` `DeviceList` and its `MemberStatement`, and verifies a device-key signature from the endpoint's account `identity_key`. | Met | Met | Met | Partly met | Met | Met | Met | Met |
| **C. Sync member secret key** | Encrypt and sync each Group's member private key across the user's devices via Plus or Bridge. | Not met | Not met | Not met | Not met | Met | Not met | Not met | Not met |

**Why A (owner decision #5):** Accepted with explicit acknowledgment that Plus controls enrollment (`active_signer` with its KEK already signs DeviceLists on the Plus API path). Option A records `devices.source = 'account'`, `devices.endpoint_ref`, and an auditable `enrollment_log` row for every enrollment/backfill/revocation. Option B is deferred until there is an authority outside the Plus API process (independent signing or E2EE).

**Why not C:** Breaks key isolation, makes single-device revocation impossible, and still cannot recover when the last device is lost.

---

## 4. Detailed design (Option A + audit trail + safety gates)

```mermaid
flowchart LR
    D2["New Device (PC or Phone)"] -->|"1. POST /v1/spaces/list (read-only)"| Plus["Plus API"]
    D2 -->|"2. On open: POST /v1/spaces/resolve (open, persisted deviceKey)"| Plus
    Plus -->|"SpacePass (personRef, endpointRef, deviceKeyHash)"| D2
    D2 -->|"3. WSS auth(open, pass) signed by deviceKey"| Node["mousse-spaces (managed, flag-gated)"]
    Node -->|"4. check flag, unique active person_ref, not revoked_endpoints; bind + log"| DB["space.sqlite"]
    Plus -.->|"On unlink: deny wake + durable revoke_endpoint"| Node
```

### 4.1 Identity model & auto-bind gate

- **Member = person (Mousse ID).** Inside a hosted Space, one `members.id` corresponds to one Plus `person_ref`.
- **Device = one installation/profile on one computer or phone.** Each device generates its own P-256 key locally — `client.sqlite` on desktop, platform keystore for new phone enrollments (see §4.8) — when the user opens a discovered Group. Private keys are never copied or exported.
- **Server-side feature flag (default OFF):** `mousse-spaces` accepts an explicit auto-bind flag (e.g., `--auto-bind-devices` / `auto_bind_devices: bool`, defaulting to `false`, controlled by Plus host config `PLUS_SPACES_AUTO_BIND_DEVICES`, defaulting to `false`). While OFF, `auth(open, pass)` still persists/backfills `endpoint_ref` on known devices and enforces `revoked_endpoints`, but refuses to bind an unknown `deviceKey`.
- **How Spaces verifies ownership on managed `open`:** After verifying the `SpacePass` signature, issuer, node, boot, epoch, purpose, `deviceKeyHash`, expiry, and in-memory `denials`:
  1. Persist `(endpoint_ref, source)` on **every** creation/join path: carry `endpoint_ref` on `ManagedGrant`, write it in `seed()` on `initialize` (`source='init'`), and carry it through `request_join` → `pending_person_refs` → `Decide` (`source='invite'`). Record an `enrollment_log` row for each action.
  2. Look up `devices.pub = deviceKey`.
     - If **found and `!revoked`** and member is active: reject if `pass.endpoint_ref` is in `revoked_endpoints`; require `devices.endpoint_ref == pass.endpoint_ref` when set; atomically backfill `devices.endpoint_ref = pass.endpoint_ref` when `NULL` (refusing if that `endpoint_ref` is already bound to another row, and logging `'backfill'`). Open as today.
     - If **found and `revoked`**: refuse (`Denied`) **without** calling `bind_managed_device` (preserving `m.store.departed(grant)` so departed devices can still read their departure receipt). A revoked key never re-enrolls.
  3. If **not found** and `pass.purpose == "open"`:
     - If the server-side auto-bind flag is **OFF**, refuse (`Denied`).
     - If `pass.endpoint_ref` exists in `revoked_endpoints`, refuse (`Denied`).
     - Look up **all active** members in `person_refs` matching `pass.person_ref`.
       - If **0** active members: refuse (`Denied`).
       - If **>1** active members (**ambiguous legacy duplicate**): withhold auto-bind and refuse (`Denied`) — owner decision #1. Never guess which role/channel set to inherit.
     - If **any** row in `devices` — active **or revoked** — already holds `pass.endpoint_ref`, refuse (`Denied`) — owner decision #2. Reinstall on the same linked endpoint is refused; an authorized relink (unlink then link again) assigns a new `endpoint_id` / `endpoint_ref` and is treated as a new device. Member removal is the Group-wide remedy.
     - Enforce per-member active-device cap (64, matching `ACCOUNT_MEMBERS_MAX`), and exempt bounded `bind_managed_device` from `max_bytes` / `read_only` checks so a full Group never locks out a member's own device.
     - In one `IMMEDIATE` transaction: insert `devices(id, member_id, pub, revoked=0, endpoint_ref, source='account', added_at)` and append an `enrollment_log(event='bind', space_device_id, member_id, endpoint_ref, source='account', created_at)` row. Do **not** bump `space.revision`.
- **What other members see:** `members` holds one row per person (`display`, `role`). `messages` stores `(member, author)` where `member` is `member_id`. Others always see one person.

### 4.2 Legacy devices without `endpoint_ref` mapping

Existing pre-rollout `devices` rows have `endpoint_ref IS NULL`, and Plus's `plus.space_endpoint_refs` records only the endpoint without the Group device key. Therefore, an offline legacy device **cannot** be matched by backfill-on-open.
- **Policy:** Per-device revocation is promised only for mapped devices (`endpoint_ref IS NOT NULL`). Legacy unmapped memberships continue working as today and backfill `endpoint_ref` on their next authenticated `open`.
- **Distinct outcome on unlink:** `revoke_endpoint` returns `{ revoked_devices, canceled_requests, disabled_bots, unmapped_legacy_devices, already_revoked }` (or structured equivalent). When `unmapped_legacy_devices > 0`, Plus records that outcome separately (`unresolved_legacy`) rather than pretending the revocation fully succeeded. Unmapped devices that remain offline must be removed via member removal (Group-wide remedy) or explicit recovery/re-enrollment.
- **Tests:** Include an upgrade fixture with an offline legacy bot runner verifying that `revoke_endpoint` reports the unmapped legacy row distinctly and does not silently falsely mark it resolved.

### 4.3 Discovery, Your devices, revocation, and unlink

- **Read-only discovery (no enroll on list):**
  - Desktop (`ManagedHosted`, notified via `EnginePlus` link-change callback calling `HostedGroups.provision()` on a fresh second computer) and phone (`PhoneNetEngine`) call paged `POST /v1/spaces/list` on startup, link changes, `onForeground` (phone), and manual refresh. Filter strictly to `state === 'active'`.
  - Plus's `/v1/spaces/list` returns ID, state, epoch, owned (and optionally display name if added or shown with a clean fallback until opened — verify in `mousse-plus` before Slice 4).
  - Store discovered-only rows in `discovered_hosted(space, state, epoch, owned, name, secret NULL, updated_at)` in `client.sqlite`. **`groups.list` returns discovered-only rows without calling authenticated login or generating/enrolling a key.**
  - Create and persist the local device key **on explicit `open`**, reusing the exact same persisted key on retry after ambiguous failures (network timeout, lost response).
  - Distinguish terminal node login denial (`access_denied` / `revoked`) from `pass_required` so clients drop only confirmed-terminal bindings rather than mistaking transient errors for removal.
  - Reconcile absence (prune discovered rows no longer in `/v1/spaces/list`) **only after a complete, current-link page scan**. Tag sync and pass replies with the link generation number (`linkGeneration`), discard stale responses after unlink or account switch, and preserve established bindings and drafts across partial refresh failures.
  - Suppress recently left/deleted Spaces for a short window (covering the 15 s `Host::reconcile` roster poll lag). Allow re-joining a Space whose old binding was left/removed (`join/managed.rs:26`).
- **Listing "Your devices" (owner decision #4):**
  - Remove `"groups.devices"` from `PRIVATE_ONLY` and `!profile.private` rejection in `mousse-spaces-client`, while keeping `Add`/`Approve` strictly rejected on hosted bindings and `ManagedStore`. Call `self.ready().await?` in `Client::devices()`.
  - Show short ID + `addedAt` (date added) + `current` flag for v1 (no Plus device-label lookup in v1). Gate `addedAt` on a `hello` feature flag so older `spaces-client` decoders (`d.finish()?`) never break.
- **Revoking one device inside a Group:** Sets `devices.revoked = 1`, records `enrollment_log`, runs `disable_orphans`, and drops open live sessions for that device. Keeps `devices.endpoint_ref` on the revoked row so reinstall on the same endpoint is refused.
- **Removing/unlinking a device from Mousse ID (atomic + pending-enrollment safe):**
  1. In the same Postgres transaction as `mark_unlinked` / `close_account_in`, enqueue `plus.space_endpoint_revocations(space_id, endpoint_ref, created_at)` via a `SECURITY DEFINER` SQL function (granted in `deploy/postgres/runtime-grants.sql`).
  2. Keep the existing `local_denials` + `deny` path as the best-effort immediate wake and startup barrier. Drain durable `revoke_endpoint` jobs **independently** of an all-denials-acked result (so `DENY_MAX = 4096` or a RAM deny rejection never starves durable revocation). Expose queue age, failure count, and unresolved-legacy counts in host status/logs.
  3. On `mousse-spaces`, `revoke_endpoint` runs in **one `IMMEDIATE` transaction** using the **same per-Group write fence** as command revocations (so prepared replies cannot outlive revocation):
     - Insert `endpoint_ref` into `revoked_endpoints(endpoint_ref PRIMARY KEY, revoked_at)`.
     - Set `devices.revoked = 1` where `endpoint_ref = ?`.
     - Run `disable_orphans` (disabling runner bots).
     - Cancel/delete pending join requests for that `endpoint_ref` (`pending_person_refs` / `requests`).
     - Append `enrollment_log` row(s).
     - Wake idle subscribers via `fences`/`changes` wired into `admin.rs`.
  4. Guard `request_join` and `Decide` against `revoked_endpoints` inside their admission transaction so an enrollment requested before unlink and approved after unlink is rejected.
  5. Distinguish terminal purge (`space_purged` / `not_found` from `retire_space`) from missing/locked/unavailable database (retry!). Mark queued rows done on confirm or terminal purge; clear in `plus.retire_space`.
- **Last-device rule (hosted only):** Keep refusing revoking the owner's last active device on standalone Groups and in-Group self-revocation. Allow `revoke_endpoint` (from Plus unlink) to revoke even the owner's last device: `members.role = 'owner'`, `active = 1`, and `person_refs` stay intact so a newly linked device recovers ownership.
- **Actual unlink cutoff guarantee (documented explicitly):**
  - Plus stops issuing and renewing passes **immediately** when the unlink transaction commits (`e.unlinked_at IS NULL`).
  - When the host receives the wake, in-memory `deny` cuts off open sessions within seconds.
  - **If the host misses the wake or hits a node/admin fault**, existing sessions continue until pass/lease expiry (**≤ 300 s** pass TTL / **45 s** host lease — verify exact constants in `mousse-plus` and `mousse-spaces`), and durable bot/invite cleanup finishes once the queued `revoke_endpoint` job drains.
- **Leaving / removal & rejoin:** `RemoveMember` deletes the member's `person_refs` row (matching `DeleteGroup`) and `member_reads` rows. `Decide` / `record_person` explicitly checks for an active duplicate `person_ref` inside the `IMMEDIATE` transaction and returns `Policy::Denied` (never a raw SQLite constraint error).
- **Client behavior on unlink / sign-out:** Desktop (`EnginePlus` → `ManagedHosted` → `groups.hosted.clear`) and phone (`unlink` / `sign_out_here` in `native/mousse-phone-net/src/plus.rs`) drop in-memory passes, close hosted live streams, increment `linkGeneration`, hide hosted Groups, and delete hosted rows/drafts from `client.sqlite` and `groups-<endpoint>/` + hosted keystore aliases (leaving standalone Groups untouched).

### 4.4 Messages, history, read state, and drafts

- **History & signing:** Same as before — a newly linked device reads allowed channels for its `member_id`, and every message is signed by the sending device's own key (`messages.author = devices.pub`, `messages.member = member_id`).
- **Initial unread on a new device (owner decision #3):** Seed local `positions` at the **first observed channel head** without publishing that baseline to the member's synced read position on other devices.
- **Synced read positions (Slice 9, separate from first membership release):**
  - Lazy `member_reads(member_id, channel_id, seq, PRIMARY KEY (member_id, channel_id))` in `space.sqlite`, monotonic, clamped to `retention::head`. Deleted on `RemoveMember` / `DeleteGroup`.
  - Add `read.advance(channelId, seq)` (allowlisted, exempt from `read_only`/`max_bytes`, no Group `revision` bump), optional `maxRead` in `channel.list` / `channel.info`, and private per-`(group, member)` `read(channelId, maxRead)` live event.
  - **Bidirectional capability negotiation:** Server advertises `FEATURE_READ_SYNC = "read-sync"` safely (preserving strict old challenge decoders!) and client sends `FEATURE_READ_SYNC` in `hello`.
    - Server emits `"read"` events **only** to clients declaring `read-sync`.
    - Client sends `read.advance` **only** when the server positively advertises `read-sync`, falling back to local `positions` against older servers (never closing the socket on unknown frame kinds).
    - Test both upgrade directions (new client + old server, old client + new server) and server rollback.
  - Update desktop's strict `exact(...)` schemas in `src/mms/groups/validation.ts` for optional new fields and `groups.changed` shapes.
- **Drafts:** Local per window/profile/channel (not synced).

### 4.5 Bots (owner decision #6)

- `bots.owner` stays on `member_id`; `bots.runner` stays on the specific `devices.id`. Bot private keys stay on the runner.
- When the runner device is revoked or unlinked, `disable_orphans` disables the bot immediately. Show the bot as **inactive** clearly in the UI; moving it requires deliberate re-registration with a fresh key (no "move bot" action in v1).
- Unlinking a non-runner device leaves the bot online and untouched.

### 4.6 Roles, permissions, invites, and former-creator fix

- Roles (`owner`, `admin`, `member`), `adminsOnly`, and `channel_members` live on `member_id`. Linking a second device never consumes another seat.
- **Former-creator fix across ALL three paths (`list`, `open`, `join`):** After `owner.transfer` + former owner leaving, `plus.list_spaces`, `resolve_space_pass` (`open`), AND invite `join` resolution (`0035_space_join_pass.sql`, `0042_hosted_lifecycle.sql`) must use the same roster/bootstrap distinction (dropping unconditional `creator_user_id` match once transferred/roster-populated), while preserving the narrow old-key departure-receipt path on `open` (`dispatch.rs:971-976`). Test: `transfer → leave → receipt retry → re-invite`.
- **Already-a-member invite redemption:** Falls back to `/v1/spaces/list` + `open` when Plus returns `conflict` on `join`.

### 4.7 Migration and duplicate memberships (owner decision #1)

- Keep existing duplicate `member_id` rows and their signed `messages.signed` envelopes untouched. No merge tool in v1.
- Migration cleans `person_refs` rows belonging to `active = 0` members.
- **Do NOT crash migration on active duplicates:** Check whether any `person_ref` has `COUNT(*) > 1` among active members. Create `CREATE UNIQUE INDEX IF NOT EXISTS ...` **only** when zero active duplicates exist. Regardless of index presence, every admission (`Decide`, `record_person`, `bind_managed_device`) enforces uniqueness inside its `IMMEDIATE` transaction, and `bind_managed_device` refuses/pauses auto-bind on ambiguous `person_ref`s (>1 active member).

### 4.8 Phone (iOS and Android) as a first-class device (owner decision on legacy keys)

- **Key storage and backup protection:** Android already uses `context.noBackupFilesDir/mousse-net/.../groups-<endpoint>/`; iOS uses backup-excluded `MousseNet/`.
- **Existing phone keys survive the rollout (grandfathering):** Existing created, joined, and pending Groups keep their current 32-byte software secret in `client.sqlite` and continue using the software signer. **Only new enrollments** use the platform keystore (iOS Secure Enclave `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, Android Keystore / StrongBox) once alias-capable `mousse-spaces` is pinned (Slices 7a → 7b). Test upgrade with one created, one joined, and one pending Group.
- **Background and push limits:** Foreground-only live updates in v1 (refresh `/v1/spaces/list`, renew passes, catch up on `onForeground`). On unlink/sign-out, delete `groups-<endpoint>/` and hosted keystore aliases.
- **UI & plugin wiring:** Add `groups.devices` (`list`/`revoke`) to `src/ui/groups/contract.ts`, remove `writable: false` hardcode in `src/ui/groups/native.ts` (so `useGroups.ts` permits `opId` revoke), add non-blocking watch / `groups.changed` emission (never holding the blocking `hosted` `Mutex` across network I/O).

---

## 5. Rollout slices (small PRs, in dependency order)

Server-side auto-bind feature flag stays **OFF** across all slices until reviews and final sign-off complete.

| # | Repo | PR goal | Depends on | Verification |
|---|---|---|---|---|
| 1 | `mousse-spaces` | **Schema, `endpoint_ref` tracking, `enrollment_log`, and flag-gated `bind_managed_device`:** add `endpoint_ref`/`source`/`added_at` to `devices`, `revoked_endpoints`, `enrollment_log`; carry `endpoint_ref` on `ManagedGrant` (`init`/`invite`/backfill-on-`open`); add `auto_bind_devices` flag (default `false`); refuse revoked keys, revoked/active `endpoint_ref` (reinstall), and ambiguous duplicate `person_ref`s; per-member cap; exempt from `max_bytes`/`read_only`; no `space.revision` bump. | — | `spaces-store` & `mousse-spaces` tests covering flag OFF vs ON, second `open`, reinstall refusal, backfill, ambiguous duplicate refusal, cap, standalone isolation. |
| 2 | `mousse-spaces` | **Transactional `revoke_endpoint` + pending-enrollment guard + owner last-device recovery:** admin `revoke_endpoint` under the per-Group write fence inserts `revoked_endpoints`, revokes matching `devices`, disables runner bots, cancels pending join requests, logs to `enrollment_log`, returns distinct `unmapped_legacy_devices` count, permits revoking owner's last device, and wakes idle subscribers; guard `request_join`/`Decide` against `revoked_endpoints`; distinguish terminal purge from unavailable DB. | 1 | `admin_socket` & `managed_roundtrip` tests: both serial orders vs `Decide`, lost-ACK retry, offline legacy bot runner fixture, owner last-device recovery, fence ordering. |
| 3 | `mousse-spaces` | **Clean `person_refs` on removal + safe duplicate guard:** delete `person_refs` in `RemoveMember`, clean inactive rows, create `UNIQUE(person_ref)` only when zero active duplicates exist, reject new duplicate active `person_ref` in `Decide`/`record_person` with `Policy::Denied` inside `IMMEDIATE` tx. | 1 | `spaces-store` tests including active-duplicate migration fixture (does not crash), leave/rejoin, duplicate admission refused with `Denied`. |
| 4 | `mousse-plus` | **Durable unlink revocation queue, feature flag config, and former-creator fix (`list`/`open`/`join`):** migration (`space_endpoint_revocations` + `SECURITY DEFINER` helpers + `runtime-grants.sql`); enqueue in `unlink.rs`; drain asynchronously and independently of `all_denials_acked` (handling `unresolved_legacy` and `retire_space` purge); expose `PLUS_SPACES_AUTO_BIND_DEVICES` (default `false`); fix `creator_user_id` across `list_spaces`, `resolve_space_pass` (`open`), and `join` while keeping departure receipt path; bump `space-host/prepare.sh` pin. | 2 | Postgres tests: atomic enqueue, drain via `revoke_endpoint`, purge cleanup, `DENY_MAX` independence, `transfer → leave → receipt retry → re-invite`, flag default OFF. |
| 5 | `mousse-spaces` | **Hosted `groups.devices`, read-only discovery, and sign-out clear:** remove `groups.devices` from `PRIVATE_ONLY` (structurally block `Add`/`Approve` on hosted); `self.ready().await?` in `Client::devices()`; gate `addedAt` behind `hello` flag; durable `discovered_hosted` table; `groups.list` shows discovered-only rows without login; create/persist key on explicit `open` with same-key retry; distinct terminal login denial error; `groups.hosted.sync` (complete-scan reconciliation) / `groups.hosted.clear`; allow re-join after leave. | 1, 2 | `mousse-spaces-client` tests: discovery lists without login/enroll, open binds & retries with same key, terminal denial vs `pass_required`, devices list/revoke (no Add/Approve), clear on unlink. |
| 6 | `mousse` | **Desktop discovery, link-generation guard, and Your devices UI:** bump `SPACES_COMMIT`; wire `EnginePlus` link-change callback (with `linkGeneration`) to `ManagedHosted`; paged `/v1/spaces/list` → `groups.hosted.sync` & `groups.hosted.clear`; relax `validation.ts` strict schemas; enable `GroupDevices.tsx` (`list`/`revoke`, short ID + date added) for hosted Groups; clearly show inactive bot runner state. | 4, 5 | Focused tests for `ManagedHosted`, `linkGeneration` stale discard, `validation`, `GroupDevices`, inactive bot UI. |
| 7a | `mousse-spaces` | **`SpaceSigner` support for managed auth:** allow `Login::Managed*` / `open_managed_with_signer` / `Hosted` to accept `SpaceSigner` and alias-based key rows alongside grandfathered 32-byte software secrets in `client.sqlite`. | 5 | `spaces-core`, `spaces-client`, `mousse-spaces-client` tests with mock `SpaceSigner` and legacy software-key coexistence (created, joined, pending). |
| 7b | `mousse-client` | **Phone keystore signer for new enrollments + unlink cleanup:** add create/delete callbacks to `PlatformSpacesSigner`; keep existing created/joined/pending Groups on software keys and generate keystore keys (iOS Secure Enclave / Android Keystore) only for new enrollments; delete `groups-<endpoint>/` and keystore aliases on unlink/sign-out. | 7a | `cargo test --locked spaces::tests` + upgrade test with one created, one joined, one pending Group. |
| 8 | `mousse-client` | **Phone discovery, foreground watch, and Your devices UI:** bump `scripts/prepare-spaces.mjs` pin; wire paged `/v1/spaces/list` with `linkGeneration` guard, read-only discovery, enroll-on-open; add `groups.devices` (`list`/`revoke`) to `contract.ts` and remove `writable: false` hardcode in `native.ts`; non-blocking watch / `groups.changed`; refresh on sign-in and `onForeground`. | 4, 5, 7b | Rust + phone UI tests; build Android RC (and iOS if credentials permit). |
| 9 | `mousse-spaces` → `mousse` & `mousse-client` | **Bidirectionally negotiated synced read positions:** lazy `member_reads`, `read.advance` (exempt from `read_only`/`max_bytes`, clamped to `retention::head`), private per-`(group, member)` `"read"` event, mutual `FEATURE_READ_SYNC` negotiation (safe challenge decoding, local fallback when server lacks capability), seed new device at first observed head without advancing shared read position. | 5 | Roundtrip + upgrade-matrix tests (new/old in both directions + rollback); unread syncs across devices without leaking to other members. |
| 10 | E2E | **End-to-end multi-device suite:** two desktop profiles + one phone-equivalent client under one Mousse ID against a local Plus + Spaces node (with flag explicitly ON in the test harness only): discover → open as same member → post → read sync → revoke one device while others continue → unlink cuts off across Groups → reinstall refused. | 1–9 | Executed E2E test suite passing locally with evidence reported. |

---

## 6. Owner decisions recorded

1. **Duplicate memberships:** Keep signed history; no merge tool in v1; pause auto-bind for ambiguous `person_ref`s; uniqueness must not break on existing active duplicates.
2. **Reinstall:** Refuse replacement key on already-bound endpoint; authorized relink (unlink then link again) is treated as a new device; member removal is the Group-wide remedy.
3. **Unread on a new device:** Start at the first observed channel head without advancing the shared read position on other devices.
4. **Device names in "Your devices":** Short ID + date added for v1.
5. **Plus trust:** Option A (Plus-pass binding) with auditable enrollment trail (`devices.source = 'account'` + `enrollment_log`); stronger independent signing deferred.
6. **Bot whose runner device is unlinked:** Show it as inactive; moving it requires deliberate re-registration with a fresh key (no "move bot" action in v1).
