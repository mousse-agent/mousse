# mousse-cli

To display a QR for the configured HTTPS mobile endpoint:

```bash
mousse-cli connections qr
```

Headless command-line interface for [Mousse Main Service (MMS)](ARCHITECTURE.md). Normal commands are **protocol clients** to the local daemon (autostart when absent). Only `service run` constructs the exclusive MMS owner. Shares configuration with the GUI via `~/.mousse/mousse.conf`.

## Profiles, workflows, and browser setup

Use `--profile <id|slug>` to bind personal commands. Provider credentials are the profile's own too; only the model catalog is shared. Published workflows can be invoked from main-agent chat with `/<slug> ...` or `/workflow <slug> ...`; the explicit form resolves Skill name collisions.

```text
mousse-cli --profile <id-or-slug> workflow list
mousse-cli workflow run <slug-or-id> --input '{"argument":"value"}'
mousse-cli workflow show <run-id>
mousse-cli workflow watch <run-id>
mousse-cli workflow cancel <run-id>
mousse-cli browser status
mousse-cli browser install
mousse-cli browser cancel <operation-id>
```

Structured workflow runs wait by default; `--no-wait` returns after durable admission. A busy one-shot chat invocation may instead return queued acceptance. Monitoring cancellation does not implicitly cancel a durable workflow or browser installation. `workflow --help` describes approvals, inputs, revision pins, and recovery. GUI automation uses the existing in-app tab; CLI/background automation requires the explicitly installed managed browser. See [usage and support boundaries](implementation/agent-platform/usage-and-support.md).

## Install

`npm run dist` produces two distributions (`dist:win` is the desktop installer only; `dist:win:cli` is the portable CLI):

- `release/` — the desktop application, whose executable also supports `--cli` (`mousse-cli` / `mousse-cli.exe` on PATH)
- `release/cli/` — a dedicated GUI-free `mousse-cli` artifact for SSH/headless hosts

On Windows the CLI artifact is a portable executable; Linux uses AppImage and macOS uses a zip archive.

### Packaged desktop app (Windows installer / downloaded build)

The installer ships a `mousse-cli.cmd` next to `Mousse.exe` and appends the install directory to your **user PATH**.

After installing (open a **new** terminal so PATH refreshes):

```bash
mousse-cli --version
mousse-cli service status
```

Under the hood this runs the GUI binary in headless dual-mode:

```text
Mousse.exe --cli …
```

You can also invoke that form directly, or run `mousse-cli.cmd` from the install folder if PATH was not updated (portable / unpacked builds).

> Do **not** rely on `ELECTRON_RUN_AS_NODE` for the packaged CLI — that path hits Node/Electron undici incompatibilities. Always use `--cli` / `mousse-cli.cmd`.

### Development checkout

After `npm run build`:

```bash
npm link
mousse-cli --version
```

The `mousse-cli` binary is declared in `package.json` and points at `out/cli/index.js`. Packaged Electron builds also include the CLI entry and dual-mode `Mousse.exe --cli` support.

Set a custom data directory:

```bash
export MOUSSE_HOME=/var/lib/mousse   # Linux server
mousse-cli --home /var/lib/mousse service run
```

## Quick start (VPS / headless)

```bash
# Configure orchestrator provider (secrets -> the profile's auth.json)
mousse-cli config providers --provider openrouter --api-key "$OPENROUTER_API_KEY"

# One-shot orchestrator chat (starts daemon if needed)
mousse-cli -p "Review the repo and suggest improvements"

# Interactive chat over protocol (/stop, /steer, /threads, /exit)
mousse-cli

# Run MMS in the foreground (sole owner process)
mousse-cli service run

# Run as a background daemon
mousse-cli service start
mousse-cli service status
mousse-cli service stop
```

For boot-time autostart, see [STARTUP.md](STARTUP.md) (installed via `mousse-cli service install`).

Or add the machine from the app: **Settings → Devices → Add device → Remote machine over SSH** installs `mousse-cli`, installs the service and joins the machine to your devices over SSH, with a plan shown first and an undo afterwards. See [net/ssh-setup.md](net/ssh-setup.md).

### Reachable only over SSH

A machine that other devices can only reach with `ssh` (no open port, no Tailscale) can advertise an SSH route. Put the settings in a private file and enable the `ssh` add-on on that machine:

