export const CLI_NAME = 'mousse-cli'

export const ROOT_HELP = `${CLI_NAME} — headless Mousse orchestrator CLI

Usage:
  mousse-cli [options] [message...]          Interactive orchestrator chat (TTY) or one-shot
  mousse-cli chat "/<workflow> --arg value"   Invoke a published workflow from chat
  mousse-cli automation <subcommand>         Manage automations (alias: schedule)
  mousse-cli approvals [answer <id> <option>|rules <thread>|reset <thread>] List or answer approval requests, list or revoke a thread's "always" rules
  mousse-cli workflow <subcommand>          Run and inspect durable workflows
  mousse-cli browser <status|install|cancel> Manage browser automation setup
  mousse-cli agents <subcommand>             Spawn/list/stop background CLI agents
  mousse-cli engine fsck                     Check Run Engine state for inconsistencies
  mousse-cli config <subcommand>             Read/write ~/.mousse/mousse.conf
  mousse-cli service <subcommand>            MMS daemon control and startup install
  mousse-cli update <subcommand>             Update this Mousse without its desktop app (Linux)
  mousse-cli storage export-json             Write threads back as JSON before a downgrade
  mousse-cli diagnostics memory [report]     The service's memory log, and a prefilled issue
  mousse-cli relay serve                    Run a self-hosted relay in the foreground
  mousse-cli net <subcommand>               Network identity, transports and recovery
  mousse-cli net-engine <subcommand>        Devices, pairing and routes of the new networking
  mousse-cli bridge <subcommand>            Link and control my devices
  mousse-cli spaces <subcommand>            Shared channels, membership and durable posts
  mousse-cli bots <subcommand>              Owner-local bot configuration and controls
  mousse-cli control <subcommand>            Retired Control Protocol 2.0 command
  mousse-cli connections <subcommand>        Retired mobile pairing command
  mousse-cli login                           Retired Control Protocol 2.0 login
  mousse-cli logout                          Retired Plus sign-out command
  mousse-cli workspace --session <id>        Show authoritative thread workspace status
  mousse-cli publish --session <id> --target <branch>
  mousse-cli undo|redo --session <id>         Compensate the latest thread action
  mousse-cli revert-code --session <id> --action <id>
  mousse-cli fork --session <id> --action <id>
  mousse-cli operation abort <id> --session <id>
  mousse-cli operation recover --session <id>

Global options:
  -p, --print                 Print response and exit (non-interactive / automation)
  --mode <text|json>          Output format (default: text)
  --json                     JSON output (workflow progress uses one event per line)
  --provider <id>             Override orchestrator LLM provider
  --model <id>                Override orchestrator model
  --api-key <key>             With --provider: replace the saved key of that added model provider
                              (shared by every profile on this device). Add one with config providers
  -c, --continue              Continue the most recent thread session
  --session <id>              Use a specific thread/session id. A thread on another of your
                              computers is named <computer id>:<thread id>
  --home <dir>                MOUSSE_HOME directory (default: ~/.mousse)
  --profile <id|slug>         Bind this invocation to a profile (providers stay shared)
  -v, --version               Show version (with --json, also contract versions)
  -h, --help                  Show help

Interactive chat (default on a TTY without -p):
  Ongoing transcript + input (pi-style TUI when pi-tui is available).
  Messages while busy stack FIFO. Ctrl+C stops a turn; twice or /exit quits.

  /threads [id|index|name]    List or select a thread (history preserved); other computers'
                              threads are listed by <computer id>:<thread id>
  /thread …                   Alias of /threads
  /models [name]              List or switch models (* marks current)
  /model [name]               Same as /models
  /steer <prompt>             Mid-turn guidance for the active turn only
  /stop                       Abort the in-flight turn
  /approve [id]               Allow an approval request once (the id is needed when several wait)
  /approve always [id]       Allow this exact request again for this thread, without asking
  /deny [id] [reason]        Deny it, with a reason for the agent
  /help                       Interactive command help
  /exit                       Leave interactive mode
  /<workflow> [arguments]     Run a published workflow in the current profile
  /workflow <name> [...]     Resolve a workflow/skill name collision explicitly
  /skill <name> [...]        Select a Skill explicitly
  //text                      Send literal text beginning with a slash

One-shot (-p / piped / non-TTY):
  /stop                       Abort if a turn is in-flight in this process
  /steer <prompt>             Steers only when a turn is active (no silent fallback)
  /<workflow> [arguments]     Run via the same resolver used by the app
  --request-id <uuid>         Reuse after a lost reply: the same send is answered, never run twice
  --no-wait                  Return after workflow admission (otherwise wait)
  --private                   Start a private thread: it stays on this computer, hidden from your other devices

Quote a complete slash invocation so the shell passes its named arguments as text.
For a busy thread, chat reports queued acceptance; inspect workflow history to follow it.
Interactive chat returns after admission. Durable runs continue in the daemon.
Slash invocations do not accept provider, model or API-key overrides.

Examples:
  mousse-cli                              # interactive
  mousse-cli "Continue the plan"          # interactive, seed first message
  mousse-cli -p "Summarize this repo"     # print and exit
  cat README.md | mousse-cli -p "Summarize this text"
  mousse-cli --mode json automation list
  mousse-cli service run
`

