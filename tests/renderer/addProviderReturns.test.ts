// @vitest-environment jsdom
/** Add provider opened from setup or the message box: Settings closes again by itself, but never before the sign-in that follows. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProvidersSettings } from '../../src/renderer/components/providers/ProvidersSettings'
import { applyOperationEvent, stopPendingSignIns, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { openAddProvider } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { getDefaultSettings } from '../../src/shared/settings'
import { snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const claude = { auth: { state: 'signed_out', canSignIn: true } } as const
const install = { operationId: 'op-install', instanceId: 'claude', kind: 'install' } as const
const signIn = vi.fn(async () => ({ operationId: 'op-in', instanceId: 'claude', kind: 'sign_in' as const }))
let host: HTMLDivElement
let root: Root

const settle = async () => {
  for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
}
const click = async (selector: string, text: string) => {
  const target = [...document.querySelectorAll<HTMLElement>(selector)].find((item) => item.textContent?.trim() === text)
  if (!target) throw new Error(`no ${text}`)
  await act(async () => target.click())
  await settle()
}
const settingsOpen = () => useAppStore.getState().settingsOpen

/** Mounted only while Settings is open, as Settings does it. */
function Page() {
  const open = useAppStore((state) => state.settingsOpen)
  return open ? createElement(ProvidersSettings, { settings: getDefaultSettings(), updateSettings: async () => {}, refreshProviderData: async () => ({ opts: { llmProviders: [] } }) } as never) : null
}

beforeEach(async () => {
  signIn.mockClear()
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {} })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platform: 'linux',
    providers: {
      snapshots: async () => [snapshot({ ...claude, install: { state: 'not_installed', canInstall: true } })],
      onSnapshots: () => () => {},
      onOperation: () => () => {},
      catalog: { addOptions: async () => [] },
      instances: { install: async () => install, recheck: async () => snapshot(claude), signIn, respondSignIn: async () => {} }
    }
  }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => openAddProvider({ andReturn: true }))
  act(() => root.render(createElement(Page)))
  await settle()
  await click('.prov-choice', 'Claude Code')
  await click('button', 'Continue with Claude')
})

afterEach(() => {
  stopPendingSignIns()
  act(() => root.unmount())
  act(() => useAppStore.getState().setSettingsOpen(false))
  host.remove()
})

it('stays for the install and its sign-in, and closes with that', async () => {
  expect(settingsOpen()).toBe(true)
  act(() => applyOperationEvent({ ...install, phase: 'completed' }))
  await settle()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Sign in to Claude Code')
  await click('[role="dialog"] button[aria-label^="Close"]', '')
  expect(settingsOpen()).toBe(false)
})

it('stays to show why an install failed', async () => {
  act(() => applyOperationEvent({ ...install, phase: 'failed', error: { code: 'failed', message: 'The disk is full.' } } as never))
  await settle()
  expect(signIn).not.toHaveBeenCalled()
  expect(settingsOpen()).toBe(true)
  expect(host.textContent).toContain('The disk is full.')
})

it('starts no sign-in once Settings was left', async () => {
  act(() => useAppStore.getState().setSettingsOpen(false))
  act(() => applyOperationEvent({ ...install, phase: 'completed' }))
  await settle()
  expect(signIn).not.toHaveBeenCalled()
})
