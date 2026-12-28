# Groups: keeper and rights log interfaces (draft for review)

**Status:** draft for review, 28 December 2026. Nothing here is built or switched on. It proposes the Rust interfaces that stages 3 to 9 of [the permissions plan](groups-permissions-architecture.md) need, on top of the base plan's [first proof](groups-where-teams-work.md#11-to-prove-before-the-foundation-is-designed-in-full). The wire format is still left open: base plan section 11.4 asks for an independent protocol review before it is fixed.

## 1. What has to hold

From base plan 11.3 and permissions plan sections 5, 11 and 13 (run 18):

1. A change of access (device, role, right, revocation, join and its link, private grant) counts only once the keeper has recorded it durably and the server has stored the keeper's receipt.
2. A removed reader never gets content submitted after their removal was confirmed. This holds even when the server is stale, restored with its memory, or an old writer is still running after a takeover.
3. Checking before and after upload is not enough (11.6: the removed phone could still decrypt). So the check has to come before the content is sealed.
4. Restricted state is never read from a copy that can't be shown to be current. If it can't be, Mousse holds (permissions plan rule 8).
5. Retries converge: the same operation ID with the same intent gets the original receipt, and the same ID with different intent is refused.

## 2. Parts and crates

Following base plan 11.2. Each part can be tested without the ones in its "test without" column.

| Crate (new) | Owns | Pure? |
|---|---|---|
| `groups-log` | Entry types, signature checks, and the fold from signed entries to `AccessState` | Yes: no I/O, no clock |
| `groups-keeper` | The keeper's conditional append, receipts, the fence, start-up challenges | A trait plus a SQLite implementation |
| `groups-server` changes in `mousse-spaces` | Pending entries, storing receipts, refusing writes without a current fence | |
| `groups-client` changes in `mousse-spaces-client` | Signing intents, resuming by operation ID, checking that access is fresh before sealing | |

`groups-policy`, the decision function of permissions plan section 5, stays in TypeScript. It reads `AccessState` as signed, versioned input and never fetches it.

## 3. Log entries

```rust
pub type Hash = [u8; 32];            // SHA-256 of the canonical entry bytes
pub type OpId = [u8; 16];

pub struct Entry {
    pub group: GroupId,
    pub op: OpId,
    pub author: DeviceId,
    pub seen: Seen,                  // the position and head the author saw, both signed
    pub body: Change,
    pub signature: Signature,        // the author's device, over everything above
}

pub enum Change {
    // Present in today's log, carried over
    Member(MemberChange), Device(DeviceChange), Channel(ChannelChange), Settings(SettingsChange),
    // New for permissions
    Role { role: RoleId, name: String, members: Vec<StayId>, version: u32 },
    RoleRemoved { role: RoleId, version: u32 },
    GroupBotRight(Right),            // signed by the Group owner or an admin
    RightRevoked { right: RightId, version: u32 },
    PrivateConversation { id: ConversationId, readers: Vec<StayId>, version: u32 },
    Fence { generation: u64, writer: DeviceId },   // names the one device that writes next
}
```

- Rights to **personal bots** and **approvals** are not in the Group log. They live in the bot owner's private stream (permissions plan section 5, "Who holds what"). They use the same `Entry` shape under a separate stream ID, and the same keeper.
- A **private conversation** shows up in the Group's order only as a commitment that its readers can verify (permissions plan section 15, change to 11.2). The open question for the protocol review is how the server orders it without other members learning that it exists. Proposal: the Group log carries an opaque, fixed-size `Sealed` slot for every position, so that a private change and padding look alike. A slot is sealed to the readers, the server and the keeper only.
- Versions only go up. A `Right` names the versions of the roles it relies on. When a role changes, any right that names it at an older version stops counting until it is signed again. That makes "roles that grow" (permissions plan section 5) a rule in code.

```rust
pub fn fold(prev: &AccessState, confirmed: &[(Entry, Receipt)]) -> Result<AccessState, LogError>;

pub struct AccessState {
    pub group: GroupId,
    pub head: Position, pub head_hash: Hash,
    pub generation: u64,             // the current writer generation
    pub members: Vec<Stay>, pub roles: Vec<Role>, pub rights: Vec<Right>,
    pub channels: Vec<ChannelAccess>, pub conversations: Vec<ConversationAccess>,
}
```

`fold` takes only **confirmed** entries: each comes with a keeper receipt that names it. A pending entry gives no rights (base plan 11.3, step 1). A removal takes effect on the server as soon as it is pending (also step 1), but only `fold` decides what a device trusts.

## 4. The keeper

