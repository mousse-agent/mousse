# Bot command sandbox: the owner's setting

The owner of a personal bot decides whether its commands run in a sandbox, and whether sandboxed commands may use the network. When the sandbox can't start on the bot's computer, the owner and the bot are told why, and the owner can turn it off or install what's missing, without restarting Mousse.

## Why

- A Linux or WSL computer without `socat` or `bubblewrap` ran no command of a Claude Code bot at all: every command failed before it ran, and the bot could only tell its owner to install a package and restart Mousse.
- On macOS, a bot that reviews pull requests with `gh` and `curl` could not reach `api.github.com`: Claude Code's sandbox gave bot commands an empty, strict list of hosts.
- Whether a bot was sandboxed, and with what network, was decided separately inside each provider's code from platform checks. No owner could turn it off, the network was always closed, and a sandbox that failed to start looked like every command failing.

A sandbox the owner can't switch off is not useful. Every restriction here can be turned off by the owner, per bot.

## The setting

- One revisioned row per bot in `<profileHome>/bots/bots.db` (`bot_sandbox`, schema v19), apart from `bot_grants`:
  - `sandbox`: `on` or `off`;
  - `network`: a typed value, `{ kind: 'blocked' }`, `{ kind: 'public' }` (the public web through Mousse's proxy) or `{ kind: 'direct' }` (this computer's network), with room for `{ kind: 'sites', sites }` later. A row saved before the split keeps `{ kind: 'open' }`, which each launcher gives as it did: the public web on Claude Code, this computer's network on Codex and Mousse's runner. It is kept while the sandbox is off.
- It is never part of a grant's digest, never asked for by a bot, and **Allow everything** leaves it alone.
- **Owner only.** `bots.sandbox.set` and the install action are called only from the owner's Mousse window: locally only by the app window, and from another device only with the person key its router adds for a window's call (as for the system instructions). A bot, a thread it started, the command line or an ordinary agent call can't change it.

## One resolver on the bot's computer

