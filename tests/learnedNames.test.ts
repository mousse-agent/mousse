/**
 * Learned names in voice chat. States: on, turned off meanwhile, a read that fails, a late answer of an older read, another
 * profile. Where: a turn of this window, a phone's voice chat transcribed here or on another computer, and dictation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictationVocabularyTerm } from '../src/shared/dictationVocabulary'
import type { SpeechJobInput } from '../src/shared/speechRelay'

const MOUSSE = [{ term: 'Mousse', soundsLike: ['moose'] }]
let answer: () => Promise<{ active: DictationVocabularyTerm[] }>
let changed: () => void
let profile: (id: string) => void
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function load() {
  vi.resetModules()
  vi.doMock('../src/renderer/stores/appStore', () => ({
    useAppStore: { subscribe: (listener: (now: object, before: object) => void) => { profile = (id) => listener({ profileId: id }, { profileId: 'before' }) } }
  }))
  vi.doMock('../src/renderer/speech/speechPreferences', () => ({ currentSpeechPreferences: () => ({ vocabulary: [{ term: 'Opencode', soundsLike: ['open code'] }] }), voiceFor: () => undefined }))
  vi.stubGlobal('window', { mousse: { platformRequest: { request: () => answer() }, speech: { onLearningChanged: (read: () => void) => { changed = read } } } })
  const { learnedNames } = await import('../src/renderer/voice/learnedNames')
  const names = await import('../src/renderer/voice/voiceNames')
  learnedNames()
  await flush()
  return { learnedNames, ...names }
}
beforeEach(() => { answer = async () => ({ active: MOUSSE }) })

describe('learned names', () => {
  it('are written in a voice turn with the person\'s own, until Voice Learning is turned off', async () => {
    const { writeVoiceNames, writeVoiceWords } = await load()
    expect(writeVoiceNames('Ask moose about open code')).toBe('Ask Mousse about Opencode')
    expect(writeVoiceWords({ settled: 'Ask ', open: 'moose' })).toEqual({ settled: 'Ask ', open: 'Mousse' })
    // At once, before any answer, and also when none comes.
    answer = async () => { throw new Error('gone') }
    changed()
    expect(writeVoiceNames('Ask moose about open code')).toBe('Ask moose about Opencode')
    await flush()
    expect(writeVoiceNames('Ask moose about open code')).toBe('Ask moose about Opencode')
  })

  it('of another profile are gone at once, and a late answer never brings back what was turned off', async () => {
    const { writeVoiceNames } = await load()
    answer = () => new Promise(() => undefined)
    profile('b')
    expect(writeVoiceNames('moose')).toBe('moose')
    let late: (value: { active: DictationVocabularyTerm[] }) => void = () => undefined
    answer = () => new Promise((resolve) => { late = resolve })
    changed()
    answer = async () => ({ active: [] })
    changed()
    await flush()
    late({ active: MOUSSE })
    await flush()
    expect(writeVoiceNames('moose')).toBe('moose')
  })

  it('are none after an answer that holds no list, and the turn goes on', async () => {
    answer = async () => ({}) as never
    const { writeVoiceNames } = await load()
    expect(writeVoiceNames('Ask moose about open code')).toBe('Ask moose about Opencode')
  })

  it('are asked for again after a read that failed', async () => {
    answer = async () => { throw new Error('not ready') }
    const { learnedNames, writeVoiceNames } = await load()
    expect(learnedNames()).toEqual([])
    answer = async () => ({ active: MOUSSE })
    await flush()
    writeVoiceNames('moose')
    await flush()
    expect(writeVoiceNames('moose')).toBe('Mousse')
  })
})

it('the pill, a window of its own, hears of every change too', async () => {
  const { forwardPillEvent } = await import('../src/main/pill/pillEvents')
  const send = vi.fn()
  forwardPillEvent({ type: 'voiceLearning.changed', data: {} } as never, { getActiveThreadId: () => null } as never, send)
  expect(send.mock.calls.map(([channel]) => channel)).toEqual(['speech:learningChanged'])
})

it("are written in a phone's voice chat, here and on another computer, and never in its dictation", async () => {
  const { learnedNames: learned, writeVoiceNames: text, writeVoiceWords: words } = await load()
  const { runPhoneSpeechJob } = await import('../src/renderer/speechRelay/phoneSpeechJobs')
  let said = 'Ask moose now'
  const hears = (onWords: (words: { settled: string; open: string }) => void) => ({
    add: () => onWords({ settled: '', open: 'Ask moose' }), finish: async () => said, cancel: () => undefined
  })
  const run = async (elsewhere: boolean, params: Record<string, unknown>) => {
    const sent: unknown[] = []
    const deps = {
      profileId: () => 'a', voiceNames: { learned, text, words },
      dictationSelection: () => ({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }),
      preferences: () => ({ serveRemoteSpeech: true, dictationNode: elsewhere ? 'nod_studio' : null, gone: {}, remoteModels: {} }),
      onlineModels: async () => [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper' }],
      localModels: async () => [],
      listen: async (_selection: unknown, _type: string, onWords: never) => hears(onWords),
      route: { name: () => 'Studio', call: async () => ({}), listen: (_node: string, _about: unknown, onWords: never) => hears(onWords) }
    }
    const io = { signal: new AbortController().signal, progress: async (data: unknown) => (sent.push(data), true), audio: async () => ({ pieces: ['AQ=='], end: true }) }
    const job = { id: 'sj_test_job_1', op: 'listen', kind: 'dictation', params: { mimeType: 'audio/webm', ...params } } as SpeechJobInput
    const result = await runPhoneSpeechJob(job, deps as never, io as never)
    await flush()
    return { result, words: sent }
  }
  // Many or long words never make a message too big for the service: only the names in it go along, or it goes without.
  const many = Array.from({ length: 200 }, (_, i) => ({ term: `Name ${i} ${'n'.repeat(200)}`, soundsLike: [`naim ${i} ${'n'.repeat(200)}`] }))
  answer = async () => ({ active: [...MOUSSE, ...many] })
  changed()
  await flush()
  expect((await run(false, { voice: true })).result).toEqual({ ok: true, text: 'Ask Mousse now', learned: { names: MOUSSE, without: { text: 'Ask moose now' } } })
  // Named by what was replaced, not by how it reads: the person's own list wrote it once more, or another name looks like it.
  const written = [{ term: 'Opencade', soundsLike: ['open cade'] }]
  answer = async () => ({ active: [...MOUSSE, ...written] })
  changed()
  await flush()
  said = 'Ask Mousseroni about open cade'
  expect((await run(false, { voice: true })).result).toEqual({ ok: true, text: 'Ask Mousseroni about Opencode', learned: { names: written, without: { text: said } } })
  answer = async () => ({ active: [...MOUSSE, ...many] })
  changed()
  await flush()
  said = `Ask moose ${'so '.repeat(12_000)}now`
  expect((await run(false, { voice: true })).result).toEqual({ ok: true, text: said })
  said = 'Ask moose now'
  answer = async () => ({ active: MOUSSE })
  changed()
  await flush()
  // Words that waited for the link are written as they go: what was learned is gone by then.
  const slow: unknown[] = []
  let taken: (value: boolean) => void = () => undefined
  const io = {
    signal: new AbortController().signal, audio: async () => ({ pieces: [], end: true }),
    progress: (data: unknown) => { slow.push(data); return slow.length === 1 ? new Promise<boolean>((resolve) => { taken = resolve }) : Promise.resolve(true) }
  }
  const deps = {
    profileId: () => 'a', voiceNames: { learned, text, words }, localModels: async () => [],
    dictationSelection: () => ({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' }),
    preferences: () => ({ serveRemoteSpeech: true, dictationNode: null, gone: {}, remoteModels: {} }),
    onlineModels: async () => [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper' }],
    listen: async (_selection: unknown, _type: string, onWords: (words: object) => void) => {
      onWords({ settled: '', open: 'moose' })
      onWords({ settled: '', open: 'moose two' })
      return { add: () => undefined, finish: async () => '', cancel: () => undefined }
    }
  }
  await runPhoneSpeechJob({ id: 'sj_test_job_2', op: 'listen', kind: 'dictation', params: { mimeType: 'audio/webm', voice: true } } as SpeechJobInput, deps as never, io as never)
  answer = async () => ({ active: [] })
  changed()
  taken(true)
  await flush()
  expect(slow).toEqual([{ type: 'words', settled: '', open: 'Mousse', learned: { names: MOUSSE, without: { settled: '', open: 'moose' } } }, { type: 'words', settled: '', open: 'moose two' }])
  answer = async () => ({ active: MOUSSE })
  changed()
  await flush()

  for (const elsewhere of [false, true]) {
    expect(await run(elsewhere, { voice: true }), `voice ${elsewhere}`).toEqual({
      result: { ok: true, text: 'Ask Mousse now', learned: { names: MOUSSE, without: { text: 'Ask moose now' } } },
      words: [{ type: 'words', settled: '', open: 'Ask Mousse', learned: { names: MOUSSE, without: { settled: '', open: 'Ask moose' } } }]
    })
    expect(await run(elsewhere, {}), `dictation ${elsewhere}`).toEqual({ result: { ok: true, text: 'Ask moose now' }, words: [{ type: 'words', settled: '', open: 'Ask moose' }] })
  }
})
