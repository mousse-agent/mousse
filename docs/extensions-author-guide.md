# Writing a Mousse extension

A Mousse extension is one `.mousse-ext` file that can add skills, MCP servers, side panels and settings to Mousse. This
guide covers packaging, the manifest, side panels, MCP backends, local testing and publishing to a registry.

The design behind it lives in [`docs/plans/mousse-extensions.md`](plans/mousse-extensions.md). The contracts are in
`src/shared/extensions/types.ts` (manifest and catalog) and `src/shared/extensions/sdk.ts` (the panel API).

## What an extension can do

| Contribution  | What it adds                                                   | Permission it needs                         |
| ------------- | -------------------------------------------------------------- | ------------------------------------------- |
| `skills`      | `SKILL.md` folders agents can load                             | `skills`                                    |
| `mcpServers`  | A bundled local MCP server, or a remote HTTPS one              | `mcp:local-process`, or `mcp:remote` + `network:<host>` |
| `sidePanels`  | A sandboxed web view beside a thread or bot chat               | `sidePanel` (+ `sidePanel:media`, `sidePanel:keepAlive`, `agent:summon-panel`) |
| `settings`    | Declarative settings on the extension's page; secret slots     | `secrets` for `kind: "secret"` or `"accounts"` |

Your MCP server is your extension's only backend. There is no separate extension host: panels and agents both talk to
the same server, and Mousse tells the server who is calling.

## 1. Package layout

A `.mousse-ext` file is a plain ZIP archive:

```text
acme-video-studio-1.4.0-darwin-arm64.mousse-ext
├── mousse-extension.json        # the manifest (required, at the root)
├── icon.png                     # optional, at most 256 KiB
├── README.md                    # optional, shown on the extension page (no raw HTML)
├── skills/video-editing/SKILL.md
├── panel/                       # static panel bundle: HTML, JS, CSS, WASM, workers
│   ├── index.html
│   └── app.js
└── bin/
    └── acme-render-engine       # acme-render-engine.exe in win32 packages
```

### Open-source and closed-source extensions

Mousse never needs your source code. Ship whatever runs:

- **Node backend:** bundle and minify it into one file (for example `bin/server.mjs` built with esbuild). Mousse runs `.mjs`, `.cjs` and `.js` commands with its own bundled runtime, so you do not need to bundle a separate launcher or rely on `node` on the user's `PATH`.
- **Native backend:** ship a compiled executable per platform. Build one package per target and list each in the
  registry. The targets are `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, and
  `universal` for packages that run anywhere (skills-only or panel-only extensions, or a JS backend). An exact
  `<platform>-<arch>` package wins over `universal`.
- **Panels:** ship built, minified assets. Panels cannot load remote scripts.

The registry only stores links, sizes and SHA-256 digests. Your archives stay on your own release host (GitHub
Releases, a CDN, any HTTPS URL).

### Path rules (checked on every platform, including when you sideload a folder)

Mousse refuses a package that would be unsafe to unpack on Windows, macOS or Linux:

- no absolute paths, drive letters, UNC paths or `..` segments; use `/` as the separator
- no symlinks, and no `:` anywhere (it would create an NTFS alternate data stream)
- no Windows device names as a file or folder name, with or without an extension: `CON`, `PRN`, `AUX`, `NUL`,
  `COM1`–`COM9`, `LPT1`–`LPT9`
- no segment ending in a dot or a space, and none of `< > " | ? *`
- no two entries that differ only by letter case
- at most 2,000 files, 512 MiB unpacked, 1,024 characters per path and 255 per segment
- every `command` resolves to a regular file inside the package. On POSIX it must be executable (`chmod 755` before
  you zip); on `win32` it must be an `.exe`/`.cmd` or a bundled Node entry. Mousse starts it without a shell.

## 2. The manifest: `mousse-extension.json`

