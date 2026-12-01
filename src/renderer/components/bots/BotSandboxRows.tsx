import { useEffect, type ComponentType, type ReactNode } from 'react'
import { create } from 'zustand'
import { Globe, Shield } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import {
  BOT_SANDBOX_INSTALL, BOT_SANDBOX_LABEL, BOT_SANDBOX_NETWORK_LABEL, BOT_SANDBOX_TURN_OFF, BOT_SANDBOX_WAITING,
  botSandboxCardPolicy, botSandboxCardTitle, botSandboxNetworkLine, botSandboxProblem, botSandboxStatusLine, type BotSandboxCard, type BotSandboxPolicy, type BotSandboxNetwork, type BotSandboxView
} from '../../../shared/bots/personal/sandbox'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { useBotTerminals } from '../../stores/botTerminalsStore'
import { errorText } from '../../services/personalBotsClient'
import { Switch } from '../settings/SettingsRow'
import { botSetupBlock } from './botSetup'

/**
 * A bot's command sandbox (docs/plans/bot-sandbox-setting.md) as the owner sees it: the two switches in About → Can use,
 * and the card Mousse posts in the chat when the sandbox can't start there. Both read one view per bot from the bot's
 * computer (`bots.sandbox.get`), so a change in one shows in the other. Install what's missing opens the owner's terminal
 * on the bot's computer with the command typed, not run: the owner presses Enter and signs in to `sudo` there; when that
 * terminal ends or closes, the sandbox is checked again.
 */

interface BotSandboxState {
  /** What each bot's computer last said. */
  views: Readonly<Record<string, BotSandboxView>>
  /** Why the last change failed, by bot. */
  errors: Readonly<Record<string, string>>
  /** A change or a check on its way, by bot: the switches wait for it. */
  busy: Readonly<Record<string, true>>
  /** The terminal Install what's missing opened, by bot, until it ends or closes. */
  installing: Readonly<Record<string, string>>
  /**
   * The bot's computer gave no install command for this card's launcher (`installKey`): Install isn't offered again
   * there. Kept per card, so a stale card never hides Install on another launcher's card or in About.
   */
  noInstall: Readonly<Record<string, true>>
  /** Reads the view again; `recheck` starts the sandbox again first. A failed read leaves what was shown. */
  load(botId: string, recheck?: boolean): Promise<void>
  /** Changes a switch (`revision`: refused as stale when the setting moved since it was read; then it is read again). */
  set(botId: string, change: { sandbox?: 'on' | 'off'; network?: BotSandboxNetwork }, revision?: boolean): Promise<void>
  /**
   * Install what's missing, on the bot's computer. `entry`: the launcher of the card Install was pressed on
   * (`BotSandboxCard.entry`); `card`: that card's own key (`installKey`), under which "nothing to install" is kept.
   */
  install(botId: string, entry?: string, card?: string): Promise<void>
}

/**
 * Where Install was pressed: the bot (About), or one card (`card`: its message and place in it). A later card for the
 * same launcher, posted when its package went missing again, is another card and offers Install again.
 */
export function installKey(botId: string, card?: string): string {
  return card === undefined ? botId : `${botId}\u0000${card}`
}

const without = <T,>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = record
  return rest
}

/** Reads in flight by bot: one at a time, and none answers over a change on its way. */
const reading = new Map<string, Promise<void>>()
const saving = new Map<string, number>()

