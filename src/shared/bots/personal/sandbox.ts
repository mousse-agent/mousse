/**
 * A personal bot's command sandbox (docs/plans/bot-sandbox-setting.md, docs/bots.md "Command sandbox"): the owner's two
 * settings in About → Sandbox, what one launch of the bot's commands runs with once they are read on the bot's computer
 * (`BotSandboxPolicy`), and every word the owner and the bot are told about it. Types and pure functions only,
 * browser-safe.
 */
import type { BotLocalForward, BotLocalServersView, BotSandboxServers, BotServersHold } from './localServers'

/**
 * What a launcher gives sandboxed commands of the network: none (`blocked`); the public web only, through Mousse's
 * proxy, which refuses this computer, the local network and every other special-purpose address (`public`); or this
 * computer's network as it is (`direct`).
 */
export type BotSandboxNetworkKind = 'blocked' | 'public' | 'direct'

/** A network a launcher gives (`BotSandboxNetworkKind`). Typed, so a list of sites can be added later. */
export type BotSandboxGivenNetwork = { kind: BotSandboxNetworkKind }

/**
 * The owner's network choice for sandboxed commands: one of `BotSandboxNetworkKind`, or `open`, the network on as it was
 * saved before the choice was split, which each launcher gives its own way (`BotSandboxSupport.networks.open`): the
 * public web on Claude Code, this computer's network on Codex and Mousse's runner. A new choice is never `open`.
 */
export type BotSandboxNetwork = BotSandboxGivenNetwork | { kind: 'open' }

/** The network choices the owner picks from, in order. */
export const BOT_SANDBOX_NETWORK_KINDS: readonly BotSandboxNetworkKind[] = Object.freeze(['blocked', 'public', 'direct'])

/** A network choice's name, as the owner picks it. */
export const BOT_SANDBOX_NETWORK_NAMES: Readonly<Record<BotSandboxNetworkKind, string>> = Object.freeze({ blocked: 'Blocked', public: 'Public web', direct: 'Direct' })

/** What each network choice gives, for its tooltip. */
export const BOT_SANDBOX_NETWORK_TIPS: Readonly<Record<BotSandboxNetworkKind, string>> = Object.freeze({
  blocked: 'No network for commands.',
  public: 'Public internet sites only, such as GitHub, git, npm and pip. Not this computer or your local network.',
  direct: "This computer's network as it is, your local network and services on this computer included."
})

/**
 * Whether going from `before` to `after` leaves what runs under `before` as it may run now. Only a change from Blocked
 * does: any other change can make a launcher's network narrower, or unavailable where it can't give the new choice
 * (Public web to Direct on Claude Code), so what runs under the old one stops.
 */
export function botSandboxNetworkWidens(before: BotSandboxNetwork['kind'], after: BotSandboxNetwork['kind']): boolean {
  return before === after || before === 'blocked'
}

/**
 * The owner's setting for one bot, kept on the bot's computer (`bot_sandbox` in `bots.db`): whether its commands run in a
 * sandbox, and what network sandboxed commands may use. The network choice is kept while the sandbox is off. `revision`
 * goes up by one with every change; a launch carries the revision it read.
 */
export interface BotSandboxSetting {
  sandbox: 'on' | 'off'
  network: BotSandboxNetwork
  /** Local servers (`localServers.ts`): inside only, or the bot may ask to open one. Absent: inside only. */
  servers?: BotSandboxServers
  revision: number
  /**
   * What the owner keeps allowing past the sandbox from a card (`BotSandboxAllowance`), each visible and removable in
   * the Sandbox dialog. Kept on the bot's computer only: never moved with the bot. Absent: none.
   */
  allowances?: readonly BotSandboxAllowance[]
}

/**
 * One access the owner keeps allowing from a card's **Keep allowing**: only what the card stated, for background commands
 * (Mousse's runner, `watch_start`) on the bot's computer, and only while the runner can't start for that same reason:
 * - `direct`: the runner can't give the chosen network (`network_mode` for `network`), so background commands use this
 *   computer's network (Direct) instead, their files still limited to the bot's folders;
 * - `outside`: the sandbox can't start for `reason` (no sandbox on this system, a missing package, a failed start), so
 *   background commands run outside it, as with the sandbox off, until it can start again.
 * The sandbox stays on for everything else. Removing it stops the background commands that started under it.
 */
export interface BotSandboxAllowance {
  id: string
  access: 'direct' | 'outside'
  /** The card's reason: the allowance holds only while the runner is unavailable for it. */
  reason: BotSandboxReason
  /** For `network_mode`: the network that couldn't be given. */
  network?: BotSandboxNetworkKind
  /** When the owner chose it (ISO time). */
  at: string
}

