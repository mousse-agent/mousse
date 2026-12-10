import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useReadAloudStore } from '../src/renderer/readAloud/readAloudStore'
import { startStreamingSpeaker } from '../src/renderer/voice/streamingSpeaker'
import { DEFAULT_SPEECH_PREFERENCES, useSpeechPreferences } from '../src/renderer/speech/speechPreferences'
import { useAppStore } from '../src/renderer/stores/appStore'

const store = useReadAloudStore.getState
const played: FakeAudio[] = []
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const synthesize = vi.fn(async ({ text }: { text: string }) => ({
  audio: new Uint8Array([1]),
  mimeType: `audio/${text.toLowerCase().replace(/[^a-z]+/g, '-')}`
}))

class FakeAudio {
  onended: (() => void) | null = null
  pause = vi.fn()
  removeAttribute = vi.fn()
  load = vi.fn()
  constructor(readonly src: string) {}
  async play() { played.push(this) }
}

class FakeAudioContext {
  destination = {}
  sampleRate = 24_000
  createAnalyser = () => ({ frequencyBinCount: 512, connect() {} })
  createMediaElementSource = () => ({ connect() {}, disconnect() {} })
  async resume() {}
  async close() {}
}

beforeEach(() => {
  played.length = 0
  synthesize.mockClear()
  vi.stubGlobal('window', { mousse: { readAloud: { synthesizeWithProvider: synthesize } } })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('Audio', FakeAudio)
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => blob.type)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  store().setSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI' })
})

afterEach(() => {
  useSpeechPreferences.setState({ profileId: null, preferences: { ...DEFAULT_SPEECH_PREFERENCES } })
  store().stop()
  store().closePicker()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const voiced = () => synthesize.mock.calls.map(([{ text }]) => text)

it('voices completed prose sentences before a single-line reply finishes', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('First sentence. Second sentence. ')
  speaker.append('Third is still arriving')
  await flush()

  expect(voiced()).toEqual(['First sentence.', 'Second sentence.'])
  expect(played).toHaveLength(1)
  speaker.abort()
  await speaker.done
})

it.each([
  ['image', '![Decorative preview. ', 'More detail](preview.png) The build passed. ', ['The build passed.']],
  ['link', '[The guide. ', 'More detail](guide.md) is here. ', ['The guide.', 'More detail is here.']],
  ['code span', 'Run `check. ', 'Next` to continue. ', ['Run check.', 'Next to continue.']]
] as const)('voices prose once after an inline %s completes across deltas', async (_kind, first, rest, expected) => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append(first)
  await flush()
  expect(voiced()).toEqual([])

  speaker.append(rest)
  await flush()
  expect(voiced()).toEqual(expected)

  speaker.finish()
  for (let index = 0; index < expected.length; index++) {
    played[index].onended?.()
    await flush()
  }
  await speaker.done
  expect(voiced()).toEqual(expected)
})

it('preserves the text block after a tool row next to a closing code fence', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Before.\n\n~~~sh\necho ok\n~~~')
  speaker.append('Tool output.', 'tool')
  speaker.append('The tool finished.')
  speaker.finish()
  await flush()

  expect(voiced()).toEqual(['Before.', 'The tool finished.'])
  speaker.abort()
  await speaker.done
})

it('speaks confirmed sentences in order while the reply is arriving and voices only one provider clip ahead', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('First **sen')
  speaker.append('tence.** Second sentence. Third sentence.\nLast')
  await flush()

  expect(voiced()).toEqual(['First sentence.', 'Second sentence.'])
  expect(played.map((clip) => clip.src)).toEqual(['audio/first-sentence-'])
  expect(store()).toMatchObject({ threadId: 'thread', status: 'playing' })

  played[0].onended?.()
  await flush()
  expect(voiced()).toEqual(['First sentence.', 'Second sentence.', 'Third sentence.'])
  expect(played.map((clip) => clip.src)).toEqual(['audio/first-sentence-', 'audio/second-sentence-'])

  speaker.append(' line')
  speaker.finish()
  played[1].onended?.()
  await flush()
  expect(voiced().at(-1)).toBe('Last line')
  played[2].onended?.()
  await flush()
  expect(played.map((clip) => clip.src)).toEqual([
    'audio/first-sentence-', 'audio/second-sentence-', 'audio/third-sentence-', 'audio/last-line'
  ])
  played[3].onended?.()
  await speaker.done
  expect(store()).toMatchObject({ threadId: null, status: 'idle' })
})