export const AUTOMATION_HELP = `Usage ("schedule" is an alias of "automation"):
  mousse-cli automation list
  mousse-cli automation add --name <name> --prompt <text> --every <minutes>
  mousse-cli automation add --name <name> --prompt <text> --cron <expr>
  mousse-cli automation add --name <name> --prompt <text> --at <iso-datetime>
  mousse-cli automation add --name <name> --prompt <text> --manual
  mousse-cli automation remove <id>
  mousse-cli automation run <id|name>   An automation's id, or the name of one with a CLI trigger
  mousse-cli automation extend <id> [--days 7]   Give an automation an agent added more time (default 7 days)
  mousse-cli automation enable <id>
  mousse-cli automation disable <id>
  mousse-cli automation webhook enable <id> [--port <port>]   (on a job that has one, --port moves the listener)
  mousse-cli automation webhook rotate <id>
  mousse-cli automation webhook disable <id>
  mousse-cli automation webhook deliveries <id>

Webhook: "enable" and "rotate" print the URL (127.0.0.1 only) and the signing secret, once. A request is
POST /hooks/<id> with X-Mousse-Timestamp (unix seconds) and X-Mousse-Signature: sha256=<hex>, the HMAC-SHA256
of "<timestamp>.<raw body>" under the secret. The body does not reach the job's prompt.

Options for add:
  --instance <id> --model <model>   Provider instance and model every run uses
  --permission ask|accept_edits|auto|full
                                    How much the run may do without asking. Never above the mode you hold when
                                    you create the job (its thread's, else the default for new threads).
                                    Without it the run follows its thread's mode, up to that limit. A workflow
                                    job (a prompt starting with /) runs its workflow under the same mode
  --tell-me needs_you|look|fyi|every  The lowest report level you hear about (default look; failures always)
  --project <id>                    Project the run works in
  --thread <id>                     Run as a turn on this thread, with its history
  --workspace project|new-worktree|<path>
                                    Project checkout (default; an agent edits your own folder, unattended,
                                    with no undo: prefer new-worktree in a Git project), a new worktree
                                    per run, or an existing worktree
  --manual                          No clock: it runs only with "automation run" (On demand)
`

export const WORKFLOW_HELP = `Usage:
  mousse-cli [--profile <id|slug>] workflow list
  mousse-cli workflow info <slug|id>
  mousse-cli workflow run <slug|id> [--input <json> | --input-file <path>]
    [--revision <hash> | --draft --expected-draft <hash>]
    [--session <thread-id>] [--project <project-id>] [--request-id <uuid>]
    [--wait | --no-wait] [--json]
  mousse-cli workflow history [--definition <id>] [--session <thread-id>]
    [--limit <1..100>] [--before <cursor>]
  mousse-cli workflow show|watch|pause|resume|cancel <run-id>
  mousse-cli workflow trace <run-id> [--after <sequence>] [--limit <1..100>]
  mousse-cli workflow approve <run-id> --approval-id <id> (--yes | --deny)
  mousse-cli workflow answer <run-id> --node <id> --instance <key>
    (--input <json> | --input-file <path>)
  mousse-cli workflow reconcile <run-id> --node <id> --instance <key>
    --attempt <number> --decision fail

Run waits by default. --no-wait returns after durable admission. The daemon pins
the published revision atomically; --revision selects an exact published version.
Draft execution requires the exact saved draft hash. Inputs are JSON, never shell code.
Keep the printed request ID and identical arguments when retrying a lost acknowledgement.
The workflows command is an alias of workflow. Provider overrides are not accepted.

Wait exit codes: 0 succeeded; 1 execution failed; 2 invalid request/dependency or
connection failure; 3 human input/approval required; 4 cancelled; 5 recovery required.
Waiting for human input leaves the durable run pending. Inspect it with show and
use approve/answer explicitly, then watch. Trace/history return bounded pages.
Ctrl+C during run --wait requests cancellation of that foreground run. Ctrl+C
during watch only stops monitoring (exit 130); disconnect alone does not cancel.
`