`BotSandboxResolver` takes the saved setting, the actual provider entry (or Mousse's own runner), the kind of launch (work turn, chat turn, background command, secret command, subagent) and the command's environment. It gives exactly one result:

- `open`: the sandbox is off. Commands run on the owner's ordinary launch path for that provider.
- `held`: a tested sandbox with file and network limits.
- `unavailable`: a reason code, the reason in plain words, and whether installing a package fixes it.

About, the chat card, the bot's system text and every launch read this same result. It is a required field of `BotAuthority` (`sandbox`), so no launch is built without it. The old per-provider decisions were removed as each path moved to it.

## Off

Off removes only the bot sandbox. Commands run like the owner's own threads on that provider. These still apply:

- the grant gate (**Run commands** and the rest), approvals, and destructive-command cards;
- bound secrets, their rules and masking;
- the bot's identity;
- a filtered command environment: the service's environment and the provider's credentials never reach a bot's command.

Claude Code with the sandbox off also runs without its own subprocess scrub (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`): on Linux the scrub needs bubblewrap and socat and sandboxes every command itself, so it would bring back the very failures Off is for. Mousse's command file (`CLAUDE_ENV_FILE`, which Claude Code runs before each command) unsets the provider's credentials instead.

Codex with the sandbox off keeps the command grant gate and read-only children: a bot without **Run commands** still can't run a command or edit a file.

## On, per launcher

- **Claude Code**: Seatbelt on macOS, bubblewrap and socat on Linux and WSL 2, with the same file rules as before.
  - Network blocked: an empty, strict list of hosts.
  - Network open: Mousse's own small local HTTP proxy, named in the sandbox's `network.httpProxyPort`. It listens only on `127.0.0.1`, tunnels `CONNECT` without reading the traffic (so `gh` verifies certificates as usual), and allows every host for now. It reaches ordinary public addresses only. It follows IANA's IPv4 and IPv6 special-purpose address registries and refuses every block in them (loopback, the owner's private network, carrier-grade NAT, link-local, documentation, reserved, and anycast service ranges), plus multicast, IPv6 outside global unicast, and any address of this computer's own network cards. Each name is looked up once, every address it leads to is checked, and the connection goes to the address checked; plain `http://` follows the same rule. Any local program can connect to it: Claude Code takes an outside proxy as a bare port with no password, so the sandbox carries no secret for it. That gives a program nothing it could not reach directly. A list of sites can be added there later. The pinned Claude Code refuses a bare `*` in its list of hosts, which is why Mousse runs this proxy.
  - Windows has no Claude Code sandbox: unavailable while On.
- **Codex**: the named `mousse-bot` profile on macOS and Linux, with `network.enabled` from the setting and the rest of the disk denied (`":root" = "deny"`), which keeps Codex from retrying a failed command outside the sandbox and from widening an approved `require_escalated` one; with the sandbox on, an approval with a reason or extra permissions is declined. Unavailable on Windows (`unsandboxed_retry`), where Codex's `workspace-write` sandbox can't deny a path, so a failed command would run again outside it. The setting's revision is part of the key that decides when a Codex process is reused. While the owner has Codex command rules (`rules/*.rules` with a rule), the sandbox is unavailable with its own reason and the card, since a rule runs a command outside it; with the sandbox off those rules apply as in the owner's own Codex threads.
- **Mousse's own runner** (background commands, secret commands, Pi's `bash`, and `command_run`, the command tool of any provider that can't hold commands with the chosen network itself): one shared launcher.
  - Linux: bubblewrap with the system's folders read-only and the bot's folders writable, and a new network namespace unless the network is Direct. Direct uses this computer's network as is, so it reaches services on this computer and the local network, which Mousse's proxy refuses. Public web runs the command behind Mousse's relay (Shipped helpers, below), which gives it Mousse's proxy and nothing else.
  - macOS: `sandbox-exec` with a profile over the same folders and the network rule: Public web lets commands reach Mousse's proxy on this computer's loopback and nothing else.
  - Held commands keep their tools' settings and caches in their own scratch folder (`gh`, git, npm, pip), as the owner's home is closed to them; with the public web they are told where Mousse's proxy is in every way those tools read it, `NODE_USE_ENV_PROXY=1` included.
  - Windows: no Mousse sandbox, so unavailable while On.
  - Background commands start through Mousse's command runner ([bot-command-runner.md](bot-command-runner.md)): it checks the revision as it starts one, owns its lifetime, and keeps one the sandbox can't start for the card's **Allow once** and **Keep allowing**.
- **Pi** has no command sandbox of its own: its `bash` runs on Mousse's runner, so it is held on Linux and macOS and unavailable on Windows. On Public web its turns have `command_run` instead.
- **Antigravity** has no command sandbox, so while On its commands run on Mousse's runner through `command_run`, on Linux and macOS. On Windows they are unavailable (never faked); its chat and other tools keep working.
- **A choice a provider can't give** (Claude Code: Direct; Codex: Public web; Codex with the owner's command rules: any) runs the same way (`BotSandboxResolver.stand`). There is one tool for all of them, `secret_run`'s own path without secrets, so approvals, checks, masking, limits and Stop can't differ.
- **A provider sandbox whose check doesn't start** (Claude Code under Ubuntu's AppArmor profile for `/usr/bin/bwrap`) runs the same way too, when Mousse's runner can hold the choice. The card shows only when neither can.
- A held command whose sandbox fails to start, on any launcher, makes the sandbox unavailable and shows the card.

## Subagents

A subagent reads the bot's setting and revision, is resolved against its own entry, and is never held less tightly than its work (`subagentHold`). With the sandbox off, every subagent runs commands open as the work does.

## Changing the setting while work runs

- Tightening (turning the sandbox on, or blocking the network) stops running commands, background commands and subagents that ran under the looser setting, and closes warm sessions.
- Loosening closes warm sessions and resumes work that waited for the sandbox.
- An interrupted command is never run again by itself.

## Detection

- The probe uses the real program, the command's own PATH (not the extra folders Mousse's lookup adds), the working folder and the environment.
- Only a successful start is kept. A real start failure drops it and makes the sandbox unavailable; it is never reported as a command's failure.
- The next turn checks again, and so do Install and Off. No restart of Mousse.
- GitHub sign-in errors and DNS outages are not sandbox failures.