/** How many allowances one bot keeps at most: one per reason and network, so a handful. */
export const MAX_BOT_SANDBOX_ALLOWANCES = 16

/** The allowance **Keep allowing** saves for a background command kept because of `unavailable` (`id` and `at` its own). */
export function botSandboxAllowanceFor(unavailable: Pick<BotSandboxUnavailable, 'reason' | 'network'>, id: string, at: string): BotSandboxAllowance {
  const direct = unavailable.reason === 'network_mode' && unavailable.network !== undefined && unavailable.network !== 'direct'
  return { id, access: direct ? 'direct' : 'outside', reason: unavailable.reason, ...(unavailable.reason === 'network_mode' && unavailable.network ? { network: unavailable.network } : {}), at }
}

/** The saved allowance that covers `unavailable`, if any: the same reason (and for `network_mode`, the same network). */
export function botSandboxAllowanceOf(allowances: readonly BotSandboxAllowance[] | undefined, unavailable: Pick<BotSandboxUnavailable, 'reason' | 'network'>): BotSandboxAllowance | undefined {
  return allowances?.find((allowance) => allowance.reason === unavailable.reason && (unavailable.reason !== 'network_mode' || allowance.network === unavailable.network))
}

/** Whether `value` is an allowance as Mousse saves it. */
export function isBotSandboxAllowance(value: unknown): value is BotSandboxAllowance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const allowance = value as Record<string, unknown>
  return typeof allowance.id === 'string' && (allowance.access === 'direct' || allowance.access === 'outside') && typeof allowance.reason === 'string' &&
    BOT_SANDBOX_REASONS.includes(allowance.reason as BotSandboxReason) && typeof allowance.at === 'string' &&
    (allowance.network === undefined || BOT_SANDBOX_NETWORK_KINDS.includes(allowance.network as BotSandboxNetworkKind))
}

/** An allowance in the owner's words, for the Sandbox dialog: what it lets background commands do, and when. */
export function botSandboxAllowanceText(allowance: BotSandboxAllowance): { text: string; tip: string } {
  const why = botSandboxReasonText({ reason: allowance.reason, provider: BOT_SANDBOX_RUNNER_PROVIDER, ...(allowance.network ? { network: allowance.network } : {}), repair: 'none' })
  return allowance.access === 'direct'
    ? { text: "This computer's network", tip: `You chose ${BOT_SANDBOX_KEEP_ALLOWING} on a card: ${why} Background commands use this computer's network instead. Their files stay limited.` }
    : { text: 'Outside the sandbox', tip: `You chose ${BOT_SANDBOX_KEEP_ALLOWING} on a card: ${why} Until the sandbox can start, background commands run outside it.` }
}

/**
 * What every bot starts with, a new one and one from before the setting: the sandbox off, its commands running as the
 * owner's own threads' do, the grant gate, approvals, secret masking and the filtered environment still applying. The
 * network choice is the one used once the owner turns the sandbox on: open.
 */
export const BOT_SANDBOX_DEFAULT: Omit<BotSandboxSetting, 'revision'> = Object.freeze({ sandbox: 'off', network: Object.freeze({ kind: 'open' }), servers: 'inside' })

/** New bot's Sandbox step: whether the new bot's commands run in a sandbox, and its network (`bots.create`'s `sandbox`). */
export interface NewBotSandbox {
  sandbox: 'on' | 'off'
  network: BotSandboxGivenNetwork
}

/** New bot's Sandbox step starts here: off, with the public web once it is turned on. */
export const BOT_SANDBOX_DRAFT_DEFAULT: Readonly<NewBotSandbox> = Object.freeze({ sandbox: 'off', network: Object.freeze({ kind: 'public' }) })

/** Whether `value` is New bot's Sandbox step as the app sends it: exactly the two keys, and a network the owner can choose now. */
export function isNewBotSandbox(value: unknown): value is NewBotSandbox {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  return Object.keys(input).length === 2 && (input.sandbox === 'on' || input.sandbox === 'off') &&
    isBotSandboxNetworkChoice(input.network) && Object.keys(input.network as object).length === 1
}

/** The kind of launch a policy is read for: a main work turn, a chat turn, a background command, a secret command, a subagent. */
export type BotSandboxLaunch = 'work' | 'chat' | 'watcher' | 'secret' | 'subagent'

/** The runtimes whose commands a bot's sandbox covers, for the upgrade default and the wording. */
export type BotSandboxRuntime = 'claude' | 'codex' | 'pi' | 'antigravity' | 'opencode' | 'mousse'

