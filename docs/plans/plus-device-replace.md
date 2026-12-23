# Plus: a device that signs in again replaces its old entry

Status: reviewed (two outside reviews folded in, section 6). Tracking issue: #3661. Spans `mousse-plus` (server and dash), `mousse-net` (shared Plus client and helper), `mousse` (desktop) and `mousse-client` (phone app). All four ship together; there is no compatibility with older builds.

## 1. The problem

**Who cannot do what today.** A person whose device lost its local keys (phone app data cleared, app reinstalled, desktop networking Start over, a lost keychain item) signs that device in to Plus again and gets a second entry for it. The old entry stays linked for good. Every other device keeps showing it as an extra offline computer or phone, and an old computer entry still takes a slot of the plan's computer limit.

Seen on 2026-12-21: two "animatrix-k" computers (linked 18 Dec, and again at 14:37 after the profile's `net-engine` folder was made fresh at 14:10), and two "Android arm64" phones (signed in at 14:41:16, app data cleared at 14:41:40, signed in again at 14:41:48).

**What is wrong at the root.** Plus knows a device only by its Plus key. A device without its old key is a stranger to Plus, and the old entry can only be unlinked with the old key, which is gone (`mousse-net` `crates/mousse-plus-client/src/client.rs`, the `key()` doc comment says so). Nothing ties the new sign-in to the old entry.

A related failure has the same root: a computer that lost only its Plus key but kept its identity key gets a new endpoint whose member statement is refused (`conflict`), because the old endpoint still holds that identity key (`plus-server/src/account_devices.rs`, `post_member`). That device never joins the account device list.

### Flows

1. **Phone, app data cleared.** Open the app, Sign in. The browser approval page says "This looks like Android arm64, linked today 14:41, last seen just now. Signing in replaces it." Press Replace. The app comes back signed in. The dash shows one phone. Each computer drops the old phone and asks to Allow the new one (its keys changed).
2. **Computer after Start over or reinstall.** Sign in. The approval page, which today approves a computer on load, waits because it found a match and asks the same question. Replace. One "animatrix-k" in the dash and on every device.
3. **Keep both.** The person presses Keep both (for example a copied virtual machine that really is a second computer). A new entry is made and the old one stays. The new entry carries no device mark, so this sign-in never touches the old entry. After a later wipe the copy computes the same mark again and the page asks again. A copy that also kept the original's identity key still can't join the device list next to it (identity keys are unique, `account_devices.rs`); it needs a Start over of its own.
4. **Deny, close the page, or let it expire.** Nothing changes. The old entry stays.
5. **Same Plus key signs in again.** As today: Plus returns the same endpoint, no question. A device's own live entry is never offered as a match.
6. **No match.** As today: a computer approves on page load; a phone waits for its click under the phone warning.
7. **Hand-back to the app failed.** The page approves again to get a new handoff code. The Replace or Keep both choice made the first time is kept; the page does not ask again.
8. **Plan full.** Replace frees the replaced computer's slot, so it goes through. With Keep both on a full plan, the existing "unlink a computer first" step on the page carries the Keep both choice into its approval.
9. **Undo.** A wrong Replace unlinks a device that was still in use. It shows as signed out and is signed in again, with Keep both this time.

### Rules that must hold

1. An account has at most one live entry per device mark (a partial unique index).
2. A sign-in never removes another entry unless the owner pressed Replace for that entry on the approval page, with a recent sign-in at the moment the removal happens.
3. The old entry is unlinked in the same transaction, and under the same savepoint, as the new endpoint is made. An approval that never completes (handoff never comes, denied, expired, refused for quota, key or mark) unlinks nothing.
4. No raw hardware or OS identifier leaves the device. Plus stores only an account-scoped hash on the endpoint, and the link's copy of the client mark is cleared as soon as the link leaves the open states, and by the periodic scrub for links that expire.
5. A computer sign-in with no match still approves on page load.
6. Replacing a computer on a full plan succeeds: the replaced entry's slot counts as free in both quota checks.
7. After a replace, every other device drops the old entry through the normal device-list update (`device_seq` bump and long-poll).
8. Two Mousse profiles, two OS users, or two Mousse installations on one computer are never matched to each other.
9. A device's own live entry (same Plus key) is never a match, and only an entry of the same kind is.

### Fixed and free

- Fixed: linking needs the owner's approval in a signed-in browser; account trust (signed device list, member statements) stays as designed; Plus is plain Postgres with column-level grants for the runtime role.
- Free: wire and storage formats (no older builds to serve), the approval page, the client's link options.
- Out of scope: carrying a replaced phone's Allow decisions over to the new phone; renaming devices; expiring devices for inactivity (an offline laptop must keep its link); a push to hosted relays (they catch up as tokens and leases expire, as after a manual unlink).

## 2. The design

Each device computes a **device mark** that survives the loss of its Mousse data and sends it with `link/start`. When the owner reviews the link, Plus looks for a live entry in that account with the same mark and kind, other than one holding the link's own Plus key. On a match the approval page asks Replace or Keep both. Replace is carried out where the endpoint is made, in the same transaction and savepoint, through the existing `unlink_in`.

### 2.1 The device mark (client)

`mark = SHA-256("mousse-plus-device-mark-v1" ‖ lp(plus origin) ‖ kind ‖ lp(source) ‖ lp(scope))`, 32 bytes, where `lp` is a 4-byte big-endian length followed by the bytes and `kind` is the account trust kind code as one byte (0 a phone, 1 a computer). Computed in `mousse-plus-client`, so the helper and the phone engine derive it the same way. The origin keeps two Plus servers from seeing the same value; the kind keeps a phone and a computer apart. A client with no link kind set (account access off, `mousse-helper` `serve.rs`) sends no mark.

| Platform | `source` | `scope` | Survives | Lost on |
|---|---|---|---|---|
| Android | `Settings.Secure.ANDROID_ID` (API 26+: per signing key, OS user and device) | empty | clear data, reinstall with the same signing key | factory reset, a different signing key |
| iOS | 32 random bytes in a Keychain item, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, not synced | empty | app delete and reinstall (in practice; Apple does not promise it) | device erase, restore to another device |
| Linux | `/etc/machine-id`, else `/var/lib/dbus/machine-id`, plus the uid | see below | Start over, lost keychain item, wiping the Mousse folder, reinstalling Mousse | OS reinstall |
| macOS | `IOPlatformUUID`, plus the uid | see below | as Linux | OS reinstall on new hardware ids |
| Windows | `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`, plus the user SID | see below | as Linux | OS reinstall |

Computer scope: `default:<absolute Mousse home path>` for the installation's default profile, and the profile id for any other profile. The home path keeps two installations (for example a dev build and a nightly with different `MOUSSE_HOME`) apart, while a wipe and reinstall in the same folder, which makes a new default profile id, still matches. The path never leaves the computer; only the hash does.

A device that can't read its source sends no mark and is never matched; the helper logs that once.

### 2.2 Wire

`link/start` key 7, optional at every API version (like keys 4 and 5): a 32-byte byte string. Anything else is `invalid`. Test vectors pin the mark derivation, including the kind byte and the no-kind case, beside the existing `link_start` vectors in `crates/mousse-plus-client/src/proto/vectors.rs`.

### 2.3 Storage (Plus)

One migration:

- `plus.links.device_mark bytea NULL`: the client's mark while the link is open (state 0, and state 3 waiting for its handoff).
- `plus.links.replaces uuid NULL` and `plus.links.keep_both bool NOT NULL DEFAULT false`: the owner's choice once approved (both unset when there was no match).
- `plus.links.replace_auth_until_ms bigint NULL`: the moment the approver's sign-in stops being recent, set with a Replace choice.
- `plus.endpoints.device_mark bytea NULL`: `SHA-256("plus-device-mark-v1" ‖ account id ‖ client mark)`. Hashing with the account id means the stored value can't be matched across accounts.
- A unique index `endpoints_live_device_mark` on `plus.endpoints (account_id, device_mark) WHERE unlinked_at IS NULL AND device_mark IS NOT NULL`.
- A partial index on `plus.links (expires_at_ms) WHERE device_mark IS NOT NULL` for the scrub.

The same PR extends `deploy/postgres/runtime-grants.sql` for the `plus_server` role: `INSERT (device_mark)` and `UPDATE (device_mark, replaces, keep_both, replace_auth_until_ms)` on `plus.links`, `INSERT (device_mark)` on `plus.endpoints`, and any test that runs as the restricted role.

The link's `device_mark` is set to NULL on every move to state 1 or 2 (`decide_in`, `handoff`, the wrong-verifier and wrong-handoff denials), in `close_account_in`, and by the periodic scrub (`scrub_emails` grows a second statement for links past expiry or denied that still hold a mark).

### 2.4 Review and approval (Plus server)

- `link/start` stores the mark on the link.
- **Match.** A live endpoint of the approving account with `device_mark` equal to the account hash of the link's mark, the same kind as the link, and a Plus key other than the link's. When the link's Plus key is already live in this account there is no match at all (flow 5).
- The two review calls (`/internal/web/link/preview` for a typed code, `/internal/web/link/return/review` for a return link) return `replaces: { endpointId, name, platform, kind, linkedAt, lastSeenAt } | null`, with `name` the declared label or null. `plus-web` ships with the server, so the new key needs no header.
- The two approve calls take `replace: <endpointId> | "keep_both"`, ignored on `decision: "deny"`. When there is a match and the body has neither, the answer is 403 `confirm_replace` and nothing is minted, as with `confirm_client`. A `replace` that is not the current match (unlinked or changed meanwhile) is `conflict`; the page reloads the review.
  - Replace: needs a sign-in with at least two minutes of its recent window left (else reauth first, as the dash unlink does); stores `replaces` and `replace_auth_until_ms`.
  - Keep both: stores `keep_both` and clears the link's `device_mark`, so the new endpoint gets no mark.
- **Approving again** (`approve_by_handle` on a link in state 3, to mint a new handoff code after a failed hand-back): reuses the stored choice and ignores the body's `replace`.
- `check_room` counts live computers without the stored or chosen `replaces`, on first approval and on approving again, so a full plan can still replace. The page's quota "unlink a computer" form carries the `replace` value into its approval.

### 2.5 Making the endpoint (Plus server)

Both places that make an endpoint do this after the link and account locks: `decide_in` (typed code, in the approval request itself) and `handoff` (return link, after the right handoff code).

1. **Own key first.** `make_endpoint` looks up a live endpoint holding the link's Plus key before anything else and returns it as today (same account and kind) or refuses (`KeyLinkedElsewhere`). No replace happens on this path.
2. **Savepoint.** `handoff` takes its savepoint before step 3, not just before the insert, so the unlink and the insert roll back together. `decide_in` needs none: any error drops its whole transaction.
3. **Replace.** If `replaces` is set: lock the target endpoint, check `now < replace_auth_until_ms`, then `unlink::unlink_in(account, replaces)`. `Unlinked::Already` (unlinked meanwhile) is fine. A sign-in that stopped being recent refuses the link the same way as a quota refusal.
4. **Insert** with the account-scoped mark. A unique violation is told apart by its constraint name (`endpoints_live_device_mark`), never by the error code alone, and becomes `LinkError::MarkTaken` (a second link from the same device was approved before the first finished).
5. **Refusals.** In `handoff`, `Quota`, `KeyLinkedElsewhere`, `MarkTaken` and a stale sign-in roll back to the savepoint and deny the link, as `Quota` does today; the device starts again and its review shows the match. In `decide_in` they are `conflict` and the `/link` page reloads the preview.
6. **Wake.** `issuer::hosting::wake(&mut *tx)` before commit on `Unlinked::Now`, as `http/device_unlink.rs` does; it is sent only if the transaction commits.

Because `unlink_in` bumps `device_seq`, forgets shared approvals and queues Space revocations, the rest of account trust follows on its own: other devices get a signed list without the old member and drop its grant, sessions and relay allow entries. Hosted relays have no push; the old entry's tokens and leases fail to renew and expire, as after a manual unlink. The new device's member statement is no longer refused for an identity key the old endpoint held (the related failure in section 1).

### 2.6 Approval page (dash)

- `shouldApproveOnLoad` (`plus-web/src/lib/link-verifier.ts`) also returns false when `review.replaces` is set. A computer with no match still approves on load. A link waiting for its code (state 3) approves again without asking (flow 7).
- On a match the page shows: "This looks like **{name or platform}** ({platform}), linked {linkedAt}, last seen {lastSeenAt}. Signing in here replaces it: it is removed from your devices, and your other devices stop using it." Buttons: **Replace** (primary) and **Keep both**. Below Keep both, one line: "Choose this if it is a different device, for example a copy of this computer."
- No time-based warning. In the most common case (data cleared, signed in again a minute later) the old entry was seen seconds ago, so such a warning would show on nearly every replace and teach people to ignore it. Last seen is always shown.
- The phone warning stays as it is; on a phone with a match both questions show on one page and one click answers both.
- The typed-code page (`/link`) gets the same question.

### 2.7 Clients

- `mousse-plus-client`: `Plus::set_device_source(source, scope)` beside `set_link_kind`; `start_call` sends key 7 when both a source and a link kind are set.
- `mousse-helper`: reads the machine id and OS user; takes the scope from the app with `--device-scope` on `serve` (`init` never opens Plus).
- `mousse` desktop: `NetEngineService` gets whether its profile is the installation's default (computed in `ProfileHost.ts`, passed through `MmsProfileServices.ts`) and passes `--device-scope default:<home>` or the profile id (`src/mms/netEngine/helper/process.ts`).
- `mousse-client`: Android reads `ANDROID_ID` in `MousseNetUniffiBackend.kt` and hands it to the engine constructor; iOS creates and reads the Keychain item beside `MousseNetKeys.swift`. `native/mousse-phone-net/src/plus.rs` calls `set_device_source` next to `set_link_kind`.

### 2.8 Entries made before this

Mousse has no outside users. Today's duplicates are unlinked by hand on the dash Devices page. No picker for unmarked entries is built.

## 3. Options not taken

- **A replace picker on the approval page with no device mark.** Plus does not know a device's name at `link/start` (names arrive later through `/v1/account/label`), and phones all read "Android arm64". To offer a replace the page would have to stop approving computers on load whenever the account already has a computer, which is nearly every sign-in.
- **Replace silently on a mark match.** A copied virtual machine or a restored backup shares the machine id. Removing a live device without asking is not acceptable.
- **A random secret saved in the Mousse folder (desktop).** Lost when that folder is wiped or Mousse is reinstalled, which is one of the cases this must fix. The OS machine id outlives both.
- **A per-account random key to hash marks with.** Adds a key to store and clear for little gain: the client mark is already a hash of a high-entropy id, and hashing with the account id already stops matching across accounts. Both reviewers agreed.
- **Expire entries not seen for N days.** Removes laptops that are only switched off, and their Spaces access with them.
- **Unlink the old entry from the device.** Impossible once the old key is gone.

## 4. Slices and checks

Order, all shipping together:

1. **`mousse-plus`**: migration and grants, wire key 7, review and approve fields, replace in `decide_in` and `handoff`, `check_room`, mark scrub, approval page. Check: `cargo test -p plus-server` for `link_return`, `link_api`, `link_actions`, `device_unlink`, `me/devices`, with a case per rule in section 1 (including same-key relink, approving again in state 3, full plan, a stale sign-in at handoff, the mark race, and the scrub); a run as the restricted runtime role; `npm test` in `plus-web` for `link-verifier`.
2. **`mousse-net`**: mark derivation, key 7, `set_device_source`, helper sources and `--device-scope`, and the shared Plus stand-in (`crates/mousse-helper/tests/common/plus_standin.rs`) taking key 7. Check: `cargo test -p mousse-plus-client` (vectors), helper tests for the Linux source reader and a marked sign-in against the stand-in; macOS and Windows readers through their CI targets.
3. **`mousse`** (default-profile flag, helper scope argument, `ENGINE_COMMIT` bump) and **`mousse-client`** (Android and iOS sources, engine bump), in parallel.

**Thin slice:** slices 1 and 2 with the Linux desktop, against a local Plus (`docs/net/PLUS_NATIVE_LOCAL_TRIAL.md`): sign in, Start over, sign in again, Replace, and the dash and a second device show one entry.

**Checked by hand, not by tests:** the real Android phone (clear data, sign in, Replace); a Mac. **Not checked:** iOS Keychain persistence across reinstall (Apple does not promise it), Windows `MachineGuid` on a real machine.

## 5. Settled questions

1. Account-scoped hash, no per-account key: both reviewers agreed.
2. No time-based warning; last seen always shown: both agreed.
3. No match across kinds; the server checks the kind too, since the mark comes from the client: both agreed.
4. A mark race denies the return link and is `conflict` on a typed code; it never replaces the entry that won: both agreed.
5. `unlink_in` covers account trust, shared approvals and Spaces; hosted relays catch up by expiry: both agreed.

## 6. Review record

Two outside reviews (Gemini Neon and GPT Astra, high effort) of the first draft. Every finding was checked against the code and folded in:

- Same-key sign-in could match and replace its own entry (both): rule 9, section 2.4 match, section 2.5 step 1.
- Production column grants missing (both): section 2.3.
- A replace at handoff could run after the approver's sign-in stopped being recent (Astra): `replace_auth_until_ms`, sections 2.4 and 2.5.
- Unlink and insert need one savepoint; mark violations told apart by constraint (both): section 2.5.
- Approving again in state 3 and the quota unlink form lost the choice (both): flows 7 and 8, section 2.4.
- Two installations' default profiles would match (Astra): scope with the home path, section 2.1.
- Keep both promised too much (Astra): flow 3.
- Mark left on ended links (both): section 2.3 scrub.
- `confirm_client` is 403, the wake is the Spaces node's and runs before commit, review names need no header (Neon): sections 2.4 and 2.5.
- Helper `init` never opens Plus; the default-profile flag isn't in `NetEngineService`; kind bytes unpinned; the test stand-in refuses key 7 (both): sections 2.1, 2.2, 2.7 and 4.

Worth revisiting if: copied machines turn out common (then a per-device random secret beside the machine id), or iOS stops keeping Keychain items across reinstall.
