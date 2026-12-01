import { create } from 'zustand'
import type { BotSandboxCard, BotSandboxGivenNetwork, BotSandboxLaunchAnswer, BotSandboxView } from '../../shared/bots/personal/sandbox'
import type { BotForwardChange, BotLocalForward, BotSandboxServers } from '../../shared/bots/personal/localServers'
import { botsClient, useBotsStore } from './botsStore'
import { useBotTerminals } from './botTerminalsStore'
import { errorText } from '../services/personalBotsClient'

/**
 * A bot's command sandbox (docs/plans/bot-sandbox-setting.md) as the owner sees it: the Sandbox row and dialog in About,
 * and the card Mousse posts in the chat when the sandbox can't start there. All read one view per bot from the bot's
 * computer (`bots.sandbox.get`), so a change in one shows in the others. Repair, where a package fixes it, opens the owner's terminal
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
   * there. Kept per card, so a stale card never hides Install on another launcher's card or in the dialog.
   */
  noInstall: Readonly<Record<string, true>>
  /** Reads the view again; `recheck` starts the sandbox again first. A failed read leaves what was shown. */
  load(botId: string, recheck?: boolean): Promise<void>
  /**
   * Changes a switch, or removes something the owner kept allowing (`removeAllowance`) (`revision`: refused as stale
   * when the setting moved since it was read; then it is read again).
   */
  set(botId: string, change: { sandbox?: 'on' | 'off'; network?: BotSandboxGivenNetwork; servers?: BotSandboxServers; removeAllowance?: string }, revision?: boolean): Promise<void>
  /**
   * Opens a server of the bot's sandbox to the owner, or closes one (`bots.sandbox.forward`), under the revision shown;
   * `askId`: the server ask it answers. Resolves to the forward it opened, or why it was refused.
   */
  forward(botId: string, change: BotForwardChange, askId?: string): Promise<{ opened?: BotLocalForward; refused?: string }>
  /** A kept background command's Allow once or Keep allowing (`BotSandboxCard.launch`), under the revision its card shows. */
  allow(botId: string, launch: NonNullable<BotSandboxCard['launch']>, answer: BotSandboxLaunchAnswer): Promise<void>
  /**
   * Repair: with `install`, a terminal on the bot's computer with the command that adds what is missing; else the sandbox
   * is started again. `entry`: the launcher of the card Repair was pressed on (`BotSandboxCard.entry`).
   */
  repair(botId: string, install: boolean, entry?: string, card?: string): Promise<void>
  /**
   * Install what's missing, on the bot's computer. `entry`: the launcher of the card Install was pressed on
   * (`BotSandboxCard.entry`); `card`: that card's own key (`installKey`), under which "nothing to install" is kept.
   */
  install(botId: string, entry?: string, card?: string): Promise<void>
}

/**
 * Where Install was pressed: the bot (the dialog), or one card (`card`: its message and place in it). A later card for the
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
/** Changes by bot, counted: a read started before a change never answers over what the change showed. */
const changes = new Map<string, number>()

export const useBotSandbox = create<BotSandboxState>((set, get) => ({
  views: {},
  errors: {},
  busy: {},
  installing: {},
  noInstall: {},
  load(botId, recheck = false) {
    const running = reading.get(botId)
    if (running && !recheck) return running
    const before = changes.get(botId) ?? 0
    const read = botsClient().sandbox(botId, recheck).then(
      (view) => { if (!saving.get(botId) && (changes.get(botId) ?? 0) === before) set((state) => ({ views: { ...state.views, [botId]: view } })) },
      () => {}
    ).finally(() => { if (reading.get(botId) === read) reading.delete(botId) })
    reading.set(botId, read)
    return read
  },
  async set(botId, change, revision = false) {
    const before = get().views[botId]
    const expected = revision && before ? { expectedRevision: before.setting.revision } : {}
    saving.set(botId, (saving.get(botId) ?? 0) + 1)
    changes.set(botId, (changes.get(botId) ?? 0) + 1)
    set((state) => ({
      busy: { ...state.busy, [botId]: true },
      errors: without(state.errors, botId),
      // The switch moves at once; turned off, commands run on the owner's path from now on.
      ...(before ? {
        views: {
          ...state.views,
          [botId]: {
            ...before,
            setting: {
              ...before.setting,
              ...(change.sandbox ? { sandbox: change.sandbox } : {}),
              ...(change.network ? { network: change.network } : {}),
              ...(change.removeAllowance ? { allowances: (before.setting.allowances ?? []).filter((allowance) => allowance.id !== change.removeAllowance) } : {})
            },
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
  async allow(botId, launch, answer) {
    if (get().busy[botId]) return
    saving.set(botId, (saving.get(botId) ?? 0) + 1)
    changes.set(botId, (changes.get(botId) ?? 0) + 1)
    set((state) => ({ busy: { ...state.busy, [botId]: true }, errors: without(state.errors, botId) }))
    let reread = false
    try {
      const view = await botsClient().sandboxLaunch(botId, launch.id, answer, launch.revision)
      set((state) => ({ views: { ...state.views, [botId]: view } }))
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code
      // Gone or stale: the card shows what holds now; anything else says why.
      reread = true
      if (code !== 'launch_gone' && code !== 'stale') set((state) => ({ errors: { ...state.errors, [botId]: errorText(cause) } }))
    } finally {
      saving.set(botId, (saving.get(botId) ?? 1) - 1)
      set((state) => ({ busy: without(state.busy, botId) }))
    }
    if (reread) await get().load(botId)
  },
  async forward(botId, change, askId) {
    // A card's answer reads the setting as it is there now: another device may have changed it since the chat opened.
    if (askId !== undefined || !get().views[botId]) await get().load(botId)
    const before = get().views[botId]
    if (!before) return { refused: "The bot's computer didn't answer. Try again." }
    saving.set(botId, (saving.get(botId) ?? 0) + 1)
    changes.set(botId, (changes.get(botId) ?? 0) + 1)
    set((state) => ({ busy: { ...state.busy, [botId]: true }, errors: without(state.errors, botId) }))
    let stale = false
    try {
      const { opened, ...view } = await botsClient().sandboxForward(botId, change, before.setting.revision, askId)
      set((state) => ({ views: { ...state.views, [botId]: view } }))
      return opened ? { opened } : {}
    } catch (cause) {
      stale = (cause as { code?: unknown } | null)?.code === 'stale'
      return { refused: stale ? 'This changed meanwhile. Look again, then answer.' : errorText(cause) }
    } finally {
      saving.set(botId, (saving.get(botId) ?? 1) - 1)
      set((state) => ({ busy: without(state.busy, botId) }))
      if (stale) void get().load(botId)
    }
  },
  async repair(botId, install, entry, card) {
    if (install) return get().install(botId, entry, card)
    if (get().busy[botId]) return
    set((state) => ({ busy: { ...state.busy, [botId]: true }, errors: without(state.errors, botId) }))
    try {
      await get().load(botId, true)
    } finally {
      set((state) => ({ busy: without(state.busy, botId) }))
    }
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