export const useBotSandbox = create<BotSandboxState>((set, get) => ({
  views: {},
  errors: {},
  busy: {},
  installing: {},
  noInstall: {},
  load(botId, recheck = false) {
    const running = reading.get(botId)
    if (running && !recheck) return running
    const read = botsClient().sandbox(botId, recheck).then(
      (view) => { if (!saving.get(botId)) set((state) => ({ views: { ...state.views, [botId]: view } })) },
      () => {}
    ).finally(() => { if (reading.get(botId) === read) reading.delete(botId) })
    reading.set(botId, read)
    return read
  },
  async set(botId, change, revision = false) {
    const before = get().views[botId]
    const expected = revision && before ? { expectedRevision: before.setting.revision } : {}
    saving.set(botId, (saving.get(botId) ?? 0) + 1)
    set((state) => ({
      busy: { ...state.busy, [botId]: true },
      errors: without(state.errors, botId),
      // The switch moves at once; turned off, commands run on the owner's path from now on.
      ...(before ? {
        views: {
          ...state.views,
          [botId]: {
            ...before,
            setting: { ...before.setting, ...change },
            ...(change.sandbox === 'off' ? { policy: { kind: 'open' as const, revision: before.policy.revision } } : {})
          }
        }
      } : {})
    }))
    let stale = false
    try {
      const view = await botsClient().setSandbox(botId, { ...change, ...expected })
      set((state) => ({ views: { ...state.views, [botId]: view } }))
    } catch (cause) {
      stale = (cause as { code?: unknown } | null)?.code === 'stale'
      set((state) => ({
        views: before ? { ...state.views, [botId]: before } : state.views,
        ...(stale ? {} : { errors: { ...state.errors, [botId]: errorText(cause) } })
      }))
    } finally {
      saving.set(botId, (saving.get(botId) ?? 1) - 1)
      set((state) => ({ busy: without(state.busy, botId) }))
    }
    // Someone changed it meanwhile (another window): what it is now shows.
    if (stale) await get().load(botId)
  },
  async install(botId, entry, card) {
    if (get().installing[botId] || get().busy[botId]) return
    set((state) => ({ busy: { ...state.busy, [botId]: true }, errors: without(state.errors, botId) }))
    let command: string | undefined
    try {
      command = (await botsClient().sandboxInstall(botId, entry)).command
    } catch (cause) {
      set((state) => ({ busy: without(state.busy, botId), errors: { ...state.errors, [botId]: errorText(cause) } }))
      return
    }
    set((state) => ({ busy: without(state.busy, botId) }))
    if (!command) {
      set((state) => ({ noInstall: { ...state.noInstall, [card ?? installKey(botId)]: true } }))
      return
    }
    const node = useBotsStore.getState().bots.find((bot) => bot.id === botId)?.lives?.node ?? null
    const terminal = useBotTerminals.getState().open(botId, node, { type: command, front: true })
    set((state) => ({ installing: { ...state.installing, [botId]: terminal } }))
    // Its shell ended (the install ran, or the owner left it) or the owner closed its tab: check again.
    const stop = useBotTerminals.subscribe((terminals) => {
      const shown = terminals.terminals[terminal]
      if (shown && shown.state !== 'ended') return
      stop()
      set((state) => ({ installing: without(state.installing, botId) }))
      void get().load(botId, true)
    })
  }
}))

/** Whether the view says commands can't start, and Install can fix it from here. */
function repairs(policy: BotSandboxPolicy, noInstall: boolean): { unavailable: boolean; install: boolean } {
  return { unavailable: policy.kind === 'unavailable', install: policy.kind === 'unavailable' && policy.repair === 'install' && !noInstall }
}

/** Turn off sandbox for this bot and Install what's missing (only where a package fixes it), as neutral buttons. */
function Repairs({ botId, install, blocked, entry, card }: { botId: string; install: boolean; blocked: string | undefined; entry?: string; card?: string }) {
  const busy = useBotSandbox((s) => Boolean(s.busy[botId]))
  const installing = useBotSandbox((s) => Boolean(s.installing[botId]))
  const store = useBotSandbox.getState
  return <span className="bot-sandbox-actions">
    <button type="button" className="settings-btn" disabled={busy || Boolean(blocked)} title={blocked} onClick={() => void store().set(botId, { sandbox: 'off' })}>{BOT_SANDBOX_TURN_OFF}</button>
    {install ? <button type="button" className="settings-btn" disabled={busy || installing || Boolean(blocked)} title={blocked} onClick={() => void store().install(botId, entry, card)}>{BOT_SANDBOX_INSTALL}</button> : null}
  </span>
}

type RowComponent = ComponentType<{
  icon?: ComponentType<{ size?: number; strokeWidth?: number }>
  title: ReactNode
  desc?: ReactNode
  className?: string
  titleTip?: string
  testId?: string
  children?: ReactNode
}>

/**
 * About → Can use: Sandbox commands and, under it, Allow network for sandboxed commands, each a switch with what it means
 * now. Read when the section opens and again whenever the bot's detail does (`refresh`). Greyed with why for a bot this
 * window can't set up (`botSetupBlock`); nothing while the bot's computer hasn't answered.
 */
