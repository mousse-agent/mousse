# Group calendar host requirements

The production factory in `src/cli/daemonOwner.ts` installs the Group calendar
host. Offering a calendar requires authenticated installation and job sources.
Only the trusted host can supply those capabilities. A window, CLI flag,
environment variable or personal MCP installation cannot supply them.

## Dedicated Google Desktop client

Use a Google OAuth Desktop client from a project dedicated to Group calendars.
The owner confirms this in a system dialog before import. The JSON alone cannot
prove that a personal installation has never used the same project. Google can
revoke other grants for the same account and project when a sign-in is removed.

The storage boundary is `src/mms/groups/runtime/googleCalendarClient.ts`.
On the first explicit owner sign-in, the packaged Electron daemon opens
`src/cli/groupCalendarClientPicker.ts`. The owner selects the downloaded
Desktop client JSON. The daemon checks that the same owner, Group and installation
are still active after selection and supplies the private `isolatedProfileRoot`
and OS-protected codec. The file contents stay out of window messages, logs,
environment variables and ordinary account stores.

1. Call `provisionGroupGoogleClient(root, codec, json)` with the downloaded
   Desktop JSON. Only the validated client ID and secret are retained.
   The encrypted record is bound to the canonical directory. The first complete
   import wins. A competing import fails without replacing it. Filesystems
   without atomic hard links cannot provision the record.
2. Call `readGroupGoogleClient(root, codec)` to obtain the minimal Desktop JSON
   for `groupDesktopKeyJson`. Missing, unreadable or invalid records and an
   unavailable OS vault all return `undefined`. Keep sign-in unavailable
   until the host can read the intended client. Never substitute personal
   credentials or replace a record on a read failure.
3. Obtain consent separately. The client file grants no calendar access.
   The OAuth grant and its revocation have their own lifetime.

## Managed installations and jobs

- For Google Calendar, the official signed registry must identify the approved
  installed 1.0.1 artifact. The fixed adapter uses the dedicated Google grant for
  the primary calendar. It never launches the extension process or reads its
  personal settings.
- For managed MCP providers, each installation in the dedicated Group profile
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
pauses mismatches. It never unpauses a selection. Google revocation is best
effort. Local access ends even when the remote provider cannot confirm removal.
