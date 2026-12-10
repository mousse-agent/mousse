import type { Heading, Paragraph, PhrasingContent, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { speakWithLocalStream } from '../readAloud/localEngine'
import { speakWithProviderStream } from '../readAloud/providerEngine'
import { useReadAloudStore, type StreamingReadOptions } from '../readAloud/readAloudStore'
import { speakPiecesOnRemoteComputer } from '../speech/remoteSpeechClient'
import { markdownToSpeechText, splitSentences, type SpeechPiece } from '../readAloud/speechText'

export interface StreamingSpeaker {
  /** Append a delta from the assistant reply. Tool rows do not enter the speech stream. */
  append: (markdown: string, kind?: 'text' | 'tool') => void
  /** Flush the last sentence and let the queued speech finish. */
  finish: () => void
  /** Stop this reply immediately, including if it is waiting for text or audio. */
  abort: () => void
  /** Hold or let out the audio; the reply keeps its place and queued speech. */
  setPaused: (paused: boolean) => void
  done: Promise<void>
}

const markdownParser = unified().use(remarkParse).use(remarkGfm)

function* prose(nodes: readonly RootContent[]): Generator<Paragraph | Heading> {
  for (const node of nodes) {
    if (node.type === 'paragraph' || node.type === 'heading') yield node
    else if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') yield* prose(node.children)
  }
}

// The parser leaves unclosed inline markup in text nodes. Skip escaped delimiters.
const UNFINISHED_INLINE = /\\[\s\S]|(`|\[(?:\\[\s\S]|[^[\]\\])*(?:\](?:\([^)]*|\[[^\]]*)?)?$)/g

function hasUnfinishedInline(nodes: readonly PhrasingContent[], text: string, limit: number): boolean {
  return nodes.some((node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || start >= limit) return false
    if (node.type === 'text') {
      const raw = text.slice(start, Math.min(end, limit))
      return [...raw.matchAll(UNFINISHED_INLINE)].some((match) => match[1] !== undefined)
    }
    if (end > limit) return true
    return (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') &&
      hasUnfinishedInline(node.children, text, limit)
  })
}

/**
 * Keep pipe-delimited headers, and lines followed by a possible divider, until the table is known.
 * A finished line without a pipe cannot become a table header, so it is confirmed at its line break
 * instead of waiting for the next line's first word.
 */
function confirmedTextEnd(markdown: string): number {
  const lineBreak = markdown.lastIndexOf('\n')
  const tail = markdown.slice(lineBreak + 1)
  if (lineBreak >= 0 && /^[\s>|:+-]*$/.test(tail)) {
    const lineStart = markdown.lastIndexOf('\n', lineBreak - 1) + 1
    if (tail.trim() || markdown.slice(lineStart, lineBreak).includes('|')) return lineStart
    return markdown.length
  }
  return tail.includes('|') ? lineBreak + 1 : markdown.length
}

/**
 * Whether the confirmed text after a block ends it for good: a blank line ends any block, and a line
 * break ends a heading. Its last words are voiced then, even without a closing mark, instead of
 * waiting for the next block's first word.
 */
function blockClosed(node: Paragraph | Heading, after: string): boolean {
  return /\n[ \t>]*\n/.test(after) || (node.type === 'heading' && after.includes('\n'))
}

/** The opening words of a reply are voiced before their sentence ends once they make a clause of at least this many words... */
const EARLY_CLAUSE_WORDS = 3
/** ...or this many words, so the first audio does not wait for a long first sentence. */
const EARLY_WORDS = 7

/**
 * The opening of an unfinished sentence worth voicing now: up to a comma, semicolon, colon or dash
 * after at least `EARLY_CLAUSE_WORDS` words, else the first `EARLY_WORDS` words. Only words followed
 * by a space count, since the last one may still grow.
 */
export function earlyOpening(tail: string): string | null {
  let count = 0
  for (const match of tail.matchAll(/\S+(?=\s)/g)) {
    count++
    const end = match.index + match[0].length
    if (count >= EARLY_CLAUSE_WORDS && /^[-–—]$|[,;:—]$/.test(match[0])) return tail.slice(0, end).replace(/\s+[-–—]$/, '')
    if (count >= EARLY_WORDS) return tail.slice(0, end)
  }
  return null
}

/** What follows the complete sentences of `prepared`. */
function unfinishedTail(prepared: string, sentences: readonly string[]): string {
  let at = 0
  for (const sentence of sentences) at = prepared.indexOf(sentence, at) + sentence.length
  return prepared.slice(at).trimStart()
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

/** Starts a reply in the same session the sidebar uses for Read aloud. Opens the model picker if needed. */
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

  const spokenByBlock = new Map<number, number>()
  let markdown = ''
  let previousEnd = 0
  let finished = false
  /** Whether this stretch of the reply, since its start or its last tool row, has voiced anything. */
  let spokenAny = false
  /** The opening of a block's next sentence, already voiced before the sentence ended. */
  let early: { block: number; words: number } | null = null
  const emit = (block: number, sentence: string): void => {
    spokenAny = true
    if (early?.block !== block) return output.enqueue({ text: sentence })
    const rest = sentence.split(/\s+/).slice(early.words).join(' ')
    early = null
    if (rest) output.enqueue({ text: rest })
  }
  session.signal.addEventListener('abort', () => {
    markdown = ''
    spokenByBlock.clear()
    early = null
    if (!stream.locked) void stream.cancel()
  }, { once: true })

  const prepare = (blockEnded = false): void => {
    const text = markdown.replace(/\r\n?/g, '\n')
    const safeEnd = blockEnded ? text.length : confirmedTextEnd(text)
    if (!blockEnded && safeEnd <= previousEnd) return
    previousEnd = safeEnd
    const contentEnd = text.trimEnd().length
    for (const node of prose(markdownParser.parse(text).children)) {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start === undefined || end === undefined || start >= safeEnd) continue
      const sliceEnd = Math.min(end, safeEnd)
      const raw = text.slice(start, sliceEnd)
      const pending = !blockEnded && (end >= safeEnd || end >= contentEnd) && !blockClosed(node, text.slice(end, safeEnd))
      if (pending && hasUnfinishedInline(node.children, text, sliceEnd)) continue
      // Markdown preparation trims whitespace. Keep the boundary that confirms a terminal mark.
      const prepared = markdownToSpeechText(raw) + (pending && /\s/.test(text[sliceEnd] ?? raw.at(-1) ?? '') ? ' ' : '')
      const sentences = splitSentences(prepared, pending)
      const alreadySpoken = spokenByBlock.get(start) ?? 0
      for (const sentence of sentences.slice(alreadySpoken)) emit(start, sentence)
      if (sentences.length > alreadySpoken) spokenByBlock.set(start, sentences.length)
      // Start speaking a long first sentence at its first clause instead of waiting for its end.
      if (pending && !spokenAny && !early) {
        const opening = earlyOpening(unfinishedTail(prepared, sentences))
        if (opening) {
          output.enqueue({ text: opening, continues: true })
          spokenAny = true
          early = { block: start, words: opening.split(/\s+/).length }
        }
      }
    }
  }

  return {
    append: (delta, kind = 'text') => {
      if (finished || session.signal.aborted) return
      if (kind === 'tool') {
        prepare(true)
        markdown = ''
        spokenByBlock.clear()
        previousEnd = 0
        spokenAny = false
        // Block offsets restart after a tool row. An opening whose block never finished (it became
        // a table, say) must not trim the next stretch's first sentence.
        early = null
        return
      }
      markdown += delta
      prepare()
    },
    finish: () => {
      if (finished || session.signal.aborted) return
      finished = true
      prepare(true)
      output.close()
    },
    abort: session.abort,
    setPaused: session.setPaused,
    done: session.done
  }
}