## Unavailable

- Nothing is blocked silently. Work that needs commands waits once, and Mousse (not the model) posts one card per reason in the bot's chat. About shows the same state. A card names the launcher that failed, and stays open until that launcher starts or the sandbox is off.
- **Install what's missing** shows only where a package fixes it (Linux or WSL 2 without `socat` or `bubblewrap`). It opens an owner's terminal on the bot's computer with the package manager's command typed (`apt-get`, `dnf`, `pacman` or `zypper`, read from `/etc/os-release`). The owner signs in to `sudo` there. When the terminal closes, Mousse checks again and resumes. Mousse's Linux packages ship bubblewrap and socat (Shipped helpers, below), so this shows only where those are missing, such as a build without them.
- WSL 1, blocked user namespaces, and an OS or provider with no sandbox get no Install button. Their reasons are specific: WSL 1 has no user namespaces and needs WSL 2; where AppArmor allows user namespaces only to profiled programs (Ubuntu 23.10 and later), the card's details say so; a bot folder on a Windows drive the sandbox can't use says to keep the bot's folders in the Linux file system. The owner's way out is another computer (WSL 2 or Linux) or **Turn off this limit**.

## Shipped helpers

Mousse's Linux app and CLI (which runs bots on servers and in WSL 2) carry `resources/sandbox-helpers`, built for each architecture (x64 and arm64) by `scripts/build-sandbox-helpers.mjs`:

- `bwrap/bwrap`: bubblewrap 0.13.1 from its release source, with libcap linked in, so it needs only glibc 2.35 or later.
- `socat/socat`: socat 1.8.1.3, built without TLS or readline, for Claude Code's own sandbox, which runs socat to reach its proxy from inside its network namespace.
- `relay/mousse-sandbox-relay`: Mousse's relay (`native/sandbox-helpers`, Rust, no crates). Mousse's runner binds it and its proxy's Unix socket into a command's sandbox (`/run/mousse-sandbox/`). It checks the proxy answers, listens on the sandbox's own `127.0.0.1:3128`, relays each connection to the socket byte for byte, runs the command with `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and their lowercase forms) naming that port and `NODE_USE_ENV_PROXY=1` (Node 24's `fetch` ignores the proxy variables without it), and exits with the command's code. When it can't, it prints `mousse-sandbox-relay: …` and exits 125, which reads as a failed start.
- `sources/`: what the licences (LGPL-2.0-or-later, GPL-2.0, libcap's BSD-3-Clause) ask to ship with them: the exact source archives bubblewrap and socat were built from, the script that built them, and libcap's copyright and licence.

How they are chosen (`linuxHelpers.ts`):

- The shipped ones come first, the system's on the command's own PATH second. Each bubblewrap is probed in turn and the first that starts is the one launches use.
- Where AppArmor allows user namespaces only to profiled programs (`kernel.apparmor_restrict_unprivileged_userns = 1`), the system's `bwrap` comes first: Ubuntu's `bwrap-userns-restrict` profile names `/usr/bin/bwrap`, and a bubblewrap at any other path starts nothing there.
- Claude Code takes no path for bubblewrap or socat from Mousse (only managed settings can set one), so a held turn puts the shipped folders first on its PATH and keeps them readable inside its sandbox.
- `MOUSSE_SANDBOX_HELPERS=system` turns the shipped helpers off; the sandbox then uses the system's alone, as before.

## Transfer

The setting travels in the bot's bundle (bundle format 3). The destination checks support again. An older destination that can't keep it refuses the transfer before the source moves.

## Defaults

- **Every bot is Off**, new and existing alike: its commands run as the owner's own threads' do, with the grant gate, approvals, secret masking and the filtered command environment still applying. The owner turns the sandbox on per bot.
- **Existing bots** get that row once, when this version first starts, after which no code reads "unset". Nothing is posted in their chats.
- **The network choice** stored with Off is open, so a bot the owner turns On has the network until they block it. Where On can't start, the card shows.

## Local servers

What becomes of a server a sandboxed command starts, and how the owner opens one.

- **Where they are kept apart.** Linux and WSL 2, sandbox on, network Blocked or Public web: each bot has one network namespace of its own (`src/mms/bots/sandbox/localNetwork.ts`), which every held command of Mousse's runner joins (background commands, secret commands, Pi's `bash`). A server one of them starts on `127.0.0.1` is reached by the bot's next such command, by no other bot, and by nothing on this computer.
  - A holder keeps the namespace: bubblewrap with `--unshare-net` and nothing else to do (`cat` on a pipe Mousse holds), started on a command's first need and ended with Mousse. It runs without `--dev`: with it, bubblewrap nests a second user namespace, and joining the network is then refused.
  - A command joins with `nsenter -U -n --preserve-credentials -t <holder>` (util-linux), then starts its own bubblewrap without a network namespace of its own. Its process namespace, files and lifetime are as before.
  - With the public web, one relay runs in the namespace for the bot (on its `127.0.0.1:3128`, to Mousse's proxy's socket) instead of one per command, which would collide on the port. The commands get the proxy variables as before. A relay that can't start fails that command's start; until one starts, the row says "Inside each command" with why.
  - The relay and each forward's socat run under `setpriv --pdeathsig KILL` where util-linux has it, so they end with Mousse even when Mousse is killed; the holder ends with it through bubblewrap's `--die-with-parent`.
  - A start that a tighter setting overtakes (the holder, the relay, a forward) ends as soon as it is up, and gives the command nothing.
  - Without `nsenter`, or where joining is refused, each command keeps a network of its own as before ("Inside each command"), and nothing can be opened.
