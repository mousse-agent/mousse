# Extensions roadmap

Planned phases for Mousse extensions and the signed registry (`mousse-agent/mousse-extensions`), building on the v1 foundation in `docs/plans/mousse-extensions.md` (#2927, #568).

This doc lives in `mousse/docs/plans/` because `mousse-agent/mousse-extensions` holds manifests only, and every phase adds Mousse daemon or UI support alongside manifest fields.

Extensions are treated as mix-and-match building blocks (connectors, bots, scripts, themes, viewers, panels, Pill actions, memory) rather than rigid categories.

## Shipped today (v1)

- Signed manifest-only registry (`mousse-agent/mousse-extensions`) with Ed25519 verification, SHA-256 package checks, and revocations.
- Left-rail `Extensions` page (Installed, Marketplace, Detail, local sideload, custom signed registries).
- Connectors shipping skills, local or remote MCP servers, sandboxed side panels (`mousse-ext://`), declarative settings, and scoped secrets (`ext.<id>.<slot>`).
- Per-computer install on this computer, opt-in bot connections (`BotManifest.extensions`), and the on-demand tool catalogue on by default for Pi threads (#3175) and bots.
- Open PRs in flight: #3027 (bot asks-first for extension tools) and #3028 (Sign in with Google for extension accounts).

## Phase 1: multi-device setup, cleanup, and cheap prompts

Ships:

- Fix the remote-bot leak so threads started by a bot on another computer do not inherit this computer's default thread extensions.
- Clean up a bot's `About -> Can use` panel to show only extensions connected to that bot, plus one `Manage extensions ->` link to Extensions on that bot's computer.
- Add the computer picker (same pattern as Providers) and an `[Install | v]` split button on Extensions to install onto any online computer with Full control, plus a `mousse-cli extensions` command for headless machines.
- Add a `Share settings with` dropdown for creator-marked shareable settings and tokens, pushing encrypted values to chosen online computers while keeping separate logins untouched (offline computers stay disabled and show an `Update` button once back online).
- Add compatibility tags (`Works on any OS`, `macOS only`, `Uses local files`) to registry listings so headless server support is clear before install.
- Add the on-demand tool catalogue (`tool_catalogue` + `use_tool`) to Codex and other non-Claude runtimes so installed extensions do not inflate every turn's starting prompt.

Example: install Calur from your laptop onto your headless Home Server, paste the token once, share it with Home Server (leaving Work Mac separate), and attach it to your Home Server bot without opening screen share or bloating Codex prompts.

Depends on: PR #3027, PR #3028, Bridge Full control (`settings` capability), and protocol reference declarations (#3205).

## Phase 2: managed storage, runtime health, and extension packs

Ships:

- Dedicated Mousse-managed `temp/` and `logs/` folders per extension alongside the existing `data/<id>/` folder, exposed to local MCP servers instead of system temp and cleaned up on uninstall.
- Wake-on-demand startup and idle shutdown for local extension servers so unused extensions do not run at app launch.
- Extension health and logs view (running state, last error, `View logs` button) plus auto-disable on crash loops with one-click rollback.
- Extension packs (registry listings that install a bundle of extensions together) and repo recommendations (`.mousse/extensions.json`).

Example: install a Google Workspace pack (Gmail + Calendar + Drive) in one click; each server starts only when a thread or bot calls it, writes cache to its own `temp/` folder, and exposes logs on its detail page if it fails.

Depends on: Phase 1 and pack-listing support in `scripts/build-extension-registry.mjs` and `mousse-agent/mousse-extensions`.

## Phase 3: bundled bots, actions, scripts, and thread instructions

Ships:

- Optional bundled bot inside a connector manifest with name, instructions, suggested model, custom avatar image from the package, and a developer-set maximum permission ceiling the user can narrow but never widen.
- Option to enable the bundled bot on install and keep its tools out of ordinary threads (bot-only mode), while still letting the user connect those tools to their own bots.
- Zero-server contribution blocks for quick actions, slash commands, reusable scripts, and thread instruction packs.

Example: installing Calur sets up a Calur bot with Calur's avatar and no shell or file access, hides Calur tools from normal coding threads, and still lets you connect Calur tools to your personal assistant bot.

Depends on: Phase 1 (cross-device bot wiring) and custom image support in `BotLook`.

## Phase 4: themes, avatars, voice, and sound packs

Ships:

- Theme extensions covering colors, fonts, icons, and wallpapers on top of Mousse's theme tokens, with zero running code.
- Bot avatar packs adding custom faces, accessories, and styles beyond the built-in mouse looks.
- Voice and sound packs adding TTS/STT voice presets, chimes, and notification sounds.

Example: install a studio dark theme bundled with custom bot avatars and subtle chimes, with no background process and no network permission.

Depends on: custom bot avatar support from Phase 3 and declarative theme, avatar, and sound contribution schemas in `mousse-extension.json`.

## Phase 5: sidebar tabs, file viewers, and Pill extensions

Ships:

- Full sidebar tabs (`PlatformIO`-style workspace pages) running in the same isolated `<webview>` guest runtime as side panels.
- File viewers registered by file extension or MIME type so opening or creating special files renders an interactive preview.
- Pill extensions adding lightweight quick actions, tiny status badges, and custom Pill triggers that keep the Pill instant.

Example: a 3D Printing extension combines a `.stl` viewer, a dedicated Printers sidebar tab, and connector tools; Calur adds a "Log meal" quick action directly in the Pill.

Depends on: the v1 `<webview>` guest runtime (`mousse-ext://`), file-preview host hooks, and a Pill action and badge registry.

## Phase 6: knowledge and memory backends, plus remote local-tool proxy

Ships:

- Pluggable knowledge and memory extensions (Supermemory-style) that store facts and inject relevant context into threads and bots without listing dozens of manual tools.
- Cross-computer MCP proxy over Bridge for machine-local extensions (macOS apps, local files, GPU tools) that cannot be installed on another operating system.

Example: a Supermemory extension recalls project notes across threads and bots with a "Remember this" Pill shortcut; a Linux server bot calls a macOS-only Apple Notes extension hosted on your MacBook over Bridge while the MacBook is awake.

Depends on: Phase 1 (Bridge extension RPCs), Phase 5 (Pill and sidebar surfaces for browsing memory), and a daemon context-injection hook for threads and bots.

## Open questions for Aen

1. Shared settings editing: on Home Server, should editing settings shared from Laptop push changes back to Laptop, or should Laptop stay the single source with a `Use separate settings` unlink button on Home Server?
2. Default thread access: should new connector installs stay on for all threads (`threadPolicy: 'all'`), or start off / project-only until Codex and other runtimes have the on-demand tool catalogue?
3. Bundled bot creation: when a connector includes a bot like Calur, should installing create and turn on that bot by default, or use an opt-in checkbox in the install modal?
4. Single-use rotating OAuth tokens: should manifests mark rotating OAuth slots as machine-only so `Share settings with` hides them and avoids two computers invalidating each other's refresh token?
5. Order after Phase 1: after multi-device setup and cheap prompts, do you want Phase 2 (managed folders and wake-on-demand), Phase 3 (bundled bots like Calur), or Phase 4 (themes, avatars, and sounds) first?
6. Compatibility tags source: should tags like `Works on any OS` and `Uses local files` be derived automatically from `mousse-extension.json` by `scripts/build-extension-registry.mjs`, or written by hand in `listing.json`?
