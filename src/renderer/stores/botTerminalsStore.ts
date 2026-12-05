import { create } from 'zustand'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { computerFailureKind, type ComputerFailureKind } from '../../shared/bridge/computerErrors'
import type { BotTerminalRef } from '../../shared/bots/personal/terminal'
import { PROJECT_SHELL_AGENT_ID } from '../../shared/types'
import { parseQualifiedId } from '../../shared/threadRef'
import { useComputersStore } from '../lib/computers'
import { errorText } from '../lib/errorText'
import { followXtermAppearance, getXtermTheme, xtermFont } from '../lib/xtermTheme'

/**
 * A bot's terminals (the Terminal view of its side panel): each a shell in the bot's files folder, on this computer or
 * on another of the owner's computers, which picks the folder itself. This store is their one owner: the computer each
 * runs on, its shell and state, and the xterm that shows it. A panel tab only names one by id, so switching tabs,
 * closing the panel or leaving the chat never ends a shell; closing its tab (`close`) or the shell ending does.
 */

/**
 * - `starting`: asked for; on another computer this is "Connecting".
 * - `live`: the shell runs.
 * - `ended`: the shell ended (its output stays until the tab closes or it restarts).
 * - `offline`, `denied` (that computer doesn't allow terminals from this one), `update` (it runs a Mousse from before
 *   bots' terminals): the computer refused or could not be reached, by the fixed kinds of `computerErrors`.
 * - `failed`: anything else, with its words.
 */
export type BotTerminalState = 'starting' | 'live' | 'ended' | 'offline' | 'denied' | 'update' | 'failed'

export interface BotTerminal {
  id: string
  botId: string
  /** The computer it runs on; null for this computer. */
  node: string | null
  /** The computer the tab was on before it was moved in place, which Cancel returns to while it starts. */
  previous?: string | null
  state: BotTerminalState
  ptyId?: string
  /** The bot's files folder on that computer, as that computer answered when the shell started. */
  folder?: string
  /** For `failed`: the kind of a failure to reach that computer (`busy`, `no_answer`…), or else what went wrong. */
  failure?: ComputerFailureKind
  error?: string
}

interface BotTerminalsState {
  terminals: Readonly<Record<string, BotTerminal>>
  /**
   * A terminal opened from elsewhere (Install what's missing) for its bot's side panel to bring to the front as a tab;
   * the panel clears it once it has.
   */
  front: string | null
  /**
   * Starts a terminal of `botId` on `node` (null: this computer) and answers its id. `type`: words typed into its shell
   * once it shows something, without Enter, for the owner to read and run. `front`: the bot's side panel shows it.
   */
  open(botId: string, node: string | null, options?: { type?: string; front?: boolean }): string
  /**
   * Moves a terminal with no running shell to `node`, in place. A running shell is never moved: the caller opens a new
   * terminal on the other computer instead, and this one goes on.
   */
  move(id: string, node: string | null): void
  /**
   * Gives up a terminal that is still starting: it goes back to the computer it was on (if none, this computer, or the
   * computer another computer's bot lives on).
   */
  cancel(id: string): void
  /** Starts the shell again on the same computer (after it ended, or the computer refused or was away). */
  restart(id: string): void
  /** The tab closed: its shell ends and nothing of it is kept. */
  close(id: string): void
}

/**
 * The computer a bot lives on when it is another of the owner's computers (its id is qualified, `<node>:<botId>`): its
 * terminals run there, in its files folder, and nowhere else. Null for this computer's bots.
 */
export const botTerminalHome = (botId: string): string | null => parseQualifiedId(botId)?.node ?? null

/** What a terminal's calls name: the bot as the computer the shell runs on names it (its own id on its own computer). */
const refOf = (terminal: Pick<BotTerminal, 'botId' | 'node'>): BotTerminalRef => {
  const home = parseQualifiedId(terminal.botId)
  const botId = home && terminal.node === home.node ? home.id : terminal.botId
  return { botId, ...(terminal.node ? { node: terminal.node } : {}) }
}

/** The state a failed start shows, by the fixed kinds of a call to another computer. */
function failedState(error: unknown): Pick<BotTerminal, 'state' | 'failure' | 'error'> {
  const kind = computerFailureKind(error)
  if (kind === 'offline' || kind === 'connecting') return { state: 'offline' }
  if (kind === 'denied') return { state: 'denied' }
  if (kind === 'update') return { state: 'update' }
  return kind ? { state: 'failed', failure: kind } : { state: 'failed', error: errorText(error) }
}

// ---------------------------------------------------------------------------------------------------------------
// What shows each terminal: an xterm that lives as long as the terminal, attached to whichever view shows it now.

interface View {
  terminal: Terminal
  fit: FitAddon
  wrapper: HTMLDivElement
  opened: boolean
}

