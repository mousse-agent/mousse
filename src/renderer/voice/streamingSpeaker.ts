import { fencedBlocks } from '../../shared/chatOnly'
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
  type SpeechHighlightSpan,
  type SpeechPiece
} from '../readAloud/speechText'
import { speakPiecesOnRemoteComputer } from '../speech/remoteSpeechClient'
import type { SpokenSentence } from './unheard'

export interface StreamingSpeaker {
  append: (markdown: string, kind?: 'text' | 'tool' | 'synthetic') => void
  /**
   * The message being read says `markdown` now, in place of all of it given since it began here. What the voice was not
   * given yet of the old words is dropped. False, with nothing kept, when the new ones do not begin with what it was given.
   */
  rewrite: (markdown: string) => boolean
  setHighlightKey?: (key: string | null) => void
  finish: () => void
  abort: () => void
  setPaused: (paused: boolean) => void
  /**
   * The sentences given to the voice so far, and what was heard of each, once it stopped or is done. Text the chat only
   * shows, and the words that point to it, are not among them.
   */
  heard: () => SpokenSentence[]
  /** Its text so far ends a sentence, outside a code block, table or link still being written. */
  whole: () => boolean
  signal: AbortSignal
  done: Promise<void>
}

/** The share of a sentence that counts as all of it: its parts are measured apart, so they may add up to a little less. */
const WHOLE_SHARE = 0.98
/** That share once the voice said everything it was given: only a sentence it skipped is then not heard. */
const WHOLE_SHARE_WHEN_DONE = 0.5

const SENTENCE_END_RE = /[.!?…:。！？]["'”’)\]*_`]*\s*$/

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

/** The start of a numbered list item. */
const NUMBERED_ITEM_RE = /^ {0,3}\d{1,9}[.)]\s/m

/**
 * Where the block after the last blank line outside a code fence starts in `markdown`, or -1. An
 * indented line after the blank line may continue a list item, so it does not start a block.
 */
function lastBlockBoundary(markdown: string): number {
  let boundary = -1
  const fences = fencedBlocks(markdown)
  // Items all written as "1." are numbered by their list, so such a list is read as one block.
  const breaks = NUMBERED_ITEM_RE.test(markdown) ? /\n[ \t]*\n(?=\S)(?!1(?:[.)](?:\s|$)|$))/g : /\n[ \t]*\n(?=\S)/g
  for (const match of markdown.matchAll(breaks)) {
    if (!fences.some((fence) => fence.start <= match.index && match.index < fence.bodyEnd)) boundary = match.index + match[0].length
  }
  return boundary
}

const GFM_TABLE_SEP_RE = /^\s*\|?[\s:|-]+\|[\s:|-]*$/
const GFM_SINGLE_COL_SEP_RE = /^\s*\|[\s:]*-+[\s:]*\|?\s*$/
const isGfmSeparator = (line: string): boolean =>
  line.includes('-') && (GFM_TABLE_SEP_RE.test(line) || GFM_SINGLE_COL_SEP_RE.test(line))

/** Returns index of the first line of an unfinished trailing GFM pipe table, or -1. */
function trailingTableStart(markdown: string): number {
  const lines = markdown.split('\n')
  const offsets: number[] = []
  let running = 0
  for (const line of lines) {
    offsets.push(running)
    running += line.length + 1
  }
  let end = lines.length - 1
  while (end >= 0 && !lines[end]!.trim()) end -= 1
  if (end < 0) return -1
  let lastBlank = end
  while (lastBlank >= 0 && lines[lastBlank]!.trim()) lastBlank -= 1
  // Once a header + separator pair exists in the trailing block, hold back the whole table even if the newest cell has no `|` yet.
  for (let i = lastBlank + 1; i < end; i += 1) {
    if (lines[i]!.includes('|') && isGfmSeparator(lines[i + 1]!)) return offsets[i]!
  }
  // Fallback while the header or separator row is still being typed.
  if (end > lastBlank + 1 && /^\s*\|?[\s:-]+$/.test(lines[end]!) && /[-:]/.test(lines[end]!) && lines[end - 1]!.includes('|')) {
    return offsets[end - 1]!
  }
  if (!lines[end]!.includes('|')) return -1
  let start = end
  while (start > lastBlank + 1 && lines[start - 1]!.includes('|')) start -= 1
  return offsets[start]!
}

