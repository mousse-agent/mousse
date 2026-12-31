// @vitest-environment jsdom
/**
 * A bot chat message sent from this window always settles: its answer may be lost with the window's connection to the
 * service (an update or a restart in between), yet the bubble never stays "on its way" for good, and sending again never
 * saves it twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatMessage, BotChatQuote } from '../../src/shared/bots/personal/chat'
import { fakeBots, installPreload, message, summary } from './fakeBotsClient'

const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { BOT_SEND_ATTEMPT_MS, BOT_SEND_LIMIT_MS } = await import('../../src/renderer/stores/botSendRetry')
const { registerQuote } = await import('../../src/renderer/lib/composerQuotes')
const botsInitial = useBotsStore.getInitialState()

afterEach(() => {
  vi.useRealTimers()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
})

async function openChat() {
  const fake = fakeBots({ bots: [summary('loki')], chats: { loki: [message(1)] } })
  installPreload(fake)
  setBotsClient(fake.client)
  useBotsStore.getState().activate('p1')
  await useBotsStore.getState().loadChat('loki')
  return fake
}

/** A send the service saved, whose answer never reaches this window. */
function answerLost(fake: ReturnType<typeof fakeBots>) {
  const saved: BotChatMessage[] = []
  vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
    fake.calls.push(['send', botId, text, clientRequestId])
    if (!saved.some((row) => row.clientRequestId === clientRequestId)) {
      const row = message(900 + saved.length, { id: `saved-${saved.length}`, author: 'owner', text, clientRequestId })
      saved.push(row)
      fake.chats[botId] = [...(fake.chats[botId] ?? []), row]
    }
    return new Promise<BotChatMessage>(() => undefined)
  })
  return saved
}

const pendingOf = () => useBotsStore.getState().pending.loki ?? []
const ownerRows = () => (useBotsStore.getState().chats.loki?.messages ?? []).filter((row) => row.author === 'owner')

describe('a bot chat send whose answer is lost', () => {
  it('settles once the chat, read again after the connection came back, shows it saved: once, under its saved id', async () => {
    const fake = await openChat()
    answerLost(fake)
    useBotsStore.getState().setDraft('loki', 'there can be a more subtle state')
    void useBotsStore.getState().send('loki')
    await vi.waitFor(() => expect(pendingOf()).toHaveLength(1))

    // The window's connection to the service is opened again: the chat is read again, and shows the message saved.
    fake.emit.reread()
    await vi.waitFor(() => expect(pendingOf()).toEqual([]))
    expect(ownerRows().map((row) => row.id)).toEqual(['saved-0'])
  })

  it('is sent again with the same request id while no answer comes, and the first answer ends it', async () => {
    vi.useFakeTimers()
    const fake = await openChat()
    let answer: ((row: BotChatMessage) => void) | undefined
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      // The first attempt is lost on the way; the second is answered, with the row the service saved once.
      return fake.calls.filter(([name]) => name === 'send').length === 1
        ? new Promise<BotChatMessage>(() => undefined)
        : new Promise<BotChatMessage>((resolve) => { answer = resolve })
    })
    useBotsStore.getState().setDraft('loki', 'hello')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(0)
    expect(pendingOf()).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(BOT_SEND_ATTEMPT_MS)
    const sends = fake.calls.filter(([name]) => name === 'send')
    expect(sends).toHaveLength(2)
    expect(sends[1]![3]).toBe(sends[0]![3])

    answer!(message(950, { id: 'srv-950', author: 'owner', text: 'hello', clientRequestId: sends[0]![3] as string }))
    await vi.advanceTimersByTimeAsync(0)
    expect(pendingOf()).toEqual([])
    expect(ownerRows().map((row) => row.id)).toEqual(['srv-950'])
  })

  it('never stays on its way past the limit: it shows as not sent, and Retry sends it with the same request id', async () => {
    vi.useFakeTimers()
    const fake = await openChat()
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return new Promise<BotChatMessage>(() => undefined)
    })
    useBotsStore.getState().setDraft('loki', 'hello')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(BOT_SEND_LIMIT_MS + 1)

    const [bubble] = pendingOf()
    expect(bubble).toBeDefined()
    expect(useBotsStore.getState().unsent[bubble!.id]).toBe(true)
    // The words stay in their bubble, not back in the composer as a second copy.
    expect(useBotsStore.getState().drafts.loki ?? '').toBe('')

    const first = fake.calls.filter(([name]) => name === 'send')[0]![3]
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return Promise.resolve(message(960, { id: 'srv-960', author: 'owner', text, clientRequestId }))
    })
    void useBotsStore.getState().retryUnsent('loki', bubble!.id)
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.calls.filter(([name]) => name === 'send').at(-1)![3]).toBe(first)
    expect(pendingOf()).toEqual([])
    expect(useBotsStore.getState().unsent[bubble!.id]).toBeUndefined()
    expect(ownerRows().map((row) => row.id)).toEqual(['srv-960'])
  })

  it('a refusal by the service ends it at once, with the words back in the composer', async () => {
    const fake = await openChat()
    vi.mocked(fake.client.send).mockImplementation(() => Promise.reject(Object.assign(new Error('This bot is moving to another computer.'), { code: 'transfer_in_progress' })))
    useBotsStore.getState().setDraft('loki', 'hello')
    await useBotsStore.getState().send('loki')
    expect(pendingOf()).toEqual([])
    expect(useBotsStore.getState().drafts.loki).toBe('hello')
    expect(useBotsStore.getState().error).toContain('moving')
  })
})

