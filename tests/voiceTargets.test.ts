import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChatMessage, BotSummary } from '../src/shared/bots/personal/chat'
import type { ChatMessage, QueuedMessage } from '../src/shared/types'
import { clearBotLiveReplies, noteBotRead, noteThreadMessage } from '../src/renderer/stores/botLiveReplies'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'
import { applyStreamedUpdates, clearAllLiveText } from '../src/renderer/stores/liveTextStore'
import { addSideThreadMessage, useSideChatsStore } from '../src/renderer/stores/sideChatsStore'
import { threadPaneStore } from '../src/renderer/stores/threadPaneStore'
import { createBotVoiceTarget } from '../src/renderer/voice/botVoiceTarget'
import { createThreadVoiceTarget } from '../src/renderer/voice/threadVoiceTarget'
import type { VoiceReply, VoiceTarget } from '../src/renderer/voice/voiceTarget'
import { AT, fakeBots, message, summary } from './renderer/fakeBotsClient'

const assistant = (id: string, turnId: string, content: string, streaming = false): ChatMessage =>
  ({ id, turnId, role: 'assistant', content, streaming, timestamp: AT })

function read(target: VoiceTarget) {
  const events: Array<VoiceReply | string> = []
  const stopReplies = target.onReply((row) => events.push(row))
  const stopEnds = target.onTurnEnd((id) => events.push(id))
  return {
    events,
    texts: () => events.map((event) => typeof event === 'string' ? `end ${event}` : event.text),
    stop: () => { stopReplies(); stopEnds() }
  }
}

