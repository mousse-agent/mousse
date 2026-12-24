// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCENT_COLORS, APP_GLASS_INTENSITY_DEFAULT, ACRYLIC_INTENSITY_DEFAULT, appGlassTokens, getDefaultSettings, normalizeAppearance, THEME_OPTIONS } from '../../src/shared/settings'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/settings/AppearanceSettings') }, 120_000)

describe('window transparency and in-app glass settings', () => {
  it('keeps the current look on upgrade and for new installs: in-app glass off, window transparency as stored', () => {
    expect(getDefaultSettings().appearance).toMatchObject({ acrylic: false, acrylicIntensity: ACRYLIC_INTENSITY_DEFAULT, appGlass: false, appGlassIntensity: APP_GLASS_INTENSITY_DEFAULT })
    // Settings written before in-app glass existed.
    expect(normalizeAppearance({ acrylic: true, acrylicIntensity: 70 } as never)).toMatchObject({ acrylic: true, acrylicIntensity: 70, appGlass: false, appGlassIntensity: APP_GLASS_INTENSITY_DEFAULT })
    expect(normalizeAppearance({ appGlass: true, appGlassIntensity: 140 } as never)).toMatchObject({ acrylic: false, appGlass: true, appGlassIntensity: 100 })
    expect(normalizeAppearance({ appGlass: 'yes', appGlassIntensity: 'x' } as never)).toMatchObject({ appGlass: false, appGlassIntensity: APP_GLASS_INTENSITY_DEFAULT })
  })

  it('keeps the glass fill dense enough to read at every setting', () => {
    expect(appGlassTokens(0)).toEqual({ alpha: 0.94, blurPx: 6 })
    expect(appGlassTokens(100)).toEqual({ alpha: 0.66, blurPx: 24 })
    for (let i = 0; i <= 100; i += 5) expect(appGlassTokens(i).alpha).toBeGreaterThanOrEqual(0.66)
  })
})

describe('Settings > Appearance > Window', () => {
  let host: HTMLDivElement
  let view: Root
  let home: string
  const html = () => document.documentElement

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    view = createRoot(host)
    home = mkdtempSync(join(tmpdir(), 'mousse-app-glass-'))
    ;(window as unknown as { mousse: unknown }).mousse = { platform: 'linux' }
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
  })
  afterEach(() => {
    act(() => view.unmount())
    host.remove()
    rmSync(home, { recursive: true, force: true })
  })

  it('turns window transparency and in-app glass on and off independently, and both are saved', async () => {
    const { AppearanceSettings } = await import('../../src/renderer/components/settings/AppearanceSettings')
    const { applyAppearance } = await import('../../src/renderer/hooks/useTheme')
    const { MousseConfigStore } = await import('../../src/mms/config/MousseConfigStore')
    const { SettingsStore } = await import('../../src/mms/settings/SettingsStore')
    const store = new SettingsStore(MousseConfigStore.loadProfile(home))
    const previews: number[] = []
    const draw = () => act(() => view.render(createElement(AppearanceSettings, {
      settings: store.get(),
      options: { themes: THEME_OPTIONS, accentColors: ACCENT_COLORS, llmProviders: [], agentTypes: [] },
      onUpdate: async (partial) => { store.set(partial); applyAppearance(store.get().appearance); draw() },
      restartRequired: false,
      onRestart: () => undefined,
      onPreviewAcrylicIntensity: () => undefined,
      onCommitAcrylicIntensity: () => undefined,
      onPreviewAppGlassIntensity: (value) => previews.push(value),
      onCommitAppGlassIntensity: () => undefined
    })))
    applyAppearance(store.get().appearance)
    draw()
    const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!
    const glassDial = () => host.querySelector<HTMLInputElement>('#app-glass-intensity')!
    expect(html().getAttribute('data-acrylic')).toBe('false')
    expect(html().hasAttribute('data-app-glass')).toBe(false)
    expect(glassDial().disabled).toBe(true)

    // An opaque window with glass menus.
    await act(async () => toggle('In-app glass').click())
    expect(store.get().appearance).toMatchObject({ acrylic: false, appGlass: true })
    expect(html().getAttribute('data-acrylic')).toBe('false')
    expect(html().getAttribute('data-app-glass')).toBe('true')
    expect(html().style.getPropertyValue('--app-glass-alpha')).toBe(String(appGlassTokens(APP_GLASS_INTENSITY_DEFAULT).alpha))
    expect(glassDial().disabled).toBe(false)

    // A transparent window; the glass stays as it was.
    await act(async () => toggle('Window transparency').click())
    expect(store.get().appearance).toMatchObject({ acrylic: true, appGlass: true, appGlassIntensity: APP_GLASS_INTENSITY_DEFAULT })
    expect(html().getAttribute('data-acrylic')).toBe('true')
    expect(html().getAttribute('data-app-glass')).toBe('true')

    // Glass off; the window stays transparent.
    await act(async () => toggle('In-app glass').click())
    expect(store.get().appearance).toMatchObject({ acrylic: true, appGlass: false })
    expect(html().getAttribute('data-acrylic')).toBe('true')
    expect(html().hasAttribute('data-app-glass')).toBe(false)
    expect(html().style.getPropertyValue('--app-glass-alpha')).toBe('')

    // The glass dial previews its own value and never the window's.
    await act(async () => toggle('In-app glass').click())
    act(() => {
      glassDial().value = '80'
      glassDial().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(previews).toEqual([80])
  })
})