- **Where they can't be.** Network Direct, and macOS with a network: servers listen on this computer's own network ("Reachable on this computer"); Seatbelt has no network of its own to keep them in. macOS with the network Blocked: commands can't listen at all ("Can't listen"). Windows: no Mousse sandbox. Claude Code's and Codex's own commands keep a network of their own: a bot on them starts servers as background commands, and the dialog's tooltip says so.
- **The owner's choice**, part of the setting and its revision (`servers`, `bot_sandbox` v21): **Inside only** (every bot's start) or **Ask to open**. It shows as a control only where servers are kept apart; elsewhere the row says what holds.
- **Ask to open.** The bot asks with `permission_ask`, `{server: {port, hostPort?}}`, once its server runs. The card offers **Open in browser** (a free port Mousse picks on this computer's `127.0.0.1`, opened as `http://f<8 hex>.localhost:<port>/` so the page gets no cookies or storage of other local apps, which browsers share across ports of `127.0.0.1` and `localhost`; the page opens when the answering window is on the bot's computer), **Open on port N** (the port it asked for, else the same port; never below 1024) and **Don't allow**. Either open is `bots.sandbox.forward` with the ask's id, at the revision the card's window read: owner only, as the setting (a Mousse window here, a person key from another device). A plain Allow is refused. Don't allow holds that port until the owner writes again (the repeat guard). No card where servers aren't kept apart, with Inside only, when nothing of the bot runs in its namespace yet, or when the port is open already; the bot is told why, or where it is.
- **A forward** is Mousse listening on this computer's `127.0.0.1:<port>` and handing each connection to a Unix socket in a folder of this user's alone, where socat, joined to the namespace, connects it to the server's port inside. At most eight per bot, counting those still opening. It shows under Local servers with its remove button, and the bot is told its address. It closes when the owner removes it, when the setting changes in any way that is not purely wider (the sandbox off, a narrower network, Inside only), when the bot is paused, deleted or loses Run commands, and when Mousse stops. Forwards are never stored.

## Network choices

Each launcher declares the networks it gives; any other choice is `unavailable` (`network_mode`), never swapped for a wider or narrower one:

| Launcher | Blocked | Public web | Direct | saved `open` |
|---|---|---|---|---|
| Claude Code | yes | yes, Mousse's proxy | unavailable | Public web |
| Codex | yes | unavailable | yes | Direct |
| Mousse's runner (background, secret) | yes | yes: on Linux and WSL 2 through Mousse's relay, on macOS on this computer's loopback, to Mousse's proxy | yes | Direct |
| Pi's `bash` (on Mousse's runner) | yes | unavailable | yes | Direct |

