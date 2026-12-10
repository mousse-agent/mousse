import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, TurnState } from '../src/shared/types'
import { clearBotLiveReplies, noteThreadMessage } from '../src/renderer/stores/botLiveReplies'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'
import { applyStreamedUpdates, clearAllLiveText } from '../src/renderer/stores/liveTextStore'
import { createBotVoiceTarget } from '../src/renderer/voice/botVoiceTarget'
import { createQuickChatVoiceTarget, createThreadVoiceTarget, type VoiceThreadSnapshot } from '../src/renderer/voice/threadVoiceTarget'
import type { VoiceReply, VoiceTarget } from '../src/renderer/voice/voiceTarget'
import { withVoiceToast } from '../src/renderer/pill/pillBotVoice'
import { AT, fakeBots, message, summary } from './renderer/fakeBotsClient'

const assistant = (id: string, turnId: string, content: string, streaming = false): ChatMessage =>
  ({ id, turnId, role: 'assistant', content, streaming, timestamp: AT })
const turn = (id: string, phase: TurnState['phase']): TurnState =>
  ({ threadId: 'thread', turnId: id, phase, updatedAt: AT })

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
})

it('uses the thread Send callback and observes both the live overlay and the final transcript', async () => {
  const old = assistant('old', 'previous', 'Old answer.')
  useAppStore.setState({ activeThreadId: 'thread', messages: [old] })
  const send = vi.fn(async () => {})
  const target = createThreadVoiceTarget('thread', send)
  const replies = read(target)
  await target.send('A new question', { spoken: true })
  expect(send).toHaveBeenCalledWith('A new question', { spoken: true })

  const draft = assistant('answer', 'new', 'First', true)
  useAppStore.setState({ turnStates: { thread: turn('new', 'streaming') }, messages: [old, draft] })
  applyStreamedUpdates([{ ...draft, content: 'First sentence.' }], [old, draft], () => {
    throw new Error('The incremental update should only reach the live overlay')
  })
  const tool: ChatMessage = { ...assistant('tool', 'new', 'Tool payload'), kind: 'tool_call' }
  const last = assistant('last', 'new', 'The end.')
  useAppStore.setState({
    messages: [old, { ...draft, content: 'First sentence.', streaming: false }, tool, last],
    turnStates: { thread: turn('new', 'completed') }
  })
  expect(replies.texts()).toEqual(['First', 'First sentence.', '', 'The end.', 'end new'])
  expect(replies.events[2]).toMatchObject({ kind: 'tool' })
  replies.stop()
  useAppStore.setState({ activeThreadId: 'elsewhere', messages: [assistant('ignored', 'future', 'After voice chat ended.')] })
  await expect(target.send('Do not send this to the other thread')).rejects.toThrow('conversation was closed')
  expect(send).toHaveBeenCalledOnce()
  expect(replies.events).toHaveLength(5)
})

it('starts Quick chat on the first send and ends even a turn with no reply text', async () => {
  let snapshot: VoiceThreadSnapshot = { threadId: null, messages: [] }
  let notify: (() => void) | undefined
  const send = vi.fn(async () => {
    snapshot = { threadId: 'quick', messages: [], turn: turn('quick-run', 'thinking') }
    notify?.()
  })
  const target = createQuickChatVoiceTarget(send, {
    getSnapshot: () => snapshot,
    subscribe: (refresh) => { notify = refresh; return () => { notify = undefined } }
  })
  const replies = read(target)
  expect(snapshot.threadId).toBeNull()
  await target.send('First Quick chat message', { spoken: true })
  expect(send).toHaveBeenCalledWith('First Quick chat message', { spoken: true })
  snapshot = { ...snapshot, turn: turn('quick-run', 'completed') }
  notify?.()
  expect(replies.texts()).toEqual(['end quick-run'])
  snapshot = { ...snapshot, turn: turn('failed-too-fast', 'failed') }
  notify?.()
  expect(replies.texts()).toEqual(['end quick-run', 'end failed-too-fast'])
  replies.stop()
})

