/**
 * A personal bot's command sandbox (docs/plans/bot-sandbox-setting.md, docs/bots.md "Command sandbox"): the owner's two
 * switches in About → Can use, what one launch of the bot's commands runs with once they are read on the bot's computer
 * (`BotSandboxPolicy`), and every word the owner and the bot are told about it. Types and pure functions only,
 * browser-safe.
 */

/** What sandboxed commands may reach of the network. Typed, so a list of sites can be added later. */
export type BotSandboxNetwork = { kind: 'blocked' } | { kind: 'open' }

/**
 * The owner's setting for one bot, kept on the bot's computer (`bot_sandbox` in `bots.db`): whether its commands run in a
 * sandbox, and what network sandboxed commands may use. The network choice is kept while the sandbox is off. `revision`
 * goes up by one with every change; a launch carries the revision it read.
 */
export interface BotSandboxSetting {
  sandbox: 'on' | 'off'
  network: BotSandboxNetwork
  revision: number
}

/** What a new bot starts with: the sandbox on, with the network. */
export const BOT_SANDBOX_NEW_DEFAULT: Omit<BotSandboxSetting, 'revision'> = Object.freeze({ sandbox: 'on', network: Object.freeze({ kind: 'open' }) })

/** What a bot that existed before the setting gets when it held anything in a sandbox, or might have. */
export const BOT_SANDBOX_HELD_DEFAULT: Omit<BotSandboxSetting, 'revision'> = Object.freeze({ sandbox: 'on', network: Object.freeze({ kind: 'blocked' }) })

/** What a bot that existed before the setting gets when every command path of it already ran outside any sandbox. */
export const BOT_SANDBOX_OPEN_DEFAULT: Omit<BotSandboxSetting, 'revision'> = Object.freeze({ sandbox: 'off', network: Object.freeze({ kind: 'blocked' }) })

/** The kind of launch a policy is read for: a main work turn, a chat turn, a background command, a secret command, a subagent. */
export type BotSandboxLaunch = 'work' | 'chat' | 'watcher' | 'secret' | 'subagent'

/** The runtimes whose commands a bot's sandbox covers, for the upgrade default and the wording. */
export type BotSandboxRuntime = 'claude' | 'codex' | 'pi' | 'antigravity' | 'mousse'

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
  /** For `network_mode`: the network setting that can't be given. */
  network?: BotSandboxNetwork['kind']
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
 *   `readsAll`: they can still read other files (Codex on Windows);
 * - `unavailable`: the sandbox is on but can't start here: no command runs, and the owner is shown why.
 */
export type BotSandboxPolicy =
  | { kind: 'open'; revision: number }
  | { kind: 'held'; revision: number; network: BotSandboxNetwork; readsAll?: true }
  | ({ kind: 'unavailable'; revision: number } & BotSandboxUnavailable)

/** About → Can use's view of the sandbox, read on the bot's computer (`bots.sandbox.get`). */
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

/** Labels and buttons, as About and the card show them. */
export const BOT_SANDBOX_LABEL = 'Sandbox commands'
export const BOT_SANDBOX_NETWORK_LABEL = 'Allow network for sandboxed commands'
export const BOT_SANDBOX_TURN_OFF = 'Turn off sandbox for this bot'
export const BOT_SANDBOX_INSTALL = "Install what's missing"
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
      return `${unavailable.provider} can't ${unavailable.network === 'open' ? 'allow' : 'block'} command network access here.`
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

/** About's status line under Sandbox commands. */
export function botSandboxStatusLine(view: Pick<BotSandboxView, 'computer' | 'policy' | 'runner'>): string {
  const { policy } = view
  if (policy.kind === 'open') return 'Commands run like they do in your own threads. Bot permissions and approvals still apply.'
  if (policy.kind === 'unavailable') return `On, but commands can't start on ${view.computer}. ${botSandboxReasonText(policy)}`
  // The work's commands start; Mousse's runner, which runs background and secret commands, can't.
  if (view.runner?.kind === 'unavailable') return `On, but background and secret commands can't start on ${view.computer}. ${botSandboxReasonText(view.runner)}`
  return policy.readsAll ? 'Commands can change files only in allowed folders. They can still read other files.' : 'Commands can change files only in allowed folders.'
}

/** About's status line under Allow network for sandboxed commands; `dimmed` when it doesn't apply now. */
export function botSandboxNetworkLine(view: Pick<BotSandboxView, 'setting' | 'policy'>): { text: string; dimmed: boolean } {
  const { setting, policy } = view
  if (setting.sandbox === 'off') return { text: 'Applies when the sandbox is on.', dimmed: true }
  if (policy.kind === 'unavailable' && policy.reason === 'network_mode') return { text: `Not available with ${policy.provider} here. ${botSandboxReasonText(policy)}`, dimmed: true }
  return setting.network.kind === 'open'
    ? { text: 'Sandboxed commands can use the network.', dimmed: false }
    : { text: "Sandboxed commands can't use the network.", dimmed: false }
}