afterEach(() => {
  clearAllLiveText()
  clearBotLiveReplies()
  setBotsClient(null)
  useAppStore.setState(useAppStore.getInitialState(), true)
  useBotsStore.setState(useBotsStore.getInitialState(), true)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each(['idle', 'bot-message'] as const)('matches an owner’s voice reply to the posted answer when the chat changes to %s', async (next) => {
  const idle = summary('bot', { homeThreadId: 'home', work: [] })
  const service = fakeBots({ bots: [idle] })
  setBotsClient(service.client)
  useBotsStore.setState({ profileId: 'profile', bots: [idle], drafts: { bot: 'Keep my typed draft' } })
  const send = service.client.send
  service.client.send = vi.fn(async (...args) => ({ ...await send(...args), activationId: 'run' }))
  const target = createBotVoiceTarget('bot')
  const replies = read(target)
  await target.send('Spoken question')
  expect(service.calls.find(([name]) => name === 'send')?.slice(1, 3)).toEqual(['bot', 'Spoken question'])
  expect(useBotsStore.getState().drafts.bot).toBe('Keep my typed draft')

  vi.mocked(service.client.send).mockRejectedValueOnce(new Error('Bot send was refused'))
  await expect(target.send('Unsent speech')).rejects.toThrow('Bot send was refused')
  // Refused words wait in the composer, after what is written there.
  expect(useBotsStore.getState().drafts.bot).toBe('Keep my typed draft\nUnsent speech')

  noteBotRead('bot', 'run', service.chats.bot![0]!.id)
  useBotsStore.setState({ bots: [{ ...idle, chat: { activationId: 'run' } }] })
  noteThreadMessage('home', assistant('home-reply', 'run', 'Here is', true))
  await vi.waitFor(() => expect(replies.texts()).toEqual(['Here is']))
  const [sent] = service.chats.bot
  const answered = message(sent.seq + 1, { id: 'posted', activationId: 'run', author: 'bot', kind: 'text', text: 'Here is my answer.', streamedAs: 'home-reply', replyTo: { id: sent.id, author: 'owner', text: '' } })
  useBotsStore.setState({
    bots: [next === 'idle' ? idle : { ...idle, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices' } }],
    live: { bot: { activationId: 'run' } }
  })
  expect(replies.texts()).toEqual(['Here is'])
  useBotsStore.setState({
    chats: { bot: { messages: [answered], hasMore: false, loadingOlder: false, loaded: true, stale: false, open: [] } }
  })
  expect(replies.texts()).toEqual(['Here is', 'Here is my answer.', 'end run'])
  expect(replies.events[1]).toMatchObject({ botId: 'bot', rowId: 'home-reply' })
  replies.stop()
})

it('keeps the spoken turn open when unrelated bot work fails', async () => {
  const bot = summary('bot', { chat: { activationId: 'chat' }, work: [] })
  const service = fakeBots({ bots: [bot] })
  const send = service.client.send
  service.client.send = async (...args) => ({ ...await send(...args), activationId: 'chat' })
  setBotsClient(service.client)
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const target = createBotVoiceTarget('bot')
  const ended = vi.fn()
  const stop = target.onTurnEnd(ended)
  await target.send('Keep answering this')
  const cache = useBotsStore.getState().chats.bot!
  const [spoken] = cache.messages
  const error = { text: 'A background job failed' }
  const workFailure = message(spoken.seq + 1, { id: 'work', kind: 'error', activationId: 'work-run', error })
  const queueFailure = message(spoken.seq + 2, { id: 'schedule-queue', kind: 'error', error: { ...error, lane: 'run' } })
  useBotsStore.setState({ chats: { bot: { ...cache, messages: [spoken, workFailure, queueFailure] } } })
  expect(ended).not.toHaveBeenCalled()
  const reply = message(spoken.seq + 3, { id: 'answer', kind: 'text', activationId: 'chat', text: 'Here is my answer.', replyTo: { id: spoken.id, author: 'owner', text: '' } })
  useBotsStore.setState({
    bots: [{ ...bot, chat: undefined }],
    chats: { bot: { ...cache, messages: [spoken, workFailure, queueFailure, reply] } }
  })
  expect(ended).toHaveBeenCalledExactlyOnceWith('chat', undefined)
  stop()
})

it('a bot\'s step ends the words before it, and a subagent\'s does not', async () => {
  const bot = summary('bot', { homeThreadId: 'home', chat: { activationId: 'chat' }, work: [] })
  setBotsClient(fakeBots({ bots: [bot] }).client)
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const target = createBotVoiceTarget('bot')
  const replies = read(target)
  const whole = vi.fn()
  target.onRowFinal!(whole)
  const tool = (id: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'system', kind: 'tool_call', content: '', timestamp: AT, ...more })
  noteThreadMessage('home', assistant('home-reply', 'chat', 'Looking now.', true))
  await vi.waitFor(() => expect(replies.texts()).toEqual(['Looking now.']))
  noteThreadMessage('home', tool('theirs', { activity: { parentId: 'subagent' } as never }))
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(whole).not.toHaveBeenCalled()
  noteThreadMessage('home', tool('own'))
  await vi.waitFor(() => expect(whole).toHaveBeenCalled())
  expect(whole.mock.calls).toEqual([['home-reply', 'end']])
  replies.stop()
})

it('each text is heard once: posted as its own message, also after the next one began, it is still the words that were streaming', async () => {
  const bot = summary('bot', { homeThreadId: 'home', chat: { activationId: 'chat' }, work: [] })
  setBotsClient(fakeBots({ bots: [bot] }).client)
  const show = (...messages: BotChatMessage[]) => useBotsStore.setState({ chats: { bot: { messages, hasMore: false, loadingOlder: false, loaded: true, stale: false, open: [] } } })
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const replies = read(createBotVoiceTarget('bot'))
  noteThreadMessage('home', assistant('line', 'chat', 'Looking now.', true))
  await vi.waitFor(() => expect(replies.texts()).toEqual(['Looking now.']))
  const said = message(1, { id: 'said', author: 'bot', activationId: 'chat', text: 'Looking now.', streamedAs: 'line' })
  noteThreadMessage('home', { id: 'step', role: 'system', kind: 'tool_call', content: '', timestamp: AT })
  noteThreadMessage('home', assistant('answer', 'chat', 'Two are overdue.', true))
  await vi.waitFor(() => expect(replies.texts()).toContain('Two are overdue.'))
  show(said)
  useBotsStore.setState({ bots: [{ ...bot, chat: undefined }] })
  show(said, message(2, { id: 'posted', author: 'bot', activationId: 'chat', text: 'Two are overdue.', streamedAs: 'answer' }))
  const spoken = replies.events.filter((event): event is VoiceReply => typeof event !== 'string')
  expect(spoken.map((row) => [row.rowId, row.text])).toEqual([['line', 'Looking now.'], ['answer', 'Two are overdue.']])
  expect(replies.texts().at(-1)).toBe('end chat')
  replies.stop()
})

it('emits bot turn attachments on turn end without double-counting extracted local images in live or posted text', async () => {
  const bot = summary('bot', { homeThreadId: 'home', chat: { activationId: 'chat' }, work: [] })
  const service = fakeBots({ bots: [bot] })
  setBotsClient(service.client)
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const target = createBotVoiceTarget('bot')
  const ended = vi.fn()
  const replied = vi.fn()
  const stopEnd = target.onTurnEnd(ended)
  const stopReply = target.onReply(replied)

  noteThreadMessage('home', assistant('home-reply', 'chat', 'Look at this.\n\n![shot](file:///tmp/shot.', true))
  await vi.waitFor(() => expect(replied).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'home-reply', text: 'Look at this.' })))

  noteThreadMessage('home', assistant('home-reply', 'chat', 'Look at this.\n\n![shot](file:///tmp/shot.png)\n\nHere are the details.', true))
  await vi.waitFor(() => expect(replied).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'home-reply', text: 'Look at this.\n\nHere are the details.' })))

  const reply = message(1, {
    id: 'answer',
    author: 'bot',
    kind: 'text',
    streamedAs: 'home-reply',
    activationId: 'chat',
    text: 'Look at this.\n\n![shot](file:///tmp/shot.png)\n\nHere are the details.',
    applets: [{ reference: { appletId: 'a1', revisionId: 'r1', sourceHash: 'h', title: 'Calc', description: 'calc' } }] as never
  })
  useBotsStore.setState({
    bots: [{ ...bot, chat: undefined }],
    chats: { bot: { messages: [reply], hasMore: false, loadingOlder: false, loaded: true, stale: false, open: [] } }
  })
  expect(ended).toHaveBeenCalledExactlyOnceWith('chat', undefined, { applets: ['Calc'], images: 1 })
  expect(replied).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Look at this.\n\nHere are the details.' }))
  stopEnd()
  stopReply()
})

