import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetMessageImageRequests, hydrateMessageImages, missingImages, resetMessageImageRequests, type MessageImageDeps } from '../../src/renderer/lib/messageImages'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import type { ChatMessage, ThreadMessagesSnapshot } from '../../src/shared/types'
import { bridgeProtocolEvent } from '../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../src/main/mms/PresentationState'

const message = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'user', content: id, timestamp: `2026-10-27T10:00:${id.padStart(2, '0').slice(-2)}Z`, ...patch }) as ChatMessage
const image = (name: string, data?: string) => ({ name, mimeType: 'image/png', ...(data ? { data } : {}) })

describe('images that come without their bytes', () => {
  it('finds them newest first, and skips the ones that have data', () => {
    const found = missingImages([
      message('1', { images: [image('a.png'), image('b.png', 'AAAA')] }),
      message('2'),
      message('3', { images: [image('c.png'), image('d.png')] })
    ])
    expect(found).toEqual([
      { messageId: '3', index: 0 },
      { messageId: '3', index: 1 },
      { messageId: '1', index: 0 }
    ])
  })

  it('takes at most the newest few', () => {
    const many = Array.from({ length: 40 }, (_, at) => message(String(at + 1), { images: [image(`${at}.png`)] }))
    const found = missingImages(many, 5)
    expect(found.map((entry) => entry.messageId)).toEqual(['40', '39', '38', '37', '36'])
  })

  it('shows one without bytes as a named file, not as a broken picture', () => {
    const [shown] = mousseToUIMessages([message('1', { content: '', images: [image('a.png'), image('b.png', 'AAAA')] })])
    const parts = (shown.parts as unknown as Array<{ type: string; filename?: string; url?: string }>).filter((part) => part.type === 'file')
    expect(parts).toEqual([
      expect.objectContaining({ filename: 'a.png', mediaType: 'image/png' }),
      expect.objectContaining({ filename: 'b.png', url: 'data:image/png;base64,AAAA' })
    ])
    expect(parts[0]).not.toHaveProperty('url')
  })
})

describe('fetching them as the thread is shown', () => {
  let messages: ChatMessage[]
  let active: string | null
  const asked: string[] = []
  const deps = (fetchImage: MessageImageDeps['fetchImage']): MessageImageDeps => ({
    fetchImage,
    shown: () => ({ threadId: active, messages }),
    update: (next) => { messages = messages.map((entry) => (entry.id === next.id ? next : entry)) }
  })
  beforeEach(() => {
    resetMessageImageRequests()
    asked.length = 0
    active = 'nod_a:t'
    messages = [message('1', { images: [image('a.png')] }), message('2', { images: [image('b.png'), image('c.png')] })]
  })

  it('puts each image in its message, one fetch each', async () => {
    await hydrateMessageImages('nod_a:t', deps(async (_thread, id, index) => { asked.push(`${id}:${index}`); return { name: 'x', mimeType: 'image/png', data: `data-${id}-${index}` } }))
    expect(asked.sort()).toEqual(['1:0', '2:0', '2:1'])
    expect(messages.map((entry) => entry.images?.map((one) => one.data))).toEqual([['data-1-0'], ['data-2-0', 'data-2-1']])
  })

  it('asks for an image once, also when the thread is shown again', async () => {
    const fetchImage: MessageImageDeps['fetchImage'] = async (_thread, id, index) => { asked.push(`${id}:${index}`); return { name: 'x', mimeType: 'image/png', data: 'AAAA' } }
    await hydrateMessageImages('nod_a:t', deps(fetchImage))
    await hydrateMessageImages('nod_a:t', deps(fetchImage))
    expect(asked).toHaveLength(3)
  })

  it('leaves an image that cannot be fetched as its name, and still fetches the others', async () => {
    await hydrateMessageImages('nod_a:t', deps(async (_thread, id, index) => {
      if (id === '1') throw new Error('Studio is offline.')
      return { name: 'x', mimeType: 'image/png', data: `data-${id}-${index}` }
    }))
    expect(messages[0].images?.[0].data).toBeUndefined()
    expect(messages[1].images?.map((one) => one.data)).toEqual(['data-2-0', 'data-2-1'])
  })

  it('asks again a few times, with growing waits, for an image that could not be fetched, then leaves it a name', async () => {
    vi.useFakeTimers()
    try {
      let failures = 2
      await hydrateMessageImages('nod_a:t', deps(async (_thread, id, index) => {
        asked.push(`${id}:${index}`)
        if (id === '1' && failures-- > 0) throw new Error('Studio is reconnecting.')
        return { name: 'x', mimeType: 'image/png', data: `data-${id}-${index}` }
      }))
      expect(messages[0].images?.[0].data).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1000)
      expect(messages[0].images?.[0].data).toBeUndefined()
      await vi.advanceTimersByTimeAsync(3000)
      expect(messages[0].images?.[0].data).toBe('data-1-0')
      expect(asked.filter((key) => key === '1:0')).toHaveLength(3)

      resetMessageImageRequests()
      asked.length = 0
      messages = [message('1', { images: [image('a.png')] })]
      await hydrateMessageImages('nod_a:t', deps(async (_thread, id, index) => { asked.push(`${id}:${index}`); throw new Error('Studio is offline.') }))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(asked).toHaveLength(4)
      expect(messages[0].images?.[0].data).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('puts nothing into a thread that is no longer shown', async () => {
    await hydrateMessageImages('nod_a:t', deps(async () => { active = 'other'; return { name: 'x', mimeType: 'image/png', data: 'AAAA' } }))
    expect(messages.flatMap((entry) => entry.images ?? []).every((one) => one.data === undefined)).toBe(true)
  })
})

describe('the older part of a long thread in the window', () => {
  const initial = useAppStore.getInitialState()
  beforeEach(() => {
    useAppStore.setState({ ...initial, activeThreadId: 'nod_a:t', messages: [], earlierByThread: {} })
  })
  afterEach(() => { useAppStore.setState({ ...initial }) })
  const view = (messages: ChatMessage[], earlier?: { before: string; count: number }) =>
    useAppStore.getState().applyThreadView({ threadId: 'nod_a:t', messages, ...(earlier ? { earlier } : {}) })

  it('remembers what a view left out, and forgets it when a view has the whole thread', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '8', count: 7 })
    view([message('1'), message('8'), message('9')])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toBeUndefined()
  })

  it('puts a page of older messages in front, once each, and records what is still left', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('5'), message('6'), message('7'), message('8')], { before: '5', count: 4 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['5', '6', '7', '8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '5', count: 4 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('1'), message('2'), message('3'), message('4')], undefined)
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toBeUndefined()
  })

  it('does not bring the prompt back for messages already loaded when the same view comes again', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('5'), message('6'), message('7')], { before: '5', count: 4 })
    view([message('8'), message('9')], { before: '8', count: 7 })
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '5', count: 4 })
  })

  it('records a page for a thread that is not in view without touching the shown transcript', () => {
    view([message('8'), message('9')])
    useAppStore.getState().applyEarlierMessages('nod_b:t', [message('1')], { before: '1', count: 2 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_b:t']).toEqual({ before: '1', count: 2 })
  })
})

