// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentsSettings } from '../../src/renderer/components/settings/AgentsSettings'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { type LlmProviderOption, type SettingsOptions } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CLAUDE = { id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'haiku', label: 'Haiku 5.5', title: { state: 'held', route: 'claude:cli' } }] } as LlmProviderOption
const OPTIONS: SettingsOptions = { themes: [], accentColors: [], llmProviders: [CLAUDE], agentTypes: [], botProviders: [CLAUDE] }

describe('the title prompt row', () => {
  let root: Root
  let host: HTMLElement
  let home: string
  let store: SettingsStore

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    home = mkdtempSync(join(tmpdir(), 'mousse-title-prompt-'))
    store = new SettingsStore(MousseConfigStore.loadProfile(home))
    store.set({ title: { llmProvider: 'claude-subscription', model: 'haiku', instanceId: 'claude' } })
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    rmSync(home, { recursive: true, force: true })
  })

  /** Settings > Agents wired to a real settings store, the way Settings wires it to the daemon. */
  const show = () => {
    const draw = () => act(() => root.render(createElement(AgentsSettings, {
      settings: store.get(),
      options: OPTIONS,
      updateSettings: async (partial) => {
        store.set(partial)
        draw()
      }
    })))
    draw()
  }
  const box = () => host.querySelector<HTMLTextAreaElement>('#agents-title-prompt')
  const add = () => [...host.querySelectorAll<HTMLButtonElement>('[data-settings-anchor="agents-title-prompt"] button')].find((button) => button.textContent === 'Add')
  const saved = () => new SettingsStore(MousseConfigStore.loadProfile(home)).get().title.prompt
  const type = (text: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    act(() => {
      setter.call(box()!, text)
      box()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const blur = () => act(() => box()!.blur())

  it('keeps the prompt when the title model changes or goes back to Automatic', () => {
    store.set({ title: { prompt: 'Always in English' } })
    store.set({ title: { instanceId: '', llmProvider: '', model: '' } })
    expect(saved()).toBe('Always in English')
    store.set({ title: { llmProvider: 'claude-subscription', model: 'haiku', instanceId: 'claude' } })
    expect(saved()).toBe('Always in English')
  })
})