/** Why the sandbox can't start, as a code; `botSandboxReasonText` gives the words. */
export type BotSandboxReason =
  /** A Linux package is missing: `missing` names which. Install can fix it. */
  | 'missing_packages'
  /** WSL 1 has no user namespaces. */
  | 'wsl1'
  /** The kernel or AppArmor refuses unprivileged user namespaces. */
  | 'userns_blocked'
  /** The provider has no command sandbox on this OS. */
  | 'unsupported_os'
  /** The provider can't give the chosen network setting while keeping files limited. */
  | 'network_mode'
  /** The owner's own command rules for the provider would run commands outside the sandbox (Codex's `rules/*.rules`). */
  | 'command_rules'
  /** The provider runs a command that failed in its sandbox again outside it, and nothing here can stop that. */
  | 'unsandboxed_retry'
  /** The sandbox failed to start for another reason (`detail` says what it printed). */
  | 'start_failed'

/** Every reason, for checking a saved one. */
export const BOT_SANDBOX_REASONS: readonly BotSandboxReason[] = Object.freeze(['missing_packages', 'wsl1', 'userns_blocked', 'unsupported_os', 'network_mode', 'command_rules', 'unsandboxed_retry', 'start_failed'])

/** A Linux package a sandbox needs. */
export type BotSandboxPackage = 'socat' | 'bubblewrap'

/** Why the sandbox is unavailable, with what the owner can do about it. */
export interface BotSandboxUnavailable {
  reason: BotSandboxReason
  /** The runtime that can't start it, in the owner's words ("Claude Code", "Codex", "Mousse"). */
  provider: string
  /** The OS in the owner's words ("Windows"), for `unsupported_os`. */
  os?: string
  /** The packages that fix it, for `missing_packages`. */
  missing?: readonly BotSandboxPackage[]
  /** For `network_mode`: the network choice that can't be given. */
  network?: BotSandboxNetworkKind
  /** What the sandbox printed when it failed to start (`start_failed`), for the card's details. Never shown to the bot. */
  detail?: string
  /** `install`: a package fixes it, and Install what's missing opens a terminal to add it. */
  repair: 'install' | 'none'
}

/**
 * What one launch of a bot's commands runs with, read on the bot's computer for the actual provider entry, the kind of
 * launch and the command's environment (`BotSandboxResolver`). Every launch, About, the chat card and the bot's system
 * text read this same result:
 * - `open`: the sandbox is off; commands run on the owner's ordinary launch path, with the bot's permissions,
 *   approvals, secret masking and filtered environment still applied;
 * - `held`: commands run in the sandbox, changing files only in the allowed folders, with the network the setting says.
 *   `readsAll`: they can still read other files (Codex on Windows). `runner`: the turn's provider can't hold them with
 *   this network itself, so they run on Mousse's runner, through `command_run`, and the provider runs none;
 * - `unavailable`: the sandbox is on but can't start here: no command runs, and the owner is shown why.
 * `allowance`: open or held only because of what the owner keeps allowing (`BotSandboxAllowance`, its id).
 */
export type BotSandboxPolicy =
  | { kind: 'open'; revision: number; allowance?: string }
  | { kind: 'held'; revision: number; network: BotSandboxGivenNetwork; readsAll?: true; runner?: true; allowance?: string }
  | ({ kind: 'unavailable'; revision: number } & BotSandboxUnavailable)

/** About → Sandbox's view of the sandbox, read on the bot's computer (`bots.sandbox.get`). */
/** `bots.sandbox.forward`'s answer: the view after the change, with the forward it opened. */
export type BotSandboxForwarded = BotSandboxView & { opened?: BotLocalForward }

export interface BotSandboxView {
  setting: BotSandboxSetting
  /** The bot's computer, by name. */
  computer: string
  /** The bot's work entry's runtime, in the owner's words ("Claude Code"). */
  provider: string
  /** What its work's commands run with now. */
  policy: BotSandboxPolicy
  /**
   * What Mousse's own runner (background and secret commands) runs with now, when the work's commands run on a
   * provider's sandbox instead; absent where the work's launcher is the runner, or the bot can't run commands.
   */
  runner?: BotSandboxPolicy
  /** What each launcher the bot has a card for runs with now, by entry (`BotSandboxCard.entry`), the work's and the runner's included. */
  entries?: Record<string, BotSandboxPolicy>
  /** How far held commands reach here: the work's (`policy`) and the runner's (`runner`), each while held. */
  reach?: { work?: BotSandboxReach; runner?: BotSandboxReach }
  /**
   * The ids of background commands Mousse's runner keeps for the owner because the sandbox can't start (each never
   * started): a card whose `launch` is not here has settled.
   */
  launches?: string[]
  /** How Mousse's runner owns a background command's lifetime on the bot's computer now; absent while it can't start one. */
  runnerLifetime?: BotRunnerLifetime
  /**
   * Local servers of the commands Mousse's runner starts (background, secret and Pi commands): how they are held here
   * now, and the forwards the owner opened. Absent from older services.
   */
  servers?: BotLocalServersView
}