describe('a resync of a long thread of another computer', () => {
  const initial = useAppStore.getInitialState()
  beforeEach(() => {
    useAppStore.setState({ ...initial, profileId: 'p', activeThreadId: 'nod_a:t', messages: [], earlierByThread: {} })
  })
  afterEach(() => { useAppStore.setState({ ...initial }) })
  const view = (messages: ChatMessage[], earlier?: { before: string; count: number }) =>
    useAppStore.getState().applyThreadView({ threadId: 'nod_a:t', messages, ...(earlier ? { earlier } : {}) })
  // The resync event as the service sends it, through the main process to the window.
  const resync = (messages: ChatMessage[], earlier?: { before: string; count: number }) => {
    const presentation = new PresentationState()
    presentation.setActiveThreadId('nod_a:t')
    bridgeProtocolEvent(
      { type: 'thread.messages', sequence: 1, threadId: 'nod_a:t', data: { messages, replace: true, ...(earlier ? { earlier } : {}) } } as never,
      (channel, data) => { if (channel === 'orchestrator:thread-messages') useAppStore.getState().applyThreadMessages(data as ThreadMessagesSnapshot, 'p') },
      presentation
    )
  }
  const shown = () => useAppStore.getState().messages.map((entry) => entry.id)
  const prompt = () => useAppStore.getState().earlierByThread['nod_a:t']

  it('keeps "Load earlier messages" when older messages are still on the other computer', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    resync([message('8'), message('9'), message('10')], { before: '8', count: 7 })
    expect(shown()).toEqual(['8', '9', '10'])
    expect(prompt()).toEqual({ before: '8', count: 7 })
  })

  it('keeps the older pages this window loaded, and the prompt where they left it', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('5'), message('6'), message('7')], { before: '5', count: 4 })
    resync([message('8'), message('9'), message('10')], { before: '8', count: 7 })
    expect(shown()).toEqual(['5', '6', '7', '8', '9', '10'])
    expect(prompt()).toEqual({ before: '5', count: 4 })
  })

  it('shows no prompt once every older page was loaded', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('1'), message('7')], undefined)
    resync([message('8'), message('9')], { before: '8', count: 7 })
    expect(shown()).toEqual(['1', '7', '8', '9'])
    expect(prompt()).toBeUndefined()
  })

  it('keeps no loaded page when the replacement does not start where they end (an undo removed it)', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', [message('5'), message('6'), message('7')], { before: '5', count: 4 })
    resync([message('1'), message('2')], { before: '8', count: 7 })
    expect(shown()).toEqual(['1', '2'])
  })

  it('keeps every row before the copy of a repeated id the replacement begins at, in a window holding the whole thread', () => {
    // An older build wrote one message twice; the window has every row, so it shows no "Load earlier messages".
    const at = (second: number) => `2026-10-27T10:01:${String(second).padStart(2, '0')}Z`
    const rows = [message('1', { timestamp: at(1) }), message('dup', { content: 'first copy', timestamp: at(2) }), message('2', { timestamp: at(3) }), message('3', { timestamp: at(4) }), message('dup', { content: 'second copy', timestamp: at(5) }), message('4', { timestamp: at(6) })]
    view(rows)
    // An undo: the newest part now begins at the second copy (the service's cursor names it), with four rows before it.
    resync([rows[4]!, message('5', { timestamp: at(7) })], { before: 'dup1', count: 4 })
    expect(useAppStore.getState().messages.map((entry) => entry.content)).toEqual(['1', 'first copy', '2', '3', 'second copy', '5'])
    expect(prompt()).toBeUndefined()
  })

  it('keeps no loaded page when the replacement begins at a copy of a repeated id a window holding part of the thread cannot count', () => {
    const at = (second: number) => `2026-10-27T10:01:${String(second).padStart(2, '0')}Z`
    view([message('dup', { content: 'a copy', timestamp: at(2) }), message('3', { timestamp: at(4) }), message('dup', { content: 'another copy', timestamp: at(5) })], { before: 'dup1', count: 3 })
    resync([message('dup', { content: 'another copy', timestamp: at(5) }), message('5', { timestamp: at(7) })], { before: 'dup2', count: 4 })
    expect(useAppStore.getState().messages.map((entry) => entry.content)).toEqual(['another copy', '5'])
    // Its prompt pages back every row it no longer shows.
    expect(prompt()).toEqual({ before: 'dup2', count: 4 })
  })

  it('drops the prompt for a replacement that is the whole thread', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    resync([message('1'), message('9')])
    expect(shown()).toEqual(['1', '9'])
    expect(prompt()).toBeUndefined()
  })
})