```json
{
  "schemaVersion": 1,
  "id": "acme-video.studio",
  "name": "Acme Video Studio",
  "version": "1.4.0",
  "publisher": "acme-video",
  "description": "Agentic timeline video editor with live preview",
  "highlights": ["Cut and arrange clips", "Preview while an agent edits"],
  "engines": { "mousse": ">=0.2.1" },
  "icon": "icon.png",
  "license": "Proprietary",
  "permissions": [
    "skills", "mcp:local-process", "system:native-binary",
    "sidePanel", "sidePanel:media", "sidePanel:keepAlive", "agent:summon-panel", "secrets"
  ],
  "contributes": {
    "skills": [{ "id": "video-editing", "path": "skills/video-editing" }],
    "mcpServers": [
      {
        "id": "video-engine",
        "name": "Acme Video Engine",
        "transport": "stdio",
        "command": {
          "darwin-arm64": "${extensionRoot}/bin/acme-render-engine",
          "linux-x64": "${extensionRoot}/bin/acme-render-engine",
          "win32-x64": "${extensionRoot}/bin/acme-render-engine.exe"
        },
        "args": ["--mcp"],
        "env": { "ACME_LICENSE_KEY": "${secret:licenseKey}" }
      }
    ],
    "sidePanels": [
      {
        "id": "editor",
        "title": "Video Editor",
        "icon": "film",
        "entry": "panel/index.html",
        "scope": "thread",
        "keepAlive": true,
        "summonable": true,
        "summonDescription": "Open or focus the live timeline video editor.",
        "summonPayloadSchema": {
          "type": "object",
          "properties": { "projectFile": { "type": "string" }, "seekSeconds": { "type": "number" } },
          "additionalProperties": false
        },
        "capabilities": { "media": true, "webgl": true, "workers": true, "wasm": false, "connectHosts": [] }
      }
    ],
    "settings": [
      { "key": "licenseKey", "label": "License key", "kind": "secret" },
      {
        "key": "proxyQuality", "label": "Preview proxy quality", "kind": "select", "default": "720p",
        "options": [
          { "value": "480p", "label": "480p (Fast)" },
          { "value": "720p", "label": "720p (Balanced)" },
          { "value": "1080p", "label": "1080p (Sharp)" }
        ]
      }
    ]
  }
}
```

### Top-level fields

| Field            | Rules |
| ---------------- | ----- |
| `schemaVersion`  | Always `1`. |
| `id`             | `<publisher>.<name>`, lower-case letters, digits and `-`, at most 128 characters. Must start with `publisher` + `.`. |
| `publisher`      | Your publisher id, for example `acme-video`. |
| `version`        | Strict semver: `1.4.0`, `2.0.0-beta.1`. |
| `engines.mousse` | Space-separated comparators (`>=`, `>`, `<=`, `<`, `=`, `^`, `~`) or `*`. `\|\|` and `1.x` are not supported. |
| `permissions`    | Everything the package needs (see below). |
| `contributes`    | The contribution points below. |
| `description`    | Optional, one plain line for people. It is the extension's line in the list once nothing else needs saying. |
| `highlights`     | Optional, at most 5 lines of 80 characters: what people can do with it, shown as **What it can do** until it is set up. |
| `icon`, `homepage`, `license` | Optional. |

### Contributions

- **`skills[]`**: `{ id, path }`. `path` is a package folder holding `SKILL.md`. In Mousse the skill is
  `ext:<extensionId>:<id>`.
- **`mcpServers[]`**, local: `{ id, transport: "stdio", command, args?, env? }`. `command` is one string or a map from
  target to command; each starts with `${extensionRoot}/`.
- **`mcpServers[]`**, remote: `{ id, transport: "http" | "sse", url, headers? }`. HTTPS only; the host needs a
  `network:<host>` permission, and redirects must stay on declared hosts.
- **`sidePanels[]`**: `{ id, title, entry, icon?, scope?, keepAlive?, summonable?, summonDescription?,
  summonPayloadSchema?, capabilities? }`. `scope: "thread"` (default) gives each thread or bot chat its own session;
  `"profile"` shares one session across the profile.