## The owner's view

About → Can use has one **Sandbox** row with its state ("Off", "On · Public web", "On · Can't start"). It opens a dialog on the modal surface that names the bot's computer and holds every setting: the switch, Files (the bot's folders; owner-granted folders fill this section later), Network, Local servers (**Inside only** or **Ask to open** where the sandbox keeps them apart, else what holds; each opened one with its remove button; see Local servers below), the bot's secrets with each one's rule, Approvals (Auto, or Full commands, the permission the owner allows on a card) and a summary of what commands reach, from the resolver. New bot shows the same controls as a step after Runs on, off by default, and the bot is written with them before its first turn.

The words below are from the first version, before the dialog; button names are now **Repair** and **Turn off this limit**.

## Words

**About → Can use**, under Run commands:

- **Sandbox commands** (switch):
  - On: "Commands can change files only in allowed folders." Codex on Windows adds "They can still read other files."
  - Off: "Commands run like they do in your own threads. Bot permissions and approvals still apply."
  - Unavailable: "On, but commands can't start on {computer}. {Reason}", with the two buttons.
- **Allow network for sandboxed commands** (switch, indented):
  - On: "Sandboxed commands can use the network."
  - Off: "Sandboxed commands can't use the network."
  - Sandbox off: "Applies when the sandbox is on." (dimmed)
  - Not supported: "Not available with {provider} here. {Reason}" (dimmed)

**Unavailable card** (chat and About):

- Title: **Command sandbox unavailable on {computer}**
- Reason, one of:
  - "{Provider} needs {socat / bubblewrap / socat and bubblewrap} to start sandboxed commands."
  - "This computer uses WSL 1. The sandbox needs WSL 2."
  - "This computer blocks the Linux feature the sandbox needs."
  - "{Provider} has no command sandbox on {OS}."
  - "{Provider} can't {allow / block} command network access here."
  - "Codex can't keep commands in the sandbox while you have Codex command rules." (the owner's own Codex rules files, which Codex applies before any approval and the sandbox: an `allow` rule, which Codex's "don't ask again" writes, runs a command outside the sandbox. With the sandbox off they apply as in the owner's own threads.)
  - "{Provider} couldn't start the sandbox." (what it printed, under Details)
- "This bot's work is waiting. Mousse checks again on the next turn."
- Buttons: **Turn off sandbox for this bot**, and **Install what's missing** only when a package fixes it.

**The bot's system text**, under "What your owner allows now":

- On, network blocked: "Your command sandbox is on. Commands can change files only in allowed folders and can't use the network. If a command needs the network, tell your owner they can turn on "Allow network for sandboxed commands" in About → Can use. Don't work around it."
- On, network open: "Your command sandbox is on. Commands can change files only in allowed folders and can use the network."
- Off: "Your command sandbox is off. Commands run like your owner's own. Your permissions and approvals still apply."
- Unavailable: "Your command sandbox can't start on {computer}: {reason}. Commands can't run now. Point your owner to "Turn off sandbox for this bot" on the card or in About → Can use, and to "Install what's missing" when the card shows it. Never tell them to type install commands or restart Mousse."

**What the bot tells its owner**: "I couldn't run commands on {computer}: {reason}. Choose **Turn off sandbox for this bot** on the card or in About → Can use." When Install is offered: "To keep the sandbox on, choose **Install what's missing**. I'll check again on my next turn."

## Not done

- A resolver keyed only by bot and entry: background and secret commands have no entry.
- A true/false network value: a list of sites would need a new shape.
- Copying `bots.permissions.set`'s remote route: it has no person key.
- Showing the switch while background commands, secret commands or subagents still followed the old rules.
- A bare `*` list of hosts on Claude Code: the pinned CLI refuses it.

- Holding servers apart on macOS: Seatbelt can allow loopback only for all of this computer's services at once, which would let a Blocked command reach them.

## Revisit when

- Claude Code accepts an allow-all network rule itself: drop Mousse's proxy.
- Antigravity gains a command sandbox, or Pi one of its own.
- Owners ask for a list of sites per bot.
