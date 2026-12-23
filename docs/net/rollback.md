# Profile-local opt-in and rollback

> Spaces and the bots in them were removed from the desktop app. What this document says about them describes how they worked, not code that exists.

I bind `netBridge` and `netSpaces` to profile-local `net_service_config` in the Net database, following the non-GUI mechanism from rollback commit `ffd39d18`. Their typed defaults live in `src/shared/featureFlags.ts`. They remain separate from installation-wide `MousseConfigStore.features`. Missing flags on older configurations require fresh explicit opt-in.

`net init` and `bridge join` opt the selected profile into both domains. Each flag independently gates its domain: Bridge RPC and local methods use `netBridge`; Spaces, archives and bots use `netSpaces`. Status uses only an already-started runtime. Before start it reports disabled/unavailable for an existing ledger without opening SQLite. No runtime is constructed by status or rejected domain calls, so they do not create its Net directory, database, keys, timers, listeners or sessions. Domain recovery waits for explicit activation.

The dispatcher checks each registered RPC method's current feature family on requests, retained-result lookup, cancellation and artifact method authorization. Retained aliases supply the persisted method name and selected capability without replaying request hooks or requiring original parameters. Artifact-open also checks its bound upload method before durable admission. A cancellation denial returns a scoped RPC error and keeps unrelated Spaces traffic available. `rpc.v1` remains advertised with Bridge disabled because shared Net identity/authority-transfer operations still use it; the capability does not itself authorize Bridge. Stream reads/appends and artifact blob fetch/upload retain their separate feature gates.

Before opt-in, valid network requests other than status and init/join return the stable `disabled` error: “Mousse Net is disabled for this profile. Opt in with net init or bridge join.” CLI failures exit 1. This includes doctor, protect and unlock. Malformed DTOs and unbound/wrong-profile requests retain their existing validation errors.

`net disable` persists both flags off before fencing admissions, cancelling renewal, closing gateways, supervisors and sessions, and draining concrete domain and transport work. Net data, identity, signed history and outbox originals remain in place. The disabled instance reports `restartRequired:true` and requires MMS restart before another explicit opt-in. After restart, `net init --unlock` reads the existing protected identity's passphrase through the same hidden/piped input used by other key commands; merely unlocking is not admitted while disabled.

A failed or five-second-bounded drain returns `outcome_uncertain`. I retain the open database and actual unresolved ownership instead of claiming external effects settled or replaying originals. The tests in `tests/net/rollback/` cover fresh-profile admission and filesystem state, independent flags, real TLS session closure, late RPC ownership, profile isolation, retained originals, and emitted CLI disable/restart/re-enrollment.

I integrated the network Chats/GUI dependencies and retired Control on the combined testing branch. I retain the latest Net admission behavior above, including the disabled error, pre-runtime checks and init passphrase input.