/**
 * How Mousse's runner owns a bot's background command's lifetime (`src/mms/bots/sandbox/commandRunner.ts`):
 * - `job_object` (Windows): a Job object holds it and everything it starts, detached or not;
 * - `pid_namespace` (Linux and WSL 2, sandbox on): the sandbox's own process namespace, which ends with the command;
 * - `process_group` (macOS, and Linux with the sandbox off): its process group; a program that leaves the group keeps running;
 * - `process_tree` (Windows without the helper): its process tree as it stands; a program it detached keeps running.
 */
export type BotRunnerLifetime = 'job_object' | 'pid_namespace' | 'process_group' | 'process_tree'

/** Whether a stop ends everything a background command started (`BotRunnerLifetime`), in the owner's words. */
export function botRunnerLifetimeText(lifetime: BotRunnerLifetime): string {
  return lifetime === 'job_object' || lifetime === 'pid_namespace'
    ? 'Stopping one ends everything it started.'
    : 'Stopping one ends what it started, unless a program moved itself out of reach.'
}

/**
 * The owner's answer to a background command the runner keeps (`BotSandboxCard.launch`, `bots.sandbox.launch`): run it
 * once outside the sandbox, or turn the sandbox off for the bot (what it needs from now on) and run it.
 */
export type BotSandboxLaunchAnswer = 'allow_once' | 'keep_allowing'
export const BOT_SANDBOX_LAUNCH_ANSWERS: readonly BotSandboxLaunchAnswer[] = Object.freeze(['allow_once', 'keep_allowing'])

/** How far a launcher's held commands reach on this computer, for the Sandbox dialog's summary. */
export interface BotSandboxReach {
  /** 0: the system's folders and the bot's; 1: everything but the home folder; 2–3: every file the account reads. */
  reads: 0 | 1 | 2 | 3
  /** Servers its commands start can be reached from outside the sandbox. */
  servers: boolean
}

/** The launcher that can't start now, the work's first, then Mousse's runner: what About shows and repairs. */
export function botSandboxProblem(view: Pick<BotSandboxView, 'policy' | 'runner'>): Extract<BotSandboxPolicy, { kind: 'unavailable' }> | undefined {
  if (view.policy.kind === 'unavailable') return view.policy
  return view.runner?.kind === 'unavailable' ? view.runner : undefined
}

/**
 * What the launcher a card was posted for runs with now: Mousse's runner for a card of the runner, else the work's.
 * With the sandbox off every card settles, whatever launcher it names (no launcher has a sandbox to start).
 */
export function botSandboxCardPolicy(view: Pick<BotSandboxView, 'policy' | 'runner' | 'entries'> & { setting?: Pick<BotSandboxSetting, 'sandbox'> }, card: Pick<BotSandboxCard, 'provider' | 'entry'>): BotSandboxPolicy | undefined {
  if (view.setting?.sandbox === 'off') return view.policy
  // A card that names its launcher reads that launcher's own state, and stands as posted while the view has none.
  if (card.entry !== undefined) return view.entries?.[card.entry]
  return card.provider === BOT_SANDBOX_RUNNER_PROVIDER && view.runner ? view.runner : view.policy
}

/** The provider name Mousse's own runner reports (`BotSandboxUnavailable.provider`). */
export const BOT_SANDBOX_RUNNER_PROVIDER = 'Mousse'

/** Labels and buttons, as About, the Sandbox dialog and the card show them. */
export const BOT_SANDBOX_LABEL = 'Sandbox'
export const BOT_SANDBOX_TURN_OFF = 'Turn off this limit'
export const BOT_SANDBOX_INSTALL = 'Repair'
/**
 * What a provider's own command is answered while Mousse's runner runs the bot's commands (`BotSandboxPolicy.runner`),
 * and what its work is told of them.
 */
export const BOT_COMMAND_RUN_LINE = 'Run commands with command_run, not a shell tool of your own.'
/** Where the owner changes it, as the bot names it. */
export const BOT_SANDBOX_WHERE = 'Sandbox in About'
export const BOT_SANDBOX_WAITING = "This bot's work is waiting. Mousse checks again on the next turn."

/** The card's title. */
export function botSandboxCardTitle(computer: string): string {
  return `Command sandbox unavailable on ${computer}`
}

