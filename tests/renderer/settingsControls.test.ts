// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GeneralSettings } from '../../src/renderer/components/settings/GeneralSettings'
import { AppearanceSettings } from '../../src/renderer/components/settings/AppearanceSettings'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { SettingsOptions } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('Settings > Appearance and General', () => {
  let home: string
  let store: SettingsStore
  const OPTIONS: SettingsOptions = {
    themes: [{ id: 'dark', label: 'Dark' }, { id: 'light', label: 'Light' }, { id: 'system', label: 'System' }] as SettingsOptions['themes'],
    accentColors: [{ id: 'lilac', label: 'Lilac', value: '#a78bfa' }, { id: 'blue', label: 'Blue', value: '#60a5fa' }] as SettingsOptions['accentColors'],
    llmProviders: [],
    agentTypes: []
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-general-settings-'))
    store = new SettingsStore(MousseConfigStore.loadProfile(home))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const show = () => {
    const draw = () => act(() => root.render(createElement(AppearanceSettings, {
      settings: store.get(),
      options: OPTIONS,
      onUpdate: async (partial) => { store.set(partial); draw() },
      restartRequired: false,
      onRestart: () => {},
      onPreviewAcrylicIntensity: () => {},
      onCommitAcrylicIntensity: () => {},
      onPreviewAppGlassIntensity: () => {},
      onCommitAppGlassIntensity: () => {}
    })))
    draw()
  }
  const showGeneral = () => {
    const draw = () => act(() => root.render(createElement(GeneralSettings, {
      settings: store.get(),
      onUpdate: async (partial) => { store.set(partial); draw() }
    })))
    draw()
  }
  const group = (label: string) => host.querySelector(`[role="radiogroup"][aria-label="${label}"]`)!

  it('describes window transparency in one short line', () => {
    show()
    const row = host.querySelector('[data-settings-anchor="appearance-acrylic"]')!
    expect(row.querySelector('.settings-item-desc')!.textContent).toBe('The desktop shows through')
    expect(row.textContent).not.toContain('Restart to apply')
  })
})
