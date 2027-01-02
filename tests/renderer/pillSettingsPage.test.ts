// @vitest-environment jsdom
/**
 * Settings › Pill over a real settings store standing in for the service: each control writes its field of
 * `settings.pill`, the desktop shortcuts show main's registration status, a Wayland session gets the commands to
 * bind instead, "Show the pill" refuses to turn off while a meeting records, and the bot picker falls back to Voice bot.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { asSettingsPartial } from '../../src/mms/protocol/validators'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillShortcutStatus } from '../../src/shared/pill'
import type { MousseSettingsUpdate } from '../../src/shared/settings'
import { PillSettings, STOP_RECORDING_FIRST } from '../../src/renderer/components/settings/PillSettings'
import type { PersonalBotsClient } from '../../src/renderer/services/personalBotsClient'
import { useAppStore } from '../../src/renderer/stores/appStore'

vi.mock('../../src/renderer/components/bots/face/BotFace', () => ({ BotFace: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const platform = process.platform

const bot = (id: string, name: string, extra: Partial<BotSummary> = {}): BotSummary =>
  ({ id, name, description: '', look: { colour: 'coral', accessory: 'none' }, ...extra }) as BotSummary

const MOUSSE_BOT = bot('bot-mousse', 'Voice bot', { builtIn: 'mousse' })

describe('Settings › Pill', () => {
  let root: Root
  let host: HTMLElement
  let home: string
  let store: SettingsStore
  let bots: BotSummary[]
  let remoteList: PersonalBotsClient['remoteList']
  let status: PillShortcutStatus
  let statusListeners: Array<(next: PillShortcutStatus) => void>
  let botListeners: Array<() => void>
  /** The daemon's answer to `meetings.active()`, and who listens for its changes. */
  let meetingActive: boolean
  let meetingListeners: Array<() => void>

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    home = mkdtempSync(join(tmpdir(), 'mousse-pill-settings-'))
    store = new SettingsStore(MousseConfigStore.loadProfile(home))
    bots = []
    remoteList = async () => ({ bots: bots.filter((entry) => entry.lives) })
    status = { waylandFallback: false, bindings: {} }
    statusListeners = []
    botListeners = []
    meetingActive = false
    meetingListeners = []
    useAppStore.setState({ appInfo: { platform, repoRoot: '', llmProvider: '' } })
    ;(window as unknown as { mousse: unknown }).mousse = {
      platform,
      pill: {
        shortcutStatus: async () => status,
        onShortcutStatusChanged: (listener: (next: PillShortcutStatus) => void) => {
          statusListeners.push(listener)
          return () => { statusListeners = statusListeners.filter((other) => other !== listener) }
        }
      },
      personalBots: {
        onChanged: (listener: () => void) => {
          botListeners.push(listener)
          return () => { botListeners = botListeners.filter((other) => other !== listener) }
        }
      },
      meetings: {
        active: async () => meetingActive,
        onActiveChanged: (listener: () => void) => {
          meetingListeners.push(listener)
          return () => { meetingListeners = meetingListeners.filter((other) => other !== listener) }
        }
      }
    }
  })
  /** The daemon says a meeting started or stopped recording. */
  const setMeetingActive = (active: boolean) => act(async () => {
    meetingActive = active
    for (const listener of meetingListeners) listener()
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    document.body.innerHTML = ''
    rmSync(home, { recursive: true, force: true })
  })

  const show = async () => {
    const draw = () => root.render(createElement(PillSettings, {
      settings: store.get(),
      // As the service does: the update is validated, then merged into the saved settings.
      onUpdate: async (partial: MousseSettingsUpdate) => {
        store.set(asSettingsPartial(partial) as MousseSettingsUpdate)
        draw()
      },
      // As the service: this computer's list, and the other computers' bots apart.
      botsClient: {
        list: async () => bots.filter((entry) => !entry.lives),
        remoteList: () => remoteList()
      }
    }))
    await act(async () => draw())
  }
  const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!
  const click = (element: Element) => act(async () => { (element as HTMLElement).click() })
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const row = (title: string) => [...host.querySelectorAll<HTMLElement>('.settings-item')]
    .find((item) => item.querySelector('.settings-item-title')?.textContent === title)!
  const combobox = (title: string) => row(title).querySelector<HTMLButtonElement>('[role="combobox"]')!
  const pick = async (title: string, option: string) => {
    await click(combobox(title))
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.startsWith(option))!
    await click(choice)
  }

  it('refuses to turn off while the daemon says a meeting records, and says to stop the recording first', async () => {
    store.set({ pill: { enabled: true } })
    meetingActive = true
    await show()
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(true)
    expect(toggle('Show the pill').getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(STOP_RECORDING_FIRST)
  })

  it('keeps the latest answer when reads of the recording overlap', async () => {
    store.set({ pill: { enabled: true } })
    await show()
    // Recording starts, then stops at once: the read for the start answers after the read for the stop.
    const answers: Array<(active: boolean) => void> = []
    const meetings = (window as unknown as { mousse: { meetings: { active: () => Promise<boolean> } } }).mousse.meetings
    meetings.active = () => new Promise<boolean>((resolve) => { answers.push(resolve) })
    await act(async () => { for (const listener of meetingListeners) listener() })
    await act(async () => { for (const listener of meetingListeners) listener() })
    await act(async () => { answers[1]!(false) })
    await act(async () => { answers[0]!(true) })
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(false)
  })

  describe('bots of other computers', () => {
    const NODE = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb'
    const lives = { node: NODE, name: 'Studio Mac' }
    const SCOUT = bot(`${NODE}:bot-scout`, 'Scout', { lives })
    const THEIR_MOUSSE = bot(`${NODE}:bot-mousse`, 'Voice bot', { builtIn: 'mousse', lives: { ...lives, offline: true } })
    const shown = () => combobox('Bot for the pill').textContent
    const changed = () => act(async () => { for (const listener of botListeners) listener() })

    it('are offered with their computer, offline ones said so, and stored by their own id', async () => {
      bots = [MOUSSE_BOT, SCOUT, THEIR_MOUSSE]
      await show()
      await click(combobox('Bot for the pill'))
      const options = [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)
      expect(options).toEqual(['Voice botThe default', 'ScoutStudio Mac', 'Voice botStudio MacOffline'])
      await click(combobox('Bot for the pill'))

      await pick('Bot for the pill', 'ScoutStudio Mac')
      expect(store.get().pill?.botId).toBe(SCOUT.id)
      // Another computer's Voice bot is not this computer's default.
      await pick('Bot for the pill', 'Voice botStudio Mac')
      expect(store.get().pill?.botId).toBe(THEIR_MOUSSE.id)
    })

    it('does not show Voice bot for a chosen one while those computers can’t be listed', async () => {
      store.set({ pill: { botId: SCOUT.id } })
      bots = [MOUSSE_BOT, SCOUT]
      remoteList = async () => ({ bots: [], unavailable: true })
      await show()
      expect(shown()).toContain('Bot on another computer')

      remoteList = async () => ({ bots: [SCOUT] })
      await changed()
      expect(shown()).toContain('Scout')
      // Listed without it (deleted, or this computer lost access): Voice bot, as for a deleted bot of this computer.
      remoteList = async () => ({ bots: [] })
      await changed()
      expect(row('Bot for the pill').textContent).toContain('Voice bot, the default.')
    })

    it('keeps the latest list when reads overlap', async () => {
      store.set({ pill: { botId: SCOUT.id } })
      bots = [MOUSSE_BOT]
      await show()
      const answers: Array<(listed: BotSummary[]) => void> = []
      remoteList = () => new Promise((resolve) => { answers.push((listed) => resolve({ bots: listed })) })
      await changed()
      await changed()
      await act(async () => { answers[1]!([SCOUT]) })
      await act(async () => { answers[0]!([]) })
      expect(shown()).toContain('Scout')
    })
  })
})