/** The packages in words: "socat", "bubblewrap" or "socat and bubblewrap". */
function packagesText(missing: readonly BotSandboxPackage[] | undefined): string {
  const names = [...new Set(missing ?? [])].sort((a, b) => (a === 'socat' ? -1 : b === 'socat' ? 1 : 0))
  return names.length ? names.join(' and ') : 'socat and bubblewrap'
}

/** Why the sandbox is unavailable, as one plain sentence. */
export function botSandboxReasonText(unavailable: BotSandboxUnavailable): string {
  switch (unavailable.reason) {
    case 'missing_packages':
      return `${unavailable.provider} needs ${packagesText(unavailable.missing)} to start sandboxed commands.`
    case 'wsl1':
      return 'This computer uses WSL 1. The sandbox needs WSL 2.'
    case 'userns_blocked':
      return 'This computer blocks the Linux feature the sandbox needs.'
    case 'unsupported_os':
      return `${unavailable.provider} has no command sandbox on ${unavailable.os ?? 'this computer'}.`
    case 'network_mode':
      return unavailable.network === 'public' ? `${unavailable.provider} can't limit commands to the public web here.`
        : unavailable.network === 'direct' ? `${unavailable.provider} can't give commands this computer's network here.`
          : `${unavailable.provider} can't block command network access here.`
    case 'unsandboxed_retry':
      return `${unavailable.provider} can't keep a failed command from running again outside the sandbox on ${unavailable.os ?? 'this computer'}.`
    case 'command_rules':
      return `${unavailable.provider} can't keep commands in the sandbox while you have ${unavailable.provider} command rules.`
    case 'start_failed':
      return `${unavailable.provider} couldn't start the sandbox.`
  }
}

/** A sentence without its final full stop, to go inside another one. */
function clause(sentence: string): string {
  return sentence.replace(/[.\s]+$/, '')
}

/** The Sandbox row's value in About: Off, On with its network, or that commands can't start. */
export function botSandboxState(view: Pick<BotSandboxView, 'setting' | 'policy' | 'runner'>): { text: string; warn: boolean } {
  if (view.setting.sandbox === 'off') return { text: 'Off', warn: false }
  if (botSandboxProblem(view)) return { text: "On · Can't start", warn: true }
  const network = view.setting.network.kind
  return { text: `On · ${network === 'open' ? 'Network on' : BOT_SANDBOX_NETWORK_NAMES[network]}`, warn: false }
}

/** The name of Mousse's runner's commands in the summary. */
export const BOT_SANDBOX_RUNNER_NAME = 'Background commands'

/** One row of the Sandbox dialog's summary of what commands reach. `warn`: a launcher can't start. */
export interface BotSandboxReachLine {
  id: 'commands' | 'files' | 'network' | 'servers' | 'stops'
  label: string
  text: string
  tip?: string
  warn?: true
}

/** What one launcher's commands reach, row by row, or why they can't start. */
type LauncherReach = { name: string } & ({ problem: string } | { files: string; filesTip: string; network: string; servers: string })

function launcherReach(name: string, policy: BotSandboxPolicy, reach: BotSandboxReach | undefined): LauncherReach {
  if (policy.kind === 'unavailable') return { name, problem: botSandboxReasonText(policy) }
  if (policy.kind === 'open') return { name, files: 'Like your own threads', filesTip: 'The sandbox is off for these commands.', network: 'Like your own threads', servers: 'Like your own threads' }
  const reads = policy.readsAll ? 3 : reach?.reads ?? 0
  const read = reads === 0 ? 'system files' : reads === 1 ? 'all but your home folder' : 'every file'
  return {
    name,
    files: reads === 0 ? 'Its folders only' : `Changes its folders, reads ${read}`,
    filesTip: `Commands change files only in the bot's folders. They read ${reads === 0 ? "its folders and the system's" : read}.`,
    network: BOT_SANDBOX_NETWORK_NAMES[policy.network.kind],
    servers: reach?.servers ? 'Reachable on this computer' : 'Inside only'
  }
}

/**
 * The Sandbox dialog's summary: in plain words, what the bot's commands reach now, read from the same result launches
 * use (`BotSandboxView`). Off: one row. On: files, network and local servers, each naming a launcher only where the
 * work's provider and Mousse's runner (background and secret commands) differ; a launcher that can't start says so.
 */