describe('a reply that lands after its turn settled', () => {
  const old = assistant('old', 'previous', 'Old answer.')
  function open(settled = 'previous') {
    useAppStore.setState({ activeThreadId: 'thread', messages: [old], turnStates: { thread: turn(settled, 'completed') } })
    return read(createThreadVoiceTarget('thread', async () => {}))
  }
  const settle = (id: string) => {
    useAppStore.setState({ turnStates: { thread: turn(id, 'thinking') } })
    useAppStore.setState({ turnStates: { thread: turn(id, 'completed') } })
  }

  it('is spoken once and ends its turn again; later edits stay quiet', () => {
    const replies = open()
    settle('fast')
    expect(replies.texts()).toEqual(['end fast'])
    const answer = assistant('answer', 'fast', 'Here is a reply.')
    useAppStore.setState({ messages: [old, answer] })
    expect(replies.texts()).toEqual(['end fast', 'Here is a reply.', 'end fast'])
    useAppStore.setState({ messages: [old, { ...answer, content: 'Here is a reply, edited.' }] })
    useAppStore.setState({ messages: [old, { ...answer, content: 'Here is a reply, edited.' }, assistant('more', 'fast', 'More.')] })
    expect(replies.texts()).toEqual(['end fast', 'Here is a reply.', 'end fast'])
    replies.stop()
  })

  it('is dropped once a newer turn started', () => {
    const replies = open()
    settle('fast')
    useAppStore.setState({ turnStates: { thread: turn('next', 'thinking') } })
    useAppStore.setState({ messages: [old, assistant('answer', 'fast', 'Stale reply.')] })
    expect(replies.texts()).toEqual(['end fast'])
    replies.stop()
  })

  it('is dropped when a newer turn took over straight from it', () => {
    const replies = open()
    useAppStore.setState({ turnStates: { thread: turn('a', 'thinking') } })
    useAppStore.setState({ turnStates: { thread: turn('b', 'streaming') } })
    useAppStore.setState({ turnStates: { thread: turn('b', 'completed') }, messages: [old, assistant('late-a', 'a', 'Stale A.')] })
    expect(replies.texts()).toEqual(['end a', 'end b'])
    replies.stop()
  })

  it('keeps a silently settled turn’s allowance when an earlier late reply lands in the same update', () => {
    const replies = open()
    settle('a')
    useAppStore.setState({ turnStates: { thread: turn('b', 'completed') }, messages: [old, assistant('late-a', 'a', 'Late A.')] })
    useAppStore.setState({ messages: [old, assistant('late-a', 'a', 'Late A.'), assistant('late-b', 'b', 'Late B.')] })
    expect(replies.texts()).toEqual(['end a', 'end b', 'Late A.', 'end a', 'Late B.', 'end b'])
    replies.stop()
  })

  it('is dropped for a turn that already spoke, so an interrupted reply does not resume', () => {
    const replies = open()
    useAppStore.setState({ turnStates: { thread: turn('spoke', 'streaming') }, messages: [old, assistant('first', 'spoke', 'First.')] })
    useAppStore.setState({ turnStates: { thread: turn('spoke', 'completed') } })
    useAppStore.setState({ messages: [old, assistant('first', 'spoke', 'First.'), assistant('second', 'spoke', 'Second.')] })
    expect(replies.texts()).toEqual(['First.', 'end spoke'])
    replies.stop()
  })

  it('is dropped for a turn that settled before voice chat opened', () => {
    const replies = open('before')
    useAppStore.setState({ messages: [old, assistant('answer', 'before', 'Not for voice.')] })
    expect(replies.texts()).toEqual([])
    replies.stop()
  })
})

it.each(['idle', 'bot-message'] as const)('matches an owner’s voice reply to the posted answer when the chat changes to %s', async (next) => {
  const idle = summary('bot', { homeThreadId: 'home', work: [] })
  const service = fakeBots({ bots: [idle] })
  setBotsClient(service.client)
  useBotsStore.setState({ profileId: 'profile', bots: [idle], drafts: { bot: 'Keep my typed draft' } })
  const target = createBotVoiceTarget('bot')
  const replies = read(target)
  await target.send('Spoken question')
  expect(service.calls.find(([name]) => name === 'send')?.slice(1, 3)).toEqual(['bot', 'Spoken question'])
  expect(useBotsStore.getState().drafts.bot).toBe('Keep my typed draft')

  vi.mocked(service.client.send).mockRejectedValueOnce(new Error('Bot send was refused'))
  await expect(target.send('Unsent speech')).rejects.toThrow('Bot send was refused')
  expect(useBotsStore.getState().drafts.bot).toBe('Keep my typed draft')

  useBotsStore.setState({ bots: [{ ...idle, chat: { activationId: 'run' } }] })
  noteThreadMessage('home', assistant('home-reply', 'run', 'Here is', true), false)
  await vi.waitFor(() => expect(replies.texts()).toEqual(['Here is']))
  const [sent] = service.chats.bot
  const answered = message(sent.seq + 1, { id: 'posted', activationId: 'run', author: 'bot', kind: 'text', text: 'Here is my answer.' })
  useBotsStore.setState({
    bots: [next === 'idle' ? idle : { ...idle, chat: { activationId: 'act_notice', fromBot: true, threadId: 'notices' } }],
    live: { bot: { activationId: 'run' } }
  })
  expect(replies.texts()).toEqual(['Here is'])
  useBotsStore.setState({
    chats: { bot: { messages: [answered], hasMore: false, loadingOlder: false } }
  })
  expect(replies.texts()).toEqual(['Here is', 'Here is my answer.', 'end run'])
  expect(replies.events[1]).toMatchObject({ botId: 'bot', rowId: 'home-reply' })
  replies.stop()
})