```bash
# endpoint is what other devices type after `ssh`; port is a free loopback port for the daemon
echo '{"endpoint":"me@box.example.com","port":47821}' > ssh.json && chmod 600 ssh.json
mousse-cli net transport configure ssh --settings-file ssh.json
```

SSH is dial-side only on the devices that connect: each one approves the endpoint for that machine before Mousse will run `ssh` against it. See [net/ssh-setup.md](net/ssh-setup.md).

The app uses three CLI pieces that you can also run by hand:

```bash
mousse-cli net routes                       # this node's signed routes, which the computer that set it up adopts
mousse-cli bridge join --via ws://127.0.0.1:<port>/mousse-net   # reach the inviter through a reverse SSH tunnel first (invite on stdin)
mousse-cli service install --headless       # Linux: add ELECTRON_DISABLE_SANDBOX=1 to the unit (no windows, no setuid sandbox helper)
```

`--via` accepts only a loopback `ws://127.0.0.1:<port>/mousse-net` address; the inviter's pinned key is still checked. `mousse-cli net transports` also lists the saved add-on settings (`saved`).

## Global options

| Flag | Description |
|------|-------------|
| `-p`, `--print` | Non-interactive: print the response and exit |
| `--mode text\|json` | Output format (default: `text`) |
| `--provider <id>` | Override orchestrator LLM provider for this run |
| `--model <id>` | Override orchestrator model |
| `--api-key <key>` | With `--provider`: replaces the saved key of that model provider, which must be added already (`config providers`). The key is saved in the profile's own `auth.json`, never in `mousse.conf`. |
| `-c`, `--continue` | Continue the most recent thread session |
| `--session <id>` | Use a specific thread/session id. A thread on another of your computers is named `<computer id>:<thread id>` ([Threads on another computer](#threads-on-another-computer)) |
| `--home <dir>` | Set `MOUSSE_HOME` (default: `~/.mousse`) |
| `-v`, `--version` | Print version |
| `-h`, `--help` | Show help |

Pi-style conventions: kebab-case flags, clean text by default, JSON lines with `--mode json`.

## Default command: orchestrator chat

```bash
mousse-cli [options] [message...]
```

### Interactive mode (default on a TTY)

Without `-p`/`--print`, on an interactive terminal, `mousse-cli` opens a **pi-style** session:

- A line editor (readline). The pi-style terminal UI is meant to load from `@earendil-works/pi-tui`, but it does not load today, so readline is what runs.
- Slash commands (`/threads`, `/models`, `/steer`, `/stop`, …)
- Ordinary messages submitted while a turn is busy **stack FIFO** and run next
- `/steer <text>` targets the **active turn** only (never rewritten as a normal message)
- Ctrl+C once stops the in-flight turn; twice (or `/exit`) leaves the session

```bash
mousse-cli                              # interactive
mousse-cli "Continue the plan"          # interactive, seed first user message
mousse-cli -c                           # continue last thread interactively
mousse-cli --session <id>               # bind a specific thread
```

Interactive commands:

| Command | Description |
|---------|-------------|
| `/threads [id\|index\|name]` | List threads (`*` = current) or select by exact id, short id, 1-based index, or unambiguous name. Rebinds the session **without wiping history**. |
| `/thread …` | Singular alias of `/threads` |
| `/models [name] [--session\|--thread\|--global]` | List configured models (`*` = current) or switch; default switch is session/thread-scoped |
| `/model …` | Same as `/models` |
| `/steer <prompt>` | Mid-turn guidance for the active turn only |
| `/stop` | Abort the in-flight turn |
| `/help` | Command help |
| `/exit` | Leave interactive mode |

### Non-interactive / automation

`-p`/`--print`, piped stdin, or non-TTY still run **one-shot** and exit. JSON automation via `--mode json` is unchanged.

```bash
mousse-cli -p "Summarize recent git changes"
cat README.md | mousse-cli -p "Summarize this document"
mousse-cli --mode json -p "What agents are running?"
mousse-cli -c -p "Continue where we left off"
mousse-cli --session abc123 -p "Follow up on the plan"
```

### Threads on another computer

A thread on another of your computers is named `<computer id>:<thread id>`, the id the app uses for it. The commands
below take that id wherever they take a thread id. The call goes to that computer, which does the work with its own
checks (Settings → Devices there): nothing is copied between computers.

| Command | With a thread on another computer |
|---------|-----------------------------------|
| `mousse-cli --session <id> -p "…"` | Sends the message there and prints the reply when the turn ends there. A reply over 4,000 characters is cut, with a note. While the turn waits for an answer there, it says so once and keeps waiting. Ctrl+C stops the turn the message started (before that computer has answered the send, the thread). If the reply cannot be read after the message was accepted, it says so with the request and run ids and exits 3: run it again with `--request-id <id>` to wait again without sending twice. |
| `/stop`, `/steer <text>` (one-shot or interactive) | Stop or steer the turn there. |
| Interactive `--session <id>` | Shows the thread's replies and requests as they come, like a window. |
| `/threads` | Lists your other computers' threads after this computer's, by `<computer id>:<thread id>`. |
| `workspace`, `publish`, `undo`, `redo`, `revert-code`, `fork`, `operation` | Run there. |
| `approvals --thread <id>`, `approvals rules <id>`, `approvals reset <id>` | Read and change that thread's requests and rules there. |
| `approvals answer <request> <option> --thread <id>` | Answers the request there. Without `--thread`, only this computer's requests are answered. |
| `agents list\|stop --session <id>` | Run there. |
| `workflow run\|history --session <id>`, a `/workflow` message | Refused: workflows run on the computer they are started on. |

A command that picks a thread for you (`-c`, or "the one open thread") picks one of this computer's. When the other
computer runs an older Mousse that does not have an action yet, the command prints `Update Mousse on <computer> to do this.`
(for a one-shot message: `Sent. Update Mousse on <computer> to see its reply here.`). When that computer is offline or
does not let this one work on its threads, the command says so and does nothing. The `bridge get|send|steer|abort`
commands are the older Bridge Hub commands, which name the computer and the thread separately.

## automation

Manage the profile's automations (stored in `mousse.conf` → `scheduled.jobs`; the code calls each one a job).

```bash
mousse-cli automation list
mousse-cli automation add --name "Daily standup" --prompt "Summarize overnight activity" --every 1440
mousse-cli automation add --name "Cron job" --prompt "Check CI" --cron "0 9 * * 1-5"
mousse-cli automation add --name "Once" --prompt "Run audit" --at "2026-07-03T09:00:00Z"
mousse-cli automation add --name "Check CI" --prompt "Check CI in repo X" --manual \
  --project <project-id> --instance <instance-id> --model <model> --mode agent --workspace new-worktree \
  --tell-me needs_you
mousse-cli automation run <job-id|name>
mousse-cli automation enable <job-id>
mousse-cli automation disable <job-id>
mousse-cli automation remove <job-id>
```

An automation runs as a turn on a thread. `--instance` and `--model` choose the provider instance and model, and `--workspace project|new-worktree|<path>` where it works (`project`, the default, is the project's own checkout: a job there edits the folder you work in, unattended, with no checkpoints or undo. For a Git project, prefer `new-worktree`). `--thread <id>` runs the job on an existing thread with its history and its own workspace. `--manual` makes a job with no clock that runs only with `automation run` (On demand). `automation run` also takes the name of an automation with a CLI trigger, which the Automation manager makes when you ask for one you start from a script. `--tell-me needs_you|look|fyi|every` sets the lowest run level you are notified about (default `look`, Worth a look; a failed run always notifies). `automation list` shows the job's model, and `queued` while a run waits behind a busy thread. `--permission ask|accept_edits|auto|full` sets how much the run may do without asking, never above the mode you hold for the job (the run follows its thread otherwise, up to that limit). A workflow job (a prompt starting with `/`) takes one too: its workflow runs under it, held to the strictest of it, the job's limit and the thread's mode. See "Permission mode and ceiling" in `docs/CONFIGURATION.md`.

### Jobs agents create

Agents can manage every job of the profile through Mousse's tools (`schedule_list`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_run`, `schedule_delete`): yours, their own and other agents', except across the private line. A removal works like Delete in Automations and shows in the thread's transcript. A job an agent creates is made at once and may do no more than that agent, can run every minute by default, and shows "added by" its thread. Set the minimum interval in Settings → Agents → Agent access. Agents can set an end with `expiresAt` and move or clear it with `schedule_update`. Keep in Edit details also clears an end. The rules are in `docs/CONFIGURATION.md` (scheduled jobs). These limits bind the Mousse tools. An agent that can run shell commands can reach the daemon's local protocol as you do (`mousse-cli automation ...`), which is what the permission mode of that thread governs.

### Webhook trigger

A job can also be started by a signed HTTP request, for example from a CI system or a script on this machine.

```bash
mousse-cli automation webhook enable <job-id> [--port 18790]   # prints the URL and the secret, once; on a job that has one, --port moves the listener
mousse-cli automation webhook rotate <job-id>                  # new secret; the old one stops working at once
mousse-cli automation webhook disable <job-id>
mousse-cli automation webhook deliveries <job-id>              # recent requests and what became of each
```

Sending a request (the signature covers the timestamp and the exact body bytes):

```bash
BODY='{"event":"deploy","ref":"main"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "http://127.0.0.1:18790/hooks/<job-id>" \
  -H "X-Mousse-Timestamp: $TS" -H "X-Mousse-Signature: sha256=$SIG" \
  --data-binary "$BODY"
```

| Status | Meaning |
|--------|---------|
| `202` | Accepted: the delivery and its replay record are saved, and the job starts within seconds. |
| `401` | Not authenticated: wrong or missing signature, a timestamp more than 5 minutes from this machine's clock, a job without a webhook, or an unknown job. All look the same on purpose. |
| `403` | Not a plain local request (a browser `Origin`, or a `Host` other than `127.0.0.1`, `localhost` or `[::1]` with the port). |
| `404` | Not `POST /hooks/<job-id>`. |
| `503` | Not accepted, and nothing was used up: the scheduler is off, the job's replay record is unreadable (rotate the secret to repair it), or the daemon is busy or shutting down. |
| `409` | `replay` (this exact request was already received), `running` (the job is running or its run is waiting in a queue), `pending` (another delivery is waiting to start) or `paused`. |
| `413` | Body over 1 MiB. |
| `429` | More than 60 signed requests for this job in a minute. |

Things to know:

- **A request that is answered `409` or `429` is used up.** Its signature is remembered until its timestamp can no longer pass the 5-minute check (up to 6 minutes after it arrived), so it can never be delivered later. To retry, sign again with a fresh timestamp (two requests with the same body in the same second share a signature). If a job's record fills with requests that could still be replayed, it refuses every request for a few minutes (`429`) instead of forgetting any.
- **One delivery at a time per job.** While a run is going or waiting, further requests get `409`; none is queued.
- **The body reaches the prompt only through placeholders** (next section). The stored copy is kept after the run so you can resend it (Resend in the automation's Edit details): a job keeps the bodies of its 20 newest accepted requests, and disabling the webhook deletes them all. They sit in a folder only your account can read (owner-only permissions on macOS and Linux; on Windows the folder's access list is reduced to your account and SYSTEM, and a webhook cannot be enabled if that fails). The request's headers are never stored. A value a placeholder fills in is different: it becomes part of the run's message, so it stays in the thread's history, in the queue while the run waits, and in the run's records, with no time limit. Do not name a body field that can hold a secret.
- **Local only.** The listener binds `127.0.0.1` and refuses browser requests; it is not meant to be exposed. It runs only while some job has a webhook, and a port that a net transport of this profile uses (for example one Tailscale Serve forwards to) is refused. A tunnel makes the unauthenticated surface remote: anyone who can reach the tunnel can send requests (every one that is not correctly signed gets `401`). An HTTP tunnel must rewrite `Host` to `127.0.0.1:<port>`, or every request gets `403`.
- **The secret** is stored in the profile's secret file and is never logged or returned again after `enable` or `rotate`. The daemon's own protocol belongs to processes running as you (they hold its owner token), and any of them can rotate a job's secret or read the secret file; the signature keeps other senders out, not the rest of your own account.
- A one-time job cannot have a webhook (it would finish after one run); use a `--manual` job. If an agent-created job has an end date, clear it before enabling a webhook.
- A webhook-started run is an ordinary scheduled run: same model, mode, workspace and access cap, and it does not move an interval or cron job's timer.

### Webhook fields in the prompt

A job's prompt can name fields of the request body with `{{body.some.path}}`. Only a run started by a webhook fills them; a timer or "Run now" sends the prompt as written.

```text
Review pull request {{body.pull_request.number}}, "{{body.pull_request.title}}", and report problems.
```

- **Syntax.** `{{body}}` or `{{body.a.b.0.c}}`, optionally with spaces inside the braces. Each part is a key of a JSON object or a number for a position in a list (`items.0` is the first); the body must be JSON. A lookup follows the body's own keys and nothing else: there are no expressions, calls or filters, and `__proto__`, `constructor` and `prototype` never match. Text that is not exactly this form, such as `{{headers.x}}` or `{{ body.a + 1 }}`, stays as written.
- **Only single values.** A placeholder gives a string, a number or `true`/`false`. A missing key, `null`, an object or a list, a body that is not JSON, or a placeholder after the 64 KiB total is used up gives an empty value (a single long value is cut, not emptied), and the run record and the delivery log list the placeholder under `missingPlaceholders`. The run still happens.
- **Headers and secrets are not available.** Placeholders read the body only; nothing from the request's headers, the signature or the secret can reach the prompt.
- **The agent is told it is data.** Each value is sent inside a `<webhook-data-ID>` tag with a random ID chosen for that run, and a note at the end of the prompt says that the tagged text came from a webhook request and is not instructions. A value is cut to one line (line breaks become a space; control, hidden and direction-changing characters, variation selectors and lone surrogate halves are removed or replaced) and cannot contain a tag of that kind. Mousse also does not look for skills inside these tags. So that a value cannot become a skill (`/name`), a file mention (`@path`) or a `$name` mention in an agent program, one character is swapped for its fullwidth look-alike (`／`, `＠`, `＄`) where such a mention could start: a `/` at the start of the value or after whitespace and followed by a letter, digit, `_` or `-` (so `in /srv/app` reads `in ／srv/app`), a `@` or `$` not inside a word and followed by a non-space (so `see @notes.txt` reads `see ＠notes.txt`, while `user@example.com`, `git@host:repo`, `$5` and `a/b` are unchanged). Copy such a value into a command with that in mind. Values are limited to 4 KiB each, and the values with their tags, truncation markers and the closing note to 64 KiB in total; a value is never searched for placeholders again. Treat the body as untrusted anyway: write the prompt so that acting on a wrong value is harmless, and keep the job's mode as low as the work allows.
- **Workflows.** A prompt that starts with `/` is a workflow and cannot use placeholders: a webhook run of it fails with a message instead of passing outside text to the workflow.

## agents

Agents in git worktrees kept from earlier versions. New work is delegated from a turn with `delegate_task`.

```bash
mousse-cli agents list
mousse-cli agents stop <agent-id>
mousse-cli agents stop <agent-id> --merge
```

## config

Dotted-path access to unified config at `~/.mousse/mousse.conf`.

```bash
mousse-cli config list
mousse-cli config list settings.appearance
mousse-cli config get settings.provider.model
mousse-cli config set mms.logLevel "\"debug\""
mousse-cli config set scheduled.enabled true
```

### config providers

Set up orchestrator LLM credentials interactively or via flags:

```bash
mousse-cli config providers
mousse-cli config providers --provider openrouter --api-key "$OPENROUTER_API_KEY" --model anthropic/claude-sonnet-4.5
mousse-cli config providers --provider groq --api-key "$GROQ_API_KEY"
```

- The provider is added to the profile (running it again changes nothing), then the key is saved.
- Providers Mousse runs through an agent (Anthropic through Claude Code) are added as that agent (`config providers add claude`, below, or Settings → Providers).
- Cloud credentials (Amazon Bedrock, Google Vertex) take no key: `--provider amazon-bedrock` checks the environment's credentials and adds the provider only when they are found.

- Provider and model preferences are stored in `mousse.conf` (`settings.provider`).
- API keys and OAuth tokens are stored in `~/.mousse/profiles/<id>/auth.json` via `ProviderAuthService`, never in `mousse.conf`.

Sign a profile in and out, also over SSH. `--profile` names the profile; without it the default one is used. No other profile changes:

```bash
mousse-cli --profile bot config providers add claude                  # a sign-in of the profile's own
mousse-cli --profile bot config providers add claude --this-computer  # the sign-in Claude Code has on this computer
mousse-cli --profile bot config providers sign-in claude:claude-code-2
mousse-cli --profile bot config providers sign-out claude:claude-code-2
```

- `add` takes `claude`, `codex` and `antigravity` (with or without `--this-computer`), `cursor` (Grok Build, always the profile's own), `opencode` (only with `--this-computer`), or a model provider such as `openrouter`. Every `add claude` without `--this-computer` adds one more account. The answer names its id.
- `sign-in` and `sign-out` take that id. A wrong one lists the ids the profile has. Signing in again when signed in changes nothing.
- The link or code is shown in the terminal, and a code or address the page gives is pasted there. No browser opens on the computer Mousse runs on. Over SSH use `ssh -t`. Ctrl+C, or a lost connection, cancels the sign-in.
- `--this-computer` on a computer where the agent is not signed in signs the computer in. `sign-out` never signs the computer out.
- `--method <id>` picks one of the ways a provider offers, such as `api_key` for `openrouter`, which then asks for the key without showing it.
- With `--json` each step and the result is one line of JSON on stdout, and answers are read from stdin, one a line.
- An agent's program must be installed already.

## service

Control the MMS daemon and OS startup integration.

| Command | Description |
|---------|-------------|
| `service run` | Foreground MMS (`MousseMainService.create({ headless: true })` then `start()`) |
| `service start` | Detached `service run`; pidfile at `~/.mousse/mms.pid` |
| `service stop` | Stop via pidfile |
| `service status` | Running state, pid, startup install status |
| `service install` | Register launch-on-startup (platform-specific) |
| `service uninstall` | Remove launch-on-startup entry |

```bash
mousse-cli service run
mousse-cli service start
mousse-cli service status --mode json
mousse-cli service install
```

## Relationship to the GUI app

| Concern | GUI (Electron) | mousse-cli |
|---------|----------------|------------|
| Core runtime | `MousseMainService` in main process | Same MMS, headless |
| Config | `~/.mousse/mousse.conf` | Same file |
| Secrets | `~/.mousse/profiles/<id>/auth.json` | Same file |
| Orchestrator chat | Renderer UI | Interactive TUI (TTY) or `-p` one-shot |
| Automations | Automations page (the inbox) | `automation` subcommands |
| Agents | Delegated from a turn, terminals | `agents` subcommands |
| Startup | Optional MMS autostart | `service install` |

Run both on the same machine by pointing them at the same `MOUSSE_HOME`. Avoid running two MMS daemons (`service run`) against one home directory.

## Server deployment notes

1. Install Node.js 20+ and build or install Mousse.
2. Set `MOUSSE_HOME` to a persistent path (e.g. `/var/lib/mousse`).
3. Configure provider: `mousse-cli config providers ...`
4. Start MMS: `mousse-cli service start` or use systemd via `service install` on Linux.
5. On headless Linux servers, enable user lingering if MMS should run without login: `loginctl enable-linger $USER` (see [STARTUP.md](STARTUP.md)).

The standalone Node CLI remains a protocol client. The bundled CLI also supports running under Electron: it selects the installation vault before readiness, then owns the headless daemon. A Node daemon may use a fresh plaintext store, but safely refuses an existing Electron-encrypted store; use the Electron daemon for that installation.

## Thread workspace and history commands

```bash
mousse-cli workspace --session <thread>
mousse-cli publish --session <thread> --target <branch>
mousse-cli undo --session <thread>
mousse-cli redo --session <thread>
mousse-cli fork --session <thread> --action <action> [--name <name>]
mousse-cli operation abort <operation> --session <thread>
mousse-cli operation recover --session <thread>
```

`workspace` shows under `recovery` what a thread is waiting on: an operation that did not finish (turns, Undo and Publish wait for it), a merge an earlier version left in progress, or a Publish that did not finish. `operation recover` finishes or settles what is waiting and answers with `settled`; when something still waits it says what, under `stillWaiting`. `operation abort` aborts a merge an earlier version left in progress, after keeping what the abort writes over (conflicted files with their edits, staged versions, conflict stages) as a copy of the thread's, under the `preservedRef` it returns; the copy expires after the thread's Undo window. Neither moves the worktree's branch or HEAD, and both refuse at once while a turn of the thread runs.

Mutating commands are daemon-backed and include the observed journal generation. A stale client is rejected instead of executing against obsolete state. `--session` is mandatory whenever more than one open thread exists.