describe('sending again with the same request id', () => {
  it('waits for the first attempt while another computer answers the second as not known yet, and the first answer ends it', async () => {
    vi.useFakeTimers()
    const fake = await openChat()
    let first: ((row: BotChatMessage) => void) | undefined
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      // A bot of another computer: the first attempt is slow; that computer answers any other with the same id as
      // not known yet, while the first still runs.
      return fake.calls.filter(([name]) => name === 'send').length === 1
        ? new Promise<BotChatMessage>((resolve) => { first = resolve })
        : Promise.reject(Object.assign(new Error('The outcome is not known yet.'), { code: 'outcome_uncertain' }))
    })
    useBotsStore.getState().setDraft('loki', 'slow one')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(BOT_SEND_ATTEMPT_MS + 1_000)
    const [bubble] = pendingOf()
    expect(bubble).toBeDefined()
    expect(useBotsStore.getState().unsent[bubble!.id]).toBeUndefined()

    const key = fake.calls.find(([name]) => name === 'send')![3] as string
    first!(message(970, { id: 'srv-970', author: 'owner', text: 'slow one', clientRequestId: key }))
    await vi.advanceTimersByTimeAsync(0)
    expect(pendingOf()).toEqual([])
    expect(ownerRows().map((row) => row.id)).toEqual(['srv-970'])
  })

  it('reuses the request id only for the same words to the same quoted message', async () => {
    const fake = await openChat()
    const refused = () => Promise.reject(Object.assign(new Error('This bot is moving to another computer.'), { code: 'transfer_in_progress' }))
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return refused()
    })
    const keys = () => fake.calls.filter(([name]) => name === 'send').map((call) => call[3])
    const sendAgain = async (quote?: { id: string; author: 'bot'; text: string }) => {
      useBotsStore.getState().setReplyingTo('loki', quote ?? null)
      useBotsStore.getState().setDraft('loki', 'same words')
      await useBotsStore.getState().send('loki')
    }
    const first = { id: 'm1', author: 'bot' as const, text: 'Message 1' }
    await sendAgain(first)
    await sendAgain(first)
    // The same words to another message, or with the quote cleared, are another message.
    await sendAgain({ id: 'm0', author: 'bot', text: 'Older' })
    await sendAgain()
    const [a, b, c, d] = keys()
    expect(b).toBe(a)
    expect(new Set([a, c, d]).size).toBe(3)
  })

  it('reuses it with the places of its quotes, and not once the same words are quoted from another place', async () => {
    const fake = await openChat()
    const sends: Array<{ key: string; quotes?: unknown }> = []
    vi.mocked(fake.client.send).mockImplementation((_botId, _text, clientRequestId, _files, _replyTo, options) => {
      sends.push({ key: clientRequestId!, quotes: options?.quotes })
      return Promise.reject(Object.assign(new Error('This bot is moving to another computer.'), { code: 'transfer_in_progress' }))
    })
    const place = (start: number) => ({ messageId: 'm1', part: 0, start, end: start + 15, before: '', after: '' })
    useBotsStore.getState().setDraft('loki', `${registerQuote('retry the build', false, place(4), 'loki')} why?`)
    await useBotsStore.getState().send('loki')
    // Given back as text: sent as it is, it is the same message.
    expect(useBotsStore.getState().drafts.loki).toBe('> retry the build\n\nwhy?')
    await useBotsStore.getState().send('loki')
    // The text deleted, and the same words quoted from another place.
    useBotsStore.getState().setDraft('loki', `${registerQuote('retry the build', false, place(90), 'loki')} why?`)
    await useBotsStore.getState().send('loki')
    expect(sends.map(({ quotes }) => quotes)).toEqual([[{ quote: 0, ...place(4) }], [{ quote: 0, ...place(4) }], [{ quote: 0, ...place(90) }]])
    expect(sends[1]!.key).toBe(sends[0]!.key)
    expect(sends[2]!.key).not.toBe(sends[0]!.key)
    // Deleted once more, and the same words typed by hand: from nowhere.
    useBotsStore.getState().setDraft('loki', '')
    useBotsStore.getState().setDraft('loki', '> retry the build\n\nwhy?')
    await useBotsStore.getState().send('loki')
    expect(sends[3]!.quotes).toBeUndefined()
  })

  it('never starts a message with files again while an attempt is still going up; only after one failed', async () => {
    vi.useFakeTimers()
    const fake = await openChat()
    let fail: ((error: Error) => void) | undefined
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return new Promise<BotChatMessage>((_resolve, reject) => { fail = reject })
    })
    useBotsStore.setState({ attachments: { loki: [{ id: 'f1', file: new File(['x'], 'notes.txt') }] } } as never)
    useBotsStore.getState().setDraft('loki', 'with a file')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(BOT_SEND_ATTEMPT_MS * 3)
    expect(fake.calls.filter(([name]) => name === 'send')).toHaveLength(1)

    fail!(Object.assign(new Error('Connection closed'), { code: 'service_connection_lost' }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fake.calls.filter(([name]) => name === 'send')).toHaveLength(2)
  })
})

