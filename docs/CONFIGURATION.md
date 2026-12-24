# Mousse configuration (`mousse.conf`)

Mousse stores installation configuration at `$MOUSSE_HOME/mousse.conf` and personal configuration at `$MOUSSE_HOME/profiles/<profile-id>/mousse.conf`. MMS owns writes; GUI and CLI use the authenticated daemon protocol. The installation file owns `version`, `mms`, and rollout `features`. Profile files own `settings`, `providers` (personal selection), `agents`, and `scheduled`.

The provider/model catalog is shared. Provider credentials (`profiles/<id>/auth.json`), Mousse Plus/control accounts, integration secrets, threads, projects, Agent/workflow definitions, runs, browser state, and preferences are personal. `installation.json` and each `profiles/<id>/profile.json` identify the installation and profiles. To use an API key in two profiles, enter it in both; do not copy credential files between them.

Electron encrypts provider credentials with its OS-backed vault. GUI and headless Electron use the same user-data directory for an installation, including an explicit `MOUSSE_ELECTRON_USER_DATA` override. An incompatible runtime, unavailable vault, invalid file or stale writer reports an error and preserves the original file. It never quarantines credentials on startup or silently replaces them with an empty/plaintext store. A fresh standalone Node installation may use plaintext credentials; it cannot open an Electron-encrypted store. Normal CLI clients can connect to the owning Electron daemon. See [credential recovery](PROVIDER_CREDENTIALS.md).

The schema examples below describe the configuration sections, whose ownership is now split as above. See [profile usage and recovery](implementation/agent-platform/usage-and-support.md).

## Location and environment

| Variable | Default | Effect |
|----------|---------|--------|
| `MOUSSE_HOME` | `~/.mousse` | Root directory for all Mousse data and `mousse.conf` |
| `MOUSSE_REPO_ROOT` | `process.cwd()` (CLI/MMS) or homedir when packaged (GUI) | Default git repo for worktrees |

**Config paths:** installation `$MOUSSE_HOME/mousse.conf`; personal `$MOUSSE_HOME/profiles/<profile-id>/mousse.conf`.

**Precedence:** Settings come from `mousse.conf` unless a store merges live edits in memory.

## Claude Subscription provider

In **Settings → Providers → Add provider → Subscription**, choose **Claude Subscription**. Connect uses the official Claude Code executable and its own Claude account login. When Claude Code is not on this computer, **Install** runs Anthropic's own installer. The existing Anthropic API-key provider remains a separate option.

