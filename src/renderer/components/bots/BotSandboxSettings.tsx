import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Shield } from '../../lib/icons'
import type { BotDetail, BotSummary } from '../../../shared/bots/personal/chat'
import type { SecretEntryView } from '../../../shared/secretRequests'
import {
  BOT_SANDBOX_ALLOW_ONCE, BOT_SANDBOX_INSTALL, BOT_SANDBOX_KEEP_ALLOWING, BOT_SANDBOX_LABEL, BOT_SANDBOX_NETWORK_KINDS, BOT_SANDBOX_NETWORK_NAMES, BOT_SANDBOX_NETWORK_TIPS, BOT_SANDBOX_TURN_OFF, BOT_SANDBOX_WAITING,
  botSandboxAllowanceText, botSandboxCardActions, botSandboxCardPolicy, botSandboxCardTitle, botSandboxProblem, botSandboxReachLines, botSandboxReasonText, botSandboxState,
  type BotSandboxCard, type BotSandboxCardAction, type BotSandboxGivenNetwork, type BotSandboxLaunchAnswer, type BotSandboxNetwork, type BotSandboxNetworkKind, type BotSandboxPolicy, type BotSandboxReachLine
} from '../../../shared/bots/personal/sandbox'
import { useBotsStore } from '../../stores/botsStore'
import { installKey, useBotSandbox } from '../../stores/botSandboxStore'
import { createSecretsClient } from '../../services/secretsClient'
import { scaleMotionMs } from '../../lib/motion'
import { Modal } from '../ui/Modal'
import { Segmented, Switch } from '../settings/SettingsRow'
import { RemoveButton } from '../settings/IconButtons'
import { BotSandboxFiles } from './BotSandboxFiles'
import { BotSandboxItem } from './BotSandboxItem'
import { BotSandboxServers } from './BotSandboxServers'
import type { BotLocalServersView, BotSandboxServers as BotSandboxServersChoice } from '../../../shared/bots/personal/localServers'
import { botSetupBlock } from './botSetup'

/**
 * A bot's command sandbox in About (docs/plans/bot-sandbox-setting.md): one Sandbox row with its state, which opens a
 * dialog on the modal surface holding every setting (on or off, files, network, local servers, secrets, approvals) and
 * a summary of what commands reach now, read from the bot's computer (`bots.sandbox.get`: the same result launches,
 * cards and the bot's system text use). New bot's Sandbox step shows the same controls (`BotSandboxControls`). The card
 * Mousse posts in the chat when the sandbox can't start (`BotSandboxCardRow`) offers what the bot's computer can do.
 */

/** The modal surface's close (modal-surface.css), before Animation speed scales it. */
const CLOSE_MS = 120

/** About's permission row the Approvals choice switches: Full commands, asked for on a card. */
export const FULL_COMMANDS_ROW = /^run full commands$/i

const OFF_TIP = 'Off: commands run like your own threads. Bot permissions, approvals and secret masking still apply.'

/** The switch's name: the dialog and the step are already called Sandbox. */
export const BOT_SANDBOX_SWITCH = 'Limit commands'

/** The servers line for a choice not made yet (New bot): what the network gives on every launcher. */
function serversText(on: boolean, network: BotSandboxNetwork['kind']): { text: string; tip: string } {
  if (!on) return { text: 'Like your own threads', tip: 'The sandbox is off.' }
  return network === 'direct' || network === 'open'
    ? { text: 'Reachable on this computer', tip: 'Servers its commands start can be reached from this computer.' }
    : { text: 'Inside only', tip: 'Servers its commands start stay inside the sandbox.' }
}

/**
 * On or off, Files, Network and Local servers: the Sandbox dialog's settings, and New bot's Sandbox step. `reach`: the
 * summary from the bot's computer, for a made bot; New bot has none. `blocked`: why nothing can change here (tooltip).
 * `botId`: the made bot, handed to the Files section; New bot has none. `servers`: the made bot's Local servers from its
 * computer (`BotSandboxView.servers`), with `onCloseForward` to close one; absent: the row says what the network gives.
 */