export const AGENTS_HELP = `Usage:
  mousse-cli agents list
  mousse-cli agents stop <id> [--merge]

Lists and stops agents kept from earlier versions. Delegate new work from a turn.
`

export const ENGINE_HELP = `Usage:
  mousse-cli [--profile <id|slug>] engine fsck [--json]
  mousse-cli engine mcp-stdio --url <http://127.0.0.1:port/mcp> [--token <token>]

fsck reads the selected profile's run state from disk (no daemon connection) and
lists inconsistencies. Exits 1 when any finding has severity error.

mcp-stdio relays a stdio MCP client to the daemon's Mousse MCP server. The bearer
token is read from MOUSSE_MCP_TOKEN unless --token is given.
`

export const THREAD_ACTION_HELP = `Usage:
  mousse-cli workspace --session <thread>
  mousse-cli publish --session <thread> --target <branch>
  mousse-cli undo --session <thread>
  mousse-cli redo --session <thread>
  mousse-cli revert-code --session <thread> --action <action>
  mousse-cli fork --session <thread> --action <action> [--name <name>]
  mousse-cli operation abort <operation> --session <thread>
  mousse-cli operation recover --session <thread>

A thread on another of your computers is named <computer id>:<thread id>; that computer does the
action, with its own checks.
`

export const CONFIG_HELP = `Usage:
  mousse-cli config list [prefix]
  mousse-cli config get <dotted.path>
  mousse-cli config set <dotted.path> <json-value>
  mousse-cli config providers [--provider <id>] [--model <id>] [--api-key <key>]
`

export const STORAGE_HELP = `Usage:
  mousse-cli storage export-json [--thread <id>]
                                      Write threads kept in thread.db back as the JSON
                                      files older versions read. Run it before going
                                      back to an older version; the database is kept
                                      beside the files.
`

export const DIAGNOSTICS_HELP = `The service samples memory only while the profiler is on (Settings > Labs).

Usage:
  mousse-cli diagnostics memory       The latest memory numbers per process, the hourly
                                      trend and any target exceeded, read from
                                      <home>/diagnostics/memory.jsonl
  mousse-cli diagnostics memory report
                                      Print the issue text and a link that opens it
                                      prefilled on GitHub. Numbers only; nothing is
                                      sent until you submit it there.
  mousse-cli diagnostics memory snapshot --yes
                                      Write a V8 heap snapshot of the running service
                                      to <home>/diagnostics/heap-snapshots/. It holds
                                      thread text, paths and tokens: keep it local.
                                      Refused while a turn runs, or with the profiler off.
`

export const SERVICE_HELP = `Usage:
  mousse-cli service run              Run MMS in the foreground (headless)
  mousse-cli service start            Spawn detached service run (pidfile)
  mousse-cli service stop             Stop daemon via pidfile
  mousse-cli service status           Show daemon status
  mousse-cli service install          Install launch-on-startup entry
                                      --headless adds ELECTRON_DISABLE_SANDBOX=1 to the Linux unit
  mousse-cli service uninstall        Remove launch-on-startup entry
`

export const UPDATE_HELP = `Usage:
  mousse-cli update status             This install, the version kept for Roll back, the last update
  mousse-cli update check              Is a newer release out on this channel?
  mousse-cli update install [version]  Download, verify and install the newest (or that) release
                                       and restart the service on it; --yes restarts with turns running
  mousse-cli update rollback           Switch back to the version kept from before and restart
                                       the service; --yes restarts with turns running

Updates itself on Linux (a versioned install with a Mousse launcher), on macOS (a signed
Mousse.app this user can write) and on Windows (the portable CLI, or the app installed for this
user); see "Updating Mousse without its desktop app" in docs/releases.md. Releases come from the
project's GitHub releases over HTTPS and are installed only when their SHA-256 matches the
release's SHA256SUMS. On Windows the command ends once the switch is handed off; update status
shows how it ended. Other computers update this one through Update everywhere the same way.
`

