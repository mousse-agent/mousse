// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueuedMessages } from '../../src/renderer/components/QueuedMessages'
import { useThreadQueue } from '../../src/renderer/hooks/useThreadQueue'
import { resetMessageImageRequests } from '../../src/renderer/lib/messageImages'
import type { ChatImageAttachment, QueuedMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The queue as the chat shows it, from the hook the chat uses. */
function Chat({ threadId }: { threadId: string }) {
  return createElement(QueuedMessages, { queue: useThreadQueue({ threadId }) })
}

const REMOTE = 'nod_studio:t1'
/** An image with its bytes, or one a queue list sent by name and type only. */
const image = (name: string, data?: string) => ({ name, mimeType: 'image/png', ...(data ? { data } : {}) }) as ChatImageAttachment
const queued = (id: string, content: string, images: ChatImageAttachment[], threadId = REMOTE): QueuedMessage =>
  ({ id, threadId, content, images, state: 'pending', intent: 'normal', enqueuedAt: '2026-11-29T10:00:00.000Z' }) as unknown as QueuedMessage

describe("a queued message's images that came by name only", () => {
  let host: HTMLDivElement
  let root: Root
  let push: ((update: { threadId: string; items: QueuedMessage[] }) => void) | null
  let queueImage: ReturnType<typeof vi.fn>
  const lists: Record<string, QueuedMessage[]> = {}

  beforeEach(() => {
    resetMessageImageRequests()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    push = null
    queueImage = vi.fn(async (_threadId: string, itemId: string, index: number) => ({ name: 'x', mimeType: 'image/png', data: `bytes-${itemId}-${index}` }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      queue: {
        list: vi.fn(async (threadId: string) => lists[threadId] ?? []),
        onUpdated: (listener: typeof push) => { push = listener; return () => { push = null } }
      },
      threads: { queueImage }
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  const show = async (threadId: string) => {
    await act(async () => root.render(createElement(Chat, { threadId })))
    await vi.waitFor(() => expect(host.querySelector('.queued-message')).not.toBeNull())
  }
  const pictures = () => [...host.querySelectorAll('img')].map((img) => img.getAttribute('src'))

  it('shows them once fetched by their queued message, and keeps them through the updates that send them by name again', async () => {
    lists[REMOTE] = [queued('q1', 'Compare these', [image('a.png', 'AAAA'), image('b.png')])]
    await show(REMOTE)
    await vi.waitFor(() => expect(pictures()).toEqual(['data:image/png;base64,AAAA', 'data:image/png;base64,bytes-q1-1']))
    expect(queueImage).toHaveBeenCalledExactlyOnceWith(REMOTE, 'q1', 1)

    // Any change to the queue sends it whole, with b.png by name again.
    await act(async () => push!({ threadId: REMOTE, items: [queued('q1', 'Compare these two', [image('a.png', 'AAAA'), image('b.png')])] }))
    expect(host.textContent).toContain('Compare these two')
    expect(pictures()).toEqual(['data:image/png;base64,AAAA', 'data:image/png;base64,bytes-q1-1'])
    expect(queueImage).toHaveBeenCalledOnce()
  })

  it('keeps them on the message the daemon took for its turn, which the transcript shows as that turn\'s prompt', async () => {
    let opening: QueuedMessage | null = null
    function Taken() {
      const queue = useThreadQueue({ threadId: REMOTE, lastPromptId: 'p1' })
      opening = queue.opening
      return createElement(QueuedMessages, { queue })
    }
    lists[REMOTE] = [queued('q1', 'Compare these', [image('a.png', 'AAAA'), image('b.png')]), queued('q2', 'Then this', [])]
    await act(async () => root.render(createElement(Taken)))
    await vi.waitFor(() => expect(host.querySelectorAll('.queued-message')).toHaveLength(2))
    // The daemon takes q1 for its turn before b.png was fetched: it leaves the queue for the transcript, pictures and all.
    await act(async () => push!({ threadId: REMOTE, items: [queued('q2', 'Then this', [])] }))
    await vi.waitFor(() => expect((opening as QueuedMessage | null)?.images?.map((picture) => picture.data)).toEqual(['AAAA', 'bytes-q1-1']))
    expect(queueImage).toHaveBeenCalledWith(REMOTE, 'q1', 1)
  })

  it('leaves one that cannot be fetched as its name, and still shows the others', async () => {
    vi.useFakeTimers()
    try {
      queueImage.mockImplementation(async (_threadId: string, itemId: string, index: number) => {
        if (itemId === 'q1') throw new Error('That image is gone.')
        return { name: 'x', mimeType: 'image/png', data: `bytes-${itemId}-${index}` }
      })
      lists[REMOTE] = [queued('q1', 'First', [image('gone.png')]), queued('q2', 'Second', [image('kept.png')])]
      act(() => root.render(createElement(Chat, { threadId: REMOTE })))
      // The fallback list load, then the asks again for gone.png.
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(pictures()).toEqual(['data:image/png;base64,bytes-q2-0'])
      expect(host.querySelector('[data-queued-id="q1"]')!.textContent).toContain('gone.png')
    } finally {
      vi.useRealTimers()
    }
  })

  it('fetches them again when the thread is shown again', async () => {
    lists[REMOTE] = [queued('q1', 'Compare these', [image('b.png')])]
    lists['nod_studio:t2'] = [queued('q9', 'Elsewhere', [], 'nod_studio:t2')]
    await show(REMOTE)
    await vi.waitFor(() => expect(pictures()).toEqual(['data:image/png;base64,bytes-q1-0']))
    await show('nod_studio:t2')
    await vi.waitFor(() => expect(host.textContent).toContain('Elsewhere'))
    await show(REMOTE)
    await vi.waitFor(() => expect(pictures()).toEqual(['data:image/png;base64,bytes-q1-0']))
    expect(queueImage).toHaveBeenCalledTimes(2)
  })

  it('fetches nothing for images that came with their bytes', async () => {
    lists.t3 = [queued('q1', 'Local', [image('a.png', 'AAAA')], 't3')]
    await show('t3')
    expect(pictures()).toEqual(['data:image/png;base64,AAAA'])
    expect(queueImage).not.toHaveBeenCalled()
  })
})