export function BotSandboxControls({ value, onChange, busy = false, blocked, reach, botId, servers: serversView, onCloseForward }: {
  value: { sandbox: 'on' | 'off'; network: BotSandboxNetwork; servers?: BotSandboxServersChoice }
  onChange(change: { sandbox?: 'on' | 'off'; network?: BotSandboxGivenNetwork; servers?: BotSandboxServersChoice }): void
  busy?: boolean
  blocked?: string
  reach?: readonly BotSandboxReachLine[]
  botId?: string
  servers?: BotLocalServersView
  onCloseForward?(forwardId: string): void
}) {
  const networkId = useId()
  const on = value.sandbox === 'on'
  const locked = busy || Boolean(blocked)
  const kind = value.network.kind
  const servers = reach?.find((line) => line.id === 'servers')
  // A made bot whose launchers can't start runs no server at all; New bot (no summary) says what the choice gives.
  const shownServers = servers ? { text: servers.text, tip: servers.tip ?? '' }
    : reach && on ? { text: "Commands can't start", tip: 'See what commands reach below.', warn: true }
      : serversText(on, kind)
  // A network saved before the choice was split shows no choice picked: its tooltip says what it gives.
  const saved = kind === 'open' ? 'Saved before Public web and Direct were separate choices. Pick one to change it.' : undefined
  return <>
    <BotSandboxItem title={BOT_SANDBOX_SWITCH} testId="bot-sandbox-switch"
      control={<span title={blocked ?? (on ? undefined : OFF_TIP)}><Switch label={BOT_SANDBOX_SWITCH} checked={on} disabled={locked} onChange={(next) => onChange({ sandbox: next ? 'on' : 'off' })} /></span>} />
    <BotSandboxFiles on={on} {...(botId ? { botId } : {})} {...(reach?.find((line) => line.id === 'files') ? { line: reach.find((line) => line.id === 'files')! } : {})} />
    <BotSandboxItem title="Network" titleId={networkId} dimmed={!on} testId="bot-sandbox-network"
      control={<span title={blocked ?? (!on ? 'Applies when the sandbox is on.' : saved)}><Segmented<BotSandboxNetworkKind | 'open'> value={kind} ariaLabelledBy={networkId} disabled={locked || !on}
        options={BOT_SANDBOX_NETWORK_KINDS.map((option) => ({ value: option, label: BOT_SANDBOX_NETWORK_NAMES[option], title: BOT_SANDBOX_NETWORK_TIPS[option] }))}
        onChange={(next) => { if (next !== 'open') onChange({ network: { kind: next } }) }} /></span>} />
    {serversView
      ? <BotSandboxServers view={serversView} value={value.servers ?? 'inside'} on={on} locked={locked} {...(blocked ? { blocked } : {})}
        onChange={(next) => onChange({ servers: next })} onClose={(id) => onCloseForward?.(id)} />
      : <BotSandboxItem title="Local servers" dimmed={!on} value={shownServers.text} tip={shownServers.tip} warn={'warn' in shownServers} testId="bot-sandbox-servers" />}
  </>
}

/** About → Can use: the one Sandbox row, its state on the right; it opens the Sandbox dialog. */
export function BotSandboxRow({ bot, open, refresh, detail }: { bot: Pick<BotSummary, 'id' | 'name' | 'lives' | 'homeThreadId'>; open: boolean; refresh: unknown; detail: BotDetail | undefined }) {
  const view = useBotSandbox((s) => s.views[bot.id])
  const [shown, setShown] = useState(false)
  const blocked = botSetupBlock(bot)
  const away = Boolean(bot.lives?.offline)
  useEffect(() => { if (open && !away) void useBotSandbox.getState().load(bot.id) }, [bot.id, open, away, refresh])
  if (!view) return null
  const state = botSandboxState(view)
  return <>
    <div className="settings-item bot-about-item bot-sandbox-entry" data-testid="bot-sandbox">
      <div className="settings-item-lead" aria-hidden="true"><Shield size={16} strokeWidth={1.6} /></div>
      <div className="settings-item-text"><span className="settings-item-title">{BOT_SANDBOX_LABEL}</span></div>
      <div className="settings-item-control">
        <button type="button" className="bot-sandbox-open" aria-haspopup="dialog" aria-label={`Sandbox: ${state.text}`} title={blocked}
          onClick={() => setShown(true)}>
          <span className={state.warn ? 'is-warn' : undefined}>{state.text}</span><ChevronRight size={14} aria-hidden />
        </button>
      </div>
    </div>
    {shown ? createPortal(<BotSandboxDialog bot={bot} detail={detail} onClose={() => setShown(false)} />, document.body) : null}
  </>
}