/** Avoids speaking an unclosed code fence, unfinished table, inline code span, link/image, or parenthetical. */
function safeStreamingSlice(markdown: string): string {
  const lastFence = fencedBlocks(markdown).at(-1)
  if (lastFence && !lastFence.closed) return markdown.slice(0, lastFence.start)
  const tableStart = trailingTableStart(markdown)
  if (tableStart >= 0) return markdown.slice(0, tableStart)
  const lineBreak = markdown.lastIndexOf('\n')
  const tail = markdown.slice(lineBreak + 1)
  // A new line with only a number so far may be the next item, not more of the line above.
  if (lineBreak >= 0 && /^[\s>]*\d{1,9}(?:[.)]\s*)?$/.test(tail)) return markdown.slice(0, lineBreak)
  if (lineBreak >= 0 && /^[\s>|:+-]*$/.test(tail)) {
    const prevStart = markdown.lastIndexOf('\n', lineBreak - 1) + 1
    if (tail.trim() || markdown.slice(prevStart, lineBreak).includes('|')) return markdown.slice(0, prevStart)
  }

  let cut = markdown.length
  const parenStack: number[] = []
  const bracketStack: number[] = []
  const lastBracketOpen = new Map<number, number>()
  let inTick = false
  let tickStart = -1
  for (let i = 0; i < markdown.length; i += 1) {
    const ch = markdown[i]!
    if (ch === '`') {
      if (inTick) {
        inTick = false
        tickStart = -1
      } else {
        inTick = true
        tickStart = i
      }
      continue
    }
    if (inTick) continue
    if (ch === '(') {
      parenStack.push(i)
    } else if (ch === ')') {
      if (parenStack.length > 0) parenStack.pop()
    } else if (ch === '[') {
      bracketStack.push(i)
    } else if (ch === ']') {
      if (bracketStack.length > 0) lastBracketOpen.set(i, bracketStack.pop()!)
    }
  }
  if (inTick && tickStart >= 0) cut = Math.min(cut, tickStart)
  if (parenStack.length > 0) {
    const openParen = parenStack[0]!
    if (openParen > 0 && markdown[openParen - 1] === ']' && lastBracketOpen.has(openParen - 1)) {
      let target = lastBracketOpen.get(openParen - 1)!
      if (target > 0 && markdown[target - 1] === '!') target -= 1
      cut = Math.min(cut, target)
    } else {
      cut = Math.min(cut, openParen)
    }
  }
  if (bracketStack.length > 0) {
    let target = bracketStack[0]!
    if (target > 0 && markdown[target - 1] === '!') target -= 1
    cut = Math.min(cut, target)
  }
  // Hold back `![alt]` while the following `(` has not arrived yet, and a bare `!` that could begin `![`.
  if (cut === markdown.length && markdown.endsWith(']') && lastBracketOpen.has(markdown.length - 1)) {
    const open = lastBracketOpen.get(markdown.length - 1)!
    if (open > 0 && markdown[open - 1] === '!') cut = open - 1
  }
  if (cut === markdown.length && /(?:^|[\s\n])!$/.test(markdown)) {
    cut -= 1
  }
  return cut < markdown.length ? markdown.slice(0, cut) : markdown
}

/**
 * Where `text` goes on after the words of `said`, however much white space is between them; -1 when it begins otherwise.
 * An indent after a line break stays, as it can make what follows code.
 */