export const CONTROL_HELP = `Retired Control Protocol 2.0 command. Use net init and bridge invite/join. Legacy credentials and pairings are preserved migration data, not Net enrollment.
`

export const CONNECTIONS_HELP = `Retired Control Protocol 2.0 command. Use net init and bridge invite/join. Legacy credentials and pairings are preserved migration data, not Net enrollment.
`

export const LOGIN_HELP = `Retired Control Protocol 2.0 command. Use net init and bridge invite/join. Legacy credentials and pairings are preserved migration data, not Net enrollment.
`

export const LOGOUT_HELP = `Retired Control Protocol 2.0 command. Use net init and bridge invite/join. Legacy credentials and pairings are preserved migration data, not Net enrollment.
`

export function commandHelp(command: string): string | null {
  switch (command) {
    case 'browser':
      return BROWSER_HELP
    case 'workflow':
    case 'workflows':
      return WORKFLOW_HELP
    case 'automation':
    case 'schedule':
      return AUTOMATION_HELP
    case 'approvals':
      return APPROVALS_HELP
    case 'agents':
      return AGENTS_HELP
    case 'engine':
      return ENGINE_HELP
    case 'config':
      return CONFIG_HELP
    case 'storage':
      return STORAGE_HELP
    case 'diagnostics':
      return DIAGNOSTICS_HELP
    case 'service':
      return SERVICE_HELP
    case 'update':
      return UPDATE_HELP
    case 'relay':
      return RELAY_HELP
    case 'net':
      return NET_HELP
    case 'net-engine':
      return NET_ENGINE_HELP
    case 'bridge':
      return BRIDGE_HELP + '\n' + BRIDGE_HUB_HELP
    case 'spaces':
      return SPACES_HELP
    case 'bots':
      return BOTS_HELP
    case 'control':
      return CONTROL_HELP
    case 'connections':
      return CONNECTIONS_HELP
    case 'login':
      return LOGIN_HELP
    case 'logout':
      return LOGOUT_HELP
    case 'workspace':
    case 'publish':
    case 'undo':
    case 'revert-code':
    case 'redo':
    case 'fork':
    case 'operation':
      return THREAD_ACTION_HELP
    default:
      return null
  }
}

export const APPROVALS_HELP = `Usage:
  mousse-cli approvals [--thread <id>]
  mousse-cli approvals answer <requestId> <optionId> [--thread <id>] [--feedback <text>]
  mousse-cli approvals rules <threadId>
  mousse-cli approvals reset <threadId> [ruleId]

Lists the approval requests that wait for an answer, with their option ids and why they ask, or
answers one. A request saved before a daemon restart is answered the same way: answering continues the
thread. Another client may answer first; the command then says who did.

A request may offer the option allow_always ("Always for this thread"): answer it with that id to allow
this exact request again, in this thread only, without asking. Other commands, folders and tools still
ask, and the rule is ignored while the thread's permission mode is stricter than when it was made.
"rules" lists a thread's rules; "reset" revokes one (by the start of its id) or all of them.

Without --thread, only this computer's requests are listed and answered. For a thread on another of
your computers, give --thread <computer id>:<thread id>: that computer lists and answers them.
`

export const BOTS_HELP = `Usage:
  mousse-cli bots add <space-id> <name> --id <rpc-id> [--profile-kind chat|reader]
      [--visibility public|private] [--steer owner|everyone|roles] [--roles owner,admin,member]
  mousse-cli bots list [--limit <count>] [--after-space <space-id> --after-bot <bot-id>]
  mousse-cli bots configure <space-id> <bot-id> --adapter <id> --profile-kind chat|reader|operator
      --definition-revision <revision> --profile-digest <digest> --daily-budget <units>
      --run-ceiling <units> --max-concurrent <count> --runs-per-member-hour <count> [--project-id <id>]
  mousse-cli bots qualify <space-id> <bot-id> --definition-revision <revision> --profile-digest <digest>
  mousse-cli bots stop <space-id> <bot-id>
  mousse-cli bots resume <space-id> <bot-id>
  mousse-cli bots grant <stream-id> <request-id> --approve|--deny
  mousse-cli bots presence <space-id> <bot-id> <channel-stream-id>

Use --profile <profile> to bind the local daemon profile. Configure requires an
existing owner-signed bot placement and local keys. Reader project IDs identify
projects already registered in this profile. Qualification requires independently
installed adapter evidence; the default production native adapter is inactive.
Grant signs the exact private owner decision and returns its actual delivery state.
Resume does not qualify a runtime. Add requires an unlocked protected root-authority
profile; retain --id to recover the original registration after an unknown response.
`