it('skips tool rows, code and tables even when their opening markers arrive in different deltas', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Spoken before.\n\n')
  speaker.append('Running a tool.', 'tool')
  speaker.append('`')
  speaker.append('``ts\n')
  speaker.append('Hidden code.\n```\n\nA table header.')
  speaker.append('\n|--')
  speaker.append('-|\n| Hidden row. |\n\n> ~~~\n> Hidden nested code.\n> ~~~\n\nSpoken after.')
  speaker.finish()
  await flush()

  expect(voiced()).toEqual(['Spoken before.', 'Spoken after.'])
  played[0].onended?.()
  await flush()
  played[1].onended?.()
  await speaker.done
})

it.each(['abort', 'sidebar Stop'] as const)('%s stops the active clip and drops the next one', async (action) => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('First sentence. Second sentence.\nThird')
  await flush()
  expect(voiced()).toHaveLength(2)
  expect(played).toHaveLength(1)
  if (action === 'abort') speaker.abort()
  else store().stop()
  expect(played[0].pause).toHaveBeenCalledOnce()
  await speaker.done
  speaker.append(' sentence.')
  speaker.finish()
  expect(played).toHaveLength(1)
  expect(store()).toMatchObject({ activeKey: null, threadId: null, status: 'idle' })
})

it('lets a replacement start while its predecessor is still waiting for provider audio', async () => {
  let deliver!: (result: Awaited<ReturnType<typeof synthesize>>) => void
  synthesize.mockImplementationOnce(() => new Promise((resolve) => { deliver = resolve }))
  const previous = startStreamingSpeaker('previous', 'first-thread')!
  previous.append('First sentence.')
  previous.finish()
  await flush()
  expect(voiced()).toEqual(['First sentence.'])

  const next = startStreamingSpeaker('next', 'second-thread')!
  await previous.done
  previous.abort()
  deliver({ audio: new Uint8Array([1]), mimeType: 'audio/previous' })
  next.append('Replacement.')
  next.finish()
  await flush()
  expect(played.map((clip) => clip.src)).toEqual(['audio/replacement-'])
  expect(store()).toMatchObject({ activeKey: 'next', threadId: 'second-thread' })
  played[0].onended?.()
  await next.done
})

it('opens the existing model picker if there is no voice', () => {
  store().setSelection(null)
  expect(startStreamingSpeaker('reply', 'thread')).toBeNull()
  expect(store()).toMatchObject({ pickerOpen: true, status: 'idle' })
})

it('voices the opening clause of a long first sentence before the sentence ends, then the rest once', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Paris is the capital')
  await flush()
  expect(voiced()).toEqual([])

  speaker.append(' of France, and it sits')
  await flush()
  expect(voiced()).toEqual(['Paris is the capital of France,'])

  speaker.append(' on the Seine. It is old. Next one is')
  speaker.finish()
  for (let index = 0; index < 4; index++) {
    played[index]?.onended?.()
    await flush()
  }
  await speaker.done
  expect(voiced()).toEqual(['Paris is the capital of France,', 'and it sits on the Seine.', 'It is old.', 'Next one is'])
})

it('voices the first seven words of a first sentence without a clause mark', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('The city has many famous museums and galle')
  await flush()
  expect(voiced()).toEqual(['The city has many famous museums and'])
  speaker.abort()
  await speaker.done
})

it('waits for the end of a short opening and of every later sentence', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Hi there, ')
  await flush()
  expect(voiced()).toEqual([])

  speaker.append('friend. The city has many famous museums, galleries and')
  await flush()
  expect(voiced()).toEqual(['Hi there, friend.'])
  speaker.abort()
  await speaker.done
})

it.each([
  ['a sentence at its line break', ['The build passed.', '\n'], 'The build passed.'],
  ['a paragraph without a closing mark at its blank line', ['Let me check that', '\n', '\n'], 'Let me check that'],
  ['a blank line holding only spaces', ['Almost done', '\n  ', '\n'], 'Almost done'],
  ['a heading at its line break', ['## Results', '\n'], 'Results.'],
  ['the last list item at its blank line', ['- Apples', '\n\n'], 'Apples']
] as const)('voices %s without waiting for the next line, and only once', async (_case, deltas, expected) => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  for (const delta of deltas) speaker.append(delta)
  await flush()
  expect(voiced()).toEqual([expected])

  speaker.append('Next part.')
  speaker.finish()
  played[0].onended?.()
  await flush()
  played[1]?.onended?.()
  await speaker.done
  expect(voiced()).toEqual([expected, 'Next part.'])
})

