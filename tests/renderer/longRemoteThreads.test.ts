import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hydrateMessageImages, resetMessageImageRequests, type MessageImageDeps } from '../../src/renderer/lib/messageImages'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage, ThreadMessagesSnapshot } from '../../src/shared/types'
import { bridgeProtocolEvent } from '../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../src/main/mms/PresentationState'
import { messagesBefore } from '../../src/mms/protocol/transcriptPaging'

const message = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'user', content: id, timestamp: `2026-10-27T10:00:${id.padStart(2, '0').slice(-2)}Z`, ...patch }) as ChatMessage
const image = (name: string, data?: string) => ({ name, mimeType: 'image/png', ...(data ? { data } : {}) })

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

  it('puts a page of older messages in front, once each, and records what is still left', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', '8', [message('5'), message('6'), message('7'), message('8')], { before: '5', count: 4 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['5', '6', '7', '8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '5', count: 4 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', '5', [message('1'), message('2'), message('3'), message('4')], undefined)
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toBeUndefined()
  })

  it('leaves no hole between the copy of an earlier visit and a newest page that begins after it', () => {
    view([message('1'), message('2')])
    // Back in the thread: 3 to 6 came meanwhile, and the view brings only the newest page. 9 and a prompt sent from here are newer.
    const sent = message('optimistic:a', { role: 'user', timestamp: '2026-10-27T10:59:00Z' })
    useAppStore.setState((s) => ({ messages: [...s.messages, message('9'), sent] }))
    view([message('7'), message('8')], { before: '7', count: 6 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['7', '8', '9', 'optimistic:a'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '7', count: 6 })
    // A page that begins at a row the window holds joins on to it: nothing goes.
    view([message('8'), message('9')], { before: '8', count: 7 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['7', '8', '9', 'optimistic:a'])
  })

  it('reaches every message again when a newest page begins after the rows being read, whatever changed in them', () => {
    const all = ['1', '2', '3', '4', '6', '7', '8'].map((id) => message(id))
    view([message('3'), message('4'), message('5')], { before: '3', count: 2 })
    // A turn's change brings an older row, and 5 was taken back without this window hearing of it: counting rows adds up.
    useAppStore.setState((s) => ({ messages: [message('2'), ...s.messages] }))
    view(all.slice(5), { before: '7', count: 5 })
    for (let left = useAppStore.getState().earlierByThread['nod_a:t']; left; left = useAppStore.getState().earlierByThread['nod_a:t']) {
      const page = messagesBefore(all, left.before, 2, 1_000_000)!
      useAppStore.getState().applyEarlierMessages('nod_a:t', left.before, page.messages, page.earlier)
    }
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(all.map((entry) => entry.id))
  })

  it('drops an older page that comes in after the transcript moved on, so nothing between them is lost', () => {
    view([message('3'), message('4')], { before: '3', count: 2 })
    view([message('7'), message('8')], { before: '7', count: 6 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', '3', [message('1'), message('2')], undefined)
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['7', '8'])
    expect(useAppStore.getState().earlierByThread['nod_a:t']).toEqual({ before: '7', count: 6 })
  })

  it('drops a page for a thread that is no longer in view, so it is loaded again when the thread is', () => {
    view([message('8'), message('9')])
    useAppStore.setState((s) => ({ earlierByThread: { ...s.earlierByThread, 'nod_b:t': { before: '2', count: 3 } } }))
    useAppStore.getState().applyEarlierMessages('nod_b:t', '2', [message('1')], { before: '1', count: 2 })
    expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['8', '9'])
    expect(useAppStore.getState().earlierByThread['nod_b:t']).toEqual({ before: '2', count: 3 })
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
    useAppStore.getState().applyEarlierMessages('nod_a:t', '8', [message('5'), message('6'), message('7')], { before: '5', count: 4 })
    resync([message('8'), message('9'), message('10')], { before: '8', count: 7 })
    expect(shown()).toEqual(['5', '6', '7', '8', '9', '10'])
    expect(prompt()).toEqual({ before: '5', count: 4 })
  })

  it('keeps no loaded page when the replacement does not start where they end (an undo removed it)', () => {
    view([message('8'), message('9')], { before: '8', count: 7 })
    useAppStore.getState().applyEarlierMessages('nod_a:t', '8', [message('5'), message('6'), message('7')], { before: '5', count: 4 })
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
})