export const BROWSER_HELP = `Usage:
  mousse-cli browser status
  mousse-cli browser install [--wait | --no-wait]
  mousse-cli browser cancel <operation-id>

Installs official Stable Chrome for Testing into the daemon-owned managed
browser root. The command is an explicit user action; tool execution never
auto-installs. In-app browser tabs do not need this download.

status reports availability and any shared install operation. install starts
the daemon-owned download and returns an operation id immediately; --wait
(the default) polls that same operation. cancel requires the exact operation
id. Disconnecting or Ctrl+C during --wait stops monitoring only — it does not
cancel the install.

No --channel, --version, --url, --path, or --hash flags are accepted.
`

export const BRIDGE_HUB_HELP = `  mousse-cli bridge projects <node-id>
  mousse-cli bridge threads <node-id> [--project <project-id>]
  mousse-cli bridge get <node-id> <thread-id>
  mousse-cli bridge search <node-id> <query> [--limit <count>]
  mousse-cli bridge create <node-id> <name> [--project <project-id>] [--id <rpc-id>] [--idem <key>]
  mousse-cli bridge send <node-id> <thread-id> <content> [--id <rpc-id>] [--idem <key>]
  mousse-cli bridge attach <node-id> <thread-id>
  mousse-cli bridge steer <node-id> <thread-id> <run-rpc-id> <text>
  mousse-cli bridge abort <node-id> <thread-id> <run-rpc-id>
  mousse-cli bridge dispatch <node-id> --repo <repo-id> --base <commit> --agent <id> --prompt <text> --turns <count> --tools <count> --elapsed <ms>
  mousse-cli bridge result <rpc-id>
  mousse-cli bridge cancel <rpc-id>
  mousse-cli bridge requests [node-id]

Mutations print their chosen rpc_ identifier so a lost reply can be recovered
with bridge result. Result lookup never re-executes an operation. Attach shows
verified display updates until interrupted. Provider, login and arbitrary path
arguments are rejected.
`

export const NET_ENGINE_HELP = `Usage:
  mousse-cli net-engine status
  mousse-cli net-engine devices
  mousse-cli net-engine invite
  mousse-cli net-engine join <link> [--both] [--yes]
  mousse-cli net-engine remove <device>
  mousse-cli net-engine addresses <device> <route>...
  mousse-cli net-engine routes [--lan on|off] [--tailnet on|off] [--public <host:port>] [--tunnel <url>] [--port <N>] [--test]
  mousse-cli net-engine ssh add <target> [--profile <selector> | --new <label>] [--local-profile <profile>]
  mousse-cli net-engine ssh

These drive the networking of a profile this Mousse runs, through the Mousse service on this computer, with the same
steps as Settings > Devices. --profile picks the profile, as for every command; in ssh add it names the other
computer's profile instead, and --local-profile picks this computer's.

status shows whether networking is on, this computer's identity and where it listens. devices lists the paired
computers. A <device> is a device's id, its name or the start of its identity.
invite shows a pairing code for a computer next to this one, and waits: when that computer asks to join, it asks
you to confirm. It waits until the pairing finishes, the code expires or you press Ctrl+C, which ends the invitation.
join opens a link from Let a device in: it shows the other computer's name (as the link gives it) and id, and asks
whether that id is the one on the other computer's screen. A link with a six-digit code, made by an older version,
asks for that code instead. It lists the addresses it will contact and asks before dialling. The id and the code are
checked at the terminal only, never from an argument or a pipe; without a terminal join refuses. --yes skips only
the address question and also needs a terminal. join pairs one
way, as Mousse does by default: this computer uses the other one, and the other one can't use this one. --both also
lets the other computer use this one.
remove ends a pairing on both computers.
addresses sets the addresses this computer dials a device at, replacing the ones set before: tcp://host:port,
wss://host/.../mousse-net/1, ws://127.0.0.1:port/.../mousse-net/1 for a tunnel client on this computer, or ssh://.
Without a route it clears them.
routes shows or changes where this computer can be reached: the local network, a tailnet, a port forward from the
internet (--public, the address the router forwards to) and tunnels (--tunnel, the tunnel's public URL). --port
keeps the listening port. --test checks each route from this computer. Some changes restart networking for about
a second.
ssh add adds the computer at <target> (user@host, or a name from ~/.ssh/config) over SSH, with your SSH keys or
agent. It shows the server's key fingerprint and asks you to trust it the first time. Without --profile or --new
it lists the profiles there and asks which one.
ssh (no arguments) is what ssh add runs on the other computer. It is not meant to be run by hand.
`