describe('images that were fetched stay', () => {
  const initial = useAppStore.getInitialState()
  beforeEach(() => { useAppStore.setState({ ...initial, activeThreadId: 'nod_a:t', messages: [], earlierByThread: {} }); resetMessageImageRequests() })
  afterEach(() => { useAppStore.setState({ ...initial }) })

  it('are kept when the thread is read again, which sends them by name', () => {
    const store = useAppStore.getState()
    store.applyThreadView({ threadId: 'nod_a:t', messages: [message('1', { images: [image('a.png'), image('b.png')] })] })
    store.updateMessage({ ...useAppStore.getState().messages[0], images: [image('a.png', 'AAAA'), image('b.png')] })
    // A reconnect, Retry or reopening: the snapshot has no bytes at all.
    useAppStore.getState().applyThreadView({ threadId: 'nod_a:t', messages: [message('1', { images: [image('a.png'), image('b.png')] })] })
    expect(useAppStore.getState().messages[0].images?.map((one) => one.data)).toEqual(['AAAA', undefined])
  })

  it('are never given to an image of another name', () => {
    const store = useAppStore.getState()
    store.applyThreadView({ threadId: 'nod_a:t', messages: [message('1', { images: [image('a.png', 'AAAA')] })] })
    useAppStore.getState().updateMessage(message('1', { images: [image('other.png')], content: 'edited' }))
    expect(useAppStore.getState().messages[0].images).toEqual([image('other.png')])
  })

  it('are asked for again for a thread that is opened again, when the first ask failed', async () => {
    const asked: string[] = []
    let messages = [message('1', { images: [image('a.png')] })]
    const deps = (ok: boolean): MessageImageDeps => ({
      fetchImage: async (_thread, id, index) => { asked.push(`${id}:${index}`); if (!ok) throw new Error('offline'); return { name: 'a.png', mimeType: 'image/png', data: 'AAAA' } },
      shown: () => ({ threadId: 'nod_a:t', messages }),
      update: (next) => { messages = messages.map((entry) => (entry.id === next.id ? next : entry)) }
    })
    await hydrateMessageImages('nod_a:t', deps(false))
    await hydrateMessageImages('nod_a:t', deps(false))
    expect(asked).toEqual(['1:0'])
    forgetMessageImageRequests('nod_a:t')
    await hydrateMessageImages('nod_a:t', deps(true))
    expect(asked).toEqual(['1:0', '1:0'])
    expect(messages[0].images?.[0].data).toBe('AAAA')
  })

  it('are asked for again when the person moved to another thread before they came', async () => {
    let active = 'nod_a:t'
    let messages = [message('1', { images: [image('a.png')] })]
    const deps: MessageImageDeps = {
      fetchImage: async () => { active = 'other'; return { name: 'a.png', mimeType: 'image/png', data: 'AAAA' } },
      shown: () => ({ threadId: active, messages }),
      update: () => undefined
    }
    await hydrateMessageImages('nod_a:t', deps)
    active = 'nod_a:t'
    expect(missingImages(messages)).toHaveLength(1)
    const again: string[] = []
    await hydrateMessageImages('nod_a:t', { ...deps, fetchImage: async (_t, id) => { again.push(id); return { name: 'a.png', mimeType: 'image/png', data: 'AAAA' } } })
    expect(again).toEqual(['1'])
  })
})

