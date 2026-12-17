// @vitest-environment jsdom
/**
 * A bot chat message sent from this window always settles: its answer may be lost with the window's connection to the
 * service (an update or a restart in between), yet the bubble never stays "on its way" for good, and sending again never
 * saves it twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { fakeBots, installPreload, message, summary } from './fakeBotsClient'

const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { BOT_SEND_ATTEMPT_MS, BOT_SEND_LIMIT_MS } = await import('../../src/renderer/stores/botSendRetry')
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