export function BotSandboxRows({ bot, open, refresh, Row, surface = false }: { bot: Pick<BotSummary, 'id' | 'lives'>; open: boolean; refresh: unknown; Row: RowComponent; surface?: boolean }) {
  const view = useBotSandbox((s) => s.views[bot.id])
  const error = useBotSandbox((s) => s.errors[bot.id])
  const busy = useBotSandbox((s) => Boolean(s.busy[bot.id]))
  const noInstall = useBotSandbox((s) => Boolean(s.noInstall[installKey(bot.id)]))
  const blocked = botSetupBlock(bot)
  const away = Boolean(bot.lives?.offline)
  useEffect(() => { if (open && !away) void useBotSandbox.getState().load(bot.id) }, [bot.id, open, away, refresh])
  if (!view) return null
  // The launcher that can't start (the work's provider, else Mousse's runner for background and secret commands).
  const shown = botSandboxProblem(view) ?? view.policy
  const { unavailable, install } = repairs(shown, noInstall)
  const network = botSandboxNetworkLine(view)
  const on = view.setting.sandbox === 'on'
  const store = useBotSandbox.getState
  const rows = <>
    <Row icon={Shield} title={BOT_SANDBOX_LABEL} testId="bot-sandbox" titleTip={blocked}
      desc={<>
        <span className={`bot-sandbox-line${unavailable ? ' is-warn' : ''}`}>{botSandboxStatusLine(view)}</span>
        {unavailable ? <Repairs botId={bot.id} install={install} blocked={blocked} /> : null}
        {error ? <span className="bot-sandbox-line is-bad" role="alert">{error}</span> : null}
      </>}
      className="bot-sandbox-row">
      <span title={blocked}><Switch label={BOT_SANDBOX_LABEL} checked={on} disabled={busy || Boolean(blocked)} onChange={(next) => void store().set(bot.id, { sandbox: next ? 'on' : 'off' }, true)} /></span>
    </Row>
    <Row icon={Globe} title={BOT_SANDBOX_NETWORK_LABEL} testId="bot-sandbox-network" titleTip={blocked}
      desc={<span className={`bot-sandbox-line${network.dimmed ? ' is-dimmed' : ''}`}>{network.text}</span>}
      className={`bot-sandbox-row indent${on ? '' : ' is-off'}`}>
      <span title={blocked ?? (on ? undefined : network.text)}><Switch label={BOT_SANDBOX_NETWORK_LABEL} checked={view.setting.network.kind === 'open'} disabled={!on || busy || Boolean(blocked)}
        onChange={(next) => void store().set(bot.id, { network: { kind: next ? 'open' : 'blocked' } }, true)} /></span>
    </Row>
  </>
  // A bot with nothing else under Can use: the rows on a surface of their own.
  return surface ? <div className="settings-group-rows bot-about-surface">{rows}</div> : rows
}

/**
 * The card Mousse posts in the bot's chat when its sandbox can't start: what is wrong, that the work waits, what the
 * sandbox printed under Details, and the two buttons. It reads what the sandbox is now: once it starts or is turned off,
 * the card keeps its reason and says what holds now instead of the buttons.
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
  // The launcher this card was posted for, as it is now.
  const now = view ? botSandboxCardPolicy(view, card) : undefined
  const settled = now !== undefined && now.kind !== 'unavailable'
  const install = now ? repairs(now, noInstall).install : card.repair === 'install' && !noInstall
  return <section className="bot-card bot-sandbox" data-testid="bot-sandbox-card" aria-label={botSandboxCardTitle(card.computer)}>
    <p className="bot-card-title">{botSandboxCardTitle(card.computer)}</p>
    <p className="bot-sandbox-text">{card.text}</p>
    <p className="bot-sandbox-state">{settled ? botSandboxStatusLine({ computer: view!.computer, policy: now! }) : BOT_SANDBOX_WAITING}</p>
    {card.detail ? <details className="bot-sandbox-detail"><summary>Details</summary><pre>{card.detail}</pre></details> : null}
    {settled ? null : <Repairs botId={botId} install={install} blocked={blocked} entry={card.entry} card={remembered} />}
    {error ? <p className="bot-sandbox-state is-bad" role="alert">{error}</p> : null}
  </section>
}
