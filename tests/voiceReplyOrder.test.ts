// @vitest-environment jsdom
/**
 * The order in which voice chat reads what a thread's agent writes: the real session, thread target, speaker and
 * read-aloud store, over a voice that takes its time. `spoken` is what came out of the speakers.
 *
 * The rule: each line is read once, in order, as soon as it is there and nothing newer was accepted.
 *
 * Inputs:
 * - after a line: a tool (short, long), nothing for a while (it thinks, or waits for a command), more of the line
 * - the turn: asked for, started by itself, with no message shown for it, begun while the last one is still read
 * - words said meanwhile: accepted, all refused; the reply not heard yet, held back, or written on meanwhile
 *
 * Rows come as the service sends them: a tool's is `system`, and none names its turn before the turn ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeakOptions } from '../src/renderer/readAloud/playback'
import { useReadAloudStore } from '../src/renderer/readAloud/readAloudStore'
import type { SpeechPiece } from '../src/renderer/readAloud/speechText'
import { useAppStore } from '../src/renderer/stores/appStore'
import { clearAllLiveText } from '../src/renderer/stores/liveTextStore'
import { createThreadVoiceTarget } from '../src/renderer/voice/threadVoiceTarget'
import type { SpeechEvent } from '../src/renderer/voice/voiceInput'
import { VoiceSession } from '../src/renderer/voice/VoiceSession'
import type { VoiceTarget } from '../src/renderer/voice/voiceTarget'
import type { ChatMessage } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  speech: undefined as unknown as (event: string) => void,
  heard: undefined as unknown as (words: { settled: string; open: string }) => void,
  words: [] as string[],
  voice: undefined as unknown as (pieces: AsyncIterable<{ text: string }>, options: unknown) => Promise<void>
}))
vi.mock('../src/renderer/voice/voiceInput', () => ({
  startVoiceInput: async ({ onSpeech, onWords }: { onSpeech: (event: string) => void; onWords: typeof mocks.heard }) => {
    mocks.speech = onSpeech
    mocks.heard = onWords
    return { finishTurn: async () => mocks.words.shift() ?? '', capturing: () => false, settling: () => false, settle() {}, drop() {}, setEnabled() {}, close() {} }
  }
}))
vi.mock('../src/renderer/dictation/dictationStore', () => ({
  useDictationStore: { getState: () => ({ selection: { source: 'local', modelId: 'm' }, syncProfile() {}, openPicker() {} }) }
}))
vi.mock('../src/renderer/dictation/microphone', () => ({
  openMicrophone: async () => ({ stream: {}, levels: null, stop() {}, setEnabled() {}, drain: async () => {} })
}))
vi.mock('../src/renderer/speech/microphoneClaim', () => ({ claimVoiceChatMicrophone: async () => ({ release() {}, talkingIn() {} }) }))
vi.mock('../src/renderer/readAloud/localEngine', () => ({
  holdLocalEngine: () => () => {},
  disposeLocalEngine() {},
  speakWithLocalStream: (_model: string, pieces: AsyncIterable<{ text: string }>, options: unknown) => mocks.voice(pieces, options)
}))
vi.mock('../src/renderer/speech/speechPreferences', () => ({ currentSpeechPreferences: () => ({ gone: {}, speed: 1, vocabulary: [] }), voiceFor: () => undefined }))

/** The voice takes this long before its first sound, and this long for a character. */
const VOICE_MS = 300
const CHAR_MS = 50
/** What came out of the speakers, a line for each piece; it ends in `...` while it is said, or where it was cut. */
let spoken: string[]

async function voice(pieces: AsyncIterable<SpeechPiece>, { signal, pause, onPlaying, onHeard }: SpeakOptions): Promise<void> {
  let started = false
  for await (const { text, spans } of pieces) {
    if (!started) {
      await new Promise((resolve) => setTimeout(resolve, VOICE_MS))
      if (signal.aborted) return
      started = true
      onPlaying()
    }
    let line: number | undefined
    for (let played = 0; played < text.length;) {
      await pause.whenPlaying(signal)
      if (signal.aborted) return
      played = Math.min(text.length, played + 4)
      line ??= spoken.push('') - 1
      await new Promise((resolve) => setTimeout(resolve, 4 * CHAR_MS))
      spoken[line] = played < text.length ? `${text.slice(0, played)}...` : text
    }
    for (const { id, weight } of spans ?? []) onHeard?.(id, weight)
  }
}

