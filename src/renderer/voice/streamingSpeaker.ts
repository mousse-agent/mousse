import { providerTtsMaxChars } from '../../shared/readAloud'
import { speakWithLocalStream } from '../readAloud/localEngine'
import { speakWithProviderStream } from '../readAloud/providerEngine'
import { useReadAloudStore, type StreamingReadOptions } from '../readAloud/readAloudStore'
import {
  MIN_RAMP_BASE,
  RAMP_GROWTH,
  looksEnglish,
  markdownToSpeechSentences,
  speechCapabilitiesFor,
  type SpeechPiece
} from '../readAloud/speechText'
import { speakPiecesOnRemoteComputer } from '../speech/remoteSpeechClient'

export interface StreamingSpeaker {
  append: (markdown: string, kind?: 'text' | 'tool') => void
  finish: () => void
  abort: () => void
  setPaused: (paused: boolean) => void
  done: Promise<void>
}

const EARLY_CLAUSE_WORDS = 3
const EARLY_RUNON_WORDS = 14
const EARLY_CONJUNCTION_MIN_WORDS = 6
const EARLY_CONJUNCTION_RE = /^(?:and|but|or|so|because|which|that)$/i
/**
 * After the first sentence, pieces gather whole sentences up to about this many characters so the
 * voice carries its tone across them. They grow toward it step by step, so each piece is ready
 * before the one before it finishes playing.
 */
const LATER_PIECE_CHARS = 150
const PROVIDER_STREAM_PIECE_CHARS = 400

/** First speakable clause of an unfinished opening sentence (only complete space-terminated words). */
export function earlyOpening(tail: string): string | null {
  let count = 0
  let conjunctionCut: number | null = null
  for (const match of tail.matchAll(/\S+(?=\s)/g)) {
    const token = match[0]
    // A spaced dash is a break, not a word.
    const word = /[\p{L}\p{N}]/u.test(token)
    if (word && count >= EARLY_CONJUNCTION_MIN_WORDS && EARLY_CONJUNCTION_RE.test(token.replace(/[^\p{L}]/gu, ''))) {
      conjunctionCut ??= match.index
    }
    if (word) count++
    const end = match.index + token.length
    if (count >= EARLY_CLAUSE_WORDS && /[,—;:]$/.test(token)) return tail.slice(0, end)
    if (word && count >= EARLY_RUNON_WORDS) return tail.slice(0, conjunctionCut ?? end).trimEnd()
  }
  return null
}

/**
 * Where the block after the last blank line outside a code fence starts in `markdown`, or -1. An
 * indented line after the blank line may continue a list item, so it does not start a block.
 */