export const NET_HELP = `Usage:
  mousse-cli net init [--unlock] [--name <name>] [--listen [--host <IP>] [--port <port>]]
  mousse-cli net plus login --configuration-file <path> [--bind-root] [--name <name>]
  mousse-cli net plus login finish <transaction-id>
  mousse-cli net plus configure --configuration-file <path>
  mousse-cli net plus bind --configuration-file <path> --account-token-file <private-path>
  mousse-cli net plus connect --account-token-file <private-path>
  mousse-cli net plus allow <source-node> [--ttl 1h] [--revoke]
  mousse-cli net plus status
  mousse-cli net plus disconnect
  mousse-cli net status
  mousse-cli net disable
  mousse-cli net doctor
  mousse-cli net protect
  mousse-cli net unlock
  mousse-cli net authority status
  mousse-cli net authority transfer <node-id>
  mousse-cli net recovery export --output <new-private-file>
  mousse-cli net recovery import --file <private-file> --become-authority
  mousse-cli net transports
  mousse-cli net transport configure <id> --settings-file <path> [--disable]
  mousse-cli net routes
  mousse-cli net ssh-proxy <node-id> --profile <profile>

ssh-proxy is the program an editor's ssh starts for a name in ~/.mousse/ssh/config. It carries the
ssh connection to the other computer through Mousse, on stdin and stdout, and prints a plain line on
stderr when it cannot. It is not meant to be run by hand.

Mousse ID (net plus) bind explicitly signs an account/service-bound challenge with this
profile's protected unlocked root. Connect uses a recent one-shot account
credential, then stores only its connector in the encrypted profile keystore.
The account-token file must be private (0600), regular and owned by this user.
Tokens never enter arguments, command output, or renderer APIs. Browser sign-in uses PKCE and explicit approval. Login prints only the
approval URL, code and transaction id; after approval, use login finish.
--bind-root explicitly authorizes binding this profile’s existing root to
the approved Mousse ID account; member profiles omit it and connect only
to an existing matching account binding.

Commands use the selected profile's daemon-owned network identity.
init explicitly opts in, creating an authority identity only on a fresh profile.
After disabling and restarting, init --unlock reads the existing passphrase
through hidden or piped input. Status stays available while Net is disabled.
The direct listener stays off unless --listen is given. --host defaults to
127.0.0.1; --port defaults to 0 (an automatically selected port).
status reports public identity, sessions, routes, queues and last errors.
disable persists both Net domains off, cancels owned work and retains Net data.
Restart MMS before explicit init/join re-enables this profile. A failed drain
reports uncertainty and retains ownership until the actual work settles.
doctor checks reachability and clock health and names the failing layer.
protect encrypts an existing plain identity store. unlock opens an encrypted
store after restart. Both read a nonempty passphrase at a no-echo prompt or
from piped stdin; passphrase arguments and flags are rejected. Piped input
uses its exact UTF-8 contents (at most 4096 bytes), including whitespace;
use printf to avoid adding an unintended newline.
transports lists the available in-tree add-ons and selected listener status.
transport configure validates and persists a JSON settings file; --disable
stops the selected listener. Settings must satisfy the listed add-on schema.
Direct listeners remain opt-in. Configuration never accepts secret tokens.
routes prints this node's signed routes, which a computer that set this one up over
SSH adopts so it can dial here.
authority transfer hands the protected root to an enrolled protected node;
repeating it reads the durable receipt. recovery export writes encrypted
backup bytes to a new private file. recovery import is an explicit authority
recovery on an enrolled protected survivor; stop the previous authority first.
Recovery passphrases use hidden/piped stdin and never argv or flags.
`