let session: VoiceSession
const send = vi.fn<VoiceTarget['send']>()
let transcript: ChatMessage[]

const row = (id: string, more: Partial<ChatMessage>): ChatMessage => ({ id, role: 'assistant', content: '', timestamp: '2026-12-25T10:00:00.000Z', ...more })
const user = (id: string, turnId: string, content = id): ChatMessage => row(id, { role: 'user', content, turnId })
const writes = (id: string, content: string): ChatMessage => row(id, { content, streaming: true })
const wrote = (id: string, content: string): ChatMessage => row(id, { content, streaming: false })
const tool = (id: string, more: Partial<ChatMessage> = {}): ChatMessage => row(id, { role: 'system', kind: 'tool_call', toolCall: { title: 'Bash', toolName: 'Bash', summary: '', status: 'processing' } as never, ...more })
/** Adds rows to the transcript, or rewrites those it has. */
const show = (...rows: ChatMessage[]): void => {
  for (const next of rows) {
    const at = transcript.findIndex(({ id }) => id === next.id)
    transcript = at < 0 ? [...transcript, next] : transcript.with(at, next)
  }
  useAppStore.setState({ messages: transcript })
}
const turn = (turnId: string, phase = 'streaming'): void => useAppStore.setState({ turnStates: { thread: { turnId, phase } } as never })
/** The turn is over, and its rows are told whose they are. */
const ends = (turnId: string): void => {
  turn(turnId, 'completed')
  show(...transcript.filter((message) => !message.turnId).map((message) => ({ ...message, turnId })))
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const say = async (words: string): Promise<void> => {
  mocks.words.push(words)
  for (const event of ['began', 'started', 'sustained', 'ended'] satisfies SpeechEvent[]) mocks.speech(event)
  await wait(1)
}
/** Something was said, and its turn runs. */
const ask = async (): Promise<void> => {
  await say('One.')
  turn('t1', 'thinking')
  show(user('u1', 't1', 'One.'))
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  spoken = []
  transcript = []
  mocks.words = []
  mocks.voice = voice as never
  // The note of what was not heard gets no answer: words said over a reply go after a while.
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: () => new Promise(() => {}), onEvent: () => () => {} }, queue: { onUpdated: () => () => {} }
  }
  useAppStore.setState({ profileId: 'profile', activeThreadId: 'thread', messages: [], turnStates: {}, threadActivity: {} })
  useReadAloudStore.setState({ selection: { source: 'local', modelId: 'kitten-tts-nano' } as never, selectionProfileId: 'profile' })
  send.mockReset().mockResolvedValue(undefined)
  session = new VoiceSession({ target: createThreadVoiceTarget(useAppStore, 'thread', send), settings: { processingCues: false } as never, onChange: () => {} })
  await session.start()
})
afterEach(() => {
  session.end()
  useReadAloudStore.getState().stop()
  clearAllLiveText()
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.useRealTimers()
})

const LOOK = 'I will look at the build log and the settings of the server first.'
const FULL = 'The build failed because the disk was full.'
const CLEAN = 'I am cleaning it up now.'

it.each([
  { what: 'said while the tool runs', toolMs: 60_000, meanwhile: [LOOK] },
  { what: 'said to its end when the tool is quick', toolMs: 500, meanwhile: [expect.stringContaining('...')] }
])('a line before a tool is $what, and the answer comes after it', async ({ toolMs, meanwhile }) => {
  await ask()
  show(writes('a1', LOOK))
  show(wrote('a1', LOOK), tool('c1'))
  await wait(toolMs)
  expect(spoken).toEqual(meanwhile)
  show(writes('a2', FULL))
  ends('t1')
  await wait(20_000)
  expect(spoken).toEqual([LOOK, FULL])
})

