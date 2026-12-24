// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCENT_COLORS, THEME_OPTIONS } from '../../src/shared/settings'
import { act } from './testAct'

// A native <select> stands in for ui/Select so the test can pick an option.
vi.mock('../../src/renderer/components/ui/Select', () => ({
  Select: ({ value, options, ariaLabel, onChange }: {
    value: string
    options: { value: string; label: unknown }[]
    ariaLabel?: string
    onChange: (value: string) => void
  }) => createElement('select', {
    'aria-label': ariaLabel,
    value,
    onChange: (event: { currentTarget: HTMLSelectElement }) => onChange(event.currentTarget.value)
  }, options.map((option) => createElement('option', { key: option.value, value: option.value }, option.label as string)))
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Installs a controllable prefers-reduced-motion query and loads a fresh motion module. */
async function loadMotion(reduced = false) {
  let matches = reduced
  const listeners = new Set<() => void>()
  window.matchMedia = vi.fn((query: string) => ({
    get matches() { return query === '(prefers-reduced-motion: reduce)' ? matches : false },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener)
  })) as unknown as typeof window.matchMedia
  vi.resetModules()
  const motion = await import('../../src/renderer/lib/motion')
  const setReduced = (next: boolean) => {
    matches = next
    for (const listener of listeners) listener()
  }
  return { ...motion, setReduced }
}

const root = () => document.documentElement

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/settings/AppearanceSettings') }, 120_000)

afterEach(() => {
  root().removeAttribute('data-motion')
  root().style.removeProperty('--ui-motion-scale')
})

describe('Settings › Appearance › Window', () => {
  let view: Root
  let host: HTMLElement
  let home: string

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    view = createRoot(host)
    home = mkdtempSync(join(tmpdir(), 'mousse-animation-speed-'))
    // applyAppearance reads the platform for the window material.
    ;(window as unknown as { mousse: unknown }).mousse = { platform: 'darwin' }
  })

  afterEach(() => {
    act(() => view.unmount())
    host.remove()
    rmSync(home, { recursive: true, force: true })
  })

  it('saves the picked speed, which survives a reload and drives <html>', async () => {
    await loadMotion()
    const { AppearanceSettings } = await import('../../src/renderer/components/settings/AppearanceSettings')
    const { applyAppearance } = await import('../../src/renderer/hooks/useTheme')
    const { MousseConfigStore } = await import('../../src/mms/config/MousseConfigStore')
    const { SettingsStore } = await import('../../src/mms/settings/SettingsStore')
    const store = new SettingsStore(MousseConfigStore.loadProfile(home))
    const draw = () => act(() => view.render(createElement(AppearanceSettings, {
      settings: store.get(),
      options: { themes: THEME_OPTIONS, accentColors: ACCENT_COLORS, llmProviders: [], agentTypes: [] },
      onUpdate: async (partial) => { store.set(partial); applyAppearance(store.get().appearance); draw() },
      restartRequired: false,
      onRestart: () => undefined,
      onPreviewAcrylicIntensity: () => undefined,
      onCommitAcrylicIntensity: () => undefined,
      onPreviewAppGlassIntensity: () => undefined,
      onCommitAppGlassIntensity: () => undefined
    })))
    draw()

    // Out in the Window group, not folded away.
    expect(host.querySelector('details')).toBeNull()
    const row = host.querySelector('[data-settings-anchor="appearance-animation-speed"]')
    expect(row?.textContent).toContain('Animation speed')
    const windowGroup = [...host.querySelectorAll('.settings-group-title')].find((title) => title.textContent === 'Window')
    expect(windowGroup!.closest('.settings-group')!.contains(row)).toBe(true)
    const select = row!.querySelector<HTMLSelectElement>('select[aria-label="Animation speed"]')!
    expect([...select.options].map((option) => option.textContent)).toEqual(['Off', 'Fast', 'Normal', 'Slow'])
    expect(select.value).toBe('normal')
    expect(row!.querySelector('[title]')?.getAttribute('title')).toMatch(/reduce motion/)

    await act(async () => {
      select.value = 'off'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(store.get().appearance.animationSpeed).toBe('off')
    expect(root().getAttribute('data-motion')).toBe('off')
    expect(root().style.getPropertyValue('--ui-motion-scale')).toBe('0')

    await act(async () => {
      select.value = 'slow'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(root().getAttribute('data-motion')).toBeNull()
    expect(root().style.getPropertyValue('--ui-motion-scale')).toBe('1.6')

    const reloaded = new SettingsStore(MousseConfigStore.loadProfile(home))
    expect(reloaded.get().appearance.animationSpeed).toBe('slow')
  })
})
