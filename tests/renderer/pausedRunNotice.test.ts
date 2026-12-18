// @vitest-environment jsdom
import { act, createElement, Fragment, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PausedRunNotice } from '../../src/renderer/chat/components/PausedRunNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { createPausedRunClient, type PausedRunClient } from '../../src/renderer/services/pausedRunClient'
import type { TurnPause, TurnState } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = (hours: number, minutes = 0, day = 27) => new Date(2026, 9, day, hours, minutes).getTime()
const NOW = at(13, 25)
const pause = (patch: Partial<TurnPause> = {}): TurnPause => ({
  runId: 'run:1',
  until: new Date(at(15, 40)).toISOString(),
  estimated: false,
  autoResume: true,
  provider: 'claude',
  limitKind: 'five_hour',
  ...patch
})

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
  useAppStore.setState({ turnStates: {} })
  vi.useRealTimers()
})

const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
const names = () => buttons().map((entry) => entry.getAttribute('aria-label') ?? entry.textContent)
const button = (label: string) => buttons().find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent)?.startsWith(label))!
const click = (target: Element) => act(() => { (target as HTMLElement).click() })

describe('the paused run client', () => {
  it('names the run, and the thread when it is given, so a thread on another computer can be reached', async () => {
    const request = vi.fn(async () => ({ runId: 'run:1' }))
    const client = createPausedRunClient({ request } as never)
    await client.resumeNow('run:1', 'nod_0123456789abcdefghjkmnpqrs:t1')
    await client.cancel('run:2', 'nod_0123456789abcdefghjkmnpqrs:t1')
    await client.resumeNow('run:3')
    await client.cancel('run:4')
    expect(request.mock.calls).toEqual([
      ['runs.resumeNow', { runId: 'run:1', threadId: 'nod_0123456789abcdefghjkmnpqrs:t1' }],
      ['runs.cancelPause', { runId: 'run:2', threadId: 'nod_0123456789abcdefghjkmnpqrs:t1' }],
      ['runs.resumeNow', { runId: 'run:3' }],
      ['runs.cancelPause', { runId: 'run:4' }]
    ])
  })
})

describe('the notice when the paused run changes', () => {
  const inSlot = (child: ReactNode) => createElement(ComposerNoticeProvider, null, createElement(Fragment, null, createElement(ComposerNoticeSlot), child))
  const paused = (runId: string): TurnState => ({ threadId: 't1', turnId: runId, phase: 'paused', updatedAt: new Date(NOW).toISOString(), pause: pause({ runId }) })

  it('does not show the failure of a press made for the run before it, and is not busy', async () => {
    let refuse!: () => void
    const resumeNow = vi.fn(() => new Promise<undefined>((_resolve, reject) => { refuse = () => reject(new Error('The service did not answer.')) }))
    const client: PausedRunClient = { resumeNow, cancel: vi.fn(async () => undefined) }
    act(() => { useAppStore.setState({ turnStates: { t1: paused('run:1') } }) })
    act(() => root.render(inSlot(createElement(PausedRunNotice, { threadId: 't1', client }))))
    click(button('Try now'))
    expect(button('Resuming…')).toBeDefined()
    // The run is replaced by another paused run of the same thread.
    act(() => { useAppStore.setState({ turnStates: { t1: paused('run:2') } }) })
    await act(async () => { refuse(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(names()).toEqual(['Try now', 'Cancel'])
  })
})