- **`settings[]`**: `{ key, label, kind, description?, required?, default?, options?, minimum?, maximum?, accounts? }`
  with `kind` one of `string`, `boolean`, `number`, `select`, `secret`, `accounts`. Secret and accounts values are
  stored in Mousse's secret store under `ext.<extensionId>.<key>` and never have a default. See
  [Accounts](#accounts) for `accounts`. While a `required` setting has no value (an `accounts` setting: no account), the
  extension's page shows one step to set it up and its row offers **Set up**.

**Environment and headers.** In `env` and `headers`, Mousse expands only `${extensionRoot}` and
`${secret:<key>}` (a declared secret or accounts setting). `$HOME`, `${PATH}` and `%USERPROFILE%` stay literal text: your server
never sees the user's shell environment. It starts with a small clean environment (`PATH`, home, temp and
`SYSTEMROOT` on Windows). You may not set `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`,
`DYLD_*` or `ELECTRON_RUN_AS_NODE`.

### Accounts

An `accounts` setting lets people connect one or more Google accounts on your extension's page, without ever seeing or
pasting a token. At most one per extension.

```json
{
  "key": "accounts",
  "label": "Accounts",
  "kind": "accounts",
  "accounts": {
    "appPassword": {
      "createUrl": "https://myaccount.google.com/apppasswords",
      "note": "Needs 2-Step Verification",
      "noteUrl": "https://myaccount.google.com/signinoptions/two-step-verification"
    },
    "google": {
      "scopes": ["https://www.googleapis.com/auth/gmail.modify"],
      "setupUrl": "https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop",
      "note": "If the account has Advanced Protection, use Gmail in the side browser instead."
    }
  }
}
```

- `appPassword`: an email and a 16-letter Google app password. `createUrl` is where the "Create one" link goes; `note`
  is one line under the field, a link when `noteUrl` is set. Your server must be able to check an account (below).