function lastBlockBoundary(markdown: string): number {
  let boundary = -1
  for (const match of markdown.matchAll(/\n[ \t]*\n(?=\S)/g)) {
    const fences = markdown.slice(0, match.index).match(/^\s{0,3}(`{3,}|~{3,})/gm)?.length ?? 0
    if (fences % 2 === 0) boundary = match.index + match[0].length
  }
  return boundary
}

/** Returns index of the first line of an unfinished trailing pipe table, or -1. */
function trailingTableStart(markdown: string): number {
  const lines = markdown.split('\n')
  let end = lines.length - 1
  while (end >= 0 && !lines[end]!.trim()) end -= 1
  if (end < 0 || !lines[end]!.includes('|')) return -1
  let start = end
  while (start > 0 && lines[start - 1]!.trim() && lines[start - 1]!.includes('|')) {
    start -= 1
  }
  // Compute character offset of `lines[start]`.
  let offset = 0
  for (let i = 0; i < start; i += 1) offset += lines[i]!.length + 1
  return offset
}

/** Avoids speaking an unclosed code fence, unfinished pipe table, or half-typed inline link/code span. */
function safeStreamingSlice(markdown: string): string {
  const fences = markdown.match(/^\s{0,3}(`{3,}|~{3,})/gm)?.length ?? 0
  if (fences % 2 === 1) {
    const lastFence = Math.max(markdown.lastIndexOf('```'), markdown.lastIndexOf('~~~'))
    return lastFence >= 0 ? markdown.slice(0, lastFence) : ''
  }
  const tableStart = trailingTableStart(markdown)
  if (tableStart >= 0) return markdown.slice(0, tableStart)
  const lineBreak = markdown.lastIndexOf('\n')
  const tail = markdown.slice(lineBreak + 1)
  if (lineBreak >= 0 && /^[\s>|:+-]*$/.test(tail)) {
    const prevStart = markdown.lastIndexOf('\n', lineBreak - 1) + 1
    if (tail.trim() || markdown.slice(prevStart, lineBreak).includes('|')) return markdown.slice(0, prevStart)
  }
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

  const capabilities = speechCapabilitiesFor(session.route)
  const isProvider = session.route?.source === 'provider'
  const providerTargetChars = isProvider && session.route?.source === 'provider'
    ? Math.min(PROVIDER_STREAM_PIECE_CHARS, providerTtsMaxChars(session.route.providerId, session.route.modelId))
    : LATER_PIECE_CHARS

  let markdown = ''
  /** Start of the block being read in `markdown`; the blocks before it have been spoken in full. */
  let blockStart = 0
  /** Spoken text already sent for the block being read. */
  let emittedText = ''
  /** Last human-written prose spoken so far, for deduplicating synthetic references across blocks. */
  let lastHumanProse = ''
  /** Length of `markdown` at the last parse. */
  let parsedTo = 0
  let finished = false
  let spokenAny = false
  let sentenceSpoken = false
  let lastPieceChars = 0
  let lockedEnglish: boolean | undefined

  const restart = (): void => {
    markdown = ''
    blockStart = 0
    emittedText = ''
    parsedTo = 0
    spokenAny = false
    sentenceSpoken = false
    lastPieceChars = 0
    lockedEnglish = undefined
  }

  session.signal.addEventListener('abort', () => {
    restart()
    lastHumanProse = ''
    if (!stream.locked) void stream.cancel()
  }, { once: true })

  /**
   * Sends the finished sentences of one block's markdown not sent yet. `flush` means the block is
   * complete, so its last sentence is finished too.
   */
  const emitFrom = (raw: string, flush: boolean): void => {
    const safe = flush ? raw : safeStreamingSlice(raw)
    if (!safe.trim()) return
    if (lockedEnglish === undefined) lockedEnglish = looksEnglish(safe)
    const sentences = markdownToSpeechSentences(safe, {
      english: lockedEnglish,
      capabilities,
      previousSpokenText: lastHumanProse
    })
    const complete = flush ? sentences.length : sentences.length - 1
    let text = ''
    let latestHumanProse = ''
    for (const [index, sentence] of sentences.entries()) {
      text = text ? `${text} ${sentence.text}` : sentence.text
      if (!sentence.synthetic) latestHumanProse = sentence.text
      // Text already spoken that reads differently now (rare: markdown that changed meaning) is not spoken twice.
      const same = Math.min(text.length, emittedText.length)
      if (text.slice(0, same) !== emittedText.slice(0, same)) return
      if (index >= complete || text.length <= emittedText.length) continue
      const piece = text.slice(emittedText.length).trim()
      const ramp = isProvider
        ? providerTargetChars
        : Math.min(LATER_PIECE_CHARS, Math.max(MIN_RAMP_BASE, lastPieceChars) * RAMP_GROWTH)
      // For providers, gather whole sentences up to provider target unless ending a block or flushing the last sentence.
      // For local/remote, the first sentence goes out alone; later ones wait for company.
      const isLastOfFlush = flush && index === complete - 1
      if (isProvider
        ? (!isLastOfFlush && !sentence.endsBlock && piece.length < ramp)
        : (sentenceSpoken && !isLastOfFlush && !sentence.endsBlock && piece.length < ramp)) continue
      spokenAny = true
      sentenceSpoken = true
      lastPieceChars = piece.length
      emittedText = text
      output.enqueue({ text: piece, pauseAfter: sentence.pauseAfter })
    }
    if (flush && latestHumanProse) lastHumanProse = latestHumanProse
    if (!spokenAny && !isProvider) {
      const opening = earlyOpening(text.slice(emittedText.length).trimStart())
      if (opening) {
        spokenAny = true
        emittedText = emittedText ? `${emittedText} ${opening}` : opening
        output.enqueue({ text: opening, continues: true })
      }
    }
  }

  /** Reads what is new: a block that ended is spoken in full, then the block still arriving. */
  const read = (delta: string): void => {
    if (markdown.slice(-delta.length - 1).includes('\n')) {
      const boundary = lastBlockBoundary(markdown.slice(blockStart))
      if (boundary > 0) {
        emitFrom(markdown.slice(blockStart, blockStart + boundary), true)
        blockStart += boundary
        emittedText = ''
      }
    }
    // Until audio starts every delta may complete the opening; after that, parse again only when a
    // sentence or line may have ended.
    const fresh = markdown.slice(Math.max(blockStart, parsedTo - 8))
    if (spokenAny && !/[.!?…]\S*\s|\n/.test(fresh)) return
    parsedTo = markdown.length
    emitFrom(markdown.slice(blockStart), false)
  }

  return {
    append: (delta, kind = 'text') => {
      if (finished || session.signal.aborted) return
      if (kind === 'tool') {
        emitFrom(markdown.slice(blockStart), true)
        restart()
        return
      }
      markdown += delta
      read(delta)
    },
    finish: () => {
      if (finished || session.signal.aborted) return
      finished = true
      emitFrom(markdown.slice(blockStart), true)
      output.close()
    },
    abort: session.abort,
    setPaused: session.setPaused,
    done: session.done
  }
}