it('the last line of a reply that stays open is said while the agent thinks or waits for a command, and not again after', async () => {
  await ask()
  show(writes('a1', `${FULL} ${CLEAN}`))
  await wait(20_000)
  expect(spoken).toEqual([FULL, CLEAN])
  show(writes('a1', `${FULL} ${CLEAN} All tests passed.`))
  ends('t1')
  await wait(20_000)
  expect(spoken).toEqual([FULL, CLEAN, 'All tests passed.'])
})

it('a message written to its end is said at once, and only once', async () => {
  await ask()
  show(writes('a1', FULL))
  await wait(100)
  expect(spoken).toEqual([])
  show(wrote('a1', FULL))
  // The voice's own time and nothing more: the turn goes on, with no tool and no next line to tell.
  await wait(VOICE_MS + FULL.length * CHAR_MS + 200)
  expect(spoken).toEqual([FULL])
  show(wrote('a1', FULL), writes('a2', CLEAN))
  ends('t1')
  await wait(20_000)
  expect(spoken).toEqual([FULL, CLEAN])
})

it.each([
  { what: 'a reply cut short by a stop', last: () => row('a1', { content: FULL, streaming: false, incomplete: true }) },
  { what: 'a message closed in the middle of a sentence', last: () => wrote('a1', 'The build failed bec') }
])('$what is not taken for a finished line', async ({ last }) => {
  await ask()
  show(writes('a1', last().content))
  await wait(100)
  show(last())
  await wait(VOICE_MS + 400)
  expect(spoken).toEqual([])
})

it.each([
  { how: 'replaced', last: 'No.', heard: ['No.'] },
  { how: 'moved into a part the chat only shows', last: '```chat-only\nYes.\n```', heard: [] }
])('of words $how just before their message is finished, only what it says at its end is said, at once', async ({ last, heard }) => {
  await ask()
  show(writes('a1', 'Yes.'))
  await wait(100)
  show(writes('a1', last))
  show(wrote('a1', last))
  await wait(VOICE_MS + 'Yes.'.length * CHAR_MS + 100)
  expect(spoken).toEqual(heard)
})

describe('a message rewritten while it is written', () => {
  const LOG = 'I looked at the build log.'
  /** Long enough that its first words are said before its sentence ends. */
  const OPENING = 'I looked at the log and it is about the state of the cart today'
  it.each([
    { what: 'nothing of it was said', before: 'Yes, it is all', after: 'No, it failed.', heard: ['No, it failed.'] },
    { what: 'a whole line of it waits', before: 'Yes.', after: 'No.', heard: ['No.'] },
    { what: 'it moved into a part the chat only shows', before: 'Yes.', after: '```chat-only\nYes.\n```', heard: [] },
    { what: 'its first sentence was said and stays', before: `${LOG} It all pas`, after: `${LOG} It failed.`, heard: [LOG, 'It failed.'] },
    { what: 'its first sentence was said and goes', before: `${LOG} It all pas`, after: 'Something else happened.', heard: [LOG] },
    { what: 'its first paragraph was said, and only the break after it changes', before: `${LOG}\n\nIt all passed.`, after: `${LOG} It failed.`, heard: [LOG, 'It failed.'] },
    { what: 'the last word said goes on as another', before: OPENING, after: 'I looked at the log and it is about the state of the carton.', heard: ['I looked at the log and it is about the state of the cart'] },
    { what: 'two words said become one', before: 'The files are now here.\n\nGo on', after: 'The files are nowhere. Stop looking.', heard: ['The files are now here.'] },
    { what: 'it is in another language', before: 'Yes.', after: 'Цена $5 сегодня.', heard: ['Цена $5 сегодня.'] },
    { what: 'its first paragraph was said and goes', before: `${LOG}\n\nIt all passed.`, after: 'Something else.\n\nIt failed.', heard: [LOG] }
  ])('$what: only what it says now is said, once', async ({ before, after, heard }) => {
    for (const end of ['waits', 'finishes', 'tool', 'turn ends'] as const) {
      await ask()
      show(writes('a1', before))
      await wait(500)
      show(writes('a1', after))
      if (end === 'finishes') show(wrote('a1', after))
      if (end === 'tool') show(tool('c1'))
      if (end === 'turn ends') ends('t1')
      await wait(20_000)
      expect({ end, spoken }).toEqual({ end, spoken: heard })
      // What comes after it is read as ever.
      if (end !== 'turn ends') {
        show(writes('a2', CLEAN))
        ends('t1')
        await wait(20_000)
        expect({ end, spoken }).toEqual({ end, spoken: [...heard, CLEAN] })
      }
      session.end()
      spoken = []
      transcript = []
      useAppStore.setState({ messages: [], turnStates: {} })
      session = new VoiceSession({ target: createThreadVoiceTarget(useAppStore, 'thread', send), settings: { processingCues: false } as never, onChange: () => {} })
      await session.start()
    }
  })

  it('of what became code after its first paragraph, says only that it is there', async () => {
    await ask()
    show(writes('a1', `${LOG}\n\nIt all pas`))
    await wait(500)
    show(writes('a1', `${LOG}\n\n    print(123)`))
    ends('t1')
    await wait(20_000)
    expect(spoken).toEqual([LOG, "There's a code snippet in chat for your reference."])
  })

  it.each([
    { what: 'all of it was said', before: FULL },
    { what: 'its first sentence was said', before: `${FULL} It is` }
  ])('once $what and is gone, says nothing more of it, also when it grows', async ({ before }) => {
    await ask()
    show(writes('a1', before))
    await wait(5_000)
    show(writes('a1', 'No, the disk'))
    await wait(2_000)
    show(writes('a1', 'No, the disk is fine.'))
    await wait(5_000)
    expect(spoken).toEqual([FULL])
    show(wrote('a1', 'No, the disk is fine.'), writes('a2', CLEAN))
    ends('t1')
    await wait(20_000)
    expect(spoken).toEqual([FULL, CLEAN])
  })
})