describe('a message shown as not sent', () => {
  async function notSent(quote?: BotChatQuote) {
    vi.useFakeTimers()
    const fake = await openChat()
    if (quote) useBotsStore.getState().setReplyingTo('loki', quote)
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return new Promise<BotChatMessage>(() => undefined)
    })
    useBotsStore.getState().setDraft('loki', 'hello')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(BOT_SEND_LIMIT_MS + 1)
    const [bubble] = pendingOf()
    expect(useBotsStore.getState().unsent[bubble!.id]).toBe(true)
    return { fake, bubble: bubble! }
  }

  it('sends once on a double click of Retry', async () => {
    const { fake, bubble } = await notSent()
    const before = fake.calls.filter(([name]) => name === 'send').length
    void useBotsStore.getState().retryUnsent('loki', bubble.id)
    void useBotsStore.getState().retryUnsent('loki', bubble.id)
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.calls.filter(([name]) => name === 'send').length - before).toBe(1)
  })

  it('a refused Retry puts its quote back in the composer, unless another was picked since', async () => {
    const quote = { id: 'm1', author: 'bot' as const, text: 'Message 1' }
    const refuseRetry = async (fake: ReturnType<typeof fakeBots>, bubbleId: string) => {
      vi.mocked(fake.client.send).mockImplementation(() => Promise.reject(Object.assign(new Error('This bot is moving to another computer.'), { code: 'transfer_in_progress' })))
      void useBotsStore.getState().retryUnsent('loki', bubbleId)
      await vi.advanceTimersByTimeAsync(0)
    }
    const { fake, bubble } = await notSent(quote)
    expect(bubble.replyTo).toEqual(quote)
    expect(useBotsStore.getState().replyingTo.loki).toBeUndefined()
    await refuseRetry(fake, bubble.id)
    expect(pendingOf()).toEqual([])
    expect(useBotsStore.getState().drafts.loki).toBe('hello')
    expect(useBotsStore.getState().replyingTo.loki).toEqual(quote)

    // A quote picked while the bubble waited stays.
    useBotsStore.setState(botsInitial)
    const again = await notSent(quote)
    const newer = { id: 'm2', author: 'bot' as const, text: 'Newer' }
    useBotsStore.getState().setReplyingTo('loki', newer)
    await refuseRetry(again.fake, again.bubble.id)
    expect(useBotsStore.getState().replyingTo.loki).toEqual(newer)
  })

  it('lets go of the pictures it showed once the chat shows it saved (a guard: the saved copy takes them or they go)', async () => {
    vi.useFakeTimers()
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const fake = await openChat()
    // Every attempt is lost on the way (one with files is sent again only after a failure).
    vi.mocked(fake.client.send).mockImplementation((botId, text, clientRequestId) => {
      fake.calls.push(['send', botId, text, clientRequestId])
      return Promise.reject(Object.assign(new Error('Connection closed'), { code: 'service_connection_lost' }))
    })
    useBotsStore.setState({ attachments: { loki: [{ id: 'f1', file: new File(['x'], 'image-1.png', { type: 'image/png' }), previewUrl: 'blob:preview-1' }] } } as never)
    useBotsStore.getState().setDraft('loki', 'a picture')
    void useBotsStore.getState().send('loki')
    await vi.advanceTimersByTimeAsync(BOT_SEND_LIMIT_MS + 1)
    const [bubble] = pendingOf()
    expect(useBotsStore.getState().unsent[bubble!.id]).toBe(true)

    // It turns out saved (no copy of the picture came with it): the bubble goes, and so does its preview.
    const key = fake.calls.find(([name]) => name === 'send')![3] as string
    fake.emit.message('loki', message(980, { id: 'srv-980', author: 'owner', text: 'a picture', clientRequestId: key }))
    await vi.advanceTimersByTimeAsync(0)
    expect(pendingOf()).toEqual([])
    expect(revoke).toHaveBeenCalledWith('blob:preview-1')
    revoke.mockRestore()
  })
})