export const BRIDGE_HELP = `Usage:
  mousse-cli bridge link [--name <name>] [--protect]
  mousse-cli bridge paste [ml1_<payload>] [--name <name>] [--start-over] [--protect] [--link-file <path>]
  mousse-cli bridge allow <node-id>
  mousse-cli bridge invite [--ttl 10m] [--name <name>] [--caps read,chat,write]
  mousse-cli bridge join [mj1_<payload>] [--name <name>] [--protect] [--invite-file <path>]
    [--via ws://127.0.0.1:<port>/mousse-net]
  mousse-cli bridge nodes
  mousse-cli bridge revoke <node-id>
  mousse-cli bridge rename <node-id> <name>
  mousse-cli bridge nickname <node-id>|self <name>|--clear
  mousse-cli bridge nicknames
  mousse-cli bridge block <node-id>
  mousse-cli bridge unblock <node-id>
  mousse-cli bridge connect <node-id>
  mousse-cli bridge disconnect <node-id>
  mousse-cli bridge limits <node-id> [--max-mode ask|accept_edits|auto|full] [--terminal on|off]
    [--editor on|off] [--bots off|use|full] [--agent-reach none|launched|all] [--work on|off]
  mousse-cli bridge caps <node-id> --caps read,chat,write,settings
  mousse-cli bridge kind <node-id> computer|phone
  mousse-cli bridge threads [on|off]
  mousse-cli bridge editor-server [system|mousse]

link makes a connect link: one line of text to paste on the other computer. On the computer
that keeps the list it adds a computer; on any other it only connects a device already in the
list. On a computer with no network identity it creates one, named after this computer, and this
computer then keeps the others connected: pick the one that is usually on. --name sets that name.
--protect reads a passphrase (hidden or piped) for when the system keychain refuses. A new link
stops any earlier one that was not used; a link lasts 30 minutes. The link is a secret.
paste uses a link made on another computer. Without an argument it reads the link at a no-echo
prompt, or from --link-file (a private regular file). Joining through a link holds the computer
that made it until allow; a computer that is set up alone must start over first, which
--start-over does only after the other computer answers. A device that came in by a link made
here waits for allow; allow connects it with the "Work on threads" access. Other computers
signed in to Mousse ID connect the new device on their own.

editor-server chooses which SSH server answers editor connections from your other computers:
mousse (the default) is Mousse's own, which needs no SSH server on this computer; system is this
computer's own SSH server (it needs one running, and a key it accepts). Without an argument it
shows the setting. A Windows computer always uses its own SSH server for now, and a device that had its editor switch on before the endpoint existed keeps using it until that switch is turned off.
threads turns on (or off) whether your other computers may work on this computer's threads;
without an argument it shows the setting. It is on by default and only changes this computer.
Only the current authority can invite, revoke or rename nodes, change capabilities or set a
device's kind. block, unblock and limits act on this computer only, on any computer: a blocked
device is refused every Bridge call and stream here until unblocked. limits --bots sets one
device's reach to the personal bots on this computer: off reaches none, use chats with them,
answers their questions, stops them and reads their chat, memory, browser and applets, and full
also renames, sets up, pauses, deletes and makes them. limits --work off lets one device view
threads only: it can't start, send to, change or stop threads here.
connect and disconnect also act on this computer only: a device of your list that is not
connected here gets nothing from it, and two computers open no session until each connected the
other. Disconnect ends the device's streams and editor connections here; what it started runs on.
caps settings is "works on threads"; it is refused for a device not known to be a computer.
revoke and rename require the nod_ identifier shown by bridge nodes.
nickname gives a device a name on this computer only (self is this computer): this computer's
windows and CLI show it in place of the device's own name, which stays the same on the list and on
your other computers. It works on any computer. --clear goes back to the device's own name.
nicknames lists the names given here.
An invite without --caps is for another computer: read, chat, write and settings
("works on threads"). Name --caps read,chat,write for a device that should not.
bridge nodes also reports each device's version, the route in use, every known
route with its last result, and when it was last seen. A device that predates
these fields shows none of them.
Invite output is a secret. join without an argument reads it at a no-echo
prompt, or from piped stdin, to keep it out of shell history. A lost response
can be retried with the same invite; the daemon retains the same node keys.
Relay invitations require a protected profile. --protect prepares a blank
join profile and reads its passphrase with hidden or piped input. With piped
--protect input, supply --invite-file (a private regular file) or an invite
argument; stdin is reserved for the passphrase. --via names where to reach the
inviting computer first, and accepts only a loopback ws://127.0.0.1 address (a
reverse SSH tunnel); the inviter's pinned key is still checked. An unfinished protected join
profile cannot be initialized as a fresh authority.
Use --profile <profile> to choose the daemon profile.
`