it('keeps a line with a pipe until the next line shows whether it heads a table', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Name | Role')
  speaker.append('\n')
  await flush()
  expect(voiced()).toEqual([])

  speaker.append('|---|---|\n| Ada | Lead |\n\nDone.')
  speaker.finish()
  await flush()
  expect(voiced()).toEqual(['Done.'])
  played[0].onended?.()
  await speaker.done
})

it('voices the whole first sentence after a tool row when an opening voiced before it became a table', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('Name of the item in this column')
  speaker.append('\n')
  speaker.append('|---|\n| Example |\n\n')
  speaker.append('', 'tool')
  speaker.append('The build passed.')
  speaker.finish()
  for (let index = 0; index < 2; index++) {
    await flush()
    played[index]?.onended?.()
  }
  await speaker.done
  expect(voiced()).toEqual(['Name of the item in this column', 'The build passed.'])
})

it('reads a reply on the computer chosen for read aloud, with no model on this one, sending what arrives meanwhile as one part', async () => {
  store().setSelection(null)
  useSpeechPreferences.setState({
    profileId: useAppStore.getState().profileId,
    preferences: { ...DEFAULT_SPEECH_PREFERENCES, readAloudNode: 'studio' }
  })
  const sent: string[] = []
  const answers: Array<() => void> = []
  const request = vi.fn((method: string, params: { node: string; method: string; params: { text: string } }) => {
    if (method !== 'speech.remote.call') return Promise.resolve(undefined)
    sent.push(`${params.node}: ${params.params.text}`)
    // The other computer answers with no audio once the test lets it.
    return new Promise((resolve) => answers.push(() => resolve({ ok: true, clips: 0 })))
  })
  vi.stubGlobal('window', { mousse: { platformRequest: { request }, speech: { onRemoteProgress: () => () => {} } } })

  const speaker = startStreamingSpeaker('reply', 'thread')!
  expect(speaker).not.toBeNull()
  expect(store().pickerOpen).toBe(false)
  speaker.append('First sentence. ')
  await vi.waitFor(() => expect(sent).toEqual(['studio: First sentence.']))
  speaker.append('Second sentence. Third sentence. ')
  await flush()
  expect(sent).toHaveLength(1)

  answers.shift()!()
  await vi.waitFor(() => expect(sent).toEqual(['studio: First sentence.', 'studio: Second sentence. Third sentence.']))
  speaker.finish()
  answers.shift()!()
  await speaker.done
  expect(synthesize).not.toHaveBeenCalled()
})

it('ends a reply read on another computer at once when stopped, even if that computer never answers', async () => {
  store().setSelection(null)
  useSpeechPreferences.setState({
    profileId: useAppStore.getState().profileId,
    preferences: { ...DEFAULT_SPEECH_PREFERENCES, readAloudNode: 'studio' }
  })
  // The speak call and its cancel both stay unanswered.
  const request = vi.fn(() => new Promise(() => {}))
  vi.stubGlobal('window', { mousse: { platformRequest: { request }, speech: { onRemoteProgress: () => () => {} } } })

  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('First sentence. ')
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith('speech.remote.call', expect.objectContaining({ node: 'studio' })))
  speaker.abort()
  await speaker.done
  expect(request).toHaveBeenCalledWith('speech.remote.cancel', expect.anything())
  expect(store().status).toBe('idle')
})

it('pauses and resumes a streaming reply in place without ending it', async () => {
  const speaker = startStreamingSpeaker('reply', 'thread')!
  speaker.append('First sentence. Second sentence. ')
  await flush()
  expect(played).toHaveLength(1)
  expect(store().status).toBe('playing')

  speaker.setPaused(true)
  expect(store().status).toBe('paused')
  expect(played[0]!.pause).toHaveBeenCalled()

  speaker.setPaused(false)
  expect(store().status).toBe('playing')
  expect(store().activeKey).toBe('reply')
  played[0]!.onended?.()
  await flush()
  // Resuming plays the paused clip on, then the next sentence follows.
  expect(played.map(({ src }) => src)).toEqual(['audio/first-sentence-', 'audio/first-sentence-', 'audio/second-sentence-'])
  speaker.abort()
  await speaker.done
})