it.each([
  ['a thread', () => {
    useAppStore.setState({ activeThreadId: 'node_pc:thread' })
    return createThreadVoiceTarget(useAppStore, 'node_pc:thread', async () => {})
  }, 'threads.noteHeard', { threadId: 'node_pc:thread' }],
  ['a bot', () => createBotVoiceTarget('bot'), 'bots.chat.heard', { botId: 'bot' }]
] as const)('tells the computer %s is on what was not heard, also once it is no longer shown', async (_where, open, method, conversation) => {
  const request = vi.fn(async () => ({}))
  vi.stubGlobal('window', { mousse: { platformRequest: { request, onEvent: () => () => {} }, queue: { onUpdated: () => () => {} } } })
  useAppStore.setState({ profileId: 'profile', messages: [], turnStates: {}, threadActivity: {} })
  const bot = summary('bot', { work: [] })
  setBotsClient(fakeBots({ bots: [bot] }).client)
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const target = open()
  const replies = read(target)
  const parts = [{ heard: 'One.', cut: 'Two.' }]
  await target.noteHeard(parts)
  useAppStore.setState({ activeThreadId: null })
  await target.noteHeard(parts)
  expect(request.mock.calls).toEqual([[method, { ...conversation, parts }], [method, { ...conversation, parts }]])
  replies.stop()
})

it('hears the answer of a thread in the side panel, while another thread is the main one', async () => {
  vi.stubGlobal('window', { mousse: { queue: { onUpdated: () => () => {} } } })
  useAppStore.setState({ profileId: 'profile', activeThreadId: 'parent', messages: [assistant('p1', 'tp', 'Of the main chat.')], turnStates: {}, threadActivity: {} })
  const show = (...messages: ChatMessage[]) => useSideChatsStore.setState({ transcripts: { helper: messages } })
  show()
  const send = vi.fn<VoiceTarget['send']>(async () => {})
  const target = createThreadVoiceTarget(threadPaneStore('helper', false), 'helper', send)
  const replies = read(target)
  expect(target.conversation()).toEqual({ threadId: 'helper' })
  await target.send('How far are you?', { requestId: 'r1' })
  expect(send).toHaveBeenCalledOnce()
  const asked: ChatMessage = { id: 'u1', role: 'user', content: 'How far are you?', turnId: 't1', timestamp: AT }
  show(asked)
  useAppStore.setState({ turnStates: { helper: { turnId: 't1', phase: 'streaming' } } as never })
  show(asked, assistant('a1', 't1', 'Half way.', true))
  expect(replies.texts()).toEqual(['Half way.'])
  show(asked, assistant('a1', 't1', 'Half way.'))
  useAppStore.setState({ turnStates: { helper: { turnId: 't1', phase: 'completed' } } as never })
  expect(target.status()).toEqual({ card: false, awaiting: false })
  replies.stop()
  useSideChatsStore.setState({ transcripts: {} })
})

