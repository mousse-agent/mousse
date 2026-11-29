// @vitest-environment jsdom
/** Shortcuts' Reset all puts every custom shortcut back on its default in one click; Undo puts the custom ones back. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDefaultSettings, type MousseSettingsUpdate } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const toasts: Array<{ message?: string; action?: { label: string; run: () => void } }> = []
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: (typeof toasts)[number]) => { toasts.push(input); return toasts.length }
}))

const { ShortcutsSettings } = await import('../../src/renderer/components/settings/ShortcutsSettings')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { defaultBindingFor } = await import('../../src/shared/commands')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  toasts.length = 0
  ;(window as unknown as { mousse: unknown }).mousse = { platform: 'win32' }
  useAppStore.setState({ appInfo: { platform: 'win32', repoRoot: '', llmProvider: '' } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('resets in one click, and Undo saves the custom shortcuts again', async () => {
  const custom = { 'thread.new': 'CommandOrControl+K', 'threads.search': null }
  const onUpdate = vi.fn(async (_update: MousseSettingsUpdate) => undefined)
  await act(async () => root.render(createElement(ShortcutsSettings, { settings: { ...getDefaultSettings(), shortcuts: custom }, onUpdate })))
  const reset = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Reset all')!
  await act(async () => reset.click())
  expect(onUpdate).toHaveBeenCalledWith({ shortcuts: { 'thread.new': defaultBindingFor('thread.new', 'win32'), 'threads.search': defaultBindingFor('threads.search', 'win32') } })
  expect(toasts.at(-1)).toMatchObject({ message: 'Shortcuts reset', action: { label: 'Undo' } })

  await act(async () => toasts.at(-1)!.action!.run())
  expect(onUpdate).toHaveBeenLastCalledWith({ shortcuts: custom })
})
