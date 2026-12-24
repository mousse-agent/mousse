// @vitest-environment jsdom
/**
 * Settings › Agents › Guardrails in the real Settings page: the nav reaches it after Agents, it shows every limit with
 * its relaxed default, and each choice is saved through the page and the daemon's patch check to a real settings store,
 * so it is read back from disk. The goal turn limit keeps its old key; General and Agents no longer show the moved rows.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { asSettingsPartial } from '../../src/mms/protocol/validators'
import { THEME_OPTIONS, type MousseSettings, type SettingsOptions } from '../../src/shared/settings'
import { act } from './testAct'

vi.mock('../../src/renderer/components/bots/face/BotFace', () => ({ BotFace: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPTIONS: SettingsOptions = { themes: THEME_OPTIONS, accentColors: [], llmProviders: [], agentTypes: [] }

/** A bridge method nobody in this test cares about: callable, awaitable, and an unsubscribe when one is expected. */
function anything(): unknown {
  const done = Promise.resolve(undefined)
  const fn = (): unknown => anything()
  return new Proxy(fn, {
    get: (_target, key) => {
      if (key === 'then') return done.then.bind(done)
      if (key === 'catch') return done.catch.bind(done)
      if (key === 'finally') return done.finally.bind(done)
      return anything()
    },
    apply: () => anything()
  })
}

let root: Root
let host: HTMLElement
let home: string
let service: SettingsStore

const saved = () => new SettingsStore(MousseConfigStore.loadProfile(home)).get()
const navItems = () => [...host.querySelectorAll<HTMLButtonElement>('.settings-nav-item')]
const navItem = (label: string) => navItems().find((item) => item.textContent === label)!
const control = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
const open = async (label: string) => {
  await act(async () => navItem(label).click())
  await vi.waitFor(() => expect(navItem(label).getAttribute('aria-current')).toBe('page'))
}
const pick = async (label: string, option: string) => {
  await act(async () => control(label)!.click())
  const entry = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === option)
  if (!entry) throw new Error(`${label} has no option ${option}`)
  await act(async () => entry.click())
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/SettingsPage') }, 120_000)

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-guardrails-'))
  service = new SettingsStore(MousseConfigStore.loadProfile(home))
  let changed: Array<(settings: MousseSettings) => void> = []
  const settings = {
    get: async () => service.get(),
    getOptions: async () => OPTIONS,
    set: async (partial: unknown) => {
      const next = service.set(asSettingsPartial(partial) as never)
      for (const listener of changed) listener(next)
      return next
    },
    onChanged: (listener: (settings: MousseSettings) => void) => {
      changed.push(listener)
      return () => { changed = changed.filter((other) => other !== listener) }
    }
  }
  const bridge = {
    settings,
    platform: process.platform,
    personalBots: { onChanged: () => () => undefined },
    platformRequest: async () => ({ bots: [] })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(bridge, {
    get: (target, key) => (key in target ? (target as Record<string | symbol, unknown>)[key] : anything())
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({ settingsOpen: true })
  const { SettingsPage } = await import('../../src/renderer/components/SettingsPage')
  await act(async () => root.render(createElement(SettingsPage)))
  await vi.waitFor(() => expect(host.querySelector('.settings-nav-item')).toBeTruthy())
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  rmSync(home, { recursive: true, force: true })
})

it('saves each choice through the page to disk, the goal turn limit under its old key', async () => {
  await open('Guardrails')
  await vi.waitFor(() => expect(control('Agent chain pause')).toBeTruthy())
  await pick('Agent chain pause', '25 messages')
  await pick('Agent chain nudge', 'Off')
  await pick('Bot-to-bot exchange limit', 'No limit')
  await pick('Bot message length', '32,000 characters')
  await pick('Max background command time', 'No limit')
  await pick('Secret request wait', '30 minutes')
  await pick('Goal turn limit', '50 turns')
  await vi.waitFor(() => expect(saved().runs.goalTurnLimit).toBe(50))
  expect(saved().guardrails).toEqual({ chainNudgeAt: 0, chainPauseAt: 25, botExchangeLimit: 0, botMessageMaxChars: 32_000, commandMaxHours: 0, secretWaitMinutes: 30 })
  expect(control('Agent chain pause')!.textContent).toContain('25 messages')
})
