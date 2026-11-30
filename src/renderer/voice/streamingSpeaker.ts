import type { Heading, Paragraph, PhrasingContent, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { speakWithLocalStream } from '../readAloud/localEngine'
import { speakWithProviderStream } from '../readAloud/providerEngine'
import { useReadAloudStore, type StreamingReadOptions } from '../readAloud/readAloudStore'
import { markdownToSpeechText, splitSentences, type SpeechPiece } from '../readAloud/speechText'

export interface StreamingSpeaker {
  /** Append a delta from the assistant reply. Tool rows do not enter the speech stream. */
  append: (markdown: string, kind?: 'text' | 'tool') => void
  /** Flush the last sentence and let the queued speech finish. */
  finish: () => void
  /** Stop this reply immediately, including if it is waiting for text or audio. */
  abort: () => void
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

/** Keep pipe-delimited headers and lines followed by a possible divider until the table is known. */
function confirmedTextEnd(markdown: string): number {
  const lineBreak = markdown.lastIndexOf('\n')
  const tail = markdown.slice(lineBreak + 1)
  if (lineBreak >= 0 && /^[\s>|:+-]*$/.test(tail)) return markdown.lastIndexOf('\n', lineBreak - 1) + 1
  return tail.includes('|') ? lineBreak + 1 : markdown.length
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
  const session = useReadAloudStore.getState().startStreaming(key, threadId, (selection, options) => {
    const pieces = piecesFrom(stream, options.signal)
    return selection.source === 'local'
      ? speakWithLocalStream(selection.modelId, pieces, options)
      : speakWithProviderStream(selection.providerId, selection.modelId, pieces, options)
  }, lifecycle)
  if (!session) return null

  const spokenByBlock = new Map<number, number>()
  let markdown = ''
  let previousEnd = 0
  let finished = false
  session.signal.addEventListener('abort', () => {
    markdown = ''
    spokenByBlock.clear()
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
      const pending = !blockEnded && (end >= safeEnd || end >= contentEnd)
      if (pending && hasUnfinishedInline(node.children, text, sliceEnd)) continue
      // Markdown preparation trims whitespace. Keep the boundary that confirms a terminal mark.
      const prepared = markdownToSpeechText(raw) + (pending && /\s/.test(text[sliceEnd] ?? raw.at(-1) ?? '') ? ' ' : '')
      const sentences = splitSentences(prepared, pending)
      const alreadySpoken = spokenByBlock.get(start) ?? 0
      for (const sentence of sentences.slice(alreadySpoken)) output.enqueue({ text: sentence })
      if (sentences.length > alreadySpoken) spokenByBlock.set(start, sentences.length)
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
    done: session.done
  }
}