it('ends with the bot’s error when the service saves a message but refuses to start a turn', async () => {
  const idle = summary('bot', { work: [] })
  const service = fakeBots({ bots: [idle] })
  const send = service.client.send
  service.client.send = async (...args) => ({ ...await send(...args), activationId: 'run' })
  setBotsClient(service.client)
  const refusal = (seq: number, id: string, text: string, activationId?: string) =>
    message(seq, { id, activationId, author: 'bot', kind: 'error', text: '', error: { text } })
  const previous = refusal(1, 'old-refusal', 'Old error')
  const cache = { messages: [previous], hasMore: false, loadingOlder: false }
  useBotsStore.setState({ profileId: 'profile', bots: [idle], chats: { bot: cache } })
  const target = createBotVoiceTarget('bot')
  const reply = vi.fn()
  const ended = vi.fn()
  const stopReplies = target.onReply(reply)
  const stopEnds = target.onTurnEnd(ended)
  await target.send('May I start?')

  const [saved] = service.chats.bot
  const rejected = refusal(saved.seq + 1, 'refusal', 'Permission was refused')
  const messages = [previous, saved, rejected]
  useBotsStore.setState({ chats: { bot: { ...cache, messages } } })
  expect(ended).toHaveBeenNthCalledWith(1, 'refusal', 'Permission was refused')
  await target.send('Try again')
  useBotsStore.setState({ bots: [{ ...idle, chat: { activationId: 'run' } }] })
  const next = useBotsStore.getState().chats.bot!.messages.at(-1)!
  const failed = refusal(next.seq + 1, 'failed', 'The run failed', 'run')
  useBotsStore.setState({ chats: { bot: { ...cache, messages: [...messages, next, failed] } } })
  useBotsStore.setState({ bots: [idle] })
  expect(ended).toHaveBeenNthCalledWith(2, 'run', 'The run failed')
  expect(ended).toHaveBeenCalledTimes(2)
  expect(reply).not.toHaveBeenCalled()
  stopReplies()
  stopEnds()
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
  const reply = message(spoken.seq + 3, { id: 'answer', kind: 'text', activationId: 'chat', text: 'Here is my answer.' })
  useBotsStore.setState({
    bots: [{ ...bot, chat: undefined }],
    chats: { bot: { ...cache, messages: [spoken, workFailure, queueFailure, reply] } }
  })
  expect(ended).toHaveBeenCalledExactlyOnceWith('chat', undefined)
  stop()
})

it('keeps a late reply to an earlier turn out of the toast of a question queued after it', async () => {
  const replies = new Set<(row: VoiceReply) => void>()
  const ends = new Set<(turnId: string) => void>()
  const inner: VoiceTarget = {
    send: async () => {},
    onReply: (listener) => { replies.add(listener); return () => replies.delete(listener) },
    onTurnEnd: (listener) => { ends.add(listener); return () => ends.delete(listener) },
    conversation: () => null
  }
  const toast = { show: vi.fn(), reply: vi.fn(), end: vi.fn() }
  const target = withVoiceToast(inner, toast)
  const stop = [target.onReply(() => {}), target.onTurnEnd(() => {})]
  await target.send('First question')
  await target.send('Queued question')
  const end = (turnId: string) => { for (const listener of ends) listener(turnId) }
  const reply = (turnId: string, text: string) => { for (const listener of replies) listener({ turnId, rowId: turnId, text }) }
  // Turn A settles before its short reply arrives, then the late reply ends A again.
  end('a')
  expect(toast.show).toHaveBeenLastCalledWith('Queued question')
  reply('a', 'Answer to the first.')
  end('a')
  expect(toast.reply).not.toHaveBeenCalled()
  expect(toast.end).not.toHaveBeenCalled()
  reply('b', 'Answer to the queued one.')
  end('b')
  expect(toast.reply).toHaveBeenLastCalledWith('Answer to the queued one.')
  expect(toast.end).toHaveBeenCalledOnce()
  for (const off of stop) off()
})

it('surfaces a bot chat turn’s tool calls between its words, sorted for wait cues', async () => {
  const bot = summary('bot', { homeThreadId: 'home', work: [], chat: { activationId: 'run' } })
  setBotsClient(fakeBots({ bots: [bot] }).client)
  useBotsStore.setState({ profileId: 'profile', bots: [bot] })
  const replies = read(createBotVoiceTarget('bot'))

  noteThreadMessage('home', assistant('home-opening', 'run', 'Let me look that up.', true), true)
  await vi.waitFor(() => expect(replies.texts()).toEqual(['Let me look that up.']))
  const tool: ChatMessage = {
    id: 'home-tool', turnId: 'run', role: 'assistant', kind: 'claude_tool_call', content: '', timestamp: AT,
    toolCall: { title: 'Search', summary: '', details: [], toolName: 'WebSearch', status: 'processing' }
  }
  noteThreadMessage('home', tool, true)
  await vi.waitFor(() => expect(replies.events).toHaveLength(2))
  expect(replies.events[1]).toMatchObject({ botId: 'bot', turnId: 'run', rowId: 'home-tool', kind: 'tool', toolCategory: 'search' })

  noteThreadMessage('home', assistant('home-after', 'run', 'It is sunny today.', true), true)
  await vi.waitFor(() => expect(replies.events).toHaveLength(3))
  expect(replies.events[2]).toMatchObject({ rowId: 'home-after', text: 'It is sunny today.' })
  // The tool row is reported once, never again as the live words change.
  expect(replies.events.filter((event) => typeof event !== 'string' && event.kind === 'tool')).toHaveLength(1)
  replies.stop()
})