const views = new Map<string, View>()
/** Which terminal a shell is, by its id: output and the end arrive by shell id. */
const byPty = new Map<string, string>()
/** Words to type into a terminal's shell once, by terminal id (`open`'s `type`). */
const typing = new Map<string, string>()
/** How long a new shell may stay silent before its words are typed anyway. */
const TYPE_AFTER_MS = 1500
/** Each start's number: an answer for an older one (cancelled, restarted, closed) is let go of. */
const attempts = new Map<string, number>()
let nextId = 1
/** Output and ends are listened for while there is a terminal to give them to. */
let unlisten: (() => void) | undefined

/** On a transparent xterm the panel's own surface shows through, whatever the theme's terminal colour. */
const themeOf = () => ({ ...getXtermTheme(), background: '#00000000' })

function viewOf(id: string): View {
  let view = views.get(id)
  if (view) return view
  const terminal = new Terminal({ allowTransparency: true, cursorBlink: true, fontSize: 13, fontFamily: xtermFont(), theme: themeOf() })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  const wrapper = document.createElement('div')
  wrapper.className = 'xterm-wrapper'
  terminal.onData((data) => {
    const current = useBotTerminals.getState().terminals[id]
    // Typing into a shell that has ended fails on every key; that is expected, not an error.
    if (current?.state === 'live' && current.ptyId) void window.mousse.pty.bot.write(refOf(current), current.ptyId, data).catch(() => {})
  })
  view = { terminal, fit, wrapper, opened: false }
  views.set(id, view)
  return view
}

/** Fits the shown terminal to its view and tells the shell its size. */
function refit(id: string): void {
  const view = views.get(id)
  if (!view?.opened || !view.wrapper.isConnected) return
  view.fit.fit()
  const current = useBotTerminals.getState().terminals[id]
  const dims = view.fit.proposeDimensions()
  if (dims && current?.state === 'live' && current.ptyId)
    void window.mousse.pty.bot.resize(refOf(current), current.ptyId, dims.cols, dims.rows).catch(() => {})
}

/**
 * Shows terminal `id` in `host` until the returned function is called, which only takes it out of view: the terminal,
 * its output and its shell go on.
 */
export function attachBotTerminal(id: string, host: HTMLElement): () => void {
  const view = viewOf(id)
  host.appendChild(view.wrapper)
  if (!view.opened) {
    view.terminal.open(view.wrapper)
    view.opened = true
    followXtermAppearance(view.terminal, () => refit(id), themeOf)
  } else view.terminal.refresh(0, view.terminal.rows - 1)
  let frame = requestAnimationFrame(() => refit(id))
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => refit(id))
  })
  observer.observe(host)
  view.terminal.focus()
  return () => {
    cancelAnimationFrame(frame)
    observer.disconnect()
    view.wrapper.remove()
  }
}

function listen(): void {
  if (unlisten) return
  const offData = window.mousse.pty.onData(({ ptyId, data }) => {
    const id = byPty.get(ptyId)
    if (!id) return
    views.get(id)?.terminal.write(data)
    typeOnce(id)
  })
  const offExit = window.mousse.pty.onExit(({ ptyId }) => {
    const id = byPty.get(ptyId)
    if (!id) return
    byPty.delete(ptyId)
    patch(id, { state: 'ended', ptyId: undefined })
  })
  unlisten = () => {
    offData()
    offExit()
    unlisten = undefined
  }
}

function patch(id: string, change: Partial<BotTerminal>): void {
  useBotTerminals.setState((state) => {
    const current = state.terminals[id]
    return current ? { terminals: { ...state.terminals, [id]: { ...current, ...change } } } : state
  })
}

/**
 * Types a terminal's waiting words into its live shell, once, without Enter: the shell has shown its prompt (or stayed
 * silent for `TYPE_AFTER_MS`), so they land on its command line.
 */
function typeOnce(id: string): void {
  const text = typing.get(id)
  const current = useBotTerminals.getState().terminals[id]
  if (text === undefined || current?.state !== 'live' || !current.ptyId) return
  typing.delete(id)
  void window.mousse.pty.bot.write(refOf(current), current.ptyId, text).catch(() => {})
}

/** Stops the shell a terminal runs, if it runs one; the terminal stays. */
function stopShell(terminal: BotTerminal): void {
  if (!terminal.ptyId) return
  byPty.delete(terminal.ptyId)
  askToStop(refOf(terminal), terminal.ptyId)
}

/**
 * Shells on another computer asked to stop whose stop that computer hasn't confirmed (it was away, or its answer was
 * lost), by shell id: each is asked again, after a wait that grows and as soon as that computer is back online, until it
 * answers that the shell stopped or isn't there, or refuses this computer for good (it then ends this computer's
 * terminals itself). A terminal tab closing is not the shell stopping.
 */
const unconfirmedStops = new Map<string, { ref: BotTerminalRef; tries: number; timer?: ReturnType<typeof setTimeout> }>()
/** The waits before each next ask; the last one repeats. */
export const STOP_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
/** Failures that say nothing about the shell: that computer can be asked again. */
const ASK_AGAIN = new Set(['connecting', 'offline', 'busy', 'no_answer', 'uncertain'])
let unwatchComputers: (() => void) | undefined

