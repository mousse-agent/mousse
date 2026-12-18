// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { createTurnActions, TurnActionsContext } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import { chatStatusFromPhase, mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import type { ChatImageAttachment, ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const render = (element: ReactElement) => act(() => root.render(element))
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

describe('a failed turn', () => {
  const failedThread: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'Fix the staging deploy', timestamp: '2026-11-05T10:00:00.000Z' },
    {
      id: 's1',
      role: 'system',
      content: '[provider_request_invalid] The provider could not accept this request.',
      timestamp: '2026-11-05T10:00:01.000Z',
      error: { code: 'provider_request_invalid', message: 'The provider could not accept this request.' }
    }
  ]
  const shown = (
    messages: ChatMessage[],
    send: (content: string, images?: ChatImageAttachment[]) => void,
    images: Pick<Parameters<typeof createTurnActions>[0], 'fetchImage' | 'retryFailed'> = {}
  ) =>
    createElement(
      TurnActionsContext.Provider,
      { value: createTurnActions({ prompt: (id) => messages.find((message) => message.id === id && message.role === 'user'), send, ...images }) },
      createElement(MessageList, { messages: mousseToUIMessages(messages), status: chatStatusFromPhase('failed') })
    )

  // b.png came by name only: an older or large image, or a thread of another computer.
  const withImages: ChatMessage[] = [
    { ...failedThread[0], images: [{ name: 'a.png', mimeType: 'image/png', data: 'AAAA' }, { name: 'b.png', mimeType: 'image/png', data: '' }] },
    failedThread[1]
  ]

  it('sends every image again, fetching one known by name only first', async () => {
    const send = vi.fn()
    const fetchImage = vi.fn(async () => ({ name: 'b.png', mimeType: 'image/png', data: 'BBBB' }))
    render(shown(withImages, send, { fetchImage }))
    await act(async () => button('Retry')!.click())
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith('u1', 1)
    expect(send).toHaveBeenCalledExactlyOnceWith('Fix the staging deploy', [
      { name: 'a.png', mimeType: 'image/png', data: 'AAAA' },
      { name: 'b.png', mimeType: 'image/png', data: 'BBBB' }
    ])
  })

  it('sends nothing when an image cannot be fetched, and names it', async () => {
    const send = vi.fn()
    const retryFailed = vi.fn()
    render(shown(withImages, send, { fetchImage: async () => { throw new Error('Studio is offline.') }, retryFailed }))
    await act(async () => button('Retry')!.click())
    expect(send).not.toHaveBeenCalled()
    expect(retryFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('b.png'))
    expect(retryFailed.mock.calls[0]![0]).not.toContain('a.png')
  })
})