export function botSandboxReachLines(view: Pick<BotSandboxView, 'setting' | 'policy' | 'runner' | 'provider' | 'reach' | 'runnerLifetime'>): BotSandboxReachLine[] {
  // Whether stopping a background command ends what it started (`BotRunnerLifetime`), on or off.
  const stops: BotSandboxReachLine[] = view.runnerLifetime
    ? [{ id: 'stops', label: 'Stopping', text: view.runnerLifetime === 'job_object' || view.runnerLifetime === 'pid_namespace' ? 'Ends all it started' : 'Ends what it started', tip: `Background commands. ${botRunnerLifetimeText(view.runnerLifetime)}` }]
    : []
  if (view.setting.sandbox === 'off') return [{ id: 'commands', label: 'Commands', text: 'Like your own threads', tip: 'Bot permissions, approvals and secret masking still apply.' }, ...stops]
  const launchers = [launcherReach(view.provider, view.policy, view.reach?.work), ...(view.runner ? [launcherReach(BOT_SANDBOX_RUNNER_NAME, view.runner, view.reach?.runner)] : [])]
  const lines: BotSandboxReachLine[] = []
  const broken = launchers.filter((launcher): launcher is Extract<LauncherReach, { problem: string }> => 'problem' in launcher)
  for (const launcher of broken) lines.push({ id: 'commands', label: launchers.length > 1 ? launcher.name : 'Commands', text: "Can't start", tip: launcher.problem, warn: true })
  const held = launchers.filter((launcher): launcher is Exclude<LauncherReach, { problem: string }> => !('problem' in launcher))
  const row = (id: 'files' | 'network' | 'servers', label: string, pick: (launcher: (typeof held)[number]) => string, tip?: (launcher: (typeof held)[number]) => string) => {
    if (!held.length) return
    const texts = held.map(pick)
    const same = texts.every((text) => text === texts[0])
    // One line per launcher where they differ.
    const text = same || held.length === 1 ? texts[0]! : held.map((launcher, index) => `${launcher.name}: ${texts[index]}`).join('\n')
    const tips = tip ? [...new Set(held.map(tip))] : []
    lines.push({ id, label, text, ...(tips.length ? { tip: tips.join(' ') } : {}) })
  }
  row('files', 'Files', (launcher) => launcher.files, (launcher) => launcher.filesTip)
  row('network', 'Network', (launcher) => launcher.network)
  row('servers', 'Local servers', (launcher) => launcher.servers)
  const network = lines.find((line) => line.id === 'network')
  if (network && view.setting.network.kind === 'open') network.tip = 'Saved before Public web and Direct were separate choices. Pick one to change it.'
  return [...lines, ...stops]
}

/** A network in words, for the bot: what its commands get. */
function networkWords(network: BotSandboxGivenNetwork): string {
  return network.kind === 'blocked' ? "can't use the network" : network.kind === 'public' ? 'can reach public internet sites only' : "can use this computer's network"
}

/**
 * The bot's system line on its sandbox, under "What your owner allows now", when it may run commands. `allowances`: what
 * the owner keeps allowing background commands (`BotSandboxAllowance`), said while the sandbox is on. `work`: a turn that
 * runs commands itself (never the chat), so it is told how.
 */
export function botSandboxSystemLine(policy: BotSandboxPolicy, computer: string, allowances?: readonly BotSandboxAllowance[], work = true): string {
  if (policy.kind === 'open') return "- Your command sandbox is off. Commands run like your owner's own. Your permissions and approvals still apply."
  const kept = (allowances ?? []).map((allowance) => ` ${botSandboxAllowanceForBot(allowance, computer)}`).join('')
  if (policy.kind === 'unavailable')
    return `- Your command sandbox can't start on ${computer}: ${clause(botSandboxReasonText(policy))}. Commands can't run now. Point your owner to "${BOT_SANDBOX_TURN_OFF}" on the card or under ${BOT_SANDBOX_WHERE}, and to "${BOT_SANDBOX_INSTALL}" when the card shows it. Never tell them to type install commands or restart Mousse.${kept}`
  const run = policy.runner && work ? ` ${BOT_COMMAND_RUN_LINE}` : ''
  return policy.network.kind !== 'blocked'
    ? `- Your command sandbox is on. Commands can change files only in allowed folders and ${networkWords(policy.network)}.${policy.network.kind === 'public' ? ` ${BOT_PUBLIC_WEB_TOOLS}` : ''}${run}${kept}`
    : `- Your command sandbox is on. Commands can change files only in allowed folders and can't use the network: ${BOT_NETWORK_BLOCKED_LINE} Don't work around it.${run}${kept}`
}

/** What the bot says when a command needs the network its owner blocked: whose setting it is, and where to change it. */
export const BOT_NETWORK_BLOCKED_LINE = `your owner set Network to ${BOT_SANDBOX_NETWORK_NAMES.blocked}. When a command fails for that, say it is their setting and that they can choose another network under ${BOT_SANDBOX_WHERE}.`