/** The bot's system line on its sandbox, under "What your owner allows now", when it may run commands. */
export function botSandboxSystemLine(policy: BotSandboxPolicy, computer: string): string {
  if (policy.kind === 'open') return "- Your command sandbox is off. Commands run like your owner's own. Your permissions and approvals still apply."
  if (policy.kind === 'unavailable')
    return `- Your command sandbox can't start on ${computer}: ${clause(botSandboxReasonText(policy))}. Commands can't run now. Point your owner to "${BOT_SANDBOX_TURN_OFF}" on the card or in About → Can use, and to "${BOT_SANDBOX_INSTALL}" when the card shows it. Never tell them to type install commands or restart Mousse.`
  return policy.network.kind === 'open'
    ? '- Your command sandbox is on. Commands can change files only in allowed folders and can use the network.'
    : `- Your command sandbox is on. Commands can change files only in allowed folders and can't use the network. If a command needs the network, tell your owner they can turn on "${BOT_SANDBOX_NETWORK_LABEL}" in About → Can use. Don't work around it.`
}

/**
 * What a command is answered when the sandbox can't start: it did not run, and what to tell the owner, in the words the
 * owner sees on the card.
 */
export function botSandboxRefusal(unavailable: BotSandboxUnavailable, computer: string): string {
  const reason = clause(botSandboxReasonText(unavailable))
  const install = unavailable.repair === 'install' ? ` To keep the sandbox on, choose **${BOT_SANDBOX_INSTALL}**. I'll check again on my next turn.` : ''
  return `This command did not run: your command sandbox can't start on ${computer}. Tell your owner: "I couldn't run commands on ${computer}: ${reason}. Choose **${BOT_SANDBOX_TURN_OFF}** on the card or in About → Can use.${install}" Don't retry the command in this turn.`
}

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
    (card.repair === 'install' || card.repair === 'none') && (card.detail === undefined || typeof card.detail === 'string')
}

/** Whether `value` is a saved network choice. */
export function isBotSandboxNetwork(value: unknown): value is BotSandboxNetwork {
  return Boolean(value) && typeof value === 'object' && ((value as { kind?: unknown }).kind === 'blocked' || (value as { kind?: unknown }).kind === 'open')
}

/**
 * The one-time setting of a bot that existed before the switch, from the runtimes its commands ran on here and whether
 * bubblewrap was on PATH (where a bot's secret commands already ran in it, without the network): Off only where every
 * command path already ran outside any sandbox (Claude Code on Windows; Pi and Antigravity, unless on Linux with
 * bubblewrap), On with the network blocked for anything held, mixed or unknown, including a Linux bot whose sandbox
 * failed to start.
 */
export function botSandboxUpgradeDefault(runtimes: readonly (BotSandboxRuntime | undefined)[], platform: string, bubblewrap: boolean): Omit<BotSandboxSetting, 'revision'> {
  const secretHeld = platform === 'linux' && bubblewrap
  const ranOpen = (runtime: BotSandboxRuntime | undefined): boolean =>
    ((runtime === 'pi' || runtime === 'antigravity') && !secretHeld) || (runtime === 'claude' && platform === 'win32')
  if (runtimes.length > 0 && runtimes.every(ranOpen)) return BOT_SANDBOX_OPEN_DEFAULT
  return BOT_SANDBOX_HELD_DEFAULT
}

/**
 * The one chat notice of a bot the upgrade set On: which of its command paths ran outside any sandbox before and are
 * held now (background commands everywhere; secret commands but where bubblewrap held them; Pi's commands), or can't
 * run at all on Windows, where Mousse has no sandbox of its own and Codex's can't keep a failed command in
 * (`unsandboxed_retry`). Undefined for a bot set Off.
 */
export function botSandboxUpgradeNotice(setting: Pick<BotSandboxSetting, 'sandbox'>, runtimes: readonly (BotSandboxRuntime | undefined)[], platform: string, bubblewrap: boolean): string | undefined {
  if (setting.sandbox !== 'on') return undefined
  const secretHeld = platform === 'linux' && bubblewrap
  const windows = platform === 'win32'
  const paths = ['background commands', ...(secretHeld ? [] : ['secret commands']), ...(runtimes.includes('pi') ? ['commands on Pi'] : []), ...(windows && runtimes.includes('codex') ? ['commands on Codex'] : [])]
  const list = paths.length > 1 ? `${paths.slice(0, -1).join(', ')} and ${paths.at(-1)}` : paths[0]!
  const now = windows
    ? `On Windows, no sandbox can hold this bot's ${list}, so they can't run while it's on.`
    : `This bot's ${list} now run in the sandbox too, without the network.`
  return `Sandbox commands is now on for this bot. ${now} You can change this in About → Can use.`
}

/** The runtime's name in the owner's words. */
export const BOT_SANDBOX_RUNTIME_NAMES: Readonly<Record<BotSandboxRuntime, string>> = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
  mousse: 'Mousse'
})

/** An OS in the owner's words. */
export function botSandboxOsName(platform: string): string {
  return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform
}