- `google`: Sign in with Google. Each account brings its own Google key (a Desktop app OAuth client, best made
  in Google's Personal mode, which needs no verification and keeps sign-ins from expiring); `setupUrl` is where the
  "Create your Google key" button goes, `note` one line under the steps. Mousse runs the sign-in (loopback redirect,
  PKCE, offline access) and adds `openid email` to your `scopes`, which must be `https://www.googleapis.com/auth/...` or
  `https://mail.google.com/`.
- With both, the dialog asks for an app password, and "Work or school account?" leads to the Google key.
- Links are `https:` only.

**Checking an account.** Mousse knows nothing about the service behind an app password, so it asks you: before it saves
an account, and when your extension's page opens, to show **Reconnect** on one that stopped working. It sends an MCP
request to your first server that reads `${secret:<key>}`. It isn't a tool, so agents never see it:

```json
{ "method": "mousse/accounts/check",
  "params": { "key": "accounts", "account": { "email": "x@gmail.com", "method": "app-password", "appPassword": "…", "addedAt": "…" } } }
```

Sign in once with exactly that account (it may not be saved yet), keep nothing, and answer within 30 seconds:

- `{ "status": "ok" }`: Mousse saves it.
- `{ "status": "refused", "message": "…" }`: the account doesn't work (a wrong or cancelled password, access turned off).
- `{ "status": "unreachable", "message": "…" }`: you couldn't tell (no network, a busy service). A saved account keeps
  the status it had.

`message` is one short plain line, shown in the dialog as it is; never put the password in it. Without a usable answer
nothing is saved. Google sign-ins are checked by Mousse itself.

Read the value with `"env": { "GMAIL_ACCOUNTS": "${secret:accounts}" }`. It is JSON, written only by Mousse:

```json
{
  "v": 1,
  "default": "me@gmail.com",
  "accounts": [
    { "email": "me@gmail.com", "method": "google", "clientId": "…", "clientSecret": "…", "refreshToken": "…",
      "scopes": ["…"], "addedAt": "2026-12-11T10:00:00.000Z" },
    { "email": "x@gmail.com", "method": "app-password", "appPassword": "abcdefghijklmnop", "addedAt": "…" }
  ]
}
```

Emails are lower case and unique. `default` always names one of `accounts` (the first added, or the one the person
picks); it is absent, and the variable is empty, when there is no account. Refresh access tokens yourself with
each account's own `clientId` and `clientSecret`. Any change restarts your servers with the new value.

**Only some of the accounts.** People choose which accounts each bot, and threads, may use. Bots and threads with
different choices get a server process each, and the value holds only the accounts chosen for them, or is empty when
there is none; `default` is then one of those. So several of your servers may run at once, list the same tools whatever
the accounts (Mousse reads that list from a process that may have none), and never say that an account isn't connected:
say that it can't be used here.

### Permissions must match what you contribute

Mousse refuses a manifest that contributes something without the permission for it:

| You contribute                                  | You need |
| ----------------------------------------------- | -------- |
| `skills`                                        | `skills` |
| a `stdio` MCP server                            | `mcp:local-process` (and `system:native-binary` for a native executable) |
| an `http`/`sse` MCP server at `api.acme.dev`    | `mcp:remote` and `network:api.acme.dev` |
| a side panel                                    | `sidePanel` |
| a panel with `capabilities.media`               | `sidePanel:media` |
| a panel with `keepAlive: true`                  | `sidePanel:keepAlive` |
| a panel with `summonable: true`                 | `agent:summon-panel` and a `summonDescription` |
| a panel `connectHosts` entry `cdn.acme.video`   | `network:cdn.acme.video` |
| a `secret` or `accounts` setting                | `secrets` |

A bundled program can reach any site, so name the ones it uses with `network:<host>` as well: people read them under
**Details** and before they install.

`workspace:read` and `workspace:write` tell the user your tools read or change files in the thread's project or the
bot's files folder.

### Effective authority and updates

From the manifest Mousse derives an **effective authority**: the sorted list of permissions, local commands (per
target, with args and env names), remote origins, secret slots, panel capabilities and summonable panels. The user
approves that at install. When an update widens it in any way (a new permission, a changed command or args, a new
host, a new secret slot, a panel gaining media or WASM), the update waits for the user's approval while the current
version keeps running. Narrowing never asks.

The registry lists the same effective authority for each package, and Mousse refuses a download whose manifest
derives anything else. Generate it from your manifest; never write it by hand (see [Publishing](#6-publishing-to-a-registry)).

### Forward compatibility

A `contributes` key this Mousse version does not know is ignored and shown as "not supported by this version", never
fatal. You can ship a contribution meant for a newer Mousse in the same package; set `engines.mousse` when the
extension cannot work without it.

## 3. Writing a side panel

A panel is a static web page in a locked-down guest: no Node, no `window.mousse`, no popups, downloads or navigation,
and no network except `https://` hosts you declared in `connectHosts`. Its only bridge to Mousse is
`window.mousseExtension` (types: `MousseExtensionPanelApi` in `src/shared/extensions/sdk.ts`).

The content policy allows scripts and styles from the package (`'self'`), inline styles, `data:`/`blob:` images,
media from `mousse-ext-media:` when `media` is on, workers when `workers` is on, and WASM when `wasm` is on. Inline
`<script>` blocks and `eval` are blocked, so keep code in files.

```html
<!-- panel/index.html -->
<!doctype html>
<html>
  <head><link rel="stylesheet" href="app.css" /></head>
  <body>
    <header><button id="import">Import clip</button><button id="ask">Ask agent about this cut</button></header>
    <video id="preview" controls></video>
    <ol id="timeline"></ol>
    <script type="module" src="app.js"></script>
  </body>
</html>
```

```js
// panel/app.js
const ext = window.mousseExtension
const video = document.getElementById('preview')

// Match Mousse's look: copy its CSS variables (--bg-primary, --text-primary, --accent, ...) onto the page.
function applyAppearance(a) {
  for (const [name, value] of Object.entries(a.tokens)) document.documentElement.style.setProperty(name, value)
  document.documentElement.style.colorScheme = a.colorScheme
  document.body.style.font = `${a.fontSize}px ${a.fontFamily}`
}
applyAppearance(ext.appearance.get())
ext.appearance.onChange(applyAppearance)
document.getElementById('import').insertAdjacentHTML('afterbegin', ext.icons.svg('upload', { size: 14 }) ?? '')

// Restore small view state kept for this session (survives remounts and restarts).
const view = (await ext.state.getState()) ?? { seekSeconds: 0 }

// Canonical state from the MCP server: a snapshot on subscribe, then live events mid-turn.
ext.events.onSnapshot((snapshot) => renderTimeline(snapshot))
ext.events.onEvent(({ event, payload }) => {
  if (event === 'timeline.patched') renderTimeline(payload.timeline)
  if (event === 'preview.seek') video.currentTime = payload.seconds
})

// An agent may have opened the panel with a payload matching summonPayloadSchema.
const initial = ext.session.initialPayload
if (initial?.seekSeconds !== undefined) video.currentTime = initial.seekSeconds

// Local media: the user picks files; Mousse returns seekable mousse-ext-media:// URLs (HTTP range requests).
document.getElementById('import').addEventListener('click', async () => {
  const [asset] = await ext.media.pickFiles({ accept: ['video/*'], multiple: false })
  if (!asset) return
  video.src = asset.url
  await ext.invokeTool('video-engine', 'add_clip', { assetId: asset.assetId, name: asset.name })
})

// Hand the conversation a prompt; the user decides whether to send it.
document.getElementById('ask').addEventListener('click', async () => {
  const at = video.currentTime.toFixed(1)
  await ext.invokeTool('video-engine', 'set_selection', { time: Number(at) })
  await ext.conversation.requestConversationInput(`Smooth the transition at 0:${at}`)
})

video.addEventListener('pause', () => ext.state.setState({ seekSeconds: video.currentTime }))
```

Things to know:

- **`ext.session`** names the session: `extensionId`, `panelId`, `sessionKey`, `scope`, and the owner (`ownerKind`
  `thread` or `bot`, `ownerId`). Treat `sessionKey` as opaque; it is the same key your MCP server receives.
- **`invokeTool(serverId, tool, args)`** calls only your own extension's servers, under the owner's authority. If a
  user blocked the tool or set it to "asks first", that applies here too. Tools that change things need a recent user
  click or key press in the panel.
- **`media.pickFiles`** needs `sidePanel:media` and a user gesture. The URLs work only for this session and stop the
  moment the session ends or the extension is disabled. They support `Range` requests, so `<video>` can seek.
- **`state.setState`** is for small view state (at most 256 KiB). Keep real project data in your backend.
- **Panels of threads on another computer** show "Extension panels run on the thread's computer" in this version.

## 4. Writing the MCP backend

Your server is a normal MCP server (stdio or Streamable HTTP/SSE). One process serves every thread and bot at once,
so Mousse adds the caller's session to each `tools/call`:

```json
{
  "name": "trim_clip",
  "arguments": { "start": 14.0, "end": 17.0 },
  "_meta": {
    "mousse/session": {
      "extensionId": "acme-video.studio",
      "sessionKey": "<opaque panel session key>",
      "ownerKind": "thread",
      "ownerId": "<thread or bot id>",
      "workspaceRoot": "/path/to/the/project/or/bot/files"
    }
  }
}
```

Key all your state by `sessionKey`, and read and write files only under `workspaceRoot` (for a bot it is the bot's
own files folder). Thread A and Thread B, or two bots, then never touch each other's timelines. When a call has no
`_meta["mousse/session"]`, no panel session exists for that caller yet; answer statelessly or ask the agent to open
the panel first.

To update the panel while the agent's turn is still running, send a notification on the same connection:

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/mousse/panelEvent",
  "params": {
    "panelId": "editor",
    "sessionKey": "<the sessionKey from _meta>",
    "event": "timeline.patched",
    "payload": { "timeline": [] },
    "snapshot": { "timeline": [], "playhead": 14.0 }
  }
}
```

Mousse accepts it only from your extension's live connection and only for your own sessions. `event` is a name of
at most 128 characters, `payload` at most 64 KiB, `snapshot` at most 256 KiB. Mousse numbers events, keeps the last
64 for panels that reattach, saves the latest snapshot (at most once a second) and rate-limits bursts. Send a
`snapshot` whenever the canonical state changes, so a remounted panel can redraw without replaying everything.

### Example: a minimal agentic video editor engine (Node, stdio)

```js
// bin/server.mjs: bundle with its dependencies, e.g. `esbuild server.mjs --bundle --platform=node --minify`
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'acme-video-engine', version: '1.4.0' })
const timelines = new Map() // sessionKey -> { clips, playhead }