/** What the bot is told of the tools it runs with the public web: how they reach it, and `gh`'s sign-in. */
export const BOT_PUBLIC_WEB_TOOLS = "curl, git, gh, npm, pip and Node's fetch reach it through Mousse's proxy with no setup from you. gh is not signed in and refuses every call without a token, public reads too, so read public GitHub with curl or git. To use gh, run it with secret_run and a GitHub token secret your owner gave you, named GH_TOKEN; if you have none, ask for one with secret_request. git push doesn't use GH_TOKEN. Don't run gh auth login."

/** One allowance the owner keeps, as the bot's system line says it (`botSandboxSystemLine`). */
export function botSandboxAllowanceForBot(allowance: BotSandboxAllowance, computer: string): string {
  if (allowance.access === 'direct')
    return `On ${computer}, your owner chose "${BOT_SANDBOX_KEEP_ALLOWING}": while Mousse can't give the network your owner chose there, background commands (watch_start) use that computer's network, with their files still limited to allowed folders. Nothing else changed.`
  const why = clause(botSandboxReasonText({ reason: allowance.reason, provider: BOT_SANDBOX_RUNNER_PROVIDER, repair: 'none' }))
  return `On ${computer}, your owner chose "${BOT_SANDBOX_KEEP_ALLOWING}": while the sandbox can't start there for this reason (${why}), background commands (watch_start) run outside it, with no folder or network limit. Nothing else changed, and when the sandbox can start there again they run inside it again.`
}

/**
 * What a command is answered when the sandbox can't start: it did not run, and what to tell the owner, in the words the
 * owner sees on the card.
 */
export function botSandboxRefusal(unavailable: BotSandboxUnavailable, computer: string): string {
  const reason = clause(botSandboxReasonText(unavailable))
  const install = unavailable.repair === 'install' ? ` To keep the sandbox on, choose **${BOT_SANDBOX_INSTALL}**. I'll check again on my next turn.` : ''
  return `This command did not run: your command sandbox can't start on ${computer}. Tell your owner: "I couldn't run commands on ${computer}: ${reason}. Choose **${BOT_SANDBOX_TURN_OFF}** on the card or under ${BOT_SANDBOX_WHERE}.${install}" Don't retry the command in this turn.`
}

/** The card's buttons that let a kept background command through (`BotSandboxCard.launch`). */
export const BOT_SANDBOX_ALLOW_ONCE = 'Allow once'
export const BOT_SANDBOX_KEEP_ALLOWING = 'Keep allowing'

/**
 * What `watch_start` is answered when the sandbox can't start and Mousse's runner keeps the command for the owner's card
 * (`BotSandboxCard.launch`): it did not run, it must not be started again, and what to tell the owner.
 */
export function botRunnerHeldRefusal(unavailable: BotSandboxUnavailable, computer: string): string {
  const reason = clause(botSandboxReasonText(unavailable))
  const repair = unavailable.repair === 'install' || RECHECKABLE.has(unavailable.reason) ? ` To keep the sandbox on, choose **${BOT_SANDBOX_INSTALL}**.` : ''
  const keep = botSandboxAllowanceFor(unavailable, '', '').access === 'direct'
    ? `runs it and lets my background commands use ${computer}'s network while Mousse can't give the network you chose there. Their files stay limited to my folders, the sandbox stays on for everything else`
    : `runs it and lets my background commands run outside the sandbox on ${computer} while it can't start there for this same reason. The sandbox stays on for everything else`
  return `This background command did not run: your command sandbox can't start on ${computer}. Mousse is keeping it for your owner's card. Don't start it again or run it another way: if your owner allows it there, Mousse starts it, and its end wakes you as usual. Tell your owner once: "I couldn't start a background command on ${computer}: ${reason}. It's waiting on the card: **${BOT_SANDBOX_ALLOW_ONCE}** runs it this one time outside the sandbox, and **${BOT_SANDBOX_KEEP_ALLOWING}** ${keep}, and you can remove this in **${BOT_SANDBOX_WHERE}**.${repair}"`
}

/** What `watch_start` is answered when the owner changed the sandbox after the turn read it: the runner fenced the start. */
export const BOT_RUNNER_FENCED = "This background command did not run: your command sandbox setting changed after this turn read it. Don't start it again in this turn, and say in your reply that it did not start. In a later turn, start it again only if it is still needed and that turn's instructions allow it."

