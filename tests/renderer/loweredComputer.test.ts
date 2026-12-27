// @vitest-environment jsdom
/**
 * A window that shows something of another computer while that one lowers this computer's mode: what can't be done there
 * any more is not offered under its messages, and a dialog that is already open starts nothing.
 */
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { TurnActions } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import type { Level } from '../../src/shared/access'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const shell = vi.hoisted(() => ({ turnActions: null as TurnActions | null }))
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ turnActions }: { turnActions: TurnActions | null }) => { shell.turnActions = turnActions; return null }
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const started = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../src/renderer/lib/threadActions', async (original) => ({ ...(await original<object>()), openThreadFromPullRequest: started }))

const MINI = 'nod_0123456789abcdefghjkmnpqrs'
const now = '2026-12-01T10:00:00.000Z'
let root: Root
let host: HTMLElement
const answers: Record<string, () => Promise<unknown>> = {}

const settle = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const show = async (element: ReactElement) => { await act(async () => root.render(element)); await settle() }
/** What this computer may do on the Mac mini from now on. */
const allow = async (level: Level) => {
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  await act(async () => useComputersStore.setState({
    loaded: true, routed: true, byNode: { [MINI]: { node: MINI, name: 'Mac mini', online: true } },
    devices: [{ node: MINI, name: 'Mac mini', kind: 'computer', state: 'open', caps: [], there: { kind: 'level', level, raise: [], ask: { state: 'none' } } }]
  } as never))
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const section = (name: string): unknown => new Proxy({}, {
    get: (_, key) => typeof key !== 'string' ? undefined : key.startsWith('on') ? () => () => undefined : answers[`${name}.${key}`] ?? (() => new Promise(() => undefined))
  })
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, { get: (_, key) => (typeof key === 'string' ? section(key) : undefined) })
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {}, pendingPromptSends: {},
    projects: [{ id: `${MINI}:p1`, name: 'Website', path: '/work/website', createdAt: now, order: 0, node: MINI }] as never,
    threads: [{ id: `${MINI}:t1`, node: MINI, name: 'Fix the menu', projectId: `${MINI}:p1`, createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
    activeThreadId: `${MINI}:t1`, turnStates: { [`${MINI}:t1`]: { phase: 'completed', turnId: 'run-1' } } as never,
    messages: [{ id: 'm-1', role: 'user', content: 'Fix it', timestamp: now, turnId: 'run-1' }, { id: 'm-2', role: 'assistant', content: 'Fixed.', timestamp: now, turnId: 'run-1' }] as never
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  for (const name of Object.keys(answers)) delete answers[name]
  vi.unstubAllGlobals()
})

it('offers no Retry, Continue, Edit or Fork under a message of a computer this one may only read, and gives them back with Full', async () => {
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const CHANGES = ['retry', 'retryTitle', 'continueRun', 'continueUncertain', 'editPrompt', 'forkFrom', 'stopCompaction', 'rollback', 'reviewWith'] as const
  const offered = () => CHANGES.filter((name) => shell.turnActions?.[name])
  await allow('full')
  await show(createElement(OrchestratorChat))
  const full = offered()
  expect(full).toEqual(expect.arrayContaining(['retry', 'continueRun', 'editPrompt', 'forkFrom']))
  for (const level of ['read', 'off'] as const) {
    await allow(level)
    expect(offered(), level).toEqual([])
    // What only reads stays: a quote of an older message still loads the pages before.
    expect(shell.turnActions?.loadEarlier).toBeTruthy()
  }
  await allow('full')
  expect(offered()).toEqual(full)
})

it('starts nothing from a pull request once that computer is lowered while the dialog is open, and says why', async () => {
  const summary = { number: 12, title: 'Menu', url: 'https://example.com/acme/website/pull/12', state: 'open', headRefName: 'menu', baseRefName: 'main', author: 'alex', isDraft: false, isCrossRepository: false }
  answers['pullRequests.list'] = async () => []
  answers['pullRequests.resolve'] = async () => ({ pullRequest: summary, threads: [] })
  const { StartFromPullRequestDialog } = await import('../../src/renderer/components/StartFromPullRequestDialog')
  await allow('full')
  await show(createElement(StartFromPullRequestDialog, { projectId: `${MINI}:p1`, projectName: 'Website', onClose: () => undefined }))
  const field = document.querySelector<HTMLInputElement>('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, summary.url)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const start = () => document.querySelector<HTMLButtonElement>('.btn-primary')!
  await vi.waitFor(async () => { await settle(1); expect(start().disabled).toBe(false) }, { timeout: 5_000 })
  await allow('read')
  expect(start().disabled).toBe(true)
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('This computer is Read-only on Mac mini.')
  // Enter in the field starts as the button does.
  await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await act(async () => { start().click() })
  await settle()
  expect(started).not.toHaveBeenCalled()
  await allow('full')
  await act(async () => { start().click() })
  await settle()
  expect(started).toHaveBeenCalledTimes(1)
})