function endOfSaid(text: string, said: string): number {
  const words = said.split(/\s+/).filter(Boolean)
  if (!words.length) return 0
  let at = 0
  for (const [index, word] of words.entries()) {
    const gap = text.slice(at).search(/\S|$/)
    if ((index > 0 && gap === 0) || !text.startsWith(word, at + gap)) return -1
    at += gap + word.length
  }
  // The last word may go on as another one ("cart", "carton"; "3", "3.5"): it must end where it did.
  const rest = text.slice(at)
  if (!/^(?:$|\s|[^\p{L}\p{N}\s]+(?:\s|$))/u.test(rest)) return -1
  return at + /^(?:(?:[ \t]*\r?\n)+|[ \t]*)/.exec(rest)![0].length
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
  /** Every sentence given to the voice, by id in order. */
  const spoken = new Map<number, { text: string; weight: number; heard: number }>()
  let failed = false
  let ended = false
  const say = (piece: SpeechPiece): void => {
    for (const { id, text, weight } of piece.spans ?? []) {
      if (text === null) continue
      // An opening clause and the rest of its sentence are one sentence, shown whole by the later one.
      const known = spoken.get(id)
      spoken.set(id, { text, weight: (known?.weight ?? 0) + weight, heard: known?.heard ?? 0 })
    }
    output.enqueue(piece)
  }
  const session = useReadAloudStore.getState().startStreaming(key, threadId, (route, options) => {
    const pieces = piecesFrom(stream, options.signal)
    if (route.source === 'remote') return speakPiecesOnRemoteComputer(route.node, pieces, options)
    return route.source === 'local'
      ? speakWithLocalStream(route.modelId, pieces, options)
      : speakWithProviderStream(route.providerId, route.modelId, pieces, options)
  }, {
    ...lifecycle,
    ...(lifecycle?.onError ? {
      onError: (message: string) => {
        failed = true
        lifecycle.onError!(message)
      }
    } : {}),
    onHeard: (id, weight) => {
      const sentence = spoken.get(id)
      if (sentence) sentence.heard += weight
    }
  })
  if (!session) return null
  void session.done.then(() => { ended = !failed && !session.signal.aborted }, () => undefined)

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
  /** A numbered list was read in an earlier block, so a list starting at 2 goes on with it. */
  let listContinues = false
  /** Length of `markdown` at the last parse. */
  let parsedTo = 0
  let finished = false
  let spokenAny = false
  let sentenceSpoken = false
  let lastPieceChars = 0
  let lockedEnglish: boolean | undefined
  /** Session-scoped monotonic sentence ID so repeated sentences never collide across re-parses or blocks. */
  let nextSentenceId = 1
  /** Sentence ID reused when an `earlyOpening` clause finishes its opening sentence. */
  let openOpeningId: number | null = null
  let openOpeningLen = 0
  /** Number of complete sentences already emitted from the current block. */
  let emittedSentenceCount = 0
  /** Target DOM highlight key captured into spans as each block emits. */
  let activeHighlightKey: string | null = lifecycle?.highlightKey ?? null

  const resetBlockTracking = (): void => {
    emittedText = ''
    openOpeningId = null
    openOpeningLen = 0
    emittedSentenceCount = 0
  }

  const restart = (): void => {
    markdown = ''
    blockStart = 0
    parsedTo = 0
    spokenAny = false
    sentenceSpoken = false
    lastPieceChars = 0
    lockedEnglish = undefined
    resetBlockTracking()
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
    if (lockedEnglish === undefined && /\p{L}/u.test(safe)) lockedEnglish = looksEnglish(safe)
    const sentences = markdownToSpeechSentences(safe, {
      english: lockedEnglish,
      capabilities,
      previousSpokenText: lastHumanProse,
      listContinues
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
      const spans: SpeechHighlightSpan[] = []
      for (let j = emittedSentenceCount; j <= index; j += 1) {
        const s = sentences[j]!
        let id: number
        let weight: number
        if (j === 0 && openOpeningId !== null) {
          id = openOpeningId
          weight = Math.max(1, s.text.length - openOpeningLen)
          openOpeningId = null
          openOpeningLen = 0
        } else {
          id = nextSentenceId++
          weight = Math.max(1, s.text.length)
        }
        spans.push({
          id,
          text: s.synthetic ? null : (s.displayText ?? s.text),
          weight,
          ...(activeHighlightKey ? { targetKey: activeHighlightKey } : {})
        })
      }
      emittedSentenceCount = index + 1
      say({ text: piece, pauseAfter: sentence.pauseAfter, spans })
    }
    if (flush && latestHumanProse) lastHumanProse = latestHumanProse
    if (flush && NUMBERED_ITEM_RE.test(raw)) listContinues = true
    if (!spokenAny && !isProvider && !sentences[0]?.synthetic) {
      const opening = earlyOpening(text.slice(emittedText.length).trimStart())
      if (opening) {
        spokenAny = true
        emittedText = emittedText ? `${emittedText} ${opening}` : opening
        openOpeningId = nextSentenceId++
        openOpeningLen = opening.length
        const openingDisplay = sentences[0]?.displayText
          ? sentences[0].displayText.split(/\s+/).slice(0, opening.trim().split(/\s+/).length).join(' ')
          : opening
        say({
          text: opening,
          continues: true,
          spans: [{
            id: openOpeningId,
            text: openingDisplay || opening,
            weight: Math.max(1, opening.length),
            ...(activeHighlightKey ? { targetKey: activeHighlightKey } : {})
          }]
        })
      }
    }
  }

  /** Reads what is new: a block that ended is spoken in full, then the block still arriving. */
  const read = (delta: string): void => {
    if (markdown.slice(-delta.length - 1).includes('\n')) {
      const boundary = lastBlockBoundary(markdown.slice(blockStart))
      if (boundary > 0) {
        const blockRaw = markdown.slice(blockStart, blockStart + boundary)
        const probeSentences = markdownToSpeechSentences(blockRaw, {
          english: lockedEnglish ?? looksEnglish(blockRaw),
          capabilities,
          previousSpokenText: lastHumanProse,
          listContinues
        })
        // Keep synthetic-only blocks buffered so consecutive rich blocks coalesce into one reference.
        const onlySynthetic = probeSentences.length > 0 && probeSentences.every((sentence) => sentence.synthetic)
        if (onlySynthetic) return
        emitFrom(blockRaw, true)
        blockStart += boundary
        resetBlockTracking()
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
      if (kind === 'synthetic') {
        emitFrom(markdown.slice(blockStart), true)
        restart()
        const refText = delta.trim()
        if (!refText) return
        say({
          text: refText,
          pauseAfter: 0.75,
          spans: [{
            id: nextSentenceId++,
            text: null,
            weight: Math.max(1, refText.length),
            ...(activeHighlightKey ? { targetKey: activeHighlightKey } : {})
          }]
        })
        return
      }
      markdown += delta
      read(delta)
    },
    rewrite: (next) => {
      if (finished || session.signal.aborted) return false
      // Nothing of the old words was said: they do not decide the language of the new ones.
      if (!spokenAny) lockedEnglish = undefined
      const start = endOfSaid(next, markdown.slice(0, blockStart))
      const text = start < 0 ? '' : markdownToSpeechSentences(safeStreamingSlice(next.slice(start)), {
        english: lockedEnglish, capabilities, previousSpokenText: lastHumanProse, listContinues
      }).map((sentence) => sentence.text).join(' ')
      const goesOn = start >= 0 && text.startsWith(emittedText) && endOfSaid(text, emittedText) >= 0
      markdown = goesOn ? next : ''
      blockStart = goesOn ? start : 0
      parsedTo = 0
      if (goesOn) read(next)
      return goesOn
    },
    setHighlightKey: (nextKey) => {
      activeHighlightKey = nextKey
    },
    finish: () => {
      if (finished || session.signal.aborted) return
      finished = true
      emitFrom(markdown.slice(blockStart), true)
      output.close()
    },
    abort: session.abort,
    setPaused: session.setPaused,
    heard: () => [...spoken.values()].map(({ text, weight, heard }) => ({
      text,
      heard: heard >= weight * (ended ? WHOLE_SHARE_WHEN_DONE : WHOLE_SHARE) ? 'whole' : heard > 0 ? 'cut' : 'none'
    })),
    whole: () => {
      const block = markdown.slice(blockStart)
      return SENTENCE_END_RE.test(block) && safeStreamingSlice(block) === block
    },
    signal: session.signal,
    done: session.done
  }
}
