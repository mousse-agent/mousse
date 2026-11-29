import type { RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { speakWithLocalStream } from '../readAloud/localEngine'
import { speakWithProviderStream } from '../readAloud/providerEngine'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { markdownToSpeechText, openingSpeechClause, splitSentences } from '../readAloud/speechText'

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

function* prose(nodes: readonly RootContent[]): Generator<RootContent> {
  for (const node of nodes) {
    if (node.type === 'paragraph' || node.type === 'heading') yield node
    else if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') yield* prose(node.children)
  }
}

/** Keep the last line until the next line rules out a GFM table divider. */
function confirmedTextEnd(markdown: string): number {
  const lineBreak = markdown.lastIndexOf('\n')
  if (lineBreak < 0) return 0
  const tail = markdown.slice(lineBreak + 1)
  return /^[\s>|:+-]*$/.test(tail) ? markdown.lastIndexOf('\n', lineBreak - 1) + 1 : lineBreak + 1
}

async function* sentencesFrom(stream: ReadableStream<string>, signal: AbortSignal): AsyncGenerator<string> {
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
export function startStreamingSpeaker(key: string, threadId: string | null): StreamingSpeaker | null {
  let output!: ReadableStreamDefaultController<string>
  const stream = new ReadableStream<string>({
    start(controller) { output = controller }
  })
  const session = useReadAloudStore.getState().startStreaming(key, threadId, (selection, options) => {
    const sentences = sentencesFrom(stream, options.signal)
    return selection.source === 'local'
      ? speakWithLocalStream(selection.modelId, sentences, options)
      : speakWithProviderStream(selection.providerId, selection.modelId, sentences, options)
  })
  if (!session) return null

  const useOpeningClause = session.selection.source === 'local'
  const spokenByBlock = new Map<number, number>()
  let first = true
  let markdown = ''
  let previousEnd = 0
  let finished = false
  session.signal.addEventListener('abort', () => {
    markdown = ''
    spokenByBlock.clear()
    if (!stream.locked) void stream.cancel()
  }, { once: true })

  const prepare = (): void => {
    const text = markdown.replace(/\r\n?/g, '\n')
    const safeEnd = finished ? text.length : confirmedTextEnd(text)
    if (!finished && safeEnd <= previousEnd) return
    previousEnd = safeEnd
    for (const node of prose(markdownParser.parse(text).children)) {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start === undefined || end === undefined || start >= safeEnd) continue
      const prepared = markdownToSpeechText(text.slice(start, Math.min(end, safeEnd)))
      const sentences = splitSentences(prepared, !finished && end >= safeEnd)
      const alreadySpoken = spokenByBlock.get(start) ?? 0
      for (const sentence of sentences.slice(alreadySpoken)) {
        const clips = first && useOpeningClause ? openingSpeechClause(sentence) : null
        first = false
        for (const clip of clips ?? [sentence]) output.enqueue(clip)
      }
      if (sentences.length > alreadySpoken) spokenByBlock.set(start, sentences.length)
    }
  }

  return {
    append: (delta, kind = 'text') => {
      if (finished || session.signal.aborted || kind === 'tool') return
      markdown += delta
      prepare()
    },
    finish: () => {
      if (finished || session.signal.aborted) return
      finished = true
      prepare()
      output.close()
    },
    abort: session.abort,
    done: session.done
  }
}
