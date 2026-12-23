// @vitest-environment jsdom
/** The live line of a turn on another computer: while that computer is offline nothing is known of the turn, so it does not say Working. */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MousseAgentChatShell } from '../../src/renderer/chat/components/MousseAgentChatShell'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('stops counting when the computer goes offline, and counts on when it is back', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  // Every call to the service stays unanswered.
  const section = new Proxy({}, { get: (_, key) => (String(key).startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)) })
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, { get: () => section })
  const startedAt = new Date(Date.now() - 80_000).toISOString()
  const thread = { id: 'far', name: 'Far', node: 'studio', createdAt: startedAt, updatedAt: startedAt, order: 0 } as Thread
  const prompt: ChatMessage = { id: 'm-1', role: 'user', content: 'Water the plants', timestamp: startedAt, turnId: 'r-1' }
  const studio = (online: boolean) => useComputersStore.setState({ loaded: true, routed: true, byNode: { studio: { node: 'studio', name: 'Studio', online } } } as never)
  useAppStore.setState({
    activeThreadId: 'far', threads: [thread], messages: [prompt], threadActivity: { far: 'processing' },
    turnStates: { far: { threadId: 'far', turnId: 'r-1', phase: 'streaming', startedAt, updatedAt: startedAt } }
  })
  studio(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const line = () => host.querySelector('.turn-work-label')?.textContent
  await act(async () => root.render(createElement(MousseAgentChatShell, {
    threadId: 'far', busy: true, messages: mousseToUIMessages([prompt]), status: 'streaming', onSend: () => undefined, onStop: () => undefined, composer: null
  })))
  expect(line()).toMatch(/^Working · 1m/)
  await act(async () => studio(false))
  expect(line()).toBe('Was working when Studio went offline')
  // A message sent just before, which that computer never said it started: it does not say that it worked.
  const { turnStates } = useAppStore.getState()
  await act(async () => useAppStore.setState({ turnStates: {} }))
  expect(line()).toBe('Studio is offline')
  await act(async () => useAppStore.setState({ turnStates }))
  await act(async () => studio(true))
  expect(line()).toMatch(/^Working · 1m/)
  await act(async () => root.unmount())
})