export const SPACE_ARCHIVE_HELP = `
  mousse-cli spaces freeze <space-id> <reason>
  mousse-cli spaces export <space-id> <archive-directory>
  mousse-cli spaces retire <space-id>
  mousse-cli spaces import <archive-directory> [--archive-mode restore|move]
  mousse-cli spaces activate <space-id>
  mousse-cli spaces archive-status [space-id] [--after <space-id>] [--limit <count>]

Archive operations are owner-local and require the protected root-authority
profile. Freeze stops new work; export requires actual jobs and streams drained.
Import keeps history hidden until explicit higher-epoch activation. Move requires
retirement.json beside the archive. Retire removes the selected local authority.
Private activation creates fresh keys and controls; a foreign controller or
missing current recipient evidence is unsupported. Provider receipt histories
remain unsupported by this archive front door.
`

export const SPACES_HELP = `Usage:
  mousse-cli spaces create <name> [--channel <name>]
  mousse-cli spaces invite <space-id> [--role member|admin] [--uses <count>] [--ttl 1d] [--joiner <user-id>]
  mousse-cli spaces join [sj1_<payload>] [--name <name>]
  mousse-cli spaces list
  mousse-cli spaces channels <space-id> [--name <new-channel-name>]
  mousse-cli spaces post <stream-id> <text> [--mentions <bot-id,bot-id>]
  mousse-cli spaces tail <stream-id> [--after <epoch:seq>] [--limit <count>] [--follow]
  mousse-cli spaces members <space-id>
  mousse-cli spaces leave <space-id>
  mousse-cli spaces outbox <stream-id> [--id <event-id> | --after <local-cursor>] [--limit <count>]

Use --profile <profile> for the local daemon profile. Initialize and protect each
profile before joining. Invite output is a secret; join without an argument reads
hidden or piped stdin. Posts retain their original event IDs and delivery states.
Offline posts stay queued. Leave fences new writes and retains local history;
its receipt shows whether the signed leave was delivered. Tail --follow polls
bounded verified public history until interrupted.
${SPACE_ARCHIVE_HELP}`

export const RELAY_HELP = `Usage:
  mousse-cli relay serve --database <path> [options]

Run an independent relay in the foreground; no profile daemon is needed.
SIGINT or SIGTERM flushes accounting, closes connections and exits.

Options:
  --host <IP>                         Bind address (default: 127.0.0.1)
  --port <0-65535>                     Bind port (default: 8787; 0 selects a free port)
  --database <path>                    Durable SQLite accounting/rendezvous database
  --public-address <ws/wss URL>        Advertised URL ending in /mousse-relay
  --allow-users <JSON file>            Array of { "user": "usr_...", "rootKey": "..." }
  --allow-nodes <JSON file>            Array of { "node": "nod_...", "signKey": "..." }
  --bytes-per-hour <integer>           Per-principal byte quota (default: 21474836480, 20 GiB)
  --connections-per-hour <integer>     Per-principal admissions (default: 120)
  --max-connections <integer>          Concurrent connections (default: 32)
  --max-connections-per-principal <n>   Per-principal connections (default: 8)
  --maximum-queued-bytes <integer>      Per-endpoint queue limit (default: 262144)

Allow lists contain public keys only. Unlisted nodes need an enrollment rendezvous.
Non-loopback binding requires an explicit --host and a wss --public-address.
Terminate outer TLS at a reverse proxy; the relay itself serves plain WebSocket.
See docs/net/relay.md for an operator example and visibility limits.
`
