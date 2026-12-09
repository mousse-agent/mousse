/**
 * A personal bot's local servers (docs/plans/bot-sandbox-setting.md, "Local servers"): what becomes of a server its
 * sandboxed commands start, and the forwards its owner opened to one. With the sandbox on, a server a command starts
 * listens on the loopback of the bot's own sandbox network, where its other commands reach it and nothing of this
 * computer does. The owner chooses whether the bot may ask to open one (`BotSandboxServers`); an opened one is a forward
 * from this computer's loopback (`127.0.0.1`) to that port inside, until the owner removes it or tightens the sandbox.
 * Types and pure functions only, browser-safe.
 */

/** The owner's choice: servers stay inside the sandbox, or the bot may ask to open one to the owner's browser or a port. */
export type BotSandboxServers = 'inside' | 'ask'

/** What every bot starts with: inside only. */
export const BOT_SANDBOX_SERVERS_DEFAULT: BotSandboxServers = 'inside'

export const BOT_SANDBOX_SERVERS_CHOICES: readonly BotSandboxServers[] = Object.freeze(['inside', 'ask'])

/** The choice's name, as the owner picks it. */
export const BOT_SANDBOX_SERVERS_NAMES: Readonly<Record<BotSandboxServers, string>> = Object.freeze({ inside: 'Inside only', ask: 'Ask to open' })

/** What each choice gives, for its tooltip. */
export const BOT_SANDBOX_SERVERS_TIPS: Readonly<Record<BotSandboxServers, string>> = Object.freeze({
  inside: "Servers its commands start are reachable only by its own commands. Nothing on this computer can reach them.",
  ask: 'It can ask you to open one to your browser or to a port on this computer. You decide each time.'
})

export function isBotSandboxServers(value: unknown): value is BotSandboxServers {
  return value === 'inside' || value === 'ask'
}

/**
 * How the bot's computer holds a server a sandboxed command starts, for the launcher the bot's background, secret and
 * Pi commands use (Mousse's runner):
 * - `inside`: on the loopback of the bot's own sandbox network, shared by its commands; only a forward the owner opens
 *   reaches it from this computer (Linux and WSL 2, network Blocked or Public web);
 * - `each`: on the loopback of each command's own sandbox network: another command can't reach it, nor can this
 *   computer, and nothing can be opened (Linux without what a shared one needs);
 * - `host`: on this computer's own network, where any program here reaches it (network Direct, or macOS, which has no
 *   sandbox network of its own); nothing to open;
 * - `none`: commands can't listen at all (macOS with the network Blocked);
 * - `open`: the sandbox is off: like the owner's own threads;
 * - `unavailable`: commands can't start.
 */
export type BotServersHold = 'inside' | 'each' | 'host' | 'none' | 'open' | 'unavailable'

/** One forward the owner opened: `port` inside the sandbox, reached at `127.0.0.1:hostPort` on the bot's computer. */
export interface BotLocalForward {
  id: string
  /** The port inside the bot's sandbox. */
  port: number
  /** The port on the bot's computer's loopback (`127.0.0.1`). */
  hostPort: number
  /** Opened for the owner's browser (Mousse picked the port and opened the page), not to a port they named. */
  browser: boolean
  /** The setting's revision it was opened under. */
  revision: number
}

/** The Sandbox dialog's Local servers, read on the bot's computer (`BotSandboxView.servers`). */
export interface BotLocalServersView {
  hold: BotServersHold
  /** Why a choice can't be held here (`hold` other than `inside`), in plain words, for the row's tooltip. */
  note?: string
  /** The forwards open now, oldest first. */
  forwards: BotLocalForward[]
  /**
   * The bot's work runs on a provider whose own commands keep a sandbox network of their own (`Claude Code`, `Codex`):
   * they don't reach these servers. Absent where the work's commands run on Mousse's runner too.
   */
  apart?: string
}

/** The most forwards one bot may have open at once. */
export const MAX_BOT_FORWARDS = 8

/** What a bot asks for with `permission_ask` (`{server: {port, hostPort}}`): its server on `port`, opened to the owner. */
export interface BotServerAsk {
  /** The port its server listens on inside the sandbox. */
  port: number
  /** The port it asks for on the owner's computer; absent: the owner's browser, or the same port. */
  hostPort?: number
}

/** The lowest port a forward listens on here: lower ones need the administrator. */
export const MIN_FORWARD_HOST_PORT = 1024

function isPort(value: unknown, min = 1): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 65535
}

/** Why `value` is not a server ask's fields, or undefined when it is one. */
export function serverAskProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Give the port your server listens on.'
  const server = value as Record<string, unknown>
  if (Object.keys(server).some((key) => key !== 'port' && key !== 'hostPort')) return 'Give only port and hostPort.'
  if (!isPort(server.port)) return 'port is the port your server listens on, 1 to 65535.'
  if (server.hostPort !== undefined && !isPort(server.hostPort, MIN_FORWARD_HOST_PORT)) return `hostPort is a port from ${MIN_FORWARD_HOST_PORT} to 65535.`
  return undefined
}

