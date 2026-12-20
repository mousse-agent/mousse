import { afterEach, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../src/shared/types'
import { clearBotLiveReplies, noteThreadMessage } from '../src/renderer/stores/botLiveReplies'
import { useAppStore } from '../src/renderer/stores/appStore'
import { setBotsClient, useBotsStore } from '../src/renderer/stores/botsStore'
import { clearAllLiveText } from '../src/renderer/stores/liveTextStore'
import { createBotVoiceTarget } from '../src/renderer/voice/botVoiceTarget'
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
    chats: { bot: { messages: [answered], hasMore: false, loadingOlder: false, loaded: true, stale: false } }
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
  const reply = message(spoken.seq + 3, { id: 'answer', kind: 'text', activationId: 'chat', text: 'Here is my answer.' })
  useBotsStore.setState({
    bots: [{ ...bot, chat: undefined }],
    chats: { bot: { ...cache, messages: [spoken, workFailure, queueFailure, reply] } }
  })
  expect(ended).toHaveBeenCalledExactlyOnceWith('chat', undefined)
  stop()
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

  noteThreadMessage('home', assistant('home-reply', 'chat', 'Look at this.\n\n![shot](file:///tmp/shot.', true), false)
  await vi.waitFor(() => expect(replied).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'home-reply', text: 'Look at this.' })))

  noteThreadMessage('home', assistant('home-reply', 'chat', 'Look at this.\n\n![shot](file:///tmp/shot.png)\n\nHere are the details.', true), false)
  await vi.waitFor(() => expect(replied).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'home-reply', text: 'Look at this.\n\nHere are the details.' })))

  const reply = message(1, {
    id: 'answer',
    author: 'bot',
    kind: 'text',
    activationId: 'chat',
    text: 'Look at this.\n\n![shot](file:///tmp/shot.png)\n\nHere are the details.',
    applets: [{ reference: { appletId: 'a1', revisionId: 'r1', sourceHash: 'h', title: 'Calc', description: 'calc' } }] as never
  })
  useBotsStore.setState({
    bots: [{ ...bot, chat: undefined }],
    chats: { bot: { messages: [reply], hasMore: false, loadingOlder: false, loaded: true, stale: false } }
  })
  expect(ended).toHaveBeenCalledExactlyOnceWith('chat', undefined, { applets: ['Calc'], images: 1 })
  expect(replied).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Look at this.\n\nHere are the details.' }))
  stopEnd()
  stopReply()
})