it('hands on a streamed answer in the side panel once: its end never takes it back to its first words', async () => {
  vi.stubGlobal('window', { mousse: { queue: { onUpdated: () => () => {} } } })
  const asked: ChatMessage = { id: 'u1', role: 'user', content: 'How far are you?', turnId: 't1', timestamp: AT }
  useAppStore.setState({ profileId: 'profile', activeThreadId: 'parent', messages: [], turnStates: {}, threadActivity: {} })
  useSideChatsStore.setState({ transcripts: { helper: [] } })
  const target = createThreadVoiceTarget(threadPaneStore('helper', false), 'helper', async () => {})
  const replies = read(target)
  await target.send('How far are you?', { requestId: 'r1' })
  addSideThreadMessage('helper', asked)
  useAppStore.setState({ turnStates: { helper: { turnId: 't1', phase: 'streaming' } } as never })
  addSideThreadMessage('helper', assistant('a1', 't1', 'Half', true))
  applyStreamedUpdates([assistant('a1', 't1', 'Half way there.', true)], useSideChatsStore.getState().transcripts.helper!, () => {})
  addSideThreadMessage('helper', assistant('a1', 't1', 'Half way there.'))
  expect(replies.texts()).toEqual(['Half', 'Half way there.'])
  replies.stop()
  useSideChatsStore.setState({ transcripts: {} })
})