/**
 * The owner's change of the bot's forwards (`bots.sandbox.forward`):
 * - `open`: open `port` inside to the owner's browser (`to: 'browser'`: Mousse picks a free port here) or to `to`, a
 *   port on this computer's loopback;
 * - `close`: remove one forward by its id.
 */
export type BotForwardChange =
  | { open: { port: number; to: 'browser' | number } }
  | { close: string }

/** Why `value` is not a `BotForwardChange`, or undefined when it is one. */
export function forwardChangeProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Give the change.'
  const change = value as Record<string, unknown>
  const keys = Object.keys(change)
  if (keys.length !== 1) return 'Give one change: open or close.'
  if (keys[0] === 'open') {
    const open = change.open as Record<string, unknown> | null
    if (!open || typeof open !== 'object' || Array.isArray(open) || Object.keys(open).some((key) => key !== 'port' && key !== 'to')) return 'open has only port and to.'
    if (!isPort(open.port)) return 'port is 1 to 65535.'
    if (open.to !== 'browser' && !isPort(open.to, MIN_FORWARD_HOST_PORT)) return `to is browser, or a port from ${MIN_FORWARD_HOST_PORT} to 65535.`
    return undefined
  }
  if (keys[0] === 'close') return typeof change.close === 'string' && change.close.length > 0 && change.close.length <= 100 ? undefined : 'close needs a forward id.'
  return 'Give one change: open or close.'
}

/**
 * The address a forward is reached at on the bot's computer. One opened for the browser gets a name of its own under
 * `localhost` (`f1a2b3c4d.localhost`), which browsers send to this computer's loopback: its pages get no cookies or
 * storage of other local apps at `127.0.0.1` or `localhost`, which are shared across ports.
 */
export function forwardUrl(forward: Pick<BotLocalForward, 'id' | 'hostPort' | 'browser'>): string {
  if (!forward.browser) return `http://127.0.0.1:${forward.hostPort}/`
  const host = `f${forward.id.replace(/[^0-9a-z]/gi, '').slice(0, 8).toLowerCase()}.localhost`
  return `http://${host}:${forward.hostPort}/`
}

/** A forward's row in the dialog: its title and where it goes. */
export function forwardText(forward: BotLocalForward): { title: string; value: string; tip: string } {
  return {
    title: `Port ${forward.port}`,
    value: forward.browser ? `Your browser · ${forward.hostPort}` : `Port ${forward.hostPort} here`,
    tip: `Reached at ${forwardUrl(forward)} on this computer, by any program here, until you remove it.`
  }
}

/** A server ask's card title: "Open port 3000 on Desktop?" */
export function serverAskTitle(ask: BotServerAsk, computer: string | undefined): string {
  return `Open port ${ask.port}${computer ? ` on ${computer}` : ''}?`
}

/** The card's buttons. */
export const BOT_SERVER_OPEN_BROWSER = 'Open in browser'
export function botServerOpenOnPort(port: number): string {
  return `Open on port ${port}`
}

/** The port "Open on port N" opens on: the one the bot asked for, else the same as inside (never below 1024). */
export function serverAskHostPort(ask: BotServerAsk): number {
  return ask.hostPort ?? (ask.port >= MIN_FORWARD_HOST_PORT ? ask.port : ask.port + 8000)
}

/** The Local servers row's value where the choice can't be made (`hold` other than `inside`), and its tooltip. */
export function serversHoldText(hold: BotServersHold): { text: string; tip: string } {
  switch (hold) {
    case 'inside': return { text: '', tip: '' }
    case 'each': return { text: 'Inside each command', tip: "Each command's servers are reachable only by that command here: this computer lacks what a shared sandbox network needs (nsenter)." }
    case 'host': return { text: 'Reachable on this computer', tip: 'Servers its commands start can be reached by any program on this computer.' }
    case 'none': return { text: "Can't listen", tip: 'With the network Blocked, commands here can\'t start servers. Choose another network to let them.' }
    case 'open': return { text: 'Like your own threads', tip: 'The sandbox is off.' }
    case 'unavailable': return { text: "Commands can't start", tip: 'See what commands reach below.' }
  }
}

// -- What the bot is told ------------------------------------------------------------------------------------------

/** Why a server ask gets no card, as the bot is told it (`BotEngine.serverAskOf`). */
export type BotServerAskRefusal =
  /** Its servers already run on this computer's network (sandbox off, network Direct, or macOS). */
  | 'on_host'
  /** Commands can't listen here (macOS with the network Blocked). */
  | 'cant_listen'
  /** Nothing can be opened on this computer now (no shared sandbox network, or commands can't start). */
  | 'unavailable'
  /** The owner keeps servers inside the sandbox. */
  | 'inside_only'
  /** Nothing of the bot's runs in its sandbox network now. */
  | 'not_running'

