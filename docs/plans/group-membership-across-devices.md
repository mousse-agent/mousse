# Group membership across devices (Mousse ID)

**Status:** Draft design plan for review (updated after Gemini Neon review) · **Level:** 3 (protocol, storage, and trust boundary across four repos) · **No code changes in this PR**

**Baseline read:** desktop `origin/master` (`11c148a5e`; reviewed against `3ae2ae518`), `mousse-spaces` (`fac8bb3`), `mousse-plus` (`88fd1cd`), and `mousse-client` (`5e13da2`). Related work: desktop [#3287](https://github.com/mousse-agent/mousse/issues/3287), [#3397](https://github.com/mousse-agent/mousse/issues/3397), and `mousse-plus/docs/next-gen-mousse-spaces.md`.

---

## 1. Problem and current state

Today, a hosted Group belongs to **one local device key**, not to the person's Mousse ID. If someone creates or joins a hosted Group on their laptop and signs in to the same Mousse ID on a second computer or phone, that Group does not appear, and they cannot open it without enrolling separately.

### Verified today (what already exists vs. what is missing)

| Layer | What exists on the default branch | What is missing |
|---|---|---|
| **Desktop (`mousse`)** | Retired `hosted.json` / `hosted-keys.json` (issue #3287 D3d). Keeps `groups/profile.json` (public issuer keys), `groups/managed.json` (creation journal), `groups/bot-bindings.json` (local bot mapping and `allowed` member IDs), and `groups/client.sqlite` (device and bot secret keys, drafts, local `positions`). `groups.devices` is already a regular `GroupMethod` in `validation.ts` (`MANAGED_OPS` holds internal MMS-only ops). `GroupDevices.tsx` works for private servers only. | Never calls paged `POST /v1/spaces/list` (only `{2: "usage"}`). `EnginePlus` (`netEngine/plus.ts`) does not notify `ManagedHosted` on link change. `validation.ts` uses strict `exact(...)` schemas and `GroupService.ts` kills the child on unknown fields or event shapes. |
| **Plus (`mousse-plus`)** | Account key chain (`GET /v1/account/keys`), signed member statements (`POST /v1/account/member`), and signed device lists (`POST /v1/account/devices`). Per-Space opaque `person_ref` (`plus.space_person_refs`, one per user+Space) and `endpoint_ref` (`plus.space_endpoint_refs`, one per endpoint+Space). `plus.space_members` and `plus.space_bots` fed by `report_space_roster` (`Host::reconcile` polls every 15 s). Paged `POST /v1/spaces/list` and `POST /v1/spaces/resolve` already work for **any** linked endpoint of the owner or a reported member. `api/unlink.rs`, `http/device_unlink.rs`, and `http/account_delete.rs` already wake `Host::send_denials()` and `Supervisor::held` for immediate in-memory `deny`. | No durable `revoke_endpoint` path in `space.sqlite` (in-memory `deny` alone is capped at `DENY_MAX = 4096` and cannot persist revocations across restarts or purge). After `owner.transfer` + creator leave, `plus.list_spaces` and `resolve_space_pass` still match `creator_user_id`. No device label lookup for a member's own endpoints. |
| **Spaces (`mousse-spaces`)** | `space.sqlite` already supports multiple devices per member (`devices(id, member_id, pub, revoked)`), `person_refs(member_id, person_ref)`, `messages(member, author)`, member-scoped `channel_members`, `channel_mutes`, and `role`. `bots` separates `owner` from `runner`. Admin socket already has `deny`/`undeny` by `endpoint_ref` checked on every request (`dispatch.rs`). Private servers already have `groups.devices` (`list`, `approve`, `revoke`, `add`). | `Session::principal` only matches `devices.pub = deviceKey`; a second endpoint holding a valid `open` pass with the same `person_ref` is refused. `RemoveMember` never deletes from `person_refs`. No durable `revoke_endpoint` admin op, and `admin.rs` lacks `fences`/`changes` to wake idle subscribers. `groups.devices` is listed in `PRIVATE_ONLY`. `Login::Managed*` and `Hosted.key` require raw `SoftwareKey` instead of `SpaceSigner`. `joined` is in-memory only in `mousse-spaces-client`. `positions` live only in `client.sqlite`. `spaces-client/src/live.rs` rejects unknown event kinds. |
| **Phone (`mousse-client`)** | `hosted_session` / `hosted_request` (under `MousseNet`, separate from private-server `MousseGroups`) wraps `Profile::open_hosted(&root, endpoint)` inside `context.noBackupFilesDir/mousse-net/.../groups-<endpoint>/` on Android (`MousseNetUniffiBackend.kt`) and backup-excluded `MousseNet/` on iOS (`MousseNetKeys.swift`). Private Groups already use `PlatformSpacesSigner`; `MousseNetKeys` already uses iOS Secure Enclave (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) and Android Keystore / StrongBox. `scripts/prepare-spaces.mjs` pins `mousse-spaces` at `e1205daf…`. | No paged `/v1/spaces/list` sync, no auto-enrollment, no `groups.devices` in `contract.ts`, no synced read positions. **Hosted** device keys sit as raw bytes in `client.sqlite` (`PlatformSpacesSigner` lacks create/delete callbacks). `src/ui/groups/native.ts` hardcodes `writable: false` (so `useGroups.ts` rejects `opId` calls like device `revoke` as `offline`) and has no live `groups.changed` emitter; `PhoneNetEngine` holds a blocking `Mutex` on `hosted`. `unlink`/`sign_out_here` leaves `groups-<endpoint>/` on disk. No APNs/FCM push for Groups. |

**Root cause.** Plus already maps every endpoint of a Mousse ID to the same opaque `person_ref` inside a hosted Space, and `space.sqlite` already models one member with many devices. The missing link is **automatic device binding on `open`**, **discovery via `/v1/spaces/list`**, and **unlink-to-node revocation**.

### Flows that must work

1. **Second device signs in:** Alice creates or joins "Atlas" on her Mac. She signs in to the same Mousse ID on her Windows PC (or phone). Atlas appears automatically; opening it binds a fresh local device key to her existing member record. No private key leaves either device, and others still see one "Alice".
2. **Revoke one device:** Alice opens **Group info → Your devices** on her Mac and removes her lost laptop for Atlas. That laptop loses access immediately; her Mac and phone keep working.
3. **Unlink a device from Mousse ID:** Alice removes her lost phone in account settings (dashboard or self-unlink). Plus immediately cuts off that endpoint's access across every hosted Group and asks the host to revoke its device rows durably. Her other devices keep working.
4. **Last device unlinked (hosted only):** Alice unlinks her only remaining device from her Mousse ID and signs in on a new computer. She regains her existing member and owner role automatically.
5. **Private (self-hosted) Group:** No Mousse ID is involved. Existing `groups.devices` pairing with the 12-hex comparison code and offline owner recovery key stay unchanged.
6. **Undo / failure:** If a network call fails mid-enrollment, the client retries safely with the same local key (idempotent by `(person_ref, endpoint_ref)`). If an unlinked device comes back online, its cached passes are dropped and hosted Groups disappear; local drafts for those Groups are cleared.

### Rules that must hold

1. A device's private signing key is generated locally and never copied to another device, Plus, or a renderer/WebView.
2. In a hosted Group, every active Mousse ID maps to at most **one** active `member_id` (enforced by a unique index on `person_refs.person_ref` after migration).
3. Every action signed by a linked device carries both `member_id` (the person) and `deviceKey` (the signing device).
4. Discovering a Group on a new device never grants access to a channel the member is not in, nor to a Space the member was removed from.
5. Revoking a single device (in one Group or via Mousse ID unlink) stops that device from opening sessions or sending commands immediately, without affecting the member's other devices.
6. Removing the **member** from a Group (or leaving) revokes all of that member's devices and disables all of their bots.
7. Revoking a device that is **not** a bot's runner never disables that bot. Revoking the runner device disables that bot immediately.
8. Owner and admin roles, channel memberships, mutes, and "Who can mention" lists belong to `member_id`, never to one device.
9. Account/user IDs and raw endpoint UUIDs never enter `space.sqlite` or the client protocol; Spaces uses only Plus's opaque `person_ref` and `endpoint_ref`.
10. Private (standalone) Groups keep their current pairing flow and never accept Plus passes.

### Fixed and free

- **Fixed:** One `mousse-spaces` binary and `mousse.spaces.v1` protocol for hosted and private servers; `SpacePass` v1 format stays backward compatible (no breaking change to existing `open`, `initialize`, `join`, or `bot` passes); `docs/GLOSSARY.md` copy rules (no "Mousse Plus" or internal IDs in Group UI).
- **Out of scope for this plan:** End-to-end encryption (operators can already read hosted messages); automatic migration of standalone/private Groups to Mousse IDs; copying personal Mousse bots or local `bot-bindings.json` between computers; syncing unsent drafts across devices.

---

## 2. Rubric

Every option is graded on the five standard criteria plus three for this problem:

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
| **A. Plus-pass device binding** *(recommended base)* | Plus already signs `SpacePass` with `(personRef, endpointRef, deviceKeyHash)`. On `open`, if `deviceKey` is unknown and `pass.purpose == "open"`, `mousse-spaces` checks that an active member owns `pass.personRef`, checks the endpoint is not denied, and atomically binds `(endpointRef, deviceKey)` to that `member_id`. Devices are discovered via paged `POST /v1/spaces/list`. | Met | Met | Met | Met | Met | Met | Met | Partly met |
| **B. Account-signed device binding** | Same discovery and storage as A, plus `mousse-spaces` pins `account_keys`, requires the client to attach the `mousse-plus-devices-v1` `DeviceList` and its `MemberStatement`, and verifies a device-key signature from the endpoint's account `identity_key`. | Met | Met | Met | Partly met | Met | Met | Met | Met |
| **C. Sync member secret key** | Encrypt and sync each Group's member private key across the user's devices via Plus or Bridge. | Not met | Not met | Not met | Not met | Met | Not met | Not met | Not met |

**Why not C:** Breaks key isolation, makes single-device revocation impossible (rotating a shared key cuts off every device), and still cannot recover when the last device is lost.

**Why A over B for this release (with B noted as a later hardening seam):**
- In the current hosted architecture, Plus **already** operates the co-located `mousse-spaces` host and controls `person_ref`, `space_members`, and `resolve_space_access`. Operators can already read messages (`docs/next-gen-mousse-spaces.md` §1).
- Option B adds a second trust chain (`account_keys` pinning and rotation inside `mousse-spaces`), new wire fields on `auth`, phone keystore wiring for `identity_key` signatures, and cross-service coordination — while still trusting the co-located host operator and `PLUS_ACCOUNT_KEK_FILE`.
- Option A reuses **every** primitive already built in `mousse-plus` and `mousse-spaces` (`person_ref`, `endpoint_ref`, `denials`, `space_members`, `list_spaces`, `SpacePass` v1) with the smallest diff.
- **Graft from B:** Record `devices.endpoint_ref` and `devices.source ('invite' | 'account' | 'approval' | 'init')` on every device row, and keep the auto-enrollment gate in one small helper in `spaces-store` (`bind_managed_device`). If hosted Spaces ever moves off the co-located host or adds E2EE, Option B plugs directly into that single function without changing storage or client discovery.

---

## 4. Detailed design (Option A + graft)

```mermaid
flowchart LR
    D2["New Device (PC or Phone)"] -->|"1. POST /v1/spaces/list"| Plus["Plus API"]
    D2 -->|"2. POST /v1/spaces/resolve (open, fresh deviceKey)"| Plus
    Plus -->|"SpacePass (personRef, endpointRef, deviceKeyHash)"| D2
    D2 -->|"3. WSS auth(open, pass) signed by deviceKey"| Node["mousse-spaces (managed)"]
    Node -->|"4. lookup person_refs -> member_id; insert devices row"| DB["space.sqlite"]
    Plus -.->|"On unlink: admin deny + revoke_endpoint"| Node
```

### 4.1 Identity model

- **Member = person (Mousse ID).** Inside a hosted Space, one `members.id` corresponds to one Plus `person_ref` (which Plus assigns stably per `(user_id, space_id)`).
- **Device = one installation/profile on one computer or phone.** Each device generates its own P-256 key locally — `client.sqlite` on desktop, and platform keystore on phone (see §4.8) — the first time it opens a discovered Group. Private keys are never copied or exported.
- **How Spaces verifies ownership:** On a managed `open` session, after verifying the `SpacePass` signature, issuer, node, boot, epoch, purpose, `deviceKeyHash`, expiry, and `denials`:
  1. Look up `devices.pub = deviceKey`. If found and `!revoked` and the member is active: require `devices.endpoint_ref` to match `pass.endpoint_ref` when set, backfill `devices.endpoint_ref = pass.endpoint_ref` when `NULL` (legacy pre-Slice-1 rows), and open as today.
  2. If `devices.pub` is **found and `revoked`**, refuse (`Denied`). A revoked key never re-enrolls.
  3. If `devices.pub` is **not found** and `pass.purpose == "open"`, look up the active member in `person_refs` matching `pass.person_ref` (ordering deterministically by role `owner > admin > member`, then `rowid`, in case legacy duplicates exist before Slice 3).
     - If none exists, refuse (`Denied`).
     - If **any** row in `devices` — active **or revoked** — already holds `pass.endpoint_ref`, refuse (`Denied`). This prevents an in-Group-revoked device that is still linked to Mousse ID from minting a fresh key and sneaking back in (only unlinking and re-linking the endpoint creates a new `endpoint_ref`). *(Caveat: a pre-Slice-1 device revoked before its next authenticated `open` backfills `endpoint_ref` still has `NULL`, so it could bind once until unlinked from Mousse ID.)*
     - Enforce a per-member active-device cap (e.g., 64, matching `ACCOUNT_MEMBERS_MAX`) to bound storage, and exempt automatic `bind_managed_device` from `max_bytes` / `read_only` checks so a full Group never locks out a member's own laptop or phone (today `usage_v1.sql` charges `98 * count(*) FROM devices`).
     - Otherwise, insert a new row in `devices(id, member_id, pub, revoked=0, endpoint_ref, source='account', added_at)` in one `IMMEDIATE` transaction. Do **not** bump `space.revision` (so opening a Group on a second device never causes spurious `stale_revision` errors for other members; `auth` does not wake subscribers, and `roster_seq` does not change because Plus tracks `person_ref`, not per-device rows).
- **What other members see:** `members` holds one row per person (`display`, `role`). `messages` stores `(member, author)` where `member` is `member_id`. The roster, chat bubbles, mentions, and "Who can mention" lists show **one "Aen"**, never one per device.

### 4.2 Adding, removing, and unlinking devices

- **Adding a device (automatic):** When signed in to a Mousse ID, desktop (`ManagedHosted`, notified via `EnginePlus` link-change callback) and phone (`PhoneNetEngine`) call paged `POST /v1/spaces/list` on startup, on account link changes, on `onForeground` (phone), and on manual refresh. Any active Space not yet in `client.sqlite` is enrolled durably in a new `hosted_discovered` table (not the in-memory `joined` flag) with a fresh P-256 key, via internal `groups.hosted.sync` / `groups.hosted.clear` ops. Opening it fetches an `open` pass and auto-binds the device on the node. Note: `Host::reconcile` polls rosters every 15 s, so a newly joined member's second device may see up to ~15 s discovery lag.
- **Listing "Your devices":** Remove `"groups.devices"` from `PRIVATE_ONLY` in `mousse-spaces-client`, while keeping `Add`/`Approve` strictly rejected on hosted bindings and `ManagedStore`. Expose `list` and `revoke` only on hosted Groups, showing the current device (`current: true`) and other active devices (short fingerprint / `addedAt`, plus optional label — see §4.7).
- **Revoking one device inside a Group:** Sets `devices.revoked = 1` for that `device_id` in that Space only, calls `disable_orphans` (disabling bots whose `runner` is that device), and drops open live sessions for that device. That device remains signed in to Mousse ID and keeps access to other Groups. Because `devices.endpoint_ref` stays on the revoked row, it cannot auto-bind a fresh key to bypass the revocation.
- **Removing/unlinking a device from Mousse ID:** Plus (`api/unlink.rs`, `http/device_unlink.rs`, `http/account_delete.rs`) **already** deletes tokens, bumps `account_devices`, forgets shared approvals, and wakes `Host::send_denials()` / `Supervisor::held` for immediate in-memory `deny`. Add the **durable** half:
  1. In the same Postgres transaction as `mark_unlinked` / `close_account_in`, enqueue `plus.space_endpoint_revocations(space_id, endpoint_ref, created_at)` for every row in `plus.space_endpoint_refs` belonging to that `endpoint_id`.
  2. The co-located host supervisor drains the queue by calling a new `revoke_endpoint` admin op (which sets `devices.revoked = 1` durably in `space.sqlite`, runs `disable_orphans`, and wakes idle subscribers via `fences`/`changes` added to `admin.rs`).
  3. Mark a revocation row done once `revoke_endpoint` confirms — or drop it automatically when a Space is purged (`plus.retire_space`) or returns `not_found`, so stale unlinks never accumulate against `DENY_MAX = 4096` and block startup.
- **Last-device rule (hosted only):** In `apply.rs`, `RevokeDevice` currently refuses revoking the owner's last active device. Keep that rule for **standalone** Groups and **in-Group** self-revocation. Allow `revoke_endpoint` (from Plus unlink) to revoke even the owner's last device: `members.role = 'owner'`, `active = 1`, and `person_refs` stay intact, so the next device signed in to the same Mousse ID (with a new `endpoint_ref`) auto-binds and regains ownership.
- **Leaving / removal & rejoin:** `RemoveMember` must delete the member's `person_refs` row (matching `DeleteGroup` at `apply.rs:409`) so a departed or removed member can cleanly rejoin later without hitting `UNIQUE(person_ref)`. `Decide` / `record_person` also explicitly rejects inserting a duplicate active `person_ref` with `Policy::Denied`.
- **Client behavior on unlink / sign-out:** When a device leaves the Mousse ID, desktop (`EnginePlus` → `ManagedHosted` → `groups.hosted.clear`) and phone (`unlink` / `sign_out_here` in `native/mousse-phone-net/src/plus.rs`) drop in-memory passes, close hosted live streams, hide hosted Groups, and delete `groups-<endpoint>/` caches, drafts, and hosted keystore aliases on disk (leaving standalone Groups untouched).

### 4.3 Messages, history, read state, and drafts

- **History:** A newly linked device joins the existing `member_id`, so it reads the same channel history that the member already has access to (subject to the Group's `retentionDays` floor and the channel's `channel_members` list). No history is ever exposed from channels the member is not in.
- **Message signing:** Every message continues to be signed by the **sending device's own key** (`messages.author = devices.pub`) and tagged with `messages.member = member_id`. That keeps per-device attribution/non-repudiation (useful if a compromised device sent spam and is later revoked) while showing one person in chat.
- **Unread state & read receipt sync:** Today `positions(scope, channel, head)` is local to `client.sqlite`, so reading a channel on the phone leaves it unread on desktop.
  - Add a member-scoped `member_reads(member_id, channel_id, seq, PRIMARY KEY (member_id, channel_id))` table in `space.sqlite` (created lazily, monotonic: `seq = max(old, min(new, retention_head))`). Clamp against `retention::head` (`retention.rs`), not `max(seq) FROM messages`, so purged tail messages behave cleanly.
  - Add `read.advance(channelId, seq)` on the wire (allowlisted in `mousse-spaces/src/lib.rs`, exempt from `read_only` and `max_bytes` checks, without bumping Group `revision`), include optional `maxRead` in `channel.list` / `channel.info`, and emit a private `read(channelId, maxRead)` event **only to that member's active devices that declared a new `hello` feature (`FEATURE_READ_SYNC = "read-sync"`)** — older clients (`spaces-client/src/live.rs`) return `Error::Invalid` on unknown event kinds, so gating prevents disconnects.
  - Update desktop's strict `exact(...)` schemas in `src/mms/groups/validation.ts` for any optional new fields (`addedAt`, `maxRead`, etc.) and `groups.changed` shapes so `GroupService.ts` does not kill the child.
  - Clients compute `unread = max(0, head - max(local_or_server_read, floor))`.
  - *(Fallback until Slice 9 ships)*: a newly added device starts its local `positions` at the channel's current `head` (or shows unread since enrollment) — open question #3 confirms the default.
- **Drafts:** Unsent drafts stay local per window/profile/channel (not synced). Losing access to a Group or channel clears its draft as today.

### 4.4 Bots

- **Ownership vs. runner:** `bots.owner` stays on `member_id`; `bots.runner` stays on the specific `devices.id` of the computer running the Mousse bot. Bot private keys (`bot_keys`) remain only in that runner's `client.sqlite` and are never copied.
- **Visibility on other devices:** Because `bots.owner` is the member ID, the owner sees their bot from every linked device (Mac, PC, phone) and can add/remove it from channels or remove it from the Group.
- **When a device is removed:**
  - Unlinking a device that does **not** run the bot leaves the bot online and untouched.
  - Unlinking the **runner** device triggers `disable_orphans`, disabling the bot immediately (necessary because that device held the bot's private key). To run the bot from another computer, the owner registers a fresh bot key there.
- **"Who can mention":** `GroupBotBridge.ts` already checks `allowed.includes(mention.memberId)`. Because every device of a person shares one `member_id`, allowing "Sam" works automatically from Sam's laptop and phone. Editing `bot-bindings.json` stays on the runner computer for now (remote editing via Bridge is a separate follow-up).

### 4.5 Roles, permissions, and invites

- **Roles stay on the member:** `owner`, `admin`, and `member` live on `members.role`. Linking a second device never consumes another seat (`members_per_space` counts active `members`, not `devices`).
- **Owner transfer:** `owner.transfer` already accepts an acceptance envelope signed by **any** active device of the successor. Note: after `owner.transfer` followed by the former owner leaving, `plus.list_spaces` and `resolve_space_pass` (`0042_hosted_lifecycle.sql`) still match `creator_user_id`; Slice 4 should cross-check `space_members` (or drop creator fallback once transferred) so a departed former owner stops seeing the transferred Group in `/v1/spaces/list`.
- **Invites & "Members can invite people":** `invites.issuer` references `devices.id`, and `live_invites` joins through `members.id`. So an invite created on a user's laptop can be viewed/managed from their phone, and revoking one of their devices closes invites issued by that device unless we switch `invites.issuer` to `member_id` (keep current behavior in v1: revoking a compromised device closes its invites too — safer!).
- **Already-a-member invite redemption:** If someone opens an invite link for a hosted Group they already belong to on another device, Plus returns `conflict` on `join`; the client falls back to `POST /v1/spaces/list` + `open` and takes them straight into the existing Group.
- **`adminsOnly` and `channel_members`:** Both already key off `member_id` and `members.role`. No change needed.

### 4.6 Migration and backward compatibility

- **Case 1 — Created on Device A, never opened on Device B (most common):** No migration needed. Device B discovers the Group via `/v1/spaces/list` and auto-binds on `open`.
- **Case 2 — Already enrolled twice as two `member_id`s for the same Mousse ID:** Both rows share the same `person_ref` in `space.sqlite`'s `person_refs` table.
  - **Recommended default for v1 — do not auto-merge existing duplicates.** `messages.signed` cryptographically signs `member` inside the envelope (`spaces-core/src/wire.rs`), and clients read `row.message.member` from the verified envelope — not the `messages.member` column. Updating `messages.member` would desync the column from the envelope, break `wrote()` (`bots.rs`), turn deactivated duplicate messages into unknown members, and invalidate in-flight `client.sqlite` drafts/commands. Keeping existing duplicates separate while enforcing `UNIQUE(person_ref)` for all **new** active enrollments avoids data corruption and keeps history intact. (Slice 1's deterministic lookup order — `owner > admin > member`, then `rowid` — picks one canonical member for any newly linked device.)
  - **If the owner still wants an explicit merge tool later (open question #1):** never mutate `messages.member`; run with `PRAGMA defer_foreign_keys = ON` (because `bots` has a non-deferrable composite FK `(runner, owner) -> devices(id, member_id)`), prune `device_requests` for merged duplicates, union `channel_members`/`channel_mutes`/`member_reads`, remove the duplicate's `person_refs` row, and keep the old `member_id` as historical attribution.
- **Older desktop & phone clients:** Existing clients keep speaking `mousse.spaces.v1`. Their already-enrolled device keys remain valid in `devices`, and `messages`, `channel.list`, and `group.info` stay wire-compatible. Live `"read"` events are gated behind `FEATURE_READ_SYNC` in `hello`, so older clients never disconnect on unknown event kinds. Old clients simply do not see newly discovered Groups or synced read positions until updated.

### 4.7 Security and threat notes

- **Compromised device:** Revoking it (in-Group or via Mousse ID unlink) stops it immediately at the node (`deny` in RAM) and durably (`revoke_endpoint` sets `devices.revoked = 1`). Messages it already sent stay attributed to its revoked key (`messages.author`). Any bot it ran is disabled. Its invites are closed.
- **Revocation lag / supervisor crash:** `plus.space_endpoint_revocations` is written in the same Postgres transaction as `mark_unlinked`. Even if the node restarts or the supervisor dies mid-call, the job retries until the node confirms durable revocation. While unconfirmed, `resolve_space_access` already refuses the unlinked endpoint (it checks `e.unlinked_at IS NULL`), so no new or renewed pass is ever issued (existing passes live ≤ 300 s, bounded by the 45 s host lease).
- **Plus trust boundary (explicit limitation):** Under Option A, a compromised Plus `api` process (or stolen issuer key) could sign a `SpacePass` pairing someone's `person_ref` with an attacker-chosen `deviceKey`. Mitigation: the `devices.source = 'account'` column and `endpoint_ref` make auto-enrolled devices auditable in **Your devices**, and the single `bind_managed_device` seam allows layering Option B (`account_keys` + `DeviceList` verification) later without redesigning clients or storage.
- **Privacy of `endpoint_ref` and device labels:** `space.sqlite` never stores account IDs, user IDs, emails, or endpoint UUIDs. Device labels (e.g., "Mac", "iPhone", or user label from `account.label`) should **not** be stored in `space.sqlite` — clients fetch their own account's labels from Plus or match locally if needed. *(Note: matching `endpoint_ref` back to a device label requires Plus to return `endpoint_ref` in a private owner-only endpoint or keep labels purely opaque short IDs until added — see open question #4.)*
- **Lost all devices:** On hosted Spaces, unlink every lost device on the web dashboard, sign in on a new device, and recover automatically. If the Mousse ID account itself is compromised, closing/securing the account cuts off all endpoints.
- **Replay / idempotency:** Auto-enrollment is idempotent per `(space_id, deviceKey)`. A failed first `open` retries with the same local key stored in `client.sqlite`.

### 4.8 Phone (iOS and Android) as a first-class device

The phone app (`mousse-client`) is treated identically to a desktop computer under the Mousse ID: it gets its own linked device key per hosted Group, discovers every Group the owner created or joined on any computer, reads and posts in allowed channels, and appears as one entry in **Your devices**. It never routes hosted Groups through a paired computer.

- **Key storage and backup protection:**
  - Android already stores hosted Group databases under `context.noBackupFilesDir/mousse-net/.../groups-<endpoint>/` (`MousseNetUniffiBackend.kt`, `MousseGroupsPlugin.kt`), and iOS already puts them under backup-excluded `MousseNet/` (`MousseNetKeys.swift`). Verify no fallback path stores `client.sqlite` outside those folders.
  - Today `hosted_session()` calls `Profile::open_hosted(&root, endpoint)`, which stores hosted Group device keys as raw bytes in `client.sqlite` rather than inside the phone keystore (unlike `MousseNetKeys` and private-server `PhoneSpacesProfile`, which already use `PlatformSpacesSigner`).
  - **Prerequisite in `mousse-spaces` (Slice 7a):** `Login::ManagedOpen` / `Initialize` / `ManagedJoin` / `ManagedPending`, `Endpoint::open_managed_with_signer`, and `Hosted.key` / `client.sqlite` (`secret BLOB NOT NULL`) currently require raw `SoftwareKey`. Refactor managed auth to accept `SpaceSigner`, allow alias-based key rows in `client.sqlite`, and add key create/delete callbacks to UniFFI `PlatformSpacesSigner`.
  - **Target:** on **iOS**, store hosted device keys in the Secure Enclave (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, software P-256 + `.completeFileProtection` on simulator). On **Android**, store them in `AndroidKeyStore` (StrongBox when available, ordinary Keystore fallback — matching `MousseNetKeys.kt`).
- **How the phone joins existing Groups:**
  - **Newer app version:** when the user signs in (or opens Groups), `hosted_session()` calls paged `POST /v1/spaces/list` through `plus_request`. Every active hosted Group missing from the phone's `groups-<endpoint>/` store is enrolled durably in `hosted_discovered` with a fresh keystore-backed P-256 key and auto-binds to the existing `member_id` on first `open` — no invite link or computer approval needed. Groups the phone already joined earlier keep working.
  - **Older app versions:** continue speaking `mousse.spaces.v1` with their existing `groups-<endpoint>/` keys for Groups already on that phone. They will not auto-discover Groups created or joined elsewhere, sync read positions, or list/revoke hosted devices until updated. If an older phone tries to redeem an invite link for a hosted Group the Mousse ID already belongs to on another device, Plus returns `conflict` on `join`; the app must be updated so it opens via `/v1/spaces/list` instead.
- **Background and push limits:**
  - `mousse-client` has **no push notification path** wired for Groups today (`google-services.json` is optional/absent; Plus has no APNs/FCM token table for Spaces).
  - Both iOS (`didEnterBackgroundNotification` in `MousseNetPlugin.swift`) and Android (`MousseNetEngine.kt`, which closes background connections after a **20 s grace** unless held for active file uploads) stop live WebSocket connections shortly after backgrounding.
  - Therefore, v1 delivers live updates in the foreground only. On `onForeground`, the phone refreshes `/v1/spaces/list`, renews passes, and catches up visible channels via their cursor. If the phone was unlinked from the Mousse ID while asleep, the next `onForeground` / `hostedRequest` sees `closed` / `unauthorized`, deletes `groups-<endpoint>/` caches and drafts, and deletes that endpoint's hosted Group keystore aliases.
  - Silent or generic wake pushes (APNs/FCM, carrying no message plaintext) are a separate follow-up outside this plan.
- **UI & plugin wiring:** Keep hosted Groups inside `MousseNet`'s `hostedSession` / `hostedRequest` bridge (do not duplicate into private-server `MousseGroups`). Add `groups.devices` (`list`/`revoke`) to `src/ui/groups/contract.ts`, remove the `writable: false` hardcode in `src/ui/groups/native.ts` (so `useGroups.ts` does not reject `opId` calls like device `revoke` as `offline`), add non-blocking live watch / `groups.changed` emission (avoiding holding the blocking `hosted` `Mutex` across network I/O), and delete `groups-<endpoint>/` on `unlink` / `sign_out_here` in `native/mousse-phone-net/src/plus.rs`.

---

## 5. Wire and storage changes by repository

| Repo | Storage / schema | Wire / API / internal surface |
|---|---|---|
| **`mousse-spaces`** | `space.sqlite` (lazy/managed upgrade): add `endpoint_ref BLOB` (32 bytes, nullable), `source TEXT`, `added_at INTEGER` to `devices`; add `UNIQUE(person_ref)` on `person_refs` (after ensuring no active duplicates remain); add lazy `member_reads(member_id, channel_id, seq)`. `client.sqlite`: add durable `hosted_discovered` table (replacing in-memory `joined`) and allow alias-based key rows instead of `secret BLOB NOT NULL`. | `spaces-store`: `bind_managed_device` on managed `open` (refuses any revoked or active `endpoint_ref`, backfills `NULL`, per-member cap, exempt from `max_bytes`/`read_only`, no `space.revision` bump); `RemoveMember` deletes `person_refs`; `Decide`/`record_person` rejects active duplicate `person_ref`; `revoke_endpoint` (may revoke owner's last device); `advance_read` (exempt from `read_only`/`max_bytes`, clamps to `retention::head`). `mousse-spaces`: admin op `revoke_endpoint` (with `fences`/`changes` wake); allowlist `read.advance`; gate live `"read"` event behind `FEATURE_READ_SYNC` in `hello`; optional `maxRead` on `channel.list`/`info`. `spaces-core`/`spaces-client`: `SpaceSigner`-backed `Login::Managed*` and `open_managed_with_signer`. `mousse-spaces-client`: remove `groups.devices` from `PRIVATE_ONLY` (blocking `Add`/`Approve` on hosted); add `groups.hosted.sync` / `groups.hosted.clear`. |
| **`mousse-plus`** | New migration (after `0043_profiles.sql`): `plus.space_endpoint_revocations(id, space_id, endpoint_ref, created_at, done_at)` + `space_endpoint_refs` index on `endpoint_id`, plus updates to `deploy/postgres/runtime-grants.sql`. | `unlink.rs` (`mark_unlinked`, `close_account_in`): enqueue revocation rows in the same TX (existing `Host::send_denials()` handles immediate in-memory `deny`). Host supervisor: drain queue via `revoke_endpoint` and clear rows on confirm, `not_found`, or `plus.retire_space` (never piling into `DENY_MAX`). Filter transferred-away `creator_user_id` out of `plus.list_spaces` / `resolve_space_pass`. Optional helper route (if labels desired): map `endpoint_ref` → `account.label` for caller's own account. |
| **`mousse` (desktop)** | No new secret files; `client.sqlite` owns discovered hosted keys. `groups/managed.json` remains only for in-flight creations. | `EnginePlus` (`netEngine/plus.ts`) notifies `ManagedHosted` on link change. `ManagedHosted.ts` calls paged `/v1/spaces/list` → `groups.hosted.sync` on startup/link-change/refresh and `groups.hosted.clear` on unlink. Update strict `exact(...)` schemas in `src/mms/groups/validation.ts` for optional new fields and `groups.changed` shapes (no `MANAGED_OPS` change needed — `groups.devices` is already a regular `GroupMethod`). Enable `GroupDevices.tsx` (`list`/`revoke` only) for hosted Groups. |
| **`mousse-client` (phone)** | Verify all hosted DBs stay under `noBackupFilesDir` (Android) and backup-excluded `MousseNet/` (iOS). Move hosted Group device keys from raw `client.sqlite` into iOS Secure Enclave / Android Keystore via `PlatformSpacesSigner` (with create/delete key callbacks). Delete `groups-<endpoint>/` and keystore aliases on `unlink` / `sign_out_here` in `native/mousse-phone-net/src/plus.rs`. | Bump pins in `scripts/prepare-spaces.mjs` (currently `e1205daf…`). Extend `native/mousse-phone-net/src/spaces.rs` (`hosted_session` / `hosted_request`) with `PlatformSpacesSigner`, paged discovery, `groups.devices` (`list`/`revoke`), non-blocking live watch, and read sync. Update `src/ui/groups/contract.ts` and `native.ts` (remove `writable: false` hardcode so `useGroups.ts` allows `opId` revoke; emit `groups.changed`; refresh on `onForeground`). |

---

## 6. Rollout slices (small PRs, in order)

Each slice merges independently and leaves the default branch working. Slices in the same row can run in parallel.

| # | Repo | PR goal (one sitting each) | Depends on | Verification |
|---|---|---|---|---|
| 1 | `mousse-spaces` | **Auto-bind managed devices:** add `endpoint_ref`/`source`/`added_at` to `devices`, `bind_managed_device` on managed `open` (refuses active *or revoked* `endpoint_ref`, backfills `NULL`, per-member cap, exempt from `max_bytes`/`read_only`, deterministic duplicate ordering, no `space.revision` bump). | — | Unit/integration tests in `spaces-store` & `mousse-spaces`: second `open` pass with same `person_ref` binds under same `member_id`; revoked key and revoked `endpoint_ref` both refused; cap enforced; standalone unchanged. |
| 2 | `mousse-spaces` | **Admin `revoke_endpoint` + owner last-device recovery:** add `revoke_endpoint` admin op (sets `devices.revoked=1`, disables runner bots, permits revoking owner's last device, wakes idle subscribers via `fences`/`changes` in `admin.rs`). | 1 | `admin_socket` & `managed_roundtrip` tests: revoking one device leaves others active; revoking bot runner disables bot; revoking owner's only device allows fresh `endpoint_ref` with same `person_ref` to reclaim owner. |
| 3 | `mousse-spaces` | **Clean `person_refs` on removal + unique active index:** delete from `person_refs` in `RemoveMember` (matching `DeleteGroup`), explicitly reject duplicate active `person_ref` in `Decide`/`record_person` with `Policy::Denied`, and add `UNIQUE(person_ref)` (without mutating signed `messages.member`). | 1 | `spaces-store` test: leave/remove deletes `person_refs`; rejoining works cleanly; duplicate active `person_ref` returns `Denied` (not `storage_unavailable`). |
| 4 | `mousse-plus` | **Durable unlink-to-node revocation + transferred-owner filter:** migration (after `0043_profiles.sql`) for `plus.space_endpoint_revocations` + `runtime-grants.sql`; enqueue in `unlink.rs` (`mark_unlinked`/`close_account_in`); drain via `revoke_endpoint` and clear on confirm/`not_found`/`retire_space`; stop matching departed `creator_user_id` in `list_spaces`/`resolve_space_pass`. | 2 | Postgres tests (`tests/account/unlink.rs` / `tests/device_unlink.rs`): unlink enqueues atomically, supervisor drains via `revoke_endpoint`, purge clears stale rows, `DENY_MAX` cannot wedge boot; transferred + left former owner drops off `list_spaces`. |
| 5 | `mousse-spaces` | **Hosted `groups.devices` + durable discovery in client:** remove `groups.devices` from `PRIVATE_ONLY` (blocking `Add`/`Approve` on hosted bindings/managed store), persist discovered Spaces in `hosted_discovered`, add `groups.hosted.sync`/`clear` inside `plus_request`. | 1, 2 | `mousse-spaces-client` `tests/hosted.rs`: second profile lists Space, persists discovery across restart, opens existing history, lists and revokes first device, cannot run `Add`/`Approve` on hosted, clears cleanly on unlink. |
| 6 | `mousse` | **Desktop hosted discovery & Your devices UI:** wire `EnginePlus` link-change callback to `ManagedHosted`, call paged `/v1/spaces/list` → `groups.hosted.sync` (and `clear` on unlink), relax `validation.ts` `exact(...)` schemas for optional new fields, enable `GroupDevices.tsx` (`list`/`revoke` only) for hosted Groups. | 4, 5 | Focused tests for `ManagedHosted`, `GroupService`/`validation`, and `GroupDevices`; direct check with two signed-in profiles against local/staging Plus. |
| 7a | `mousse-spaces` | **`SpaceSigner` support for managed auth:** refactor `Login::Managed*`, `Endpoint::open_managed_with_signer`, and `Hosted.key` / `client.sqlite` (`secret BLOB NOT NULL`) so hosted device keys can be backed by a platform signer handle instead of raw bytes. | 5 | `spaces-core` + `spaces-client` + `mousse-spaces-client` tests verifying managed `open`/`initialize`/`join` through a mock `SpaceSigner` with no raw key stored in `client.sqlite`. |
| 7b | `mousse-client` | **Phone keystore signer & unlink cleanup:** add create/delete callbacks to UniFFI `PlatformSpacesSigner`; wire iOS Secure Enclave & Android Keystore / StrongBox for hosted Group keys (verify `noBackupFilesDir` / backup-excluded paths); delete `groups-<endpoint>/` and keystore aliases on `unlink` / `sign_out_here`. | 7a | `cargo test --locked spaces::tests`; iOS simulator & Android emulator check confirming hosted keys live in keystore and clear on unlink/sign-out. |
| 8 | `mousse-client` | **Phone discovery, live watch & Your devices UI:** bump `prepare-spaces.mjs` pins (past `e1205daf…`), add `groups.devices` to `contract.ts`, remove `writable: false` hardcode in `native.ts` (`useGroups.ts` allows `opId` revoke), add non-blocking watch / `groups.changed` emitter, refresh on sign-in and `onForeground`. | 5, 7b | `cargo test --locked spaces::tests` + phone UI tests (`tests/ui/groupsTree.test.tsx`, `unlinkedGroups.test.tsx`); direct check on iOS and Android with a Group created on desktop. |
| 9 | `mousse-spaces` → `mousse` & `mousse-client` | **Synced read positions:** add lazy `member_reads`, allowlist `read.advance` (exempt from `read_only`/`max_bytes`, clamped to `retention::head`), gate live `"read"` event behind `FEATURE_READ_SYNC` in `hello`, update `validation.ts`, and wire desktop/phone clients. | 5 | Store + roundtrip test: reading on device A advances `maxRead` on device B and never leaks to other members; older clients without `FEATURE_READ_SYNC` stay connected; `unread` drops to 0. |

*(Thin slice proof: Slices 1 → 5 → 6 prove desktop end to end, and Slices 7a → 7b → 8 bring iOS and Android phones to parity as first-class devices under the same Mousse ID.)*

**Not checkable without live infra / second device:** Cross-OS phone push/background wake on unlink, real Plus staging count of existing duplicate `person_ref` rows (run a dry-run query before adding `UNIQUE(person_ref)` in Slice 3), and multi-host Space moves (deferred).

---

## 7. Open questions for the owner

1. **Existing duplicate members:** Keep existing duplicate `member_id` rows separate (recommended, since `messages.signed` signs `member` inside the envelope and mutating `messages.member` desyncs attribution) and only prevent new duplicates via `UNIQUE(person_ref)` — or also build a later manual merge tool that preserves historical `member_id` attribution?
2. **App reinstall on the same linked endpoint:** If a user reinstalls Mousse (generating a new local key) without unlinking the old endpoint in Plus, the design currently **refuses** auto-bind (preventing an in-Group-revoked device from bypassing revocation via reinstall). Confirm this matches expectations (user unlinks and re-links that endpoint)?
3. **Initial unread state on a brand-new device:** Before synced read positions (Slice 9) ship — and for a device added to a Group with older history — should a newly linked device start with **all existing messages marked read** (head) or **unread**?
4. **Device names in "Your devices":** Should hosted Groups show only opaque short IDs plus `addedAt` (strictest privacy — zero label data from Plus), or should Plus return the user's own `account.label` (e.g., "AEONIX", "agibook", "iPhone") for their own endpoints only?
5. **Hardening against a compromised Plus `api` process:** Is Option A (Plus-pass binding, auditable `devices.source = 'account'`) acceptable for this release, with Option B (`account_keys` + `DeviceList` verification on the node) deferred until Spaces leaves the co-located host or adds E2EE?
6. **Bot runner failure UX:** When the runner device of a bot is unlinked (disabling the bot), should the owner's other devices show a "Move bot to this computer" action (registering a new key and rebinding locally) in a follow-up PR?