```rust
pub trait Keeper {
    /// Conditional append. Succeeds only if `prev` is the keeper's current head
    /// for this stream and `generation` is the current writer generation.
    async fn append(&self, stream: StreamId, prev: Hash, generation: u64,
                    entry: &Entry, deps: &[Hash]) -> Result<Receipt, KeeperError>;
    /// The same `op` with the same bytes returns the first receipt.
    async fn receipt(&self, stream: StreamId, op: OpId) -> Result<Option<Receipt>, KeeperError>;
    /// A signed statement of the current head and generation, bound to the caller's nonce.
    async fn head(&self, stream: StreamId, nonce: [u8; 32]) -> Result<HeadProof, KeeperError>;
    /// Moves the writer generation on by one. The old writer's appends fail from then on.
    async fn fence(&self, stream: StreamId, from: u64, successor: WriterKey,
                   signed_by: &AdminSignature) -> Result<HeadProof, KeeperError>;
    /// Releases an invitation deposit to the winning device, once.
    async fn redeem(&self, stream: StreamId, link: LinkId, join: &Entry)
                    -> Result<SealedDeposit, KeeperError>;
}

pub struct Receipt   { pub stream: StreamId, pub position: Position, pub entry: Hash,
                       pub prev: Hash, pub generation: u64, pub keeper_sig: Signature }
pub struct HeadProof { pub stream: StreamId, pub head: Position, pub head_hash: Hash,
                       pub generation: u64, pub nonce: [u8; 32], pub keeper_sig: Signature }

pub enum KeeperError { Stale { head: Hash, generation: u64 }, Fenced, Conflict /* same op, other bytes */,
                       RolledBack, Unavailable, Refused }
```

- **Durability.** `append` returns only after an fsync'd commit, in a different failure domain from the server (11.3). The SQLite implementation keeps one row per entry and a single `(stream, head, generation)` row, updated in the same transaction.
- **`RolledBack`.** The keeper keeps a monotonic counter that has to be checked against at least one independent witness: a second keeper, or the most recent `HeadProof` a device holds. If the keeper's own head is older than a proof a device presents, the keeper stays closed (11.3, step 4).
- **Start-up.** Every start of the server, including an ordinary reboot, asks the keeper and an **independent witness** (another key over the same log, in another failure domain) for `head`, with a fresh nonce the server records. It opens only if both proofs equal its stored state, it is the writer the last fence named, and the nonce is the one it asked with (each answer is taken once). A restored server with its memory finds `Behind` or `Fenced` and stays closed. A server and keeper restored together from one old copy agree with each other, but not with the witness. Without a witness the server never opens.
- **Serving.** Each release of restricted content needs another fresh keeper proof equal to the server's state, so a removal or fence confirmed meanwhile stops it until the server catches up.

## 5. Sealing after a fresh check (rule 2)

This is the step the experiments in 11.6 found missing. Two ways to do it. The review has to choose, because the first is what proposal A costs:

**Option S1: the keeper confirms every restricted publication.** For a private conversation, a restricted answer or an approval send, the sender asks the keeper for `head(stream, nonce)`. It seals the content key only to the readers at that head, and the message names `head_hash`. The keeper also stores `(message id, head_hash)`. Readers and the server refuse a message whose `head_hash` is older than a removal they know of. Cost: one keeper round trip per restricted send (11.6 measured about +32 ms at 30 ms of added latency). Channels open to the Group keep batching.

**Option S2: fresh keys only after a removal.** The sender uses a channel key whose key record names a keeper `HeadProof` no older than the last access change it has seen. The race is a removal confirmed between the proof and the upload. In that race the removed reader can decrypt content that happened before their removal was confirmed, which arguably isn't "new" content. Cost: a keeper round trip only on the first send after a change. Risk: it rests on a judgement about ordering that the review must accept explicitly.

**Recommendation:** S1 for everything restricted (private conversations, restricted answers, approvals, rights changes), since those are rare and their audience is small. Ordinary channels stay as in base plan C. This answers 11.3's "if C needs the keeper on every publication, return to A" only for the restricted classes, and the extra delay is measured, not assumed.

## 6. Client and server operations (proposed, not built)

New `mousse-spaces-client` operations, advertised only once the proof passes. Until then they are absent, never inert:

| Operation | Input | Result |
|---|---|---|
| `groups.rights.change` | `groupId, opId, expectedHead, change` (a Role, Right or revocation) | `{receipt}`, or `stale_revision`, `fenced`, `unconfirmed` |
| `groups.rights.state` | `groupId` | `{head, generation, roles, rights, proof}` with the keeper's `HeadProof`, or `unconfirmed` |
| `groups.private.create` | `groupId, opId, readers` | `{conversationId, receipt}` |
| `groups.private.send` | `groupId, conversationId, clientMessageId, text, headProof` | `{messageId, sequence}`, or `readers_changed` with the new readers |
| `groups.private.open` / `history` | as `groups.open` / `groups.history` | Only for readers; others get `not_found` (rule 9) |
| `groups.changed` | reason `access` with `head` | Sent to readers of the change only |

`unconfirmed` is the one error for "can't establish current state" (permissions plan section 9, "Can't check who may read this right now").

## 7. Tests, in the order to write them

Focused first: no network, an in-memory keeper and a fake clock. Each refusal sits next to an allowed case.

1. `fold`: removal wins in both orders; a grant from a view before the removal can't put anyone back; a role change pauses rights that name an older version; a pending entry gives nothing.
2. Keeper append: wrong `prev` gives `Stale`; old generation gives `Fenced`; same op and bytes returns the same receipt; same op with other bytes gives `Conflict`.
3. Lost replies: lose the keeper's answer, then the server's answer, and resume by `opId` until both hold one receipt.
4. Removal during upload (S1): a removal confirmed before the head check means the message isn't sealed to the removed device; one confirmed after means the message is refused for its old `head_hash`.
5. Takeover: the old writer keeps running after `fence`, and every append and every serve fails.
6. Restore with memory: the server restarts from an older image while the keeper is current and stays closed. Keeper rolled back while a device holds a newer proof: closed.
7. Then, deferred by the owner for this release: `groups-bench restore` on two independent machines (base plan 11.6, first proof, step 1).

## 8. Decisions this needs, and from whom

| Decision | From |
|---|---|
| S1 or S2 for restricted sends | Protocol review |
| The sealed fixed-size slot for private order, or another way to hide it | Protocol review |
| An always-on keeper, and the change to the availability promise (11.3) | Owner |
| Where Plus runs the keeper, separately from the Group server | Plus |
| What the independent witness is (a second keeper, or proofs devices hold), and how it gets every entry | Protocol review |

## 9. The two-machine recovery proof

This is the base plan's first proof (11.6, step 1), narrowed to what S1 needs. It is separate from app E2E: no apps, no accounts, no Plus, only synthetic records.

**Isolation.** Two authorized test machines, A (Group server and its gate) and B (keeper). A third role, W (the independent witness), runs on B under a different key and data folder. That is a simulation of a third failure domain, and the report says so. Each run creates fresh data folders under a temporary directory, uses generated keys and made-up members, and deletes everything at the end. Nothing touches production state or a real Group. Binaries come from one CI build of a single commit (Linux x86_64 artifact and Windows artifact), checked by checksum; nothing is compiled on the test machines.

**Runs.** Each run has a refusal case and, next to it, the allowed case it differs from.

| # | Step | Expected |
|---|---|---|
| R1 | Confirm: append a member removal at the keeper, then stop A before it stores the receipt | A restarts, is `Behind`, catches up, opens; the removed member is out |
| R2 | Restore A's folder from before the removal (with its memory), keeper current | A stays closed (`Behind`); after catch-up it opens without the member |
| R3 | Restore A and the keeper together from before the removal; witness current | A stays closed: the witness disagrees |
| R4 | Restore all three from the same old copy | A opens on old state. **Expected failure of the design**: recorded, and the reason an independent copy must be in another failure domain |
| R5 | Stale writer: fence A for A′ while A keeps running and serving | A's next release is refused (fresh proof is ahead); A never reopens; A′ opens |
| R6 | Removal during upload: a send authorized before a removal, committed after | Commit refused; resealed without the member, committed once |
| R7 | Lost answers: drop the keeper's reply to an append and to a commit, then retry | One receipt each; a changed retry is `id_conflict` |
| R8 | Power loss: kill B during an append (before and after its commit) | Either no receipt and nothing stored, or the receipt and the entry; never one without the other |

**Pass.** Every expected line holds on two physical machines, with the packet captures and both data folders' row counts kept as evidence. R4 is reported as a known limit, not a pass.

**Prerequisites (not met today).**
1. A keeper service: `groups-log`'s SQLite keeper behind a small authenticated network endpoint (the wire format the protocol review fixes). Only an in-process crate exists.
2. The server gate wired into `mousse-spaces` for restricted content. Today the gate is a library with tests.
3. CI artifacts for the commit under test. mousse-spaces CI builds and tests but uploads no binaries.
4. A decision on what W really is (section 8).
