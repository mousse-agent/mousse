import { speakWithLocalStream } from '../readAloud/localEngine'
import { speakWithProviderStream } from '../readAloud/providerEngine'
import { useReadAloudStore, type StreamingReadOptions } from '../readAloud/readAloudStore'
import { markdownToSpeechChunks, looksEnglish, splitSentences, type SpeechPiece } from '../readAloud/speechText'
import { speakPiecesOnRemoteComputer } from '../speech/remoteSpeechClient'

export interface StreamingSpeaker {
  append: (markdown: string, kind?: 'text' | 'tool') => void
  finish: () => void
  abort: () => void
  setPaused: (paused: boolean) => void
  done: Promise<void>
}

const EARLY_CLAUSE_WORDS = 3
const EARLY_WORDS = 6

/** First speakable clause of an unfinished opening sentence (only complete space-terminated words). */
export function earlyOpening(tail: string): string | null {
  let count = 0
  for (const match of tail.matchAll(/\S+(?=\s)/g)) {
    count++
    const end = match.index + match[0].length
    if (count >= EARLY_CLAUSE_WORDS && /[,—;:]$/.test(match[0])) return tail.slice(0, end)
    if (count >= EARLY_WORDS) return tail.slice(0, end)
  }
  return null
}

/** Avoids speaking an unclosed code fence, table header, or half-typed inline link/code span. */
function safeStreamingSlice(markdown: string): string {
  const fences = markdown.match(/^\s{0,3}(`{3,}|~{3,})/gm)?.length ?? 0
  if (fences % 2 === 1) {
    const lastFence = Math.max(markdown.lastIndexOf('```'), markdown.lastIndexOf('~~~'))
    return lastFence >= 0 ? markdown.slice(0, lastFence) : ''
  }
  const lineBreak = markdown.lastIndexOf('\n')
  const tail = markdown.slice(lineBreak + 1)
  if (lineBreak >= 0 && /^[\s>|:+-]*$/.test(tail)) {
    const prevStart = markdown.lastIndexOf('\n', lineBreak - 1) + 1
    if (tail.trim() || markdown.slice(prevStart, lineBreak).includes('|')) return markdown.slice(0, prevStart)
  }
  if (tail.includes('|')) return markdown.slice(0, lineBreak + 1)
  // Hold back an unclosed inline code backtick or markdown link/bracket at the tail.
  const ticks = (tail.match(/`/g) ?? []).length
  if (ticks % 2 === 1) return markdown.slice(0, markdown.lastIndexOf('`'))
  const openBracket = tail.lastIndexOf('[')
  if (openBracket >= 0 && tail.indexOf(']', openBracket) < 0) return markdown.slice(0, lineBreak + 1 + openBracket)
  return markdown
}

async function* piecesFrom(stream: ReadableStream<SpeechPiece>, signal: AbortSignal): AsyncGenerator<SpeechPiece> {
  const reader = stream.getReader()
  const cancel = (): void => { void reader.cancel() }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const next = await reader.read()
      if (next.done || signal.aborted) return
      yield next.value
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/** Starts a streamed reply through the single read-aloud store and state machine. */
export function startStreamingSpeaker(key: string, threadId: string | null, lifecycle?: StreamingReadOptions): StreamingSpeaker | null {
  let output!: ReadableStreamDefaultController<SpeechPiece>
  const stream = new ReadableStream<SpeechPiece>({
    start(controller) { output = controller }
  })
  const session = useReadAloudStore.getState().startStreaming(key, threadId, (route, options) => {
    const pieces = piecesFrom(stream, options.signal)
    if (route.source === 'remote') return speakPiecesOnRemoteComputer(route.node, pieces, options)
    return route.source === 'local'
      ? speakWithLocalStream(route.modelId, pieces, options)
      : speakWithProviderStream(route.providerId, route.modelId, pieces, options)
  }, lifecycle)
  if (!session) return null

  let markdown = ''
  let emittedText = ''
  let finished = false
  let spokenAny = false
  let lockedEnglish: boolean | undefined

  session.signal.addEventListener('abort', () => {
    markdown = ''
    emittedText = ''
    lockedEnglish = undefined
    if (!stream.locked) void stream.cancel()
  }, { once: true })

  const emitFrom = (raw: string, flush: boolean): void => {
    const safe = flush ? raw : safeStreamingSlice(raw)
    if (!safe.trim()) return
    if (lockedEnglish === undefined) lockedEnglish = looksEnglish(safe)
    const chunks = markdownToSpeechChunks(safe, { fastStart: !spokenAny, english: lockedEnglish })
    const full = chunks.map((c) => c.text).join(' ')
    if (!full) return

    if (flush) {
      if (!full.startsWith(emittedText)) return
      const rest = full.slice(emittedText.length).trim()
      if (rest) {
        spokenAny = true
        output.enqueue({ text: rest })
      }
      emittedText = full
      return
    }

    const complete = splitSentences(full, true)
    const completeText = complete.join(' ')
    if (completeText.length > emittedText.length && completeText.startsWith(emittedText)) {
      const next = completeText.slice(emittedText.length).trim()
      if (next) {
        spokenAny = true
        output.enqueue({ text: next })
        emittedText = completeText
      }
    }
    if (!spokenAny) {
      const opening = earlyOpening(full.slice(emittedText.length).trimStart())
      if (opening) {
        spokenAny = true
        emittedText = emittedText ? `${emittedText} ${opening}` : opening
        output.enqueue({ text: opening, continues: true })
      }
    }
  }

  return {
    append: (delta, kind = 'text') => {
      if (finished || session.signal.aborted) return
      if (kind === 'tool') {
        emitFrom(markdown, true)
        markdown = ''
        emittedText = ''
        spokenAny = false
        lockedEnglish = undefined
        return
      }
      markdown += delta
      emitFrom(markdown, false)
    },
    finish: () => {
      if (finished || session.signal.aborted) return
      finished = true
      emitFrom(markdown, true)
      output.close()
    },
    abort: session.abort,
    setPaused: session.setPaused,
    done: session.done
  }
}