it('a finished message written before the words just said is not read as their answer', async () => {
  await ask()
  show(writes('a1', FULL))
  await wait(100)
  await say('Two.')
  show(wrote('a1', FULL))
  await wait(5_000)
  expect(spoken).toEqual([])
})

it.each([
  { where: 'in a sentence', before: 'The build failed bec', after: 'ause the disk was full.', heard: [FULL] },
  { where: 'in a code block', before: `${FULL}\n\n\`\`\`\n# Free some room. Then build.`, after: `\nnpm run clean\n\`\`\`\n\n${CLEAN}`, heard: [FULL, CLEAN] }
])('a stop $where does not end the line', async ({ before, after, heard }) => {
  await ask()
  show(writes('a1', before))
  await wait(5_000)
  show(writes('a1', before + after))
  ends('t1')
  await wait(20_000)
  expect(spoken.join(' ')).not.toMatch(/Free|clean\b/)
  expect(spoken.filter((line) => heard.includes(line))).toEqual(heard)
})

it('a subagent\'s tool does not cut a line that is still being written', async () => {
  await ask()
  show(writes('a1', 'The build failed bec'), tool('c1', { activity: { parentId: 'subagent' } as never }))
  show(writes('a1', FULL))
  ends('t1')
  await wait(20_000)
  expect(spoken).toEqual([FULL])
})

it('a turn no message was shown for is read as it is written, after the reply before it', async () => {
  await ask()
  show(writes('a1', FULL))
  ends('t1')
  await wait(500)
  turn('t2')
  show(writes('a2', LOOK), tool('c1'))
  await wait(20_000)
  expect(spoken).toEqual([FULL, LOOK])
  ends('t2')
  await wait(20_000)
  expect(spoken).toEqual([FULL, LOOK])
})

it('a message the user chooses to hear is not talked over by what waited behind the reply', async () => {
  await ask()
  show(wrote('a1', LOOK), tool('c1'), wrote('a2', FULL))
  ends('t1')
  await wait(500)
  const theirs = useReadAloudStore.getState().startStreaming('message:old', 'thread', () => new Promise(() => {}))!
  await wait(20_000)
  expect(theirs.signal.aborted).toBe(false)
  expect(spoken).toEqual([expect.stringMatching(/^I will.*\.\.\.$/)])
})

