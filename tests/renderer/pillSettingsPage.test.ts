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
import { formatBinding } from '../../src/shared/commands'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillShortcutStatus } from '../../src/shared/pill'
import type { MousseSettingsUpdate } from '../../src/shared/settings'
import { PillSettings, STOP_RECORDING_FIRST } from '../../src/renderer/components/settings/PillSettings'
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
    store = new SettingsStore(MousseConfigStore.load(home))
    bots = []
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
      listBots: async () => bots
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

  it('is off by default, and Show the pill turns the pill on and off', async () => {
    await show()
    expect(toggle('Show the pill').getAttribute('aria-checked')).toBe('false')
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(true)
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(false)
  })

  it('refuses to turn off while the daemon says a meeting records, and says to stop the recording first', async () => {
    store.set({ pill: { enabled: true } })
    meetingActive = true
    await show()
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(true)
    expect(toggle('Show the pill').getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(STOP_RECORDING_FIRST)
  })

  it('follows the recording as it starts and stops', async () => {
    store.set({ pill: { enabled: true } })
    await show()
    await setMeetingActive(true)
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(true)

    await setMeetingActive(false)
    await click(toggle('Show the pill'))
    expect(store.get().pill?.enabled).toBe(false)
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

  it('writes the size, reply toast, voice and meeting settings', async () => {
    await show()
    await click([...row('Size').querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === 'Large')!)
    await pick('Reply toast', '15 seconds')
    await pick('Pause before sending', '1.2 s')
    await click(toggle('Interrupt by voice'))
    await click(toggle('Say when a reply is slow'))
    await click(toggle('Record computer audio'))
    const pill = store.get().pill!
    expect(pill.size).toBe('large')
    expect(pill.toastSeconds).toBe(15)
    expect(pill.voice).toEqual({ endOfTurnMs: 1200, interruptByVoice: true, processingCues: false })
    expect(pill.meeting?.sources).toEqual(['microphone', 'computerAudio'])

    await click(toggle('Record computer audio'))
    expect(store.get().pill?.meeting?.sources).toEqual(['microphone'])
  })

  it('saves the rest opacity once the slider rests', async () => {
    vi.useFakeTimers()
    try {
      await show()
      const slider = host.querySelector<HTMLInputElement>('#pill-rest-opacity')!
      expect(slider.value).toBe('75')
      expect(slider.getAttribute('aria-valuetext')).toBe('75%')
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      for (const value of ['60', '45']) {
        await act(async () => {
          setValue.call(slider, value)
          slider.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      expect(store.get().pill?.restOpacity).toBeUndefined()
      await act(async () => { vi.advanceTimersByTime(250) })
      expect(store.get().pill?.restOpacity).toBe(0.45)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('the bot picker', () => {
    it('lists the owner’s bots here before the built-in ones, and leaves out a bot of another computer', async () => {
      bots = [MOUSSE_BOT, bot('b1', 'Inbox helper'), bot('b2', 'Far away', { lives: { node: 'n', name: 'Desk' } }), bot('b3', 'Sous-chef')]
      await show()
      await click(combobox('Bot for the pill'))
      const options = [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)
      expect(options).toEqual(['Inbox helper', 'Sous-chef', 'Voice botThe default'])
    })

    it('shows Voice bot when no bot is chosen or the chosen one was deleted, and choosing Voice bot stores no bot', async () => {
      bots = [MOUSSE_BOT, bot('b1', 'Inbox helper')]
      await show()
      expect(combobox('Bot for the pill').textContent).toContain('Voice bot')

      await pick('Bot for the pill', 'Inbox helper')
      expect(store.get().pill?.botId).toBe('b1')
      expect(combobox('Bot for the pill').textContent).toContain('Inbox helper')

      // Inbox helper is deleted; the pill shows Voice bot while the stored choice waits.
      bots = [MOUSSE_BOT, bot('b4', 'Sous-chef')]
      await act(async () => { for (const listener of botListeners) listener() })
      expect(combobox('Bot for the pill').textContent).toContain('Voice bot')

      await pick('Bot for the pill', 'Sous-chef')
      await pick('Bot for the pill', 'Voice bot')
      expect(store.get().pill?.botId).toBeNull()
    })

    it('offers Voice bot before it is made, and with no bots of the owner’s own says Voice bot is the default', async () => {
      await show()
      expect(row('Bot for the pill').textContent).toContain('Voice bot, the default')
      expect(row('Bot for the pill').querySelector('[role="combobox"]')).toBeNull()
      expect(row('Bot for the pill').querySelector('button')?.textContent).toBe('New bot')
    })

    it('shows a built-in bot the pill wears, with Voice bot to go back to and New bot, while the owner has none', async () => {
      bots = [MOUSSE_BOT, bot('bot-notes', 'Meeting notes', { builtIn: 'meeting_notes' })]
      store.set({ pill: { botId: 'bot-notes' } })
      await show()
      expect(combobox('Bot for the pill').textContent).toContain('Meeting notes')
      expect(row('Bot for the pill').textContent).not.toContain('Voice bot, the default')
      expect([...row('Bot for the pill').querySelectorAll('button')].some((item) => item.textContent === 'New bot')).toBe(true)

      await pick('Bot for the pill', 'Voice bot')
      expect(store.get().pill?.botId).toBeNull()
      // Back on Voice bot with no bot of the owner's own: the plain row again.
      expect(row('Bot for the pill').querySelector('[role="combobox"]')).toBeNull()
      expect(row('Bot for the pill').textContent).toContain('Voice bot, the default')
    })

    it('offers New bot, not a list of built-in bots, while the owner has no bot of their own', async () => {
      bots = [MOUSSE_BOT, bot('bot-notes', 'Meeting notes', { builtIn: 'meeting_notes' })]
      await show()
      expect(row('Bot for the pill').querySelector('[role="combobox"]')).toBeNull()
      expect(row('Bot for the pill').querySelector('button')?.textContent).toBe('New bot')
    })
  })

  describe('desktop shortcuts', () => {
    it('lists the five commands with their keys and saves a new chord in pill.shortcuts', async () => {
      await show()
      for (const title of ['Quick chat', 'Voice chat', 'Dictate', 'Show or hide the pill', 'Meeting notes']) expect(row(title)).toBeTruthy()
      expect(row('Meeting notes').textContent).toContain('Not set')

      await click(button('Change Quick chat shortcut')!)
      const recorder = host.querySelector<HTMLButtonElement>('.shortcut-recorder')!
      await act(async () => {
        recorder.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true, bubbles: true }))
      })
      const saved = store.get().pill?.shortcuts?.['pill.quickChat']
      expect(saved).toBeTruthy()
      expect(row('Quick chat').querySelector('kbd')?.textContent).toBe(formatBinding(saved!, platform))
      // The in-app overrides are untouched.
      expect(store.get().shortcuts['pill.quickChat' as never]).toBeUndefined()

      await click(button('Reset Quick chat to its default shortcut')!)
      expect(store.get().pill?.shortcuts?.['pill.quickChat']).toBeUndefined()
    })

    it('refuses keys another pill shortcut already uses', async () => {
      await show()
      await click(button('Change Meeting notes shortcut')!)
      const recorder = host.querySelector<HTMLButtonElement>('.shortcut-recorder')!
      // Show or hide the pill's default.
      await act(async () => {
        recorder.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', ctrlKey: platform !== 'darwin', metaKey: platform === 'darwin', altKey: true, bubbles: true }))
      })
      expect(row('Meeting notes').querySelector('[role="alert"]')?.textContent).toContain('Show or hide the pill uses it')
      expect(store.get().pill?.shortcuts?.['pill.meetingNotes']).toBeUndefined()
    })

    it('says a chord is in use by another app, as main reports it', async () => {
      store.set({ pill: { enabled: true } })
      status = { waylandFallback: false, bindings: { 'pill.quickChat': 'registered', 'pill.voiceChat': 'registered' } }
      await show()
      expect(row('Voice chat').textContent).not.toContain('In use by another app')

      await act(async () => {
        for (const listener of statusListeners) listener({ waylandFallback: false, bindings: { 'pill.quickChat': 'registered', 'pill.voiceChat': 'in-use' } })
      })
      expect(row('Voice chat').textContent).toContain('In use by another app')
      expect(row('Quick chat').textContent).not.toContain('In use by another app')
    })

    it('in a Wayland session, says shortcuts may not work and shows the installed launcher with each action', async () => {
      const appImage = "'/home/me/Apps/Mousse.AppImage'"
      status = { waylandFallback: true, launchCommand: { command: appImage, isDevelopment: false }, bindings: {} }
      await show()
      const group = host.querySelector('[data-settings-anchor="pill-shortcuts"]')!
      expect(group.textContent).toContain('may not work in this Wayland session')
      expect(group.textContent).not.toContain('development build')
      expect(row('Quick chat').textContent).toContain(`${appImage} --pill=quick-chat`)
      expect(row('Show or hide the pill').textContent).toContain(`${appImage} --pill=toggle-pill`)
      expect(row('Meeting notes').textContent).toContain(`${appImage} --pill=meeting-notes`)
      expect(group.textContent).not.toContain('mousse --pill')
      expect(button('Change Quick chat shortcut')).toBeNull()
      expect(button('Copy the Quick chat command')).toBeTruthy()
    })

    it('in a Wayland session of a development build, says the commands run in the checkout', async () => {
      status = { waylandFallback: true, launchCommand: { command: 'npx electron .', isDevelopment: true }, bindings: {} }
      await show()
      const group = host.querySelector('[data-settings-anchor="pill-shortcuts"]')!
      expect(group.textContent).toContain('development build')
      expect(group.textContent).toContain('Mousse checkout folder')
      expect(row('Voice chat').textContent).toContain('npx electron . --pill=voice-chat')
    })
  })
})