/** The secrets the bot may use (given in its chat, or a saved one given to it there); none from another computer, where they are kept. */
function useBotSecrets(homeThreadId: string | undefined, local: boolean): SecretEntryView[] | undefined {
  const [entries, setEntries] = useState<SecretEntryView[] | undefined>(undefined)
  useEffect(() => {
    if (!local || !homeThreadId) return
    let live = true
    createSecretsClient(window.mousse?.platformRequest).list().then((all) => { if (live) setEntries(all.filter((entry) => entry.threadId === homeThreadId || entry.threads?.includes(homeThreadId))) }, () => {})
    return () => { live = false }
  }, [homeThreadId, local])
  return entries
}

/** A secret's rule for commands, in a few words, and its whole line for the tooltip. */
function secretRule(entry: SecretEntryView): { text: string; tip: string } {
  if (entry.binding?.unavailable) return { text: 'Bound, service unavailable', tip: 'It is bound to a service this computer no longer knows.' }
  if (entry.binding) return { text: `Only ${entry.binding.service ?? entry.binding.host}, read only`, tip: `Sent only to ${entry.binding.host}, for reading. Never given to a command.` }
  return { text: 'One command at a time', tip: 'Given to one command at a time, as a variable or a private file, and masked in what it prints.' }
}

/**
 * The Sandbox dialog: every setting of the bot's command sandbox on its computer, then what commands reach now. Changes
 * save at once on the bot's computer; the summary is read back from there.
 */
export function BotSandboxDialog({ bot, detail, onClose }: { bot: Pick<BotSummary, 'id' | 'name' | 'lives' | 'homeThreadId'>; detail: BotDetail | undefined; onClose(): void }) {
  const view = useBotSandbox((s) => s.views[bot.id])
  const busy = useBotSandbox((s) => Boolean(s.busy[bot.id]))
  const error = useBotSandbox((s) => s.errors[bot.id])
  const noInstall = useBotSandbox((s) => Boolean(s.noInstall[installKey(bot.id)]))
  const [closing, setClosing] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const close = () => {
    if (closing) return
    setClosing(true)
    timer.current = window.setTimeout(onClose, scaleMotionMs(CLOSE_MS))
  }
  const blocked = botSetupBlock(bot)
  const secrets = useBotSecrets(bot.homeThreadId, !bot.lives)
  const full = detail?.permissions.find((item) => FULL_COMMANDS_ROW.test(item.title))
  const approvalsId = useId()
  const reach = useMemo(() => (view ? botSandboxReachLines(view) : []), [view])
  if (!view) return null
  const store = useBotSandbox.getState
  const problem = botSandboxProblem(view)
  const summary = reach.filter((line) => line.id !== 'servers')
  return <Modal open title={BOT_SANDBOX_LABEL} onClose={close} className={`bot-sandbox-dialog${closing ? ' is-closing' : ''}`}>
    <p className="bot-sandbox-where" title="A bot's sandbox is kept on the computer that runs it">On {view.computer}</p>
    <div className="bot-sandbox-section" data-testid="bot-sandbox-dialog">
      <BotSandboxControls value={view.setting} busy={busy} {...(blocked ? { blocked } : {})} reach={reach} botId={bot.id}
        {...(view.servers ? { servers: view.servers } : {})}
        onChange={(change) => void store().set(bot.id, change, true)}
        onCloseForward={(id) => void store().forward(bot.id, { close: id }).then((result) => { if (result.refused) useBotSandbox.setState((state) => ({ errors: { ...state.errors, [bot.id]: result.refused! } })) })} />
      {view.setting.allowances?.map((allowance) => {
        const said = botSandboxAllowanceText(allowance)
        return <BotSandboxItem key={allowance.id} title="Background commands" dimmed={view.setting.sandbox !== 'on'} value={said.text} tip={said.tip} testId="bot-sandbox-allowance"
          control={<span className="bot-sandbox-allowance"><span className="bot-sandbox-value" title={said.tip}>{said.text}</span>
            <RemoveButton label={`Stop allowing: ${said.text}`} disabled={busy || Boolean(blocked)} onRemove={() => void store().set(bot.id, { removeAllowance: allowance.id }, true)} /></span>} />
      })}
      {secrets !== undefined && <>
        {secrets.length
          ? secrets.map((entry) => {
            const rule = secretRule(entry)
            return <BotSandboxItem key={entry.name} title={entry.name} value={rule.text} tip={rule.tip} testId="bot-sandbox-secret" />
          })
          : <BotSandboxItem title="Secrets" value="None yet" tip="Secrets you give it in its chat show here, with what each may be used for." testId="bot-sandbox-secret" />}
      </>}
      {bot.lives ? <BotSandboxItem title="Secrets" value={`On ${bot.lives.name}`} tip="A bot's secrets stay on its computer. Open Mousse there to see them." testId="bot-sandbox-secret" /> : null}
      <BotSandboxItem title="Approvals" titleId={approvalsId} testId="bot-sandbox-approvals"
        control={full && full.enabled !== undefined
          ? <span className="bot-sandbox-approvals"><Segmented<'auto' | 'full'> value={full.enabled ? 'full' : 'auto'} ariaLabelledBy={approvalsId} disabled={Boolean(blocked)}
            options={[{ value: 'auto', label: 'Auto', title: 'Destructive commands ask you first.' }, { value: 'full', label: 'Full', title: 'Any command runs without asking, destructive ones too.' }]}
            onChange={(next) => void useBotsStore.getState().setPermission(bot.id, full.id, next === 'full')} />
            {/* Full commands can be taken away here, as its row in About offered (one Allow everything gives can't). */}
            {full.builtIn || full.fromFullTrust ? null : <RemoveButton label="Remove Full commands" onRemove={() => void useBotsStore.getState().revokePermission(bot.id, full.id)} />}</span>
          : <span className="bot-sandbox-value" title="Destructive commands ask you first. Allow Full commands on one of its cards to stop asking.">Auto</span>} />
    </div>
    <h4 className="bot-sandbox-heading">What commands reach</h4>
    <div className="bot-sandbox-section" data-testid="bot-sandbox-reach">
      {summary.map((line) => <BotSandboxItem key={`${line.id}:${line.label}`} title={line.label} value={line.text} {...(line.tip ? { tip: line.tip } : {})} {...(line.warn ? { warn: true } : {})} />)}
    </div>
    {problem ? <p className="bot-sandbox-problem">{botSandboxReasonText(problem)}</p> : null}
    {problem ? <BotSandboxActions botId={bot.id} policy={problem} noInstall={noInstall} blocked={blocked} /> : null}
    {error ? <p className="bot-sandbox-error" role="alert">{error}</p> : null}
  </Modal>
}