/** What a server ask is answered with when it gets no card. */
export function botServerAskRefusal(refusal: BotServerAskRefusal, port: number, computer: string): string {
  switch (refusal) {
    case 'on_host': return `Your server uses ${computer}'s own network: your owner can open http://127.0.0.1:${port}/ directly on ${computer}.`
    case 'cant_listen': return `With the network Blocked on ${computer}, your commands can't listen on a port. If your owner wants local servers, they can choose another network under Sandbox in About.`
    case 'unavailable': return `Mousse can't open this server to your owner on ${computer}. Tell them, and carry on without showing it.`
    case 'inside_only': return `Your owner chose "Inside only" under Local servers in Sandbox in About: keep the server inside your sandbox. If they want to see it, tell them they can choose "Ask to open" there.`
    case 'not_running': return `Nothing is running in your sandbox network yet. Start your server on 127.0.0.1:${port} with watch_start, and ask again once it answers.`
  }
}

/** What a server ask is answered with when its port is open already. */
export function botServerAlreadyOpen(forward: Pick<BotLocalForward, 'id' | 'port' | 'hostPort' | 'browser'>, computer: string): string {
  return `Port ${forward.port} is already open at ${forwardUrl(forward)} on ${computer}. Give your owner that address.`
}

/** What the bot is told once its owner opened its server. */
export function botServerOpenedLine(forward: Pick<BotLocalForward, 'id' | 'port' | 'hostPort' | 'browser'>, computer: string): string {
  const chose = forward.browser ? `"${BOT_SERVER_OPEN_BROWSER}"` : `"${botServerOpenOnPort(forward.hostPort)}"`
  const give = forward.browser ? '' : ' Give them that address.'
  return `Your owner chose ${chose}: your server on port ${forward.port} is open at ${forwardUrl(forward)} on ${computer}.${give} Keep the server on port ${forward.port}. It stays open until your owner closes it under Local servers, tightens the sandbox, or Mousse stops.`
}

/** What the bot is told when its owner chose Don't allow on its server ask. */
export function botServerDeclinedLine(port: number): string {
  return `Your owner chose "Don't allow": keep port ${port} inside your sandbox. Don't ask for that port again until your owner writes again.`
}

/** `permission_ask`'s description of a server ask (its schema). */
export const BOT_SERVER_ASK_SCHEMA_TEXT = 'Open a server in your sandbox to your owner. port: where it listens inside. hostPort (1024–65535): only when your owner named a port on their computer.'

/**
 * The bot's line on its servers, under its sandbox line, while its commands are held here: where they listen, and how
 * to ask to open one. Undefined where its servers aren't held apart (they run on this computer's network, or can't).
 * `bash`: its work's shell commands are Mousse's runner's too (Pi); `apart`: the provider whose own shell commands keep
 * a network of their own (Claude Code, Codex), not named to the bot.
 */
export function botServersSystemLine(hold: BotServersHold, servers: BotSandboxServers, apart: string | undefined, bash = false): string | undefined {
  if (hold !== 'inside') return undefined
  const reach = `- Start servers on 127.0.0.1 with watch_start: your watch_start and secret_run commands${bash ? ', and bash,' : ''} reach them there.`
  const own = apart ? " Your other shell commands have a network of their own and can't reach them: check them with another background command." : ''
  const choice = servers === 'ask'
    ? ' Your owner chose "Ask to open" under Local servers: once one is listening, ask with permission_ask, permission {server: {port}}, and one sentence why. After they open it, share the address Mousse gives you.'
    : ' Your owner chose "Inside only" under Local servers: keep them inside and don\'t ask to open one. If they want to see one, say they can choose "Ask to open" under Local servers in Sandbox in About.'
  return `${reach}${own}${choice} Never open one another way (a tunnel, ssh -R, binding 0.0.0.0, network settings).`
}

/**
 * The refusals of a change to a bot's settings from another device that the bot's computer makes before anything changes:
 * a view that is no longer current, a kept command no longer waiting, an ask answered elsewhere or whose folder leads
 * elsewhere now, a server that can't be opened or is closed already. Each crosses the wire as a reason (a fixed word),
 * on every link, so the device says it in its own words and reads the setting again.
 */
export const BOT_SETTING_REFUSAL_REASONS = ['stale', 'launch_gone', 'ask_answered', 'ask_changed', 'port_in_use', 'forward_failed', 'forward_unavailable', 'forward_not_found'] as const
export function isBotSettingRefusalReason(value: unknown): value is (typeof BOT_SETTING_REFUSAL_REASONS)[number] {
  return typeof value === 'string' && (BOT_SETTING_REFUSAL_REASONS as readonly string[]).includes(value)
}