describe('a long thread opened at its newest page', () => {
  beforeEach(() => {
    useAppStore.setState({ activeThreadId: 't', messages: [message('50'), message('51')], earlierByThread: { t: { before: '50', count: 49 } } })
  })

  it('leaves a change to an older, unloaded message where it is', () => {
    useAppStore.getState().updateMessage(message('10', { content: 'edited' }))
    expect(useAppStore.getState().messages.map((m) => m.id)).toEqual(['50', '51'])
    useAppStore.getState().updateMessage(message('52'))
    expect(useAppStore.getState().messages.map((m) => m.id)).toEqual(['50', '51', '52'])
  })

  it('forgets the earlier prompt when the whole transcript replaces it', () => {
    const all = Array.from({ length: 51 }, (_, at) => message(String(at + 1)))
    useAppStore.getState().applyThreadMessages({ threadId: 't', messages: all, replace: true } as never, useAppStore.getState().profileId)
    expect(useAppStore.getState().earlierByThread.t).toBeUndefined()
    expect(useAppStore.getState().messages).toHaveLength(51)
  })
})

describe('a reconnect to a long thread whose ids repeat', () => {
  it('keeps the boundary this window already paged past', () => {
    const withId = (id: string, content: string) => ({ ...message(id), content })
    useAppStore.setState({
      activeThreadId: 't',
      // The whole transcript is [a, d, x, d, y]; this window loaded back to x and keeps one message per id.
      messages: [withId('x', 'x'), withId('d', 'second'), withId('y', 'y')],
      earlierByThread: { t: { before: 'x', count: 2 } }
    })
    useAppStore.getState().applyThreadView({ threadId: 't', messages: [withId('d', 'second'), withId('y', 'y')], earlier: { before: 'd\u001f1', count: 3 } } as never)
    expect(useAppStore.getState().earlierByThread.t).toEqual({ before: 'x', count: 2 })
  })
})

describe("a turn's end in a long thread", () => {
  const initial = useAppStore.getInitialState()
  beforeEach(() => {
    useAppStore.setState({ ...initial, profileId: 'p', activeThreadId: 't', messages: [], earlierByThread: {} })
  })
  afterEach(() => { useAppStore.setState({ ...initial }) })
  // The rows the turn changed, as the service sends them, through the main process to the window.
  const turnEnd = (messages: ChatMessage[]) => {
    const presentation = new PresentationState()
    presentation.setActiveThreadId('t')
    bridgeProtocolEvent(
      { type: 'thread.messages', sequence: 1, threadId: 't', data: { messages, partial: true } } as never,
      (channel, data) => { if (channel === 'orchestrator:thread-messages') useAppStore.getState().applyThreadMessages(data as ThreadMessagesSnapshot, 'p') },
      presentation
    )
  }

  it('adds its rows to the page the window shows, which keeps "Load earlier messages"', () => {
    useAppStore.getState().applyThreadView({ threadId: 't', messages: [message('8'), message('9', { content: 'old' })], earlier: { before: '8', count: 7 } })
    turnEnd([message('9', { content: 'new' }), message('10')])
    expect(useAppStore.getState().messages.map((entry) => [entry.id, entry.content])).toEqual([['8', '8'], ['9', 'new'], ['10', '10']])
    expect(useAppStore.getState().earlierByThread.t).toEqual({ before: '8', count: 7 })
  })

  it('is not the transcript a thread being opened waits for', () => {
    useAppStore.setState({ transcriptPending: true })
    turnEnd([message('10')])
    expect(useAppStore.getState().transcriptPending).toBe(true)
  })
})