Every profile uses the sign-in from your terminal: the same `claude` configuration (`~/.claude`, or an inherited `CLAUDE_CONFIG_DIR`) you use outside Mousse. Sign in with `claude auth login` in a terminal; Mousse never runs it for you. Any sign-in `claude auth status` reports counts, whatever its method (a Claude account, an OAuth token or proxy set in Claude Code's own `settings.json`, an API key). Claude Code owns credential storage and renewal; Mousse does not copy tokens into `auth.json`. Profiles that had a separate sign-in from an older version switch to the terminal sign-in; their old `providers/claude-subscription/claude-config` directory is left on disk untouched.

Mousse runs your Claude Code exactly as you set it up. Every launch (the sign-in check, model discovery, the usage check and turns) gets the environment Mousse was started with and loads your user, project and local Claude Code settings, as `claude` in a terminal would: the `env` block in `settings.json`, MCP servers, hooks, plugins, skills, permission rules, CLAUDE.md, and AGENTS.md when Claude Code's own settings load it. Turns use Claude Code's own system prompt. Mousse adds only its own pieces on top: its MCP server and orchestration guidance, the MCP servers and skills enabled in Mousse (skills already in `~/.claude/skills` or the project's `.claude/skills` are not added twice), and the permission mode for each turn. The launch arguments and environment variables set in Settings → Providers apply too; text from `--append-system-prompt` and `--append-system-prompt-file` is added after Mousse's guidance.

After connecting, select Claude Subscription and a Claude model in the composer. Agent turns run under the thread's [permission mode](#permission-modes). Full access is the former behavior: Claude Code's tools with permission checks bypassed (the equivalent of `--dangerously-skip-permissions`), so tool calls run without approval prompts, calls Claude Code's own safety check stops in that mode included; only calls your own or your organization's Claude Code settings ask about, and its own questions, are shown in the thread (see [permission modes](#permission-modes)). Streamed replies, cancellation and conversation continuity are supported. Claude Code owns its context window; Mousse does not display a fabricated context percentage. Native tool edits follow Claude Code's execution path, as with Antigravity, rather than Mousse's parsed action blocks.

Account eligibility, usage limits and billing are managed by Claude. Consult [Claude's current subscription/SDK policy](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) for changes. Disconnect turns Claude Code off in this profile and cancels its running provider work; the sign-in in your terminal is unchanged.

## Permission modes

Every thread has a permission mode: **Ask before acting** (commands and file edits ask), **Auto-accept edits** (edits go ahead, commands ask), **Auto** (edits go ahead, and the agent's own auto mode runs the commands it judges safe and asks about the rest) or **Full access** (nothing asks). Only an agent with an auto mode of its own runs in Auto; on any other agent a thread set to Auto runs exactly as Auto-accept edits would there, never with more access, and the composer's menu says so for that thread. For a chat on another computer the menu offers what the agent there can run in; a computer on an older version does not say, so Auto is not offered for it. The mode in effect is worked out again for every turn, so moving a thread to another agent applies this again. New threads start in the mode set in **Settings → General → Permissions** (default: Auto-accept edits). The composer shows and changes the thread's mode; a change applies from the next turn, the agent is told, and a running turn or a pending approval is not touched. A subagent never exceeds the narrowest mode of the threads it belongs to, and a fork starts in its source's mode.

Each agent enforces the mode with its own controls:

- **Claude Code:** Ask runs Claude Code's `default` mode, Auto-accept edits `acceptEdits`, Auto `auto`, Full access `bypassPermissions`. Under Ask and Auto-accept edits Mousse also asks before every command (`Bash` and `PowerShell`), and before every edit under Ask, whatever allow rules your own Claude Code settings hold. Under Auto, Claude Code's auto mode classifier decides commands, and whatever it does not allow on its own is asked in Mousse. Auto needs Claude Code 2.1.111 or later (the first version that starts in auto mode without `--enable-auto-mode`); with an older or unknown version, or when your Claude Code settings set `disableAutoMode` to `"disable"`, Auto runs as Auto-accept edits. If your Claude Code settings set `permissions.disableBypassPermissionsMode` to `"disable"` (user or managed settings, the project's `.claude/settings.json` and `settings.local.json`, the `settings.local.json` of the main checkout when the thread works in a worktree or a subfolder, or settings passed with the launch argument `--settings`), Full access runs as the nearest mode Claude Code allows (Auto when it has it, else Auto-accept edits) and the composer says so. A limit Mousse cannot read (set by device management or sent by your organization) shows when Claude Code starts the turn: commands and edits then ask, and the card says that Claude Code does not allow Full access. Mousse never edits your Claude configuration. Claude Code asks about some calls even while it bypasses permissions, such as an `rm` that could delete far more than intended, or a command it cannot be sure it read the way your shell will. Under Full access Mousse allows whatever only such a check of its own stops, so it runs; in the other modes they still ask, or Claude Code refuses them itself. Under Full access you are still asked about what you or your organization chose to be asked about: an `ask` rule, a `PreToolUse` hook that says ask, a read outside the working folder while `permissions.blockReadsOutsideWorkingDirectories` is on, or a tool your organization limits to asking. Claude Code does not always say that one of these is why. So if your settings hold a `PreToolUse` hook, block those reads or refuse files (a `deny` rule such as `Read(./.env)` or `Edit(./.env)`, also in the launch argument `--disallowedTools`), or a settings file cannot be read, a call its own check stops asks too; and Mousse asks about any call whose reason it does not know. One limit: when Claude Code's own check stops a call that a hook from a plugin or a skill also asks about, Mousse cannot see that hook, so the call runs. The same holds for a hook or a `deny` rule on files in settings Mousse cannot read: those set by device management.
- **Codex:** Ask runs `untrusted` approvals in the read-only sandbox, so every command that is not known to be safe and every patch asks. Full access is Codex's own full-access profile (`never` ask, sandbox off). Auto-accept edits is not offered yet: a thread set to it, or to Auto, runs as Ask on Codex, and the composer says so. A rule in your Codex exec policy that prompts is rejected, not asked, under Full access (Codex behavior).
- **Pi (both the Pi agent and the older Mousse loop):** commands (`bash`) ask under Ask and Auto-accept edits, edits (`edit`, `write`) ask under Ask; integrating a subagent's work asks unless the mode allows edits.
- **Antigravity and other ACP agents:** the agent's own once-only permission options are asked or answered by the mode; its "always" and "session" options are not offered. An agent that approves tools itself (a generic ACP agent) runs only in Full access; a turn in another mode is refused with the fix named.

An approval request is saved. It waits as long as you take while you are in the chat, and survives closing the window and restarting Mousse: after a restart, answering it continues the thread, and an approval you give then covers that same action once. Any client can answer: the app, `mousse-cli approvals` (or `/approve` and `/deny` in the CLI chat), or a linked device that may chat; if another client answered first you are told who. Another thread's agent may answer it too (`request_answer`), once and only within its own permission mode; the thread shows that an agent answered. A request the provider keeps for a person (such as Claude Code's own safety check, outside Full access) is yours alone. Sending a message while an approval waits denies it, with your message as the reason. Runs nobody watches (workflows, bots, scheduled jobs, agent definitions) keep the ten-minute limit: an approval nobody answers then counts as a refusal.

**Always for this thread.** An approval card can offer "Always for this thread" (in the CLI: `/approve always`, or `mousse-cli approvals answer <id> allow_always`). It allows the request and lets the same request through later in this thread without asking. "Same" is exact: the same command in the same folder, or the same edit of the same file. Another command, argument, folder or tool still asks. A rule approves the text of the request, not what it does: `npm test` or `./build.sh` run whatever the project holds that time, and Claude's shell keeps its folder between calls, so the same command can run from a subfolder. It is not offered when the agent gives no stable description of the call (an ACP agent with no details, a Codex command with no text), when Codex gives a reason for asking (such as a retry outside the sandbox), for an integration of a subagent's work, or for Claude Code's own safety checks and anything it says must not be remembered, in any mode. A rule belongs to its thread: a fork or a subagent starts with none. It answers only turns you started from the app or the CLI: scheduled and webhook jobs, subagents, bots, workflows and messages another agent sends to the thread still ask. It remembers the permission mode you were asked under and is ignored while the thread asks about more than that, which applies again when you loosen the mode. That is not a kill switch: a rule made under Ask holds in every mode (this covers every Codex, pi and ACP command rule), so only revoking it stops it. Rules are listed and revoked with the CLI (`mousse-cli approvals rules <thread>`, `approvals reset <thread> [ruleId]`), and the thread shows a line each time one answers. Only you can make one, in the app or the CLI: a linked device or an agent can allow a request once, never "always".

## File format

```jsonc
{
  "version": 1,
  "settings": { /* profile, appearance, permissions, integrations */ },
  "providers": { /* orchestrator LLM selection */ },
  "agents": { /* CLI agent defaults */ },
  "scheduled": { "enabled": true, "jobs": [ /* definitions */ ] },
  "mms": { "autostart": false, "logLevel": "info" }
}
```

Writes are **atomic**: data is written to a temp file in the system temp directory, then renamed over `mousse.conf`. MMS may watch the file for external changes and reload sections.

---

## `version`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `version` | `number` | `1` | Schema version for forward-compatible migrations |

---

## `settings`

User-facing preferences that are not provider/agent scheduling. `SettingsStore.get()` merges `settings` + `providers` + `agents` into the legacy `MousseSettings` shape used by the GUI.

### `settings.profile`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `profile.ownerAddress` | `object` | Absent until the profile's first start, then `{ "name": null, "invitation": null }` | What bots call you (Settings → General → You): `name` is the name you gave, or `null` when none is set. Written only by Mousse's `OwnerAddress` (Settings, Set up Mousse, New bot, or a bot saving what you told it in chat); `mousse config set` and `settings.set` can't change it. Also holds whether Set up Mousse and New bot showed their field (`setupShown`, `newBotShown`) and the one chat ask (`invitation`, with `spentAt` once a bot asked). See [`plans/what-bots-call-you.md`](plans/what-bots-call-you.md). |
| `profile.username` | `string` | none | The random name older versions made. Read once, to make `profile.ownerAddress` (a name the generator could not have made is kept; a generated or blank one is unset), and kept for older versions. Nothing reads it after that. |

### `settings.appearance`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `appearance.theme` | `ThemeId` | `"blacksphere-plus"` | Color theme only. `blacksphere-plus` is displayed as **mousse dark**. One of: `system`, `blacksphere-plus`, `dark`, `light`, `dark-modern`, `one-dark`, `monokai`, `solarized-dark`, `github-dark`, `high-contrast` |
| `appearance.accentColor` | `string` (hex) | `"#a785c7"` | UI accent color (buttons, highlights; also tints Dark/Light/System surfaces) |
| `appearance.acrylic` | `boolean` | `false` | Window transparency (Settings → Appearance): the desktop shows through the window with any theme (Windows acrylic, macOS vibrancy, KDE Plasma blur behind on X11; native Wayland and other Linux desktops get transparency only) |
| `appearance.acrylicIntensity` | `number` (0–100) | `55` | Transparency amount: higher shows more of the desktop |
| `appearance.appGlass` | `boolean` | `false` | In-app glass: menus, lists and dialogs are frosted over the app, on an opaque or transparent window. Independent of `acrylic`; the composer has its own glass (`frostedComposer`) |
| `appearance.appGlassIntensity` | `number` (0–100) | `50` | Glass amount: from nearly solid to clear frost; the fill stays dense enough to read |

Legacy theme ids `dark-acrylic`, `light-acrylic`, and `system-acrylic` are migrated automatically to the matching color theme with `acrylic: true`.

### `settings.integrations`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `integrations.tools.enabled` | `boolean` | `true` | Master switch for built-in tools |
| `integrations.tools.enabledTools` | `string[]` | all built-in | Individual tool IDs: project (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `git_status`, `git_diff`), interaction (`question_ask`), tasks (`task_list`, `task_create`, `task_update`), actions (`create_quick_action`), skills (`skill_list`, `skill_load`). A list saved with a tool's old name (`list_tasks`, `create_task`, `update_task`, `list_skills`, `load_skill`, `ask_user`) keeps its meaning under the new name. |
| `integrations.mcp.enabled` | `boolean` | `true` | Master switch for MCP tools |
| `integrations.mcp.enabledServers` | `string[]` | `[]` | MCP server IDs/names enabled for orchestrator/agents |
| `integrations.mcp.enableForMainAgent` | `boolean` | `true` | Expose MCP tools to the orchestrator |
| `integrations.mcp.enableForAgents` | `Record<AgentTypeId, boolean>` | all `true` | Per CLI agent type |
| `integrations.mcp.relay.runtimes` | `Partial<Record<'claude' \| 'codex' \| 'cursor' \| 'acp' \| 'antigravity' \| 'opencode', boolean>>` | `{}` (on for all) | Which runtimes reach the MCP servers through the MCP relay (`mousse-relay`). A runtime is on unless set to `false`; MCP must be on. Settings, Skills & MCP, Advanced, "Share with other agents" |
| `integrations.skills.enabled` | `boolean` | `true` | Master switch for skills |
| `integrations.skills.enabledSkills` | `string[]` | `[]` | Skill IDs to materialize |
| `integrations.skills.enableForMainAgent` | `boolean` | `true` | Skills in orchestrator prompt |
| `integrations.skills.enableForAgents` | `Record<AgentTypeId, boolean>` | all `true` | Per CLI agent type |
| `integrations.skills.model` | `Record<string, SkillModelSettings>` | `{}` | Per-skill LLM override (`llmProvider`, `model`) |

**Agent type IDs:** `mousse`, `claude-code`, `codex`, `opencode`, `cursor-agents-cli`

---

---

## `providers`

The providers this profile can pick, and its default selection. **Secrets (API keys, OAuth tokens) are not stored here**: see [provider sign-ins and keys](PROVIDER_CREDENTIALS.md).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `providers.llmProvider` | `string` | `""` | Provider of the default selection (kept for older readers) |
| `providers.model` | `string` | `""` | Model of the default selection |
| `providers.instanceId` | `string` | — | Provider instance of the default selection; wins over `llmProvider` when set |
| `providers.instances` | `Record<string, ProviderInstanceConfig>` | the built-in entries | The provider instances of this profile, by instance id (below) |
| `providers.instancesSeedVersion` | `number` | — | Which set of built-in entries the profile was last given |
| `providers.removedInstances` | `string[]` | `[]` | Instance ids removed from this profile (below) |
| `providers.modelPrefs` | `Record<string, object>` | `{}` | Per instance: hidden and favourite models, their order, and custom models |

**Instances.** A provider instance is one provider a profile can pick, with a stable id: `claude`, `codex`, `pi:openai`, or `claude:work` for a second account. Each entry is `{ driver, enabled, config }`: `driver` is the kind of agent (`claude`, `codex`, `antigravity`, `grok`, `cursor`, `acp`, `pi`), `enabled` turns it on or off on this device, and `config` holds its settings: `displayName`, `home` (`default` for your own setup, `private` for a home of its own), the launch settings `binaryPath`, `args` and `env`, `signedOutInMousse`, and `telemetry` (`off` or `agent_setting`; absent means the default, see [Privacy and agent telemetry](#privacy-and-agent-telemetry)). Mousse also keeps `vendorMirror` (the launch settings it last copied to the agent's own settings file) there; leave it as it is. A `knownProblemConsent` left by an older Mousse is ignored.

**On or off, per computer.** `enabled` turns an instance on or off for the whole computer, in every project. A project can still pick its own default, kept in `<profile>/harness/scopes.json`; per-project on/off switches an older version stored there are ignored.

**Another computer's providers.** With another of your computers linked and working on threads with this one, the menu at the top of Settings → Providers picks the computer the page shows. Everything on the page then acts on that computer: switches, models, Add provider, installs and updates, sign-in and sign-out, and keys. A browser sign-in opens in this computer's browser, and the provider runs its sign-in on that computer without opening a browser there where it can: Codex shows a device code, Antigravity and Claude Code a link whose page gives a code to paste, and when a sign-in page returns to the other computer, paste the address it ended on. A link that returns to the other computer with nothing to paste back is never opened here: finish that sign-in on the other computer, or pick a sign-in an ACP agent runs in a terminal. An Antigravity too old for its terminal sign-in, or a computer on an older Mousse, says so instead. OpenCode's Sign in only checks which of OpenCode's providers are connected there; connect them with `opencode auth login` on that computer. A key you type is sent to that computer over the linked connection and saved only there. Its own settings file (Advanced), Move and the Usage page stay with a window of that computer.

**Removed instances.** A removed provider stays removed until you add it again, even if an older version of Mousse re-creates its entry. Its id is listed in `removedInstances`, which wins over `instances`; only Add in Settings → Providers takes an id off the list.

**Launch settings live in the instance.** The executable, launch arguments and variables of every entry, and whether it is signed out in Mousse, are kept in its `config`. Earlier versions kept them for the built-in Claude Code, Codex and Antigravity entries in their own `settings.json` under the profile. Until the next release, Mousse still writes a copy there, so an older version you go back to reads the same settings. For good, Mousse also takes over a change an older version made in that file the next time it starts, and says so on the card; when both changed, it keeps its own and offers "Use the older settings".

**Antigravity runs on `agy` and shares its sign-in.** The Antigravity entry runs Google's `agy` CLI as `agy acp`: a `binaryPath` you set, else your own `agy` (on PATH or in Google's install folder), else a copy Mousse installs from Google's update feed and keeps current. Its Google sign-in is the one `agy` keeps for your user on this computer, so your own `agy`, Mousse's copy and every Mousse profile share it: when `agy` is already signed in, the entry shows Signed in without a Google sign-in, and Sign out only stops Mousse using it in that profile. Mousse's own settings and app data for it stay in the profile (`providers/antigravity/gemini-home`). Each Antigravity entry added after the first ("Antigravity 2") is another Google account: its sign-in stays in its own home under `harness/<id>/home`, apart from `agy`'s and every other entry's. Details: [Antigravity runtime](providers/antigravity-runtime.md).

---

## Privacy and agent telemetry

Mousse itself collects no usage data about you or your chats. Your chats go only to the providers you set up. Settings → General → Privacy lists every service Mousse itself contacts, when, and what it sends (the list is `src/shared/privacy/outbound.ts`).

The agents you connect may send their own usage and error reports (telemetry) to the company that makes them. Each provider in Settings → Providers has a **Telemetry** setting:

- **Off:** Mousse adds the agent's own documented switch to the processes it starts for that provider, after the provider's own launch variables and arguments (the table says which).
- **Agent's own setting:** Mousse sets nothing. The agent does what its own settings say.

| Agent | What Off sets |
|-------|---------------|
| Claude Code | `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1`, on every Claude Code process Mousse starts for it |
| Codex | `-c analytics.enabled=false` on every Codex process Mousse starts for it (chats, sign-in checks, sign-in and sign-out); only the version check (`codex --version`) runs without it |
| Model APIs (the Mousse agent, Pi) | `PI_TELEMETRY=0`, on every Pi process |
| Antigravity | `--disable-telemetry` on `agy acp` launches. The legacy 1.1.1 server has no switch. |
| Grok Build, other ACP agents | Nothing: they document no switch, and their row shows "No switch" |

**Defaults.** Off for the agents Mousse sets up: an entry with a home of its own, an agent Mousse installed (such as Codex set up by Mousse), and the Mousse agent. Agent's own setting for your own CLIs on their usual home (`~/.claude`, `~/.codex`), so nothing changes for them until you choose Off.

**What Mousse never does.** It never edits an agent's settings files or home for this: the switch exists only in the processes Mousse starts. The same agent started from a terminal follows its own settings. Off covers only what the agent's switch covers (Claude Code's usage telemetry and error reports, Codex's analytics, Pi's install and update reports and the attribution headers it adds for some providers). It does not change what the agent sends to its model provider to do the work.

**Details.** A variable of the same name set on the provider is ignored while Telemetry is Off, and the editor marks it. A change applies from the agent's next start; a chat that is running keeps its process until its turn ends.

---

## Claude Code prompt cache

Claude Code keeps its prompt cache for 5 minutes unless it knows it runs on a subscription. Mousse starts a Claude Code provider's chat turns with `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` when the provider is a confirmed subscription, or when you turn on **Keep the prompt cache for 1 hour** in Settings → Providers → Advanced. Coming back within an hour then reuses the cache instead of re-reading the whole thread. Subagents keep Claude Code's default.

| The provider runs on | 1-hour cache | Switch |
|----------------------|--------------|--------|
| Claude Code's own subscription sign-in, with no base URL, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` | Always on | Not shown |
| A local CLIProxyAPI whose credential listing shows only Claude subscription (OAuth) seats | Always on | Not shown |
| An API key: a Claude Code (API key) provider, an API-key sign-in, `ANTHROPIC_API_KEY`, a proxy listing only API keys, Bedrock, Vertex or Foundry | Off | Shown; turn it on to keep the cache for an hour |
| Any other base URL, a proxy Mousse cannot list (no management key), or a listing with mixed seats | Off | Shown, with "Couldn't confirm a subscription." |

On per-token billing, 1-hour cache writes can cost more than 5-minute ones. Bedrock, Vertex and Foundry accept the 1-hour lifetime through Claude Code.

Your choice is kept per provider (`promptCacheHour` in its `config`). A confirmed subscription ignores it, including a `false` saved before the switch was removed there. When your own environment or Claude settings already set `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H` or `promptCacheTtl`, Mousse sets nothing and the switch says so. A bot's turn reads none of your Claude settings files, so Mousse passes the lifetime you chose there to it as `CLAUDE_CODE_PROMPT_CACHE_TTL`; your bots then keep the same cache lifetime as your threads. The proxy listing is the one the Usage page reads; Mousse reads it again at most every half hour, and a turn waits at most 2 seconds for it.

The **Prompt cache** row of a bot and the composer's cache countdown use the lifetime the provider reports for the last request (Claude Code and Pi report one), so they count down from 1 hour when the cache was written for an hour. Pi's providers (API keys) keep its 5-minute default.

---

## `agents`

Settings of the retired CLI-agent launcher (Claude Code, Codex, OpenCode, Cursor Agents CLI). Mousse no longer reads them; they stay in the file so older versions can still read it.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `agents.enabled` | `Record<AgentTypeId, boolean>` | see below | Which agent types appear in the UI/spawn list |
| `agents.model` | `Record<AgentTypeId, string>` | all `""` | Default `--model` / `-m` per agent |
| `agents.headless` | `Record<AgentTypeId, boolean>` | see below | Prefer headless runner vs PTY |
| `agents.defaultCli` | `AgentTypeId` | *(optional)* | Default agent when spawning without explicit type |
| `agents.permissionFlags` | `Partial<Record<AgentTypeId, boolean>>` | *(optional)* | Per-agent permission bypass toggles |

**Default `agents.enabled`:** all `true` except `cursor-agents-cli: false`

**Default `agents.headless`:** `mousse: false`; all other CLI agents: `true`

Permission bypass flags corresponded to `--dangerously-skip-permissions`, Codex sandbox bypass and Cursor `--trust`/`--force`.

---

## `scheduled`

Automation **definitions** only (the code calls an automation a job). Runtime fields (`state`, `nextRunAt`, `runHistory`, …) are stored in `$MOUSSE_HOME/scheduled/jobs-runtime.json`. Every run of an automation, its run report and level, its usage, the Needs you queue and the Tuning notes are kept in the profile's `automations/automations.db`, which the Automations inbox reads (`automations.inbox.list`).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `scheduled.enabled` | `boolean` | `true` | When false, MMS/GUI does not start the scheduled ticker |
| `scheduled.jobs` | `ScheduledJobDefinition[]` | `[]` | Job definitions (see below) |
| `scheduled.agentJobMinIntervalMinutes` | `integer` (1 to 1440) | `1` | "At least … minutes apart": the fewest minutes between runs of a job an agent creates or changes. Same rules as above. It is checked when an agent creates a job or changes its schedule; jobs that already exist keep their schedule |
| `scheduled.webhooks` | `{ enabled: boolean, port: number }` | off, `18790` | The loopback listener (`127.0.0.1` only) that receives job webhooks. `automation webhook enable` turns it on; a port given there moves it. It runs only while some job has a webhook (removing the last one stops it and turns it off). If the port is taken, or is one a net transport of the profile uses, the listener does not start and the scheduler status says so; a taken port is retried every 30 seconds |

### Job definition object

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `id` | `string` (UUID) | yes | Stable job ID |
| `name` | `string` | yes | Display name |
| `prompt` | `string` | yes | Prompt each run sends as a turn; a prompt starting with `/` runs a workflow |
| `schedule` | `JobSchedule` | yes | `once`, `interval`, cron-style, or `manual` (no clock: runs only when started). See "Cron times" below |
| `enabled` | `boolean` | yes | Whether job is eligible to run |
| `threadId` | `string` | no | Run as a turn on this thread, with its history and its own workspace |
| `projectId` | `string` | no | Project the run works in |
| `createThread` | `boolean` | no | Kept for older jobs; every run already gets its own thread when no `threadId` is set |
| `selection` | `{ instanceId, llmProvider, model }` | no | Provider instance and model of every run. Absent: the thread's own model (bound job) or the profile default (per-run thread) |
| `workspace` | `{ kind: 'project' }` \| `{ kind: 'newWorktree' }` \| `{ kind: 'worktree', path }` | no | Per-run threads only. `project` (default) works on the project's own checkout and provisions nothing (see the warning below); `newWorktree` gives each run's thread its own worktree (needs a Git project); `worktree` runs on the thread that owns that worktree. A job bound to a thread uses that thread's workspace |
| `tellMe` | `needs_you` \| `look` \| `fyi` \| `every` | no | The lowest run level that notifies (Tell me). Absent: `look` (Worth a look). A failed run always notifies. `news` and `problems`, saved by earlier builds, read as `look` and `needs_you` |
| `draft` | `{ draft: true, draftId, … }` | no | Set by the daemon only: a draft that the Automation manager, a bot or an agent in a chat wrote. It is never enabled and never runs; Turn on clears it and makes the job the person's own, and Discard deletes the job |
| `cliName` | `string` | no | A CLI trigger: a `manual` job that `mousse-cli automation run <cliName>` starts by this stable name. Lower-case letters, digits and dashes; unique on the computer that keeps the job (a create that repeats one is refused) |
| `bot` | `{ botId, scheduleId, createdBy }` | no | Set by the daemon only: the job is one of a bot's schedules and runs in the bot's run lane under its grant (see `docs/bots.md`). Its `threadId` then names a thread that does not exist, so a build that knows no `bot` field pauses the job instead of running it |
| `permissionMode` | `ask` \| `accept_edits` \| `auto` \| `full` | no | How much a run may do without asking. Never above `permissionCeiling`. Absent: the run follows its thread's mode, up to the job's ceiling. A workflow job (a prompt starting with `/`) takes one too |
| `permissionCeiling` | `ask` \| `accept_edits` \| `auto` \| `full` | set by the daemon | The widest mode a run may have: the mode the job's creator held when they created or last edited it. Every job has one, whoever created it. No request can set it (the protocol refuses the key). A mode with no ceiling in a stored job gets `ask` |
| `createdBy` | `{ threadId, runId?, requestId? }` | no | The agent that created the job (and the creating call's key, so a retry finds the job it made); absent for jobs people create. Shown as "Created by an agent", and every run record of the job is labelled the same way. Set by Mousse; no request can set it |
| `accessCap` | `lineage` \| `read` \| `manage` | no | Legacy: an agent access cap older builds stored on agent-made jobs. Ignored and no longer written |
| `expiresAt` | ISO string | no | An optional end date. An agent can move it or clear it with `schedule_update`. The CLI can extend it with `mousse-cli automation extend` (7 days when no duration is given). Keep clears it in Edit details |
| `trigger` | `{ webhook: { scheme: 'mousse', secretRef, createdAt, rotatedAt? } }` | no | Set by `automation webhook enable`. `secretRef` names the signing secret in `secrets/refs.json` (mode `0600`; on Windows the `secrets` folder is limited to your account and SYSTEM); the secret itself is never in this file |
| `trigger.threadEvent` | `{ threadId, number, events }` | no | It wakes on pull request #`number`, linked to thread `threadId`, when one of `events` (`checks_failed`, `checks_passed`, `review`, `comment`) happens. Made from a request to the Automation manager ("when #712 gets a review…") or `scheduled.create` with `threadEvent: { threadId, events }`; the daemon reads the number from the thread's link. The schedule is `manual`, and the run goes to `threadId` (the pull request's thread unless another is chosen). The thread's watch reads the pull request in `event` mode, which posts no notice (a Notify watch serves it as it is). Events its own run caused (a review or comment the signed-in account wrote during the run or the 15 minutes after it, checks on a head first seen then) are ignored; it runs at most once per 10 minutes, and events in between wait in one slot. The newest 10 events and what became of each are kept for "(why?)" |
| `keys` | `string[]` | no | Saved keys its runs need, by name (`GITHUB_TOKEN`). The values live in `secrets/refs.json` under the same name, are stored from the Automations page's masked field (`automations.keys.set`, a Mousse window only) and are never returned, put in a prompt, a thread or a log. A run that names a key that is not stored does not start: it ends Incomplete with "Add key <name>" in Needs you. Tools reach a key through `${secret:NAME}` in their settings (an MCP server's `env` or `headers`); a run's own agent process gets no key in its environment yet |
| `repeat.times` | `number` | no | Stop after N successful runs |
| `createdAt` / `updatedAt` | ISO string | yes | Metadata |

**Runtime-only (not in `mousse.conf`):** `state`, `nextRunAt`, `lastRunAt`, `lastStatus`, `lastError`, `pausedAt`, `pausedReason`, `runHistory`, `repeat.completed`, `pendingOccurrence`, `pendingEvent`, `lastEventRunAt`, `eventLog`, `pendingTrigger`

### How a run executes

A plain-prompt run is a turn on a thread, admitted by the Run Engine like any message: the run is recorded first, then it starts at once when the thread is idle, or waits as one queue item when it is busy (a running turn, a peer process holding the thread, or a question waiting for an answer, which a scheduled run never answers). The run uses the job's model and mode whatever the thread's own selection is, and never changes the thread's saved model. The run record shows the model the run used, its thread and its run.

- **Permission mode and ceiling.** A plain-prompt run's permission mode is the strictest of the job's `permissionMode`, its `permissionCeiling` and its thread's own mode (a subagent thread's lineage included), whether a timer, "Run now" or a webhook started it, and whether the run starts at once, waits in the queue or is recovered after a restart. The ceiling is the mode the creator held when creating the job: the mode of the thread the job is bound to, otherwise the mode new threads start in. Every job has one: jobs a person creates, jobs created later by agents, and jobs saved before ceilings existed (at the next start they get their thread's mode, otherwise the mode new threads start in, otherwise `ask`). A ceiling is a limit, not a grant: a wide ceiling still follows the thread, so a thread or default loosened later never widens a run, while a thread tightened later narrows it. The label "Default" on a job's permissions means the thread's mode up to the job's limit.
  - **Editing.** An edit never raises the ceiling above what the editor holds. An edit of what the job does (prompt, model, mode, workspace, thread, project) lowers the ceiling, and the job's mode with it, to the editor's mode when that is stricter; a rename, schedule change or pause leaves both alone. A person who chooses a permission mode on purpose sets the ceiling to the mode they hold (this can raise it, never above their own mode); an agent editing a job can only lower the ceiling and is refused a mode above it. Clearing a job's mode keeps its ceiling. A job cannot be created or edited with a mode above its ceiling. Edit details offers only the modes the person holds and says when saving will lower a mode.
  - **Queued runs.** An occurrence waiting in the queue, or recovered after a restart, that has not started takes the narrower of the mode it was admitted with and the mode its job has now, so tightening a job reaches a run that is already waiting; widening a job does not widen it.
  - **Workflow jobs.** A job whose prompt starts with `/` runs a workflow, and the workflow runs under a permission mode like any run: the strictest of the job's `permissionMode`, its `permissionCeiling` and its thread's mode (for a job with a new thread per run, the mode new threads start in), worked out when the occurrence starts. A thread or default loosened later never widens it. The workflow run records the mode it was held to. Under **Ask before changes** every step that writes files or calls something outside asks first; **Auto-accept edits** lets file writes run; **Auto** and **Full access** let calls outside run too. A step Mousse cannot classify (a script, an approval node) asks under every mode. A workflow typed on a thread, or started from the Library or the CLI on a thread, runs under that thread's mode, else the mode new threads start in. A step's ask is durable: it survives a daemon restart, and any of your windows or the CLI can answer it. An agent step's own tool asks are answered in its thread while it runs. Runs admitted before workflows had a mode ask before every change.
  - The run record shows the mode the run enforced. This limits the daemon's own scheduling; a program that can reach the local protocol is bounded by the protocol's own trust, not by a job's ceiling.
- **One run at a time per job.** An occurrence stays outstanding until its run ends, so a job whose run is queued or still working is skipped by later ticks. Different jobs run concurrently.
- **Run history states.** `queued` while the occurrence waits or runs elsewhere; then `ok`, `error`, `interrupted`, or `uncertain` (the run was cut off while a tool that cannot be repeated was working, so its effects may have happened).
- **Restart.** The Run Engine owns recovery. A run the daemon had admitted but not started is started once by the engine's own recovery; a run that had started ends `interrupted` (or `uncertain`) and is never run again; an admission that can never start (the daemon stopped between recording the run and queueing it) ends `interrupted: never started`.
- **Missed runs.** Occurrences missed while the daemon was down run once on the next tick.
- **Per-run threads.** Each run without a `threadId` gets its own thread. A run on the project's checkout archives its thread when it succeeds (its reply is in the run history, and the thread stays reachable from there), and so does a `[SILENT]` run. A job with `workspace: newWorktree` keeps each run's thread open, because it holds that run's worktree.
- **Bound threads.** A job with a `threadId` adds its prompt and the reply to that thread's history on every run, so a frequent job makes the thread's context grow and compact sooner. The prompt is marked as the job's (`scheduled` on the message), not as typed by a person.
- **"Run now".** It starts the job at once. While the job's run is in progress or waiting in a queue, it is refused with a message instead of being dropped.
- **Automation edits.** Agents can edit a live automation or resume it with `automation_update`. Use `automation_pause` with an optional `until` to pause it. Bots can manage their own bot schedules using these tools within their grant.
- **Catch-up.** After the daemon was down, up to 30 overdue jobs start per tick. The next tick follows within seconds.
- **Cron times.** Five fields (minute, hour, day of month, month, day of week; 7 is Sunday too) on the owning computer's clock, with `*`, numbers, ranges, lists and steps of at least 1; a malformed field is refused, never searched. The next run is searched up to 9 years ahead, skipping whole months, days and hours that cannot match, so a leap-day time such as `0 0 29 2 *` gets its next run (#334) and a date no calendar has, such as `0 0 30 2 *`, is refused as never running. A day of the month and a day of the week must both match. Times a clock change skips are not run; Edit details' "(why?)" lists them. Every cron schedule skips the second pass of a repeated hour.
- **Questions and approvals.** A scheduled turn asks for tool approval and questions like any turn. Nobody is likely watching a per-run thread, so a question or approval waits for its timeout (10 minutes; up to an hour for `question_ask`) and is then denied; a person's message on a bound thread dismisses it and stops the run. The job's occurrence and the thread stay held for that time. A scheduled turn has no time limit of its own yet.

> **Warning: `workspace: project` lets an unattended agent edit your own checkout.** The run works in the same folder you work in, with no worktree, no checkpoints and no undo, and two jobs on one project can edit it at the same time. For a job in a Git project, use `newWorktree` (`--workspace new-worktree`).
- **Jobs agents create.** Agents get six tools (`schedule_list`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_run`, `schedule_delete`; see `docs/run-engine/SPEC.md` §15.1). A job an agent creates is made at once; nothing asks first. A `scheduled.agentJobs` value an older version saved is ignored and dropped.
  - **Every job of the profile.** Any agent, a subagent's included and whoever started its run, lists, changes, pauses, resumes, runs and deletes every job of the profile: the person's own, its own and other agents'. A private thread's jobs stay on its side of the private line: a shared thread's agent does not see them, and a private thread's agent changes only private threads' jobs and binds a job only to a private thread. A personal bot sees and changes only the jobs it made. Every change an agent makes is an `agent.action` event on its thread with a row in its transcript (and on the thread that made the job, when another agent did), and the jobs agents make and their run records are labelled "Created by an agent".
  - **Cadence and expiry.** Jobs can run every minute by default. A person can raise the minimum with `scheduled.agentJobMinIntervalMinutes`. With a higher minimum, a cron expression uses a fixed list of minutes with enough time between runs. Above 60 minutes, the hours must also leave that much time between runs. Agent-created jobs have an end only if `expiresAt` is set. Saved end dates carry over, and `schedule_update` can move or clear them.
  - **No more than the agent.** A job records the permission mode of the run that made it (or last changed what it does) as its ceiling, and its runs get at most that; an agent may choose the job's own mode up to that, never above, and a change by an agent never raises the ceiling. An agent may pick the model, a saved agent, the project, a new thread per run, a workflow prompt (starting with `/`), an existing worktree and the number of runs, and resume a paused job (`schedule_update` with `enabled: true`, or `schedule_run`). It cannot give a job a webhook or a pull request trigger, or the saved keys its runs read. `schedule_run` is refused in the same cases as Run now (running, claimed, a run in progress or waiting in a queue) and for a job that has ended.  - **Threads that are gone.** A job bound to a deleted or archived thread, or made from a thread that was deleted, pauses with a reason instead of failing on every tick.
- **`manual` jobs.** They have no next run and never complete; "Run now" starts them.
- **Webhook trigger.** A job with a `trigger` is started by `POST /hooks/<job id>` on the webhook listener (see `docs/CLI.md`). A request carries `X-Mousse-Timestamp` (within 5 minutes of the daemon's clock) and `X-Mousse-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body bytes>` under the job's secret, checked in constant time. A signature-valid request leaves a receipt in `scheduled/triggers/<job id>/receipts.json` (synced to disk before the request is answered, and kept until the request's timestamp can no longer pass the 5-minute check, so a captured request cannot be replayed, restarts included; a receipts file that cannot be read makes the job answer `503` until the secret is rotated, and a file full of still-valid receipts makes it answer `429` for a few minutes) and, when accepted, its body in `scheduled/triggers/<job id>/<delivery id>.json` (owner-only: mode `0600`, and on Windows the `triggers` folder is limited to your account and SYSTEM; deleted when the run ends or after a day if nothing references it). A delivery waits for the next scheduler tick, which is woken at once; a job runs one delivery at a time (`409` while one is running, waiting in a queue or pending). A delivery does not move an interval or cron job's own timer. `scheduled/triggers/<job id>/deliveries.json` logs the last 50 accepted deliveries (`accepted`, `queued`, `completed`, `failed`, `dispatch_failed`, `uncertain`) the last 20 refusals of signed requests (`running`, `pending`, `paused`, `replay`, `rate_limited`) and the last 20 requests that failed verification (`rejected_signature`, `too_large`), kept apart so unsigned traffic never pushes the others out. Every write to `scheduled/jobs-runtime.json` is synced to disk. A run started by a delivery fills the prompt's `{{body.path}}` placeholders from the stored body: single values only, each framed in a random `<webhook-data-ID>` tag, flattened to one line, with look-alike characters swapped in where a harness could read a `/skill`, `@file` or `$skill` mention, and capped (4 KiB each, 64 KiB in all), and kept in the run's thread history and records, not deleted with the stored body, with a note at the end that the tagged text is untrusted data; placeholders with no usable value are listed in the run record's `missingPlaceholders`. Headers and the secret are never available to a prompt (see `docs/CLI.md`).

Other scheduled files (unchanged):

- `$MOUSSE_HOME/scheduled/ticker_heartbeat` — ticker liveness
- `$MOUSSE_HOME/scheduled/ticker_last_success` — last successful tick
- `$MOUSSE_HOME/scheduled/.tick.lock`, `.jobs.lock` — file locks

---

## `mms`

Mousse Main Service / daemon options (used by CLI and launch-on-startup work-group).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `mms.autostart` | `boolean` | `false` | Whether MMS should register for OS login startup |
| `mms.logLevel` | `"debug"` \| `"info"` \| `"warn"` \| `"error"` | `"info"` | MMS log verbosity |
| `mms.spareWorktrees` | `boolean` | `true` | Keep a spare worktree for each repository in use ([disk usage](DISK_USAGE.md#spare-worktrees)). Set it in Settings → Storage; a change in this file counts from the next start |

---

## Data from old versions

Mousse upgrades a profile's databases when it opens them. The oldest it can upgrade are `run/run.db` version 25 and `bots/bots.db` version 13, which v0.1.4 was the first release to write. A profile with an older database is not opened: Mousse says which file is too old, changes nothing in the profile, and opens the other profiles as usual. When it is the default profile, the service does not start. Open such a profile once with Mousse 0.3.0, then with the current version. The versions are in one place, `OLDEST_SCHEMA` in `src/mms/run/db/ProfileDatabase.ts`.

A profile that does not open or start for another reason (another program holds its `run.db` locked, the file is damaged, or Mousse may not read it) stays closed too, and the service's log says why. The other profiles open as usual, and this one opens once the cause is gone. When only `bots.db` does not open, the profile opens with its bots off.

A `channels` section and a `channels/` folder left by builds that had Channels (Telegram, Discord and webhook chats) are not read. The section stays in `mousse.conf` and is written back unchanged; nothing deletes the folder.

---

## Related paths (not in `mousse.conf`)

| Path | Purpose |
|------|---------|
| `$MOUSSE_HOME/profiles/<id>/auth.json` | The profile's LLM provider credentials (pi-ai `FileCredentialStore`) |
| `$MOUSSE_HOME/projects.json` | Project index |
| `$MOUSSE_HOME/threads-index.json` | Thread metadata index |
| `$MOUSSE_HOME/active-thread.json` | Last active thread |
| `$MOUSSE_HOME/.data/` | Standalone thread message/agent data |
| `$MOUSSE_HOME/mcp-oauth/` | MCP OAuth session files |
| `$MOUSSE_HOME/agent-configs/` | Generated ephemeral agent configs |
| `$MOUSSE_HOME/mms.pid` | MMS daemon PID (CLI) |

---

## Programmatic access

```ts
import { MousseConfigStore } from './mms/config/MousseConfigStore'

const config = MousseConfigStore.load(/* optional homeDir */)
const settings = config.assembleSettings() // full MousseSettings
config.updateMmsSection({ logLevel: 'debug' })
config.getPath() // ~/.mousse/mousse.conf
```

`MousseMainService.create({ homeDir })` loads config once and wires `SettingsStore` and `ScheduledJobStore` as views over the unified file.

## Thread workspace rollout flags

`mousse.conf.features` contains gated flags in dependency order: `subagentLifecycleV2`, `repositoryCoordination`, `externalThreadStorage`, `threadWorkspaces`, `turnCheckpoints`, `publish`, `latestTurnUndo`, `conversationBranches`, `codeRevertRedo`, and `threadTrashGc`. Configuration loading rejects a flag whose predecessor is disabled.

`sqliteThreadStore` (on by default, no predecessor) keeps each thread's history in its own SQLite database and imports threads still on JSON files in the background; see [thread storage](thread-storage.md). Turning it off stops new imports only: a thread that already has a `thread.db` keeps using it. The opt-in `transactionalThreadStore` flag of earlier versions is gone; threads that used it are imported from their current generation.

Repository-backed runtime data is stored beneath `$MOUSSE_HOME/thread-data/repositories/<repositoryId>/`; standalone data is beneath `$MOUSSE_HOME/thread-data/standalone/`. Legacy project `.mousse/.data` directories migrate lazily through copy/hash verification and recoverable migration trash.

Undo covers non-ignored files committed to the thread workspace. Ignored files, outside-workspace writes, MCP/network/database effects, and long-lived external processes are reported as non-reversible effects.