function sessionOf(extra) {
  const session = extra._meta?.['mousse/session']
  if (!session) throw new Error('Open the Video Editor panel first (extension_panel_open).')
  if (!timelines.has(session.sessionKey)) timelines.set(session.sessionKey, { clips: [], playhead: 0 })
  return { session, timeline: timelines.get(session.sessionKey) }
}

async function push(session, event, payload, timeline) {
  await server.server.notification({
    method: 'notifications/mousse/panelEvent',
    params: { panelId: 'editor', sessionKey: session.sessionKey, event, payload, snapshot: timeline }
  })
}

server.tool('trim_clip', 'Cut the range [start, end] seconds out of the timeline.',
  { start: z.number(), end: z.number() },
  async ({ start, end }, extra) => {
    const { session, timeline } = sessionOf(extra)
    timeline.clips = cutRange(timeline.clips, start, end) // your editing logic, scoped to session.workspaceRoot
    timeline.playhead = start
    await push(session, 'timeline.patched', { timeline }, timeline)
    await push(session, 'preview.seek', { seconds: start }, timeline)
    return { content: [{ type: 'text', text: `Cut ${start}s–${end}s.` }] }
  })

await server.connect(new StdioServerTransport())
```

A native engine does the same: read `params._meta["mousse/session"]` on each `tools/call`, keep state per
`sessionKey`, and write `notifications/mousse/panelEvent` lines to stdout.

### Letting agents open your panel

With `summonable: true`, agents get the `extension_panel_list` and `extension_panel_open` tools for threads and bots
where your extension is on. `extension_panel_open({ extensionId, panelId, payload })` checks `payload` (at most
64 KiB) against your `summonPayloadSchema`, then opens or focuses the panel; a thread the user is not looking at gets
it quietly in the background. Write a `summonDescription` that tells the agent when to use it.

### Bots

Extensions are on for threads by default and **off for every bot** until the bot's owner turns them on for that
bot. Turning one off takes effect on the bot's next tool call. Design tools so a bot's calls work with only what
`_meta` tells you.

## 5. Testing locally (sideloading)

1. Zip the package so `mousse-extension.json` is at the archive root:
   ```sh
   cd my-extension && chmod 755 bin/* && zip -r ../my-extension.mousse-ext . -x '.*'
   ```
2. In Mousse, open **Extensions**, then **More extension actions → Install local package…**, and pick the
   `.mousse-ext` file, or an unpacked folder while you iterate. Mousse validates it exactly as it would a registry download, shows in plain words what it does (the exact
   command under **Show the command**), and installs it as **From a file** (not vouched for by any registry).
3. Reinstall the same way after each change. A change that widens the effective authority asks for approval again.
4. If a registry already lists your extension id, Mousse asks you to confirm a developer override before the local
   copy replaces it.

## 6. Publishing to a registry

A registry is a GitHub repository holding metadata only, like `mousse-agent/mousse-extensions`:

```text
mousse-extensions/
├── publishers/acme-video.json
├── extensions/acme-video.studio/listing.json
├── extensions/acme-video.studio/releases.json
├── revocations.json
└── dist/registry.json, dist/registry.sig.json   (built by CI)
```

**`publishers/acme-video.json`** (the file name is the id):

```json
{ "id": "acme-video", "displayName": "Acme Video", "trustTier": "verified", "verifiedDomain": "acme.video" }
```

`trustTier` is `official`, `verified` or `community`; the registry's maintainers set it. It counts only in Mousse's own registry: everything from a source someone added themselves shows as `community`, made by "<the source's name>, a source you added".

**`extensions/acme-video.studio/listing.json`** (the folder name is the extension id):

```json
{
  "name": "Acme Video Studio",
  "summary": "Agentic timeline video editor with live preview.",
  "categories": ["Media"],
  "iconUrl": "https://acme.video/icon.png",
  "homepageUrl": "https://acme.video/studio",
  "license": "Proprietary",
  "description": "Edit videos by asking for what you want.\n\nThe timeline stays open beside the chat, so you can watch each cut land.",
  "features": [
    { "icon": "search", "title": "Find the moment", "detail": "Search hours of footage by what is said or shown." }
  ],
  "examples": ["Cut the pauses from my last recording"]
}
```

`description`, `features` and `examples` fill the extension's page in Mousse, always as plain text (no Markdown or HTML);
what you leave out is left off the page:

| Field         | Rules |
| ------------- | ----- |
| `summary`     | One line under the name, at most 500 characters. |
| `description` | At most 4000 characters. An empty line starts a new paragraph. |
| `features`    | At most 8, shown under **What it can do**: `{ title, detail?, icon? }`, 60 characters for `title` and 200 for `detail`. `icon` is one of `mail`, `mail-search`, `search`, `write`, `send`, `tag`, `calendar`, `clock`, `file`, `folder`, `image`, `chat`, `people`, `bell`, `check`, `chart`, `globe`, `lock`, `download`, `code`. |
| `examples`    | At most 6 things to ask for, 200 characters each, shown under **Try asking**. |
| `screenshots` | At most 6 of `{ url, alt? }`: PNG, JPEG or WebP, at most 1.5 MB each. |

A Mousse version older than these fields refuses the whole catalog, so add them only once people have a version that knows them.

**`extensions/acme-video.studio/releases.json`**: append a release for each version, with one artifact per target:

```json
[
  {
    "version": "1.4.0",
    "publishedAt": "2026-11-20T00:00:00.000Z",
    "engines": { "mousse": ">=0.2.1" },
    "notes": "Export to 4K, and faster previews.",
    "targets": [
      {
        "target": "darwin-arm64",
        "url": "https://github.com/acme-video/studio/releases/download/v1.4.0/acme-video-studio-1.4.0-darwin-arm64.mousse-ext",
        "size": 48213377,
        "sha256": "<64 lower-case hex characters>",
        "effectiveAuthority": { "...": "derived from the package's manifest" }
      }
    ]
  }
]
```

- `notes` is optional: what is new, in at most 600 characters of plain text. People see it beside **Update** and on the
  extension's page.
- `size` is the exact byte count of the archive and `sha256` its lower-case hex digest
  (`shasum -a 256 file.mousse-ext` or `sha256sum`). Mousse refuses a download that differs in either.
- Generate `effectiveAuthority` with Mousse's own validator, so it is exactly what Mousse will derive:
  ```ts
  import { validateExtensionManifest } from './src/shared/extensions/manifest'
  const result = validateExtensionManifest(JSON.parse(readFileSync('mousse-extension.json', 'utf8')))
  if (!result.ok) throw new Error(result.errors.join('\n'))
  console.log(JSON.stringify(result.authority, null, 2))
  ```
- Releases are append-only. Never change a published version's URL, size or digest; publish a new version. To pull
  one, set `"yanked": true` (installed copies keep running, nobody new can install it).

**`revocations.json`** is the kill-list. Mousse disables matching installed packages on its next catalog refresh:

```json
[
  { "extensionId": "acme-video.studio", "version": "1.3.0", "reason": "Unsafe update channel.", "revokedAt": "2026-11-25T00:00:00.000Z" }
]
```

Each row names an `extensionId` or a `publisherId`; `version` and `sha256` narrow it. Every field a row names must
match.

### Building and signing with `scripts/build-extension-registry.mjs`

The script needs only Node 24. Copy it into the registry repository, or run it from a Mousse checkout.

```sh
# Once: create the registry's signing key. Keep the private key secret (a CI secret); pin the public key in Mousse.
node scripts/build-extension-registry.mjs --generate-keypair ./keys --key-id mousse-registry-2026

# On every pull request: validate the sources, write nothing.
node scripts/build-extension-registry.mjs --check --repo .

# On merge: compile and sign dist/registry.json and dist/registry.sig.json.
MOUSSE_REGISTRY_SIGNING_KEY="$(cat ./keys/mousse-registry-2026.private.pem)" \
  node scripts/build-extension-registry.mjs --repo . --key-id mousse-registry-2026

# Anywhere: check a built dist/ against the public key.
node scripts/build-extension-registry.mjs --verify dist --public-key ./keys/mousse-registry-2026.public.pem
```

What the build does:

- checks publisher and extension ids, HTTPS URLs (no `http:`, no credentials), exact sizes, lower-case SHA-256
  digests, unique targets and versions, digests unique across all packages, effective authority shape (sorted and
  consistent with its permissions), engine ranges and revocations, and lists every problem it finds
- refuses to change or drop a package that the previous `dist/registry.json` already published
- writes `catalogVersion` one above the previous build (or `--catalog-version <n>`, which must be higher), so Mousse
  can refuse an older catalog replayed later
- sets `expiresAt` to `--ttl-days` (default 14) after the build. Past it, Mousse still shows the catalog but blocks
  new installs and updates until a fresher one arrives, so **rebuild and re-sign on a schedule**, for example daily
- signs the exact bytes of `registry.json` with Ed25519 and writes
  `{ "schemaVersion": 1, "algorithm": "ed25519", "keyId", "signatureBase64" }` to `registry.sig.json`
- sorts everything, so the same sources, `--now` and catalog version produce the same bytes

Exit codes: `0` ok, `1` invalid sources or a failed `--verify`, `2` a usage error. Run with `--help` for every option.

A GitHub Actions job for the registry repository:

```yaml
on:
  push: { branches: [main] }
  schedule: [{ cron: '0 3 * * *' }]   # keep expiresAt fresh
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions: { contents: write }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: node scripts/build-extension-registry.mjs --repo . --key-id mousse-registry-2026
        env: { MOUSSE_REGISTRY_SIGNING_KEY: '${{ secrets.MOUSSE_REGISTRY_SIGNING_KEY }}' }
      - run: node scripts/build-extension-registry.mjs --verify dist --public-key keys/mousse-registry-2026.public.pem
      - run: |
          git add dist && git -c user.name=registry-bot -c user.email=registry-bot@users.noreply.github.com \
            commit -m "Publish catalog" && git push || echo "No changes"
```

### Using a custom registry

Users add a registry in **Extensions → More extension actions → Manage sources…** with the HTTPS URL of its `registry.json` and its Ed25519 public
key (SPKI PEM). Mousse refuses any catalog that is not signed by a pinned key. To rotate keys without downtime, pin
the new key next to the old one first, then switch the build's `--key-id`.

## Checklist before you publish

- [ ] `mousse-extension.json` validates, and every contribution has its permission
- [ ] one package per target you support, each with `chmod 755` executables (POSIX) or `.exe` (Windows)
- [ ] no forbidden paths or names; at most 2,000 files and 512 MiB unpacked
- [ ] the MCP server keys state by `_meta["mousse/session"].sessionKey` and stays inside `workspaceRoot`
- [ ] panel code is in files (no inline scripts), reads theme variables and works without network
- [ ] `releases.json` sizes, digests and `effectiveAuthority` come from the real archives and manifest
- [ ] `--check` passes in the registry repository