function askToStop(ref: BotTerminalRef, ptyId: string): void {
  void window.mousse.pty.bot.kill(ref, ptyId).then(() => stopConfirmed(ptyId), (error: unknown) => {
    const kind = computerFailureKind(error)
    if (!ref.node || !kind || !ASK_AGAIN.has(kind)) return stopConfirmed(ptyId)
    const tries = (unconfirmedStops.get(ptyId)?.tries ?? 0) + 1
    const timer = setTimeout(() => askAgain(ptyId), STOP_RETRY_MS[Math.min(tries, STOP_RETRY_MS.length) - 1])
    unconfirmedStops.set(ptyId, { ref, tries, timer })
    watchComputers()
  })
}

function askAgain(ptyId: string): void {
  const held = unconfirmedStops.get(ptyId)
  if (!held?.timer) return
  clearTimeout(held.timer)
  unconfirmedStops.set(ptyId, { ref: held.ref, tries: held.tries })
  askToStop(held.ref, ptyId)
}

function stopConfirmed(ptyId: string): void {
  const held = unconfirmedStops.get(ptyId)
  if (held?.timer) clearTimeout(held.timer)
  unconfirmedStops.delete(ptyId)
  if (!unconfirmedStops.size) unwatchComputers?.()
}

/** While a stop waits, a computer coming back online is asked at once. */
function watchComputers(): void {
  if (unwatchComputers) return
  const stop = useComputersStore.subscribe((state, before) => {
    for (const [ptyId, held] of unconfirmedStops) {
      const node = held.ref.node!
      if (state.byNode[node]?.online && !before.byNode[node]?.online) askAgain(ptyId)
    }
  })
  unwatchComputers = () => { stop(); unwatchComputers = undefined }
}

async function start(id: string): Promise<void> {
  const terminal = useBotTerminals.getState().terminals[id]
  if (!terminal) return
  listen()
  const attempt = (attempts.get(id) ?? 0) + 1
  attempts.set(id, attempt)
  // A shell started again starts on a clear screen.
  views.get(id)?.terminal.reset()
  patch(id, { state: 'starting', ptyId: undefined, failure: undefined, error: undefined })
  const stale = () => attempts.get(id) !== attempt || !useBotTerminals.getState().terminals[id]
  try {
    const created = await window.mousse.pty.bot.create(refOf(terminal), `${PROJECT_SHELL_AGENT_ID}:bot-${terminal.botId}`)
    // Cancelled, restarted or closed meanwhile: the shell that started after all is not wanted.
    if (stale()) {
      askToStop(refOf(terminal), created.ptyId)
      return
    }
    byPty.set(created.ptyId, id)
    patch(id, { state: 'live', ptyId: created.ptyId, folder: created.folder })
    refit(id)
    if (typing.has(id)) window.setTimeout(() => { if (attempts.get(id) === attempt) typeOnce(id) }, TYPE_AFTER_MS)
  } catch (error) {
    if (!stale()) patch(id, failedState(error))
  }
}

export const useBotTerminals = create<BotTerminalsState>((set, get) => {
  const run = (id: string) => void start(id)
  return {
    terminals: {},
    front: null,
    open(botId, node, options = {}) {
      const id = `bot-terminal-${nextId++}`
      if (options.type) typing.set(id, options.type)
      set((state) => ({ terminals: { ...state.terminals, [id]: { id, botId, node, state: 'starting' } }, ...(options.front ? { front: id } : {}) }))
      run(id)
      return id
    },
    move(id, node) {
      const terminal = get().terminals[id]
      if (!terminal || terminal.state === 'live' || terminal.node === node) return
      attempts.set(id, (attempts.get(id) ?? 0) + 1)
      patch(id, { node, previous: terminal.node, folder: undefined })
      run(id)
    },
    cancel(id) {
      const terminal = get().terminals[id]
      if (!terminal || terminal.state !== 'starting') return
      attempts.set(id, (attempts.get(id) ?? 0) + 1)
      patch(id, { node: terminal.previous ?? botTerminalHome(terminal.botId), previous: undefined, folder: undefined })
      run(id)
    },
    restart(id) {
      const terminal = get().terminals[id]
      if (!terminal || terminal.state === 'live' || terminal.state === 'starting') return
      run(id)
    },
    close(id) {
      const terminal = get().terminals[id]
      if (!terminal) return
      attempts.delete(id)
      typing.delete(id)
      stopShell(terminal)
      views.get(id)?.terminal.dispose()
      views.get(id)?.wrapper.remove()
      views.delete(id)
      set((state) => {
        const { [id]: _closed, ...rest } = state.terminals
        return { terminals: rest, ...(state.front === id ? { front: null } : {}) }
      })
      if (!Object.keys(get().terminals).length) unlisten?.()
    }
  }
})

/** The terminals of `botId` in the order they were opened: the tabs a side panel shows for them. */
export function botTerminalsOf(botId: string): BotTerminal[] {
  return Object.values(useBotTerminals.getState().terminals)
    .filter((terminal) => terminal.botId === botId)
    .sort((a, b) => Number(a.id.slice('bot-terminal-'.length)) - Number(b.id.slice('bot-terminal-'.length)))
}
