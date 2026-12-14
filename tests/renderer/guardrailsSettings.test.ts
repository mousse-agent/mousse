// @vitest-environment jsdom
/**
 * Settings › Agents › Guardrails in the real Settings page: the nav reaches it after Agents, it shows every limit with
 * its relaxed default, and each choice is saved through the page and the daemon's patch check to a real settings store,
 * so it is read back from disk. The goal turn limit keeps its old key; General and Agents no longer show the moved rows.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { asSettingsPartial } from '../../src/mms/protocol/validators'
import { THEME_OPTIONS, type MousseSettings, type SettingsOptions } from '../../src/shared/settings'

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

const saved = () => new SettingsStore(MousseConfigStore.load(home)).get()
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

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-guardrails-'))
  service = new SettingsStore(MousseConfigStore.load(home))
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

it('sits right after Agents in the nav and shows every limit with its relaxed default', async () => {
  const labels = navItems().map((item) => item.textContent)
  expect(labels.indexOf('Guardrails')).toBe(labels.indexOf('Agents') + 1)
  await open('Guardrails')
  await vi.waitFor(() => expect(control('Agent chain nudge')).toBeTruthy())
  for (const group of ['Goals & agent chains', 'Bot messaging', 'Automations & schedules', 'Commands & watchers']) expect(host.textContent, group).toContain(group)
  expect(control('Goal turn limit')!.textContent).toContain('20 turns')
  expect(control('Agent chain nudge')!.textContent).toContain('50 messages')
  expect(control('Agent chain pause')!.textContent).toContain('Off')
  expect(control('Bot-to-bot exchange limit')!.textContent).toContain('100 messages')
  expect(control('Bot message length')!.textContent).toContain('16,000 characters')
  expect(control('Max background command time')!.textContent).toContain('7 days')
  expect(control('Fewest minutes between runs')).toBeTruthy()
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

it('an old link to a moved setting, by its old page and anchor, opens Guardrails and lands on the row', async () => {
  const { openSettingsSection } = await import('../../src/renderer/lib/settingsNavigation')
  // While Settings is open.
  await act(async () => openSettingsSection('general', 'general-goal-turns'))
  await vi.waitFor(() => expect(navItem('Guardrails').getAttribute('aria-current')).toBe('page'))
  await vi.waitFor(() => expect(document.activeElement).toBe(control('Goal turn limit')))
  expect(host.textContent).not.toContain("isn't on this page")
  // And when Settings opens with it.
  act(() => root.unmount())
  root = createRoot(host)
  openSettingsSection('agents', 'agents-automations-interval')
  const { SettingsPage } = await import('../../src/renderer/components/SettingsPage')
  await act(async () => root.render(createElement(SettingsPage)))
  await vi.waitFor(() => expect(navItem('Guardrails').getAttribute('aria-current')).toBe('page'))
  // Its field waits for the automation settings (none in this test), so the row itself takes focus.
  await vi.waitFor(() => expect(host.querySelector('[data-settings-anchor="guardrails-automations-interval"]')?.contains(document.activeElement)).toBe(true))
})

it('no longer shows the goal turn limit on General or the automation limits on Agents', async () => {
  await open('General')
  await vi.waitFor(() => expect(host.querySelector('[data-settings-anchor="general-resume"]')).toBeTruthy())
  expect(control('Goal turn limit')).toBeNull()
  await open('Agents')
  await vi.waitFor(() => expect(host.querySelector('[data-settings-anchor="agents-models"]')).toBeTruthy())
  expect(control('Fewest minutes between runs')).toBeNull()
})