/**
 * The buttons for a launcher that can't start, as the bot's computer can act on them now (`botSandboxCardActions`):
 * Repair (install what's missing, or start it again) and Turn off this limit. Allow once and Keep allowing need a
 * background command Mousse keeps and can let through (`BotSandboxCard.launch`): `onAllow` acts on it, and they show
 * only while a caller passes it. `command`: that command, for their tooltips.
 */
export function BotSandboxActions({ botId, policy, noInstall, blocked, entry, card, onAllow, command }: {
  botId: string
  /** The card's own key (`installKey`), under which "nothing to install" is kept; the bot's in the dialog. */
  card?: string
  policy: Extract<BotSandboxPolicy, { kind: 'unavailable' }>
  noInstall: boolean
  blocked: string | undefined
  entry?: string
  onAllow?: (action: Extract<BotSandboxCardAction, 'allow_once' | 'keep_allowing'>) => void
  command?: string
}) {
  const busy = useBotSandbox((s) => Boolean(s.busy[botId]))
  const installing = useBotSandbox((s) => Boolean(s.installing[botId]))
  const install = policy.repair === 'install' && !noInstall
  const actions = botSandboxCardActions(policy, { install, held: Boolean(onAllow) })
  const store = useBotSandbox.getState
  const off = busy || Boolean(blocked)
  return <span className="bot-sandbox-actions">
    {actions.map((action) => {
      switch (action) {
        case 'repair':
          return <button key={action} type="button" className="settings-btn" disabled={off || installing} title={blocked ?? (install ? 'Opens a terminal with the install command typed' : 'Checks again')}
            onClick={() => void store().repair(botId, install, entry, card)}>{BOT_SANDBOX_INSTALL}</button>
        case 'allow_once':
        case 'keep_allowing':
          return <button key={action} type="button" className="settings-btn" disabled={off}
            title={blocked ?? `${action === 'allow_once' ? 'Runs it once outside the sandbox' : keepAllowingTip(policy)}${command ? `: ${command}` : ''}`}
            onClick={() => onAllow?.(action)}>{action === 'allow_once' ? BOT_SANDBOX_ALLOW_ONCE : BOT_SANDBOX_KEEP_ALLOWING}</button>
        case 'turn_off':
          return <button key={action} type="button" className="settings-btn" disabled={off} title={blocked ?? 'Turns off the sandbox for this bot'}
            onClick={() => void store().set(botId, { sandbox: 'off' })}>{BOT_SANDBOX_TURN_OFF}</button>
      }
    })}
  </span>
}

