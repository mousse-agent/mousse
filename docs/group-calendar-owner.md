# Group calendar host requirements

The production factory in `src/cli/daemonOwner.ts` installs the Group calendar
host. The service launcher has no authenticated installation or signed-job
source in this checkout, so it cannot offer Group calendars. The missing inputs
are internal host capabilities. They cannot be supplied by a window, CLI flag,
environment variable or personal MCP installation.

- A verified managed catalogue for the dedicated Group profile. Each installation
  needs its HTTPS MCP endpoint, configuration revision, OAuth issuer, approved
  calendar IDs and labels, and the exact tool names for free/busy or event creation.
  The extension catalogue verifies extension packages. Their MCP contributions use
  the extension source and carry no signed Group calendar mapping or owner grant.
- A `calendarJobs` resolver returning an authenticated owner session, verified
  job and sealed return source, current work and isolation policy, and the
  approved selection and bindings. The wake itself supplies only lookup IDs.
  The worker checks the Group offer, membership stay and owner epoch and obtains
  a live publication session and scoped tools from `GroupService`.

The packaged daemon runs under headless Electron and uses OS-protected
`safeStorage` where available. The system Node host cannot use a passthrough
codec for this feature. The verified local GUI handler consumes each explicit
connect or disconnect action once. OAuth navigation uses `mcp.auth-url` and
requires acknowledgement from the initiating live window and profile epoch.

Given a verified `calendarInstallations` projection, `managedCalendarOwner` derives a separate storage root and a
memory-only MCP allowlist. The host keeps each approval object stable and aborts
its lifetime on loss of authority or a change of catalogue. Personal choices and
delegated work share the same login and revocation lifetime. Each new protected
OAuth grant changes the pin digest, so affected selections need fresh consent.
Removal and replacement delete the sealed local grant before a new flow starts.
Native `groups.owner.tools.observe` records live pins for the owner's bot and
pauses mismatches. It never unpauses a selection. Local removal does not
revoke the remote provider's authorization.