describe('a thread: one turn, one answer', () => {
  let target: VoiceTarget
  let replies: ReturnType<typeof read>
  let send: ReturnType<typeof vi.fn<VoiceTarget['send']>>
  let queueChanged: (update: { threadId: string; items: QueuedMessage[] }) => void

  const user = (id: string, content: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'user', content, timestamp: AT, ...more })
  const show = (...messages: ChatMessage[]) => useAppStore.setState({ messages })
  const running = (turnId: string, phase = 'streaming') => useAppStore.setState({ turnStates: { thread: { turnId, phase } } as never })
  const ended = (turnId: string) => useAppStore.setState({ turnStates: { thread: { turnId, phase: 'completed' } } as never })
  const queue = (...items: Array<Partial<QueuedMessage>>) => queueChanged({ threadId: 'thread', items: items.map((item) => ({ threadId: 'thread', state: 'queued', intent: 'steer', ...item }) as QueuedMessage) })

  beforeEach(() => {
    vi.stubGlobal('window', { mousse: { queue: { onUpdated: (listener: typeof queueChanged) => { queueChanged = listener; return () => {} } } } })
    useAppStore.setState({ profileId: 'profile', activeThreadId: 'thread', messages: [], turnStates: {}, threadActivity: {} })
    send = vi.fn<VoiceTarget['send']>(async () => {})
    target = createThreadVoiceTarget(useAppStore, 'thread', send)
    replies = read(target)
  })
  afterEach(() => replies.stop())

  it('words said before the first sound join the turn, and only what it writes after reading them is heard', async () => {
    const asked = user('u1', 'What is on?', { turnId: 't1' })
    await target.send('What is on?', { requestId: 'r1' })
    show(asked)
    running('t1')
    await target.send('And on Friday', { requestId: 'r2' })
    queue({ id: 'q2', content: 'And on Friday', clientRequestId: 'r2' })
    // Written without the second question, and still growing while it waits to be read.
    show(asked, assistant('a1', 't1', 'Today the', true))
    show(asked, assistant('a1', 't1', 'Today the dentist at nine.'))
    expect(replies.texts()).toEqual([])

    queue()
    const steer = user('q2', 'And on Friday', { steered: true })
    show(asked, assistant('a1', 't1', 'Today the dentist at nine.'), steer)
    show(asked, assistant('a1', 't1', 'Today the dentist at nine. Late.'), steer, assistant('a2', 't1', 'Dentist today, a film on Friday.', true))
    expect(replies.texts()).toEqual(['Dentist today, a film on Friday.'])
    show(asked, assistant('a1', 't1', 'Today the dentist at nine. Late.'), steer, assistant('a2', 't1', 'Dentist today, a film on Friday.'))
    ended('t1')
    expect(replies.texts()).toHaveLength(2)
    expect(target.status()).toEqual({ card: false, awaiting: false })
  })

  it('words said mid-reply end what was being read; an agent that takes them only at its next step lets out no half sentence of the old answer', async () => {
    const asked = user('u1', 'Tell me a story', { turnId: 't1' })
    await target.send('Tell me a story', { requestId: 'r1' })
    running('t1')
    show(asked, assistant('a1', 't1', 'Once upon a time', true))
    expect(replies.texts()).toEqual(['Once upon a time'])

    await target.send('Make it short', { requestId: 'r2' })
    queue({ id: 'q2', content: 'Make it short', clientRequestId: 'r2' })
    for (const text of ['Once upon a time there was', 'Once upon a time there was a mouse who']) show(asked, assistant('a1', 't1', text, true))
    show(asked, assistant('a1', 't1', 'Once upon a time there was a mouse who sang.'), assistant('a2', 't1', 'It sang every'))
    expect(replies.texts()).toEqual(['Once upon a time'])

    const steer = user('q2', 'Make it short', { steered: true })
    const old = [asked, assistant('a1', 't1', 'Once upon a time there was a mouse who sang.'), assistant('a2', 't1', 'It sang every night.')]
    show(...old, steer)
    show(...old, steer, assistant('a3', 't1', 'A mouse sang. The end.'))
    ended('t1')
    const heard = replies.events.filter((event) => typeof event !== 'string').map(({ text }) => text)
    expect(heard).toEqual(['Once upon a time', 'A mouse sang. The end.'])
    // The new answer is one of its own, so the session starts it afresh.
    const ids = replies.events.filter((event) => typeof event !== 'string').map(({ turnId }) => turnId)
    expect(new Set(ids).size).toBe(2)
  })

  it('the same words said again are answered by their own turn, not taken for the ones read before', async () => {
    const turn = async (n: number, answer: string, ...before: ChatMessage[]) => {
      await target.send('Go on', { requestId: `r${n}` })
      running(`t${n}`)
      const now = [...before, user(`u${n}`, 'Go on', { turnId: `t${n}` })]
      show(...now)
      show(...now, assistant(`a${n}`, `t${n}`, answer))
      ended(`t${n}`)
      return [...now, assistant(`a${n}`, `t${n}`, answer)]
    }
    const first = await turn(1, 'Page one.')
    expect(target.status().awaiting).toBe(false)
    await turn(2, 'Page two.', ...first)
    expect(replies.texts()).toEqual(['Page one.', 'end t1', 'Page two.', 'end t2'])
    expect(target.status().awaiting).toBe(false)
  })

  it('words its turn never read become the next turn, which is followed and read once', async () => {
    const asked = user('u1', 'What is on?', { turnId: 't1' })
    await target.send('What is on?', { requestId: 'r1' })
    running('t1')
    show(asked)
    await target.send('And on Friday', { requestId: 'r2' })
    queue({ id: 'q2', content: 'And on Friday', clientRequestId: 'r2' })
    const first = assistant('a1', 't1', 'The dentist at nine.')
    show(asked, first)
    ended('t1')
    // It comes back under a new id, as the queue makes it.
    queue({ id: 'q3', content: 'And on Friday', source: 'steer-late', intent: 'queue' } as Partial<QueuedMessage>)
    expect(target.status().awaiting).toBe(true)
    expect(replies.texts().filter((text) => !text.startsWith('end'))).toEqual([])

    queue()
    running('t2')
    show(asked, first, user('u2', 'And on Friday', { turnId: 't2', queueItemId: 'q3' }))
    show(asked, first, user('u2', 'And on Friday', { turnId: 't2', queueItemId: 'q3' }), assistant('a2', 't2', 'A film.'))
    ended('t2')
    expect(replies.texts().filter((text) => !text.startsWith('end'))).toEqual(['A film.'])
    expect(replies.texts().at(-1)).toBe('end t2')
    expect(target.status().awaiting).toBe(false)
  })

  it('words sent just as the turn ends get their own turn, and the finished reply is dropped', async () => {
    const asked = user('u1', 'What is on?', { turnId: 't1' })
    await target.send('What is on?', { requestId: 'r1' })
    running('t1')
    show(asked, assistant('a1', 't1', 'The dentist', true))
    const sent = Promise.withResolvers<void>()
    send.mockReturnValueOnce(sent.promise)
    const sending = target.send('Which dentist?', { requestId: 'r2' })
    show(asked, assistant('a1', 't1', 'The dentist at nine.'))
    ended('t1')
    sent.resolve()
    await sending
    running('t2')
    show(asked, assistant('a1', 't1', 'The dentist at nine.'), user('u2', 'Which dentist?', { turnId: 't2' }), assistant('a2', 't2', 'Doctor Rao.'))
    ended('t2')
    expect(replies.texts().filter((text) => !text.startsWith('end'))).toEqual(['The dentist', 'Doctor Rao.'])
  })

  it('stands at a card while a question or an approval is open, and owes the answer again once it is gone', async () => {
    await target.send('Book it', { requestId: 'r1' })
    running('t1')
    show(user('u1', 'Book it', { turnId: 't1' }))
    expect(target.status()).toEqual({ card: false, awaiting: true })
    running('t1', 'awaiting_input')
    expect(target.status()).toMatchObject({ card: true })
    running('t1')
    expect(target.status()).toEqual({ card: false, awaiting: true })
  })

  it('says why an answer will not come soon: a usage limit, the queue after a moment, a computer that is offline', async () => {
    vi.useFakeTimers()
    const stalled = vi.fn()
    const stop = target.onStatus(() => stalled(target.status().stalled))
    await target.send('What is on?', { requestId: 'r1' })
    show(user('u1', 'What is on?', { turnId: 't1' }))
    running('t1', 'paused')
    expect(target.status().stalled).toBe('paused')
    running('t1')
    expect(target.status().stalled).toBeUndefined()
    useAppStore.setState({ threads: [{ id: 'thread', offline: true }] as never })
    expect(target.status().stalled).toBe('offline')
    useAppStore.setState({ threads: [{ id: 'thread' }] as never })
    ended('t1')

    await target.send('Next', { requestId: 'r2' })
    queue({ id: 'q2', content: 'Next', clientRequestId: 'r2', intent: 'queue' })
    expect(target.status().stalled).toBeUndefined()
    vi.advanceTimersByTime(4_000)
    expect(target.status().stalled).toBe('queued')
    expect(stalled).toHaveBeenLastCalledWith('queued')
    stop()
  })

  it('stops waiting for a turn that never comes', async () => {
    vi.useFakeTimers()
    await target.send('Hello?', { requestId: 'r1' })
    expect(target.status().awaiting).toBe(true)
    vi.advanceTimersByTime(10_000)
    expect(target.status().awaiting).toBe(false)
  })
})

