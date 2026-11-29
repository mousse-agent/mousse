// @vitest-environment jsdom
/**
 * Settings › Pill in the real Settings page: the nav reaches it, its switch saves through the page, a change made
 * outside the page (the tray's Show the pill) reaches the open switch, and the Shortcuts page leads to it.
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
import { THEME_OPTIONS, type MousseSettings, type MousseSettingsUpdate, type SettingsOptions } from '../../src/shared/settings'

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
let changed: Array<(settings: MousseSettings) => void>

const elsewhere = (partial: MousseSettingsUpdate) => act(async () => {
  const next = service.set(partial)
  for (const listener of changed) listener(next)
})
const pillSwitch = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show the pill"]')
const navItem = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.settings-nav-item')].find((item) => item.textContent === label)!

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-pill-nav-'))
  service = new SettingsStore(MousseConfigStore.load(home))
  changed = []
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
    pill: { shortcutStatus: async () => ({ waylandFallback: false, bindings: {} }), onShortcutStatusChanged: () => () => undefined },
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

it('opens Pill from the nav, saves Show the pill, and follows a change made outside the page', async () => {
  await act(async () => navItem('Pill').click())
  await vi.waitFor(() => expect(pillSwitch()).toBeTruthy())
  expect(pillSwitch()!.getAttribute('aria-checked')).toBe('false')

  await act(async () => pillSwitch()!.click())
  expect(service.get().pill?.enabled).toBe(true)
  expect(pillSwitch()!.getAttribute('aria-checked')).toBe('true')

  await elsewhere({ pill: { enabled: false } })
  expect(pillSwitch()!.getAttribute('aria-checked')).toBe('false')
})

it('leads from Shortcuts to the Pill page for desktop shortcuts', async () => {
  await act(async () => navItem('Shortcuts').click())
  const open = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Open Pill')
    expect(found).toBeTruthy()
    return found!
  })
  await act(async () => open.click())
  await vi.waitFor(() => expect(host.querySelector('[data-settings-anchor="pill-shortcuts"]')).toBeTruthy())
  expect(navItem('Pill').getAttribute('aria-current')).toBe('page')
})