it('a tap ends the reply that is heard and what waits behind it', async () => {
  await ask()
  show(wrote('a1', LOOK), tool('c1'), wrote('a2', FULL))
  ends('t1')
  await wait(500)
  session.interrupt()
  await wait(20_000)
  expect(spoken).toEqual([expect.stringMatching(/^I will.*\.\.\.$/)])
})

it('an answer that starts before its words are reported taken is read', async () => {
  await ask()
  ends('t1')
  let taken = (): void => {}
  send.mockImplementation(() => new Promise<undefined>((resolve) => { taken = () => resolve(undefined) }))
  await say('Two.')
  await wait(2_000)
  turn('t2')
  show(user('u2', 't2', 'Two.'), writes('a2', FULL))
  await wait(2_000)
  taken()
  await wait(20_000)
  expect(spoken).toEqual([FULL])
})

/** "Two." and "Three." wait for the note of what was heard; neither is on its way yet. */
const twoMore = async (): Promise<void> => {
  await say('Two.')
  await say('Three.')
  expect(send).toHaveBeenCalledOnce()
}

it.each([
  { what: 'refused', taken: [] as string[], heard: [LOOK, FULL] },
  { what: 'taken after the first was refused', taken: ['Three.'], heard: [] }
])('an answer held back by several words is read once when the last are $what', async ({ taken, heard }) => {
  await ask()
  await twoMore()
  show(wrote('a1', LOOK), tool('c1'), wrote('a2', FULL))
  ends('t1')
  send.mockImplementation(async (words) => { if (!taken.includes(words)) throw new Error('Busy') })
  await wait(20_000)
  expect(send.mock.calls.map(([words]) => words)).toEqual(['One.', 'Two.', 'Three.'])
  expect(spoken).toEqual(heard)
})

it('a reply not heard yet, written to its end while words over it are refused, is read whole and once', async () => {
  await ask()
  show(writes('a1', `${FULL} `))
  await twoMore()
  show(wrote('a1', `${FULL} ${CLEAN}`))
  ends('t1')
  send.mockRejectedValue(new Error('Busy'))
  await wait(20_000)
  expect(spoken).toEqual([FULL, CLEAN])
})

it('a reply that got its voice while the user spoke is read when what they said is refused', async () => {
  await ask()
  for (const event of ['began', 'started', 'sustained'] satisfies SpeechEvent[]) mocks.speech(event)
  show(writes('a1', FULL))
  ends('t1')
  await wait(2_000)
  mocks.heard({ settled: 'What about the', open: ' other server' })
  mocks.words.push('What about the other server?')
  mocks.speech('ended')
  send.mockRejectedValue(new Error('Busy'))
  await wait(20_000)
  expect(spoken).toEqual([FULL])
})

it.each([
  { what: 'before the refusal', late: false },
  { what: 'only after it', late: true }
])('two answers held back are read oldest first when their words come $what', async ({ late }) => {
  await ask()
  await twoMore()
  const answers = () => show(row('a1', { content: FULL, turnId: 't1' }), row('a2', { content: LOOK, turnId: 't2' }))
  send.mockRejectedValue(new Error('Busy'))
  turn('t1', 'completed')
  turn('t2')
  show(user('u2', 't2'))
  if (!late) answers()
  turn('t2', 'completed')
  await wait(2_000)
  expect(send).toHaveBeenCalledTimes(3)
  if (late) answers()
  await wait(20_000)
  expect(spoken).toEqual([FULL, LOOK])
})

it('words that come after a later turn was read are not read out of their order', async () => {
  await ask()
  ends('t1')
  for (const turnId of ['t2', 't3']) {
    turn(turnId)
    show(user(`u-${turnId}`, turnId))
    if (turnId === 't3') show(writes('a3', FULL))
    ends(turnId)
  }
  show(row('a1', { content: LOOK, turnId: 't1' }), row('a2', { content: CLEAN, turnId: 't2' }))
  await wait(20_000)
  expect(spoken).toEqual([FULL])
})