/** The card Mousse posts in the bot's chat when its sandbox can't start: one per reason until it starts or is turned off. */
export interface BotSandboxCard {
  type: 'sandbox'
  computer: string
  reason: BotSandboxReason
  /** The reason in words (`botSandboxReasonText`). */
  text: string
  repair: 'install' | 'none'
  /** The launcher that couldn't start (`BotSandboxUnavailable.provider`); absent on cards from before it was kept. */
  provider?: string
  /** Which launcher, as the view keys them (`BotSandboxView.entries`): a provider entry's id, or `mousse` for Mousse's runner. */
  entry?: string
  /** What the sandbox printed (`start_failed`), shown under Details. */
  detail?: string
  /**
   * A background command the runner keeps because the sandbox can't start: it never started, and the owner may let it
   * through (`BotSandboxLaunchAnswer`) while the view lists it (`BotSandboxView.launches`), under the same `revision`.
   */
  launch?: { id: string; revision: number; command: string }
}

/** The card for `unavailable` on `computer`. */
export function botSandboxCard(unavailable: BotSandboxUnavailable, computer: string, entry?: string): BotSandboxCard {
  return {
    ...(entry ? { entry } : {}),
    type: 'sandbox',
    computer,
    reason: unavailable.reason,
    text: botSandboxReasonText(unavailable),
    repair: unavailable.repair,
    provider: unavailable.provider,
    ...(unavailable.detail ? { detail: unavailable.detail.slice(0, MAX_SANDBOX_DETAIL_CHARS) } : {})
  }
}

/** How much of a failed start's output the card keeps. */
export const MAX_SANDBOX_DETAIL_CHARS = 600

/** The card as plain text, for older apps, notifications and other devices. */
export function plainSandboxCard(card: BotSandboxCard): string {
  return [botSandboxCardTitle(card.computer), card.text, BOT_SANDBOX_WAITING].join('\n')
}

/** Whether `value` is a sandbox card as Mousse writes it. */
export function isBotSandboxCard(value: unknown): value is BotSandboxCard {
  if (!value || typeof value !== 'object') return false
  const card = value as Record<string, unknown>
  return card.type === 'sandbox' && typeof card.computer === 'string' && typeof card.reason === 'string' && typeof card.text === 'string' &&
    (card.repair === 'install' || card.repair === 'none') && (card.detail === undefined || typeof card.detail === 'string') &&
    (card.launch === undefined || isHeldLaunch(card.launch))
}

function isHeldLaunch(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const launch = value as Record<string, unknown>
  return typeof launch.id === 'string' && typeof launch.revision === 'number' && typeof launch.command === 'string'
}

/** Whether `value` is a saved network choice (`open` included, as saved before the choice was split). */
export function isBotSandboxNetwork(value: unknown): value is BotSandboxNetwork {
  const kind = value && typeof value === 'object' ? (value as { kind?: unknown }).kind : undefined
  return kind === 'blocked' || kind === 'public' || kind === 'direct' || kind === 'open'
}

/** Whether `value` is a network choice the owner can make now: never `open`, which only an older choice keeps. */
export function isBotSandboxNetworkChoice(value: unknown): value is BotSandboxGivenNetwork {
  return isBotSandboxNetwork(value) && value.kind !== 'open'
}

/**
 * What the owner can do on a card of a command the sandbox stopped:
 * - `repair`: install what's missing (a terminal with the command typed) or start the sandbox again;
 * - `turn_off`: turn this bot's sandbox off;
 * - `allow_once` / `keep_allowing`: let the one stopped launch through, or keep allowing what it needed (the sandbox
 *   off). These need a launch Mousse keeps and can let through, which only Mousse's own command runner can do: a card
 *   with `launch` that the view still lists (`BotSandboxView.launches`).
 */
export type BotSandboxCardAction = 'repair' | 'allow_once' | 'keep_allowing' | 'turn_off'

/** Reasons a fresh start may clear without installing anything (the owner fixed it, or it failed once). */
const RECHECKABLE: ReadonlySet<BotSandboxReason> = new Set(['start_failed', 'command_rules', 'userns_blocked', 'missing_packages'])

/**
 * The buttons a card shows for `policy` now, in order: only what the bot's computer can do. `install`: Install has a
 * command to offer (`repair: 'install'`, and the computer gave one). `held`: a stopped launch the card can let through
 * (`BotSandboxCard.launch`, still listed in `BotSandboxView.launches`).
 */
export function botSandboxCardActions(policy: BotSandboxPolicy, options: { install: boolean; held?: boolean }): BotSandboxCardAction[] {
  if (policy.kind !== 'unavailable') return []
  const repair = options.install || RECHECKABLE.has(policy.reason)
  return [...(repair ? ['repair' as const] : []), ...(options.held ? ['allow_once' as const, 'keep_allowing' as const] : []), 'turn_off']
}

/** The runtime's name in the owner's words. */
export const BOT_SANDBOX_RUNTIME_NAMES: Readonly<Record<BotSandboxRuntime, string>> = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  mousse: 'Mousse'
})

/** An OS in the owner's words. */
export function botSandboxOsName(platform: string): string {
  return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform
}
