// @vitest-environment jsdom
/**
 * Whose account Add provider uses: this computer's sign-in only from its own button, which is there only when the
 * computer says it is signed in, and an account of the profile's own from "Continue with …".
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProvidersSettings } from '../../src/renderer/components/providers/ProvidersSettings'
import { applyOperationEvent, stopPendingSignIns, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { openAddProvider } from '../../src/renderer/lib/settingsNavigation'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { AddInstanceInput, ComputerSignInState } from '../../src/shared/harness/types'
import { getDefaultSettings } from '../../src/shared/settings'
import { snapshot, type SnapshotOverrides } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const COMPUTER = 'Use this computer’s sign-in'
let root: Root | undefined
let host: HTMLDivElement
afterEach(() => {
  stopPendingSignIns()
  act(() => root?.unmount())
  host.remove()
})

const settle = async () => {
  for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
}
const find = (selector: string, text: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((item) => item.textContent?.trim() === text)
const click = async (selector: string, text: string) => {
  const target = find(selector, text)
  if (!target) throw new Error(`no ${text}`)
  await act(async () => target.click())
  await settle()
}
const footer = () => [...document.querySelectorAll('.modal-footer button')].map((item) => item.textContent)

/** Add provider on a computer that gives `answer` for every agent, in a profile with `entries`. */
async function dialog(answer: ComputerSignInState | (() => Promise<ComputerSignInState>), entries: InstanceSnapshot[] = [], added: SnapshotOverrides = {}) {
  const calls: Array<[string, unknown]> = []
  const call = (name: string, result: unknown = undefined) => vi.fn(async (input: unknown) => { calls.push([name, input]); return result })
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {} })
  const isNew = (instanceId = 'new') => snapshot({ instanceId, builtIn: false, auth: { state: 'signed_out', canSignIn: true }, ...added })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platform: 'linux',
    providers: {
      snapshots: async () => entries,
      onSnapshots: () => () => {},
      onOperation: () => () => {},
      catalog: { addOptions: async () => [] },
      instances: {
        computerSignIns: async () => (typeof answer === 'function' ? answer() : answer),
        add: vi.fn(async (input: AddInstanceInput) => { calls.push(['add', input]); return isNew() }),
        install: call('install', { operationId: 'op-install', instanceId: 'new', kind: 'install' }),
        recheck: async (id: string) => entries.find((entry) => entry.instanceId === id) ?? isNew(id),
        signIn: call('signIn', { operationId: 'op-in', instanceId: 'new', kind: 'sign_in' }),
        respondSignIn: async () => {}
      }
    }
  }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => openAddProvider())
  act(() => root!.render(createElement(ProvidersSettings, { settings: getDefaultSettings(), updateSettings: async () => {}, refreshProviderData: async () => ({ opts: { llmProviders: [] } }) } as never)))
  await settle()
  return calls
}

const signedOut = (overrides: SnapshotOverrides = {}) => snapshot({ auth: { state: 'signed_out', canSignIn: true }, ...overrides })

// Grok Build has no sign-in of the computer's today: the dialog goes by the answer, not by the agent.
it.each([
  ['Claude Code', 'Continue with Claude', { driver: 'claude', config: { displayName: 'Claude Code', home: 'default' } }],
  ['Codex', 'Continue with ChatGPT', { driver: 'codex', config: { displayName: 'Codex', setup: 'existing', home: 'default' } }],
  ['Antigravity', 'Continue with Google', { driver: 'antigravity', config: { displayName: 'Antigravity', home: 'default' } }],
  ['Grok Build', 'Continue with Grok Build', { driver: 'cursor', config: { displayName: 'Grok Build', home: 'default' } }],
  ['OpenCode', 'Next', { driver: 'opencode', config: { displayName: 'OpenCode' } }]
])('%s: the button left of the main one adds it on this computer\'s sign-in, with no sign-in started', async (name, main, added) => {
  const calls = await dialog('signed_in')
  await click('.prov-choice', name)
  expect(footer().slice(-2)).toEqual([COMPUTER, main])
  await click('.modal-footer button', COMPUTER)
  expect(calls).toEqual([['add', added]])
})

it.each<[string, ComputerSignInState | (() => Promise<ComputerSignInState>)]>([
  ['signed out', 'signed_out'],
  ['not installed', 'not_installed'],
  ['unknown', 'unknown'],
  ['still being asked', () => new Promise(() => {})],
  ['not able to say', () => Promise.reject(new Error('Update Mousse on that computer'))]
])('a computer that is %s: no button, and Continue adds an account of its own at once', async (_name, answer) => {
  const calls = await dialog(answer)
  await click('.prov-choice', 'Claude Code')
  expect(find('button', COMPUTER)).toBeUndefined()
  await click('button', 'Continue with Claude')
  expect(calls).toEqual([['add', { driver: 'claude', config: { displayName: 'Claude Code', home: 'private' } }], ['signIn', 'new']])
})

it('the answer comes late: the button appears for the agent picked', async () => {
  let say!: (state: ComputerSignInState) => void
  const answer = new Promise<ComputerSignInState>((resolve) => { say = resolve })
  await dialog(() => answer)
  await click('.prov-choice', 'Codex')
  expect(find('button', COMPUTER)).toBeUndefined()
  say('signed_in')
  await settle()
  expect(find('button', COMPUTER)).toBeDefined()
})

it('Continue never takes this computer\'s sign-in, also while an entry on it is signed out in Mousse', async () => {
  const calls = await dialog('signed_in', [signedOut()])
  await click('.prov-choice', 'Claude Code')
  await click('button', 'Continue with Claude')
  expect(calls).toEqual([['add', { driver: 'claude', config: { displayName: 'Claude Code 2', home: 'private' } }], ['signIn', 'new']])
})

it('the button signs that entry in again instead of adding another', async () => {
  const calls = await dialog('signed_in', [signedOut()])
  await click('.prov-choice', 'Claude Code')
  await click('button', COMPUTER)
  expect(calls).toEqual([['signIn', 'claude']])
})

it('an entry signed in on this computer\'s sign-in: no button', async () => {
  await dialog('signed_in', [snapshot()])
  await click('.prov-choice', 'Claude Code 2')
  expect(find('button', COMPUTER)).toBeUndefined()
})

it('Continue installs an app that is missing, and signs in once that is done', async () => {
  const calls = await dialog('not_installed', [], { install: { state: 'not_installed', canInstall: true } })
  await click('.prov-choice', 'Antigravity')
  await click('button', 'Continue with Google')
  expect(calls.map(([name]) => name)).toEqual(['add', 'install'])
  act(() => applyOperationEvent({ operationId: 'op-install', instanceId: 'new', kind: 'install', phase: 'completed' }))
  await settle()
  expect(calls.map(([name]) => name)).toEqual(['add', 'install', 'signIn'])
})
