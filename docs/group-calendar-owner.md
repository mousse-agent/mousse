# Group calendar host requirements

The desktop daemon currently leaves Group calendars unavailable. Its production
factory in `src/cli/daemonOwner.ts` supplies no `MmsOptions.groupCalendarOwner`.
The following inputs are missing in this checkout.

- A verified managed catalogue for the dedicated Group profile. Each installation
  needs its HTTPS MCP endpoint, configuration revision, OAuth issuer, approved
  calendar IDs and labels, and the exact tool names for free/busy or event creation.
  The extension catalogue verifies extension packages. Their MCP contributions use
  the extension source and carry no signed Group calendar mapping or owner grant.
- An authenticated local owner consent source bound to the desktop and native
  profiles, Group, owner, login epoch, member and membership stay. It must consume
  one explicit connect or disconnect action, open only the approved browser flow,
  stop work and durably revoke the installation's saved selections before a change.
  The Group feature flag and `groups.owner.tools.observe` establish availability
  only. They supply neither consent nor the installation data.
- OS-protected storage in the owning process. The ordinary Node daemon's
  `createSecretCodec()` returns a passthrough codec. The managed calendar factory
  rejects it. An Electron GUI with safe storage does not give the daemon that
  capability.
- An authenticated signed-job resolver and a live native publication session for
  `bindDelegation`. The resolver must use `GroupService.calendarWork` with the
  verified identity, current owner bindings and exact saved selection. A wake
  alone cannot supply the job or its grant.

When supplied, `managedCalendarOwner` derives a separate storage root and a
memory-only MCP allowlist. The host keeps each approval object stable and aborts
its lifetime on loss of authority or a change of catalogue. Personal choices and
delegated work share the same login and revocation lifetime. Each new protected
OAuth grant changes the pin digest, so affected selections need fresh consent.
Account removal deletes the local grant. Remote provider revocation and the
owner's authoritative selection journal remain separate responsibilities.
