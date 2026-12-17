// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOrigin } from '../../src/shared/types'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

function show(content: string, threadId: string | null = null, origin?: AgentOrigin): void {
  const [message] = mousseToUIMessages([{ id: 'u1', role: 'user', content, timestamp: new Date().toISOString(), origin }])
  act(() => root.render(createElement(TranscriptThread.Provider, { value: threadId },
    createElement(UserMessage, { message: message! }))))
}

describe('a video path in the transcript', () => {
  it.each([
    'C:\\Recordings\\clip.mp4',
    'Review this\n\n[Attached files: clip.mp4 (C:\\Recordings\\clip.mp4)]',
  ])('reads an absolute path within the thread scope until the person opens it', async (content) => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('File is outside the workspace'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl } })
    await act(async () => show(content, 'current-thread'))
    expect(openMediaUrl).toHaveBeenCalledExactlyOnceWith('C:\\Recordings\\clip.mp4', undefined, 'current-thread', undefined, false, true)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    expect(openMediaUrl).toHaveBeenCalledWith('clip.mp4', undefined, 'current-thread', 'C:\\Recordings', false, false)
  })

  it('waits for a click before reading paths from an agent message', async () => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('Unavailable'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl } })
    await act(async () => show('C:\\Recordings\\clip.mp4', 'current-thread', {
      kind: 'agent', threadId: 'sender', runId: 'run:sender', hops: 1
    }))
    expect(openMediaUrl).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    expect(openMediaUrl).toHaveBeenCalledWith('clip.mp4', undefined, 'current-thread', 'C:\\Recordings', false, false)
  })
})