describe('a bot: one turn, one answer', () => {
  let service: ReturnType<typeof fakeBots>
  let target: VoiceTarget
  let replies: ReturnType<typeof read>
  let joins: string
  const idle = summary('bot', { homeThreadId: 'home', work: [] })

  const chat = (activationId: string | null, more: Partial<BotSummary> = {}) =>
    useBotsStore.setState({ bots: [{ ...idle, ...(activationId ? { chat: { activationId } } : {}), ...more }] })
  const rows = () => useBotsStore.getState().chats.bot!.messages
  const put = (messages: BotChatMessage[], open: BotChatMessage[] = []) =>
    useBotsStore.setState({ chats: { bot: { messages, hasMore: false, loadingOlder: false, loaded: true, stale: false, open } } })
  const post = (activationId: string, text: string, more: Partial<BotChatMessage> = {}) =>
    put([...rows(), message((rows().at(-1)?.seq ?? 0) + 1, { id: `p${rows().length}`, author: 'bot', kind: 'text', activationId, text, ...more })])
  /** The bot's reply as its home thread writes it, shown at the next frame. */
  const writes = async (id: string, turn: string, text: string) => {
    noteThreadMessage('home', assistant(id, turn, text, true))
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  /** The owner's newest message, or one before it (`back`). */
  const asked = (back = 0) => rows().filter((row) => row.author === 'owner').at(-1 - back)!.id
  const reads = (turn: string) => noteBotRead('bot', turn, asked())
  const answers = (id: string) => ({ replyTo: { id, author: 'owner' as const, text: '' } })
  const heard = () => replies.texts().filter((text) => !text.startsWith('end'))

  beforeEach(() => {
    service = fakeBots({ bots: [idle] })
    const send = service.client.send
    joins = 'run-1'
    service.client.send = vi.fn(async (...args) => ({ ...await send(...args), activationId: joins }))
    setBotsClient(service.client)
    useBotsStore.setState({ profileId: 'profile', bots: [idle] })
    target = createBotVoiceTarget('bot')
    replies = read(target)
  })
  afterEach(() => replies.stop())

  it('words that join the running turn are answered by what it writes after it read them, from its first words', async () => {
    await target.send('Tell me a story')
    reads('run-1')
    chat('run-1')
    await writes('h1', 'run-1', 'Once upon a time')
    expect(heard()).toEqual(['Once upon a time'])
    await target.send('Make it short')
    await writes('h1', 'run-1', 'Once upon a time there was a mouse.')
    post('run-1', 'Once upon a time there was a mouse.', { streamedAs: 'h1', ...answers(asked(1)) })
    expect(heard()).toEqual(['Once upon a time'])

    reads('run-1')
    await writes('h2', 'run-1', 'A mouse')
    expect(heard()).toEqual(['Once upon a time', 'A mouse'])
    post('run-1', 'A mouse sang.', { streamedAs: 'h2', ...answers(asked()) })
    chat(null)
    expect(heard()).toEqual(['Once upon a time', 'A mouse', 'A mouse sang.'])
    expect(target.status().awaiting).toBe(false)
  })

  it('an answer to what was said before, posted late, is never heard as the new one', async () => {
    await target.send('Tell me a story')
    reads('run-1')
    chat('run-1')
    const first = asked()
    await target.send('Make it short')
    reads('run-1')
    post('run-1', 'Once upon a time there was a mouse.', answers(first))
    expect(heard()).toEqual([])
    post('run-1', 'A mouse sang.', answers(asked()))
    expect(heard()).toEqual(['A mouse sang.'])
  })

  it('a turn that read the words and says nothing leaves nothing awaited', async () => {
    await target.send('Thanks')
    reads('run-1')
    chat('run-1')
    expect(target.status().awaiting).toBe(true)
    chat(null)
    expect(target.status().awaiting).toBe(false)
  })

  it('one that reads a second message is over too when it says nothing more', async () => {
    await target.send('Thanks')
    reads('run-1')
    chat('run-1')
    await target.send('Bye')
    reads('run-1')
    chat(null)
    expect(target.status().awaiting).toBe(false)
  })

  it('a plain No is heard, though it could begin the line a runtime adds itself', async () => {
    await target.send('Is it raining?')
    reads('run-1')
    chat('run-1')
    noteThreadMessage('home', assistant('h1', 'run-1', 'No', true))
    post('run-1', 'No', { streamedAs: 'h1', ...answers(asked()) })
    expect(heard()).toEqual(['No'])
  })

  it('words the turn never read are answered by the turn they move to', async () => {
    await target.send('Tell me a story')
    reads('run-1')
    chat('run-1')
    await writes('h1', 'run-1', 'Once upon')
    await target.send('Make it short')
    post('run-1', 'Once upon a time there was a mouse.', { streamedAs: 'h1', ...answers(asked(1)) })
    chat(null)
    expect(heard()).toEqual(['Once upon'])
    expect(target.status().awaiting).toBe(true)
    reads('run-2')
    chat('run-2')
    post('run-2', 'A mouse sang.', answers(asked()))
    chat(null)
    expect(heard()).toEqual(['Once upon', 'A mouse sang.'])
  })

  it('stands at the chat\'s own question; words said over it are answered by their own turn, not by the answer\'s', async () => {
    const question = message(5, { id: 'ask', author: 'bot', kind: 'text', activationId: 'run-0', text: 'Which flat?', question: { questionId: 'q', choices: [], other: true, status: 'open' } })
    put([question], [question])
    expect(target.status().card).toBe(true)
    joins = 'run-held'
    await target.send('Also check the parking')
    put(rows().map((row) => row.author === 'owner' ? { ...row, waitsForAnswer: true } : row), [question])
    // The tapped answer's turn.
    put(rows().map((row) => row.id === 'ask' ? { ...row, question: { ...row.question!, status: 'answered' } } : row))
    chat('run-tap')
    expect(target.status()).toMatchObject({ card: false, awaiting: true })
    post('run-tap', 'Booked flat B.')
    expect(heard()).toEqual(['Which flat?'])

    put(rows().map(({ waitsForAnswer: _, ...row }) => row))
    reads('run-held')
    chat('run-held')
    post('run-held', 'There is parking.', answers(asked()))
    chat(null)
    expect(heard()).toEqual(['Which flat?', 'There is parking.'])
  })

  it('a card of its background work, or one passed on from a thread, holds nothing', () => {
    const question = { questionId: 'q', choices: [], other: true, status: 'open' as const }
    const work = message(5, { id: 'w', author: 'bot', kind: 'text', activationId: 'job', question: { ...question, work: true } })
    const thread = message(6, { id: 't', author: 'bot', kind: 'text', activationId: 'x', question: { ...question, thread: { threadId: 'th', title: 'T' } } })
    const ask = message(7, { id: 'a', author: 'bot', kind: 'text', activationId: 'job', ask: { askId: 'a', title: 'use the browser', note: '', status: 'open' } as never })
    put([work, thread, ask], [work, thread, ask])
    expect(target.status().card).toBe(false)
    const mine = message(4, { id: 'm', author: 'owner', kind: 'text', activationId: 'job' })
    put([mine, work, thread, ask], [work, thread, ask])
    expect(target.status().card).toBe(true)
  })

  it('says it is paused or offline while an answer is owed', async () => {
    await target.send('What is on?')
    chat(null, { state: 'paused' })
    expect(target.status().stalled).toBe('paused')
    chat('run-1', { lives: { node: 'n', name: 'Mac', offline: true } })
    expect(target.status().stalled).toBe('offline')
    chat('run-1')
    expect(target.status().stalled).toBeUndefined()
  })
})

it('words that waited go as they are written when they go, and those that did not go as given', async () => {
  vi.stubGlobal('window', { mousse: { queue: { onUpdated: () => () => {} } } })
  useAppStore.setState({ profileId: 'profile', activeThreadId: 'thread', messages: [] })
  const send = vi.fn<VoiceTarget['send']>(async () => {})
  const target = createThreadVoiceTarget(useAppStore, 'thread', send)
  const waits = Promise.withResolvers<void>()
  let name = 'Mousse'
  const write = () => `Open ${name}`
  const sent = target.send(write(), { requestId: 'a', after: waits.promise, write })
  name = 'moose'
  waits.resolve()
  await sent
  await target.send('Open Mousse', { requestId: 'b', write })
  expect(send.mock.calls.map(([text]) => text)).toEqual(['Open moose', 'Open Mousse'])
})

describe('words refused after they held an answer back', () => {
  it.each([
    { late: 'before its turn ends', steps: ['row', 'end', 'refuse'], ends: ['t1', 't1'] },
    { late: 'after its turn ended', steps: ['end', 'row', 'refuse'], ends: ['t1', 't1'] },
    { late: 'only after the refusal', steps: ['end', 'refuse', 'row'], ends: ['t1', 't1', 't1'] },
    { late: 'after a turn that ended before the words', steps: ['row', 'refuse'], endedBefore: true, ends: ['t1', 't1'] }
  ])('hand on the answer once: written $late', async ({ steps, endedBefore, ends }) => {
    const first: ChatMessage = { id: 'u1', turnId: 't1', role: 'user', content: 'One.', timestamp: AT }
    const turn = (phase: string) => useAppStore.setState({ turnStates: { thread: { turnId: 't1', phase } } as never })
    vi.stubGlobal('window', { mousse: { queue: { onUpdated: () => () => {} } } })
    useAppStore.setState({ profileId: 'profile', activeThreadId: 'thread', messages: [] })
    const send = vi.fn<VoiceTarget['send']>(async () => {})
    const target = createThreadVoiceTarget(useAppStore, 'thread', send)
    const replies = read(target)
    await target.send('One.')
    turn('streaming')
    useAppStore.setState({ messages: [first] })
    if (endedBefore) turn('completed')

    const held = Promise.withResolvers<void>()
    const refused = expect(target.send('Two.', { after: held.promise })).rejects.toThrow('Busy')
    send.mockRejectedValueOnce(new Error('Busy'))
    for (const step of steps) {
      if (step === 'row') useAppStore.setState({ messages: [first, assistant('a1', 't1', 'The first answer.')] })
      else if (step === 'end') turn('completed')
      else {
        expect(replies.texts().filter((text) => !text.startsWith('end'))).toEqual([])
        held.resolve()
        await refused
      }
    }
    expect(replies.texts().filter((text) => !text.startsWith('end'))).toEqual(['The first answer.'])
    expect(replies.texts().at(-1)).toBe('end t1')
    expect(replies.texts().filter((text) => text.startsWith('end'))).toEqual(ends.map((id) => `end ${id}`))
    expect(target.status().awaiting).toBe(false)
    replies.stop()
  })
})