/** Keep allowing's tooltip: only what the card states, for background commands; the rest stays as it is. */
function keepAllowingTip(policy: Extract<BotSandboxPolicy, { kind: 'unavailable' }>): string {
  return policy.reason === 'network_mode' && policy.network !== 'direct'
    ? "Background commands use this computer's network from now on, then it runs. You can remove this in Sandbox"
    : "Background commands run outside the sandbox while it can't start here, then it runs. You can remove this in Sandbox"
}

/**
 * The card Mousse posts in the bot's chat when its sandbox can't start: what is wrong, that the work waits, what the
 * sandbox printed under Details, and what can be done. It reads what the launcher it names runs with now: once that
 * starts or the sandbox is turned off, the card keeps its reason and says what holds now instead of the buttons.
 */
export function BotSandboxCardRow({ botId, card, cardKey }: { botId: string; card: BotSandboxCard; cardKey?: string }) {
  // This card's own "nothing to install" (`installKey`): by its message and place, else by its launcher.
  const remembered = installKey(botId, cardKey ?? card.entry ?? '')
  const bot = useBotsStore((s) => s.bots.find((entry) => entry.id === botId))
  const view = useBotSandbox((s) => s.views[botId])
  const error = useBotSandbox((s) => s.errors[botId])
  const noInstall = useBotSandbox((s) => Boolean(s.noInstall[remembered]))
  const away = Boolean(bot?.lives?.offline)
  useEffect(() => { if (!away) void useBotSandbox.getState().load(botId) }, [botId, away])
  const blocked = bot ? botSetupBlock(bot) : undefined
  // Until the bot's computer answers, the card stands as it was posted.
  const now = view ? botSandboxCardPolicy(view, card) : undefined
  const settled = now !== undefined && now.kind !== 'unavailable'
  // The background command this card keeps, while the bot's computer still keeps it: Allow once and Keep allowing.
  const launch = card.launch && view?.launches?.includes(card.launch.id) ? card.launch : undefined
  const policy: Extract<BotSandboxPolicy, { kind: 'unavailable' }> = now?.kind === 'unavailable'
    ? now
    : { kind: 'unavailable', revision: 0, reason: card.reason, provider: card.provider ?? '', repair: card.repair }
  return <section className="bot-card bot-sandbox" data-testid="bot-sandbox-card" aria-label={botSandboxCardTitle(card.computer)}>
    <p className="bot-card-title">{botSandboxCardTitle(card.computer)}</p>
    <p className="bot-sandbox-text">{now?.kind === 'unavailable' ? botSandboxReasonText(now) : card.text}</p>
    <p className="bot-sandbox-state">{settled ? (now.kind === 'open' ? 'The sandbox is off now. Commands run like your own threads.' : 'The sandbox starts now.') : BOT_SANDBOX_WAITING}</p>
    {card.detail ? <details className="bot-sandbox-detail"><summary>Details</summary><div className="bot-sandbox-detail-text">{card.detail}</div></details> : null}
    {settled ? null : <BotSandboxActions botId={botId} policy={policy} noInstall={noInstall} blocked={blocked} {...(card.entry !== undefined ? { entry: card.entry } : {})} card={remembered}
      {...(launch ? { command: launch.command, onAllow: (action: BotSandboxLaunchAnswer) => void useBotSandbox.getState().allow(botId, launch, action) } : {})} />}
    {error ? <p className="bot-sandbox-state is-bad" role="alert">{error}</p> : null}
  </section>
}
