/**
 * Where the quotes of a sent message were selected (issue #2041), told to the agent and never shown. A quote is only its
 * words, so two of the same words read the same; the message they are in, their place in it and the words around them
 * say which one is meant. A quote with no known place (typed by hand, or from an older app) is told nothing of, never a
 * guess.
 */

/** Words selected in a message: UTF-16 offsets in one of its text parts, as the page shows that text (not its Markdown). */
export interface QuoteSource {
  messageId: string
  /** Which of the message's text parts; a bot's message has one. */
  part: number
  start: number
  end: number
  /** The words shown just before and after, cut to `QUOTE_CONTEXT_CHARS`; empty where the text starts or ends. */
  before?: string
  after?: string
  /** The quote was selected on past this text: only its first words are here. */
  goesOn?: true
}

/** The source of the quote at `quote` (from 0) of a message's quotes (`splitSentQuotes`). */
export interface SentQuoteSource extends QuoteSource {
  quote: number
}

/** A whole message replied to: the quote at `quote` is its words, or the first of them. */
export interface SentReplySource {
  quote: number
  messageId: string
}

export const QUOTE_CONTEXT_CHARS = 80
/** The most quotes of one message whose places are sent. */
export const MAX_QUOTE_SOURCES = 50
const MAX_ID_CHARS = 200
/** Room for the "…" of a cut. */
const MAX_CONTEXT_CHARS = QUOTE_CONTEXT_CHARS + 1
const PREVIEW_CHARS = 60

const isPlace = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isContext = (value: unknown): value is string | undefined => value === undefined || (typeof value === 'string' && value.length <= MAX_CONTEXT_CHARS)

export function parseQuoteSource(value: unknown): QuoteSource | null {
  const { messageId, part, start, end, before, after, goesOn } = (value ?? {}) as Partial<Record<keyof QuoteSource, unknown>>
  if (typeof messageId !== 'string' || !messageId || messageId.length > MAX_ID_CHARS || /\s/.test(messageId)) return null
  if (!isPlace(part) || !isPlace(start) || !isPlace(end) || end <= start || !isContext(before) || !isContext(after)) return null
  return { messageId, part, start, end, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }), ...(goesOn === true ? { goesOn } : {}) }
}

/** The sources in `value` whose quote is among a message's `quotes`, one for each quote at most; null when it is no list of sources. */
export function parseSentQuoteSources(value: unknown, quotes: number): SentQuoteSource[] | null {
  if (!Array.isArray(value) || value.length > MAX_QUOTE_SOURCES) return null
  const sources: SentQuoteSource[] = []
  for (const entry of value) {
    const source = parseQuoteSource(entry)
    const quote = (entry as { quote?: unknown } | null)?.quote
    if (!source || !isPlace(quote) || quote >= quotes || sources.some((other) => other.quote === quote)) return null
    sources.push({ quote, ...source })
  }
  return sources.sort((a, b) => a.quote - b.quote)
}

const flat = (text: string) => text.replace(/\s+/g, ' ')
/** Whether a cut at `at` would split a character of two code units, such as an emoji. */
const splits = (text: string, at: number) => /[\udc00-\udfff]/.test(text[at] ?? '')

/** The first `max` characters of `text`, with "…" where it is cut. */
const opening = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, splits(text, max) ? max - 1 : max)}…`)

/** The end of `text`, as the words before a quote. */
export function contextBefore(text: string): string {
  const words = flat(text).trimStart()
  const from = words.length - QUOTE_CONTEXT_CHARS
  return from <= 0 ? words : `…${words.slice(splits(words, from) ? from + 1 : from)}`
}

/** The start of `text`, as the words after a quote. */
export const contextAfter = (text: string): string => opening(flat(text).trimEnd(), QUOTE_CONTEXT_CHARS)

export type SentSegment = { kind: 'text'; text: string } | { kind: 'quote'; text: string }

/** Splits a sent message at its Markdown quote paragraphs, as the composer writes a quote (`expandQuoteTokens`). */
export function splitSentQuotes(text: string): SentSegment[] {
  const spans: Array<{ index: number; end: number; text: string }> = []
  if (text.includes('>')) {
    // Each paragraph whose every line starts with `>`.
    for (let start = 0; start < text.length; ) {
      const found = text.indexOf('\n\n', start)
      const end = found < 0 ? text.length : found
      const lines = text.slice(start, end).split('\n')
      if (lines.every((line) => line.startsWith('>'))) {
        const quoted = lines.map((line) => line.slice(1).replace(/^ /, '')).join('\n').trim()
        if (quoted) spans.push({ index: start, end, text: quoted })
      }
      start = end + 2
      while (text[start] === '\n') start += 1
    }
  }
  if (!spans.length) return [{ kind: 'text', text }]
  const segments: SentSegment[] = []
  let from = 0
  for (const span of spans) {
    let before = text.slice(from, span.index).replace(/\n\n$/, '')
    if (from > 0) before = before.replace(/^\n\n/, '')
    if (before) segments.push({ kind: 'text', text: before })
    segments.push({ kind: 'quote', text: span.text })
    from = span.end
  }
  const rest = text.slice(from).replace(/^\n\n/, '')
  if (rest) segments.push({ kind: 'text', text: rest })
  return segments
}

/** The words of each quote of a sent message, in order. */
export const sentQuotesOf = (text: string): string[] => splitSentQuotes(text).flatMap((segment) => (segment.kind === 'quote' ? [segment.text] : []))

/**
 * What the agent is told of one quote, on one line: words and context are JSON strings, so none reads as Mousse's. `ref`:
 * what a bot's own history calls the message (`j12`), which it reads beside the message's words.
 */
export function quoteSourceLine(source: SentQuoteSource | SentReplySource, words: string, ref?: string): string {
  const named = `- quote ${source.quote + 1} (${JSON.stringify(opening(flat(words).trim(), PREVIEW_CHARS))})`
  const message = ref ? `message ${ref} (${source.messageId})` : `message ${source.messageId}`
  if (!('start' in source)) return `${named}: the whole of ${message}`
  const { before, after } = source
  const around = [
    before === undefined ? '' : before ? `right after ${JSON.stringify(before)}` : 'at its start',
    source.goesOn ? 'to its end, where the quote goes on into what comes after it' : after === undefined ? '' : after ? `right before ${JSON.stringify(after)}` : 'at its end'
  ].filter(Boolean)
  const place = `offsets ${source.start}–${source.end} in its text as shown${source.part ? ` (part ${source.part})` : ''}`
  return `${named}: ${[message, place, ...around].join(', ')}`
}

// A block of references with none in it: every app hides one, and draws nothing for it (`extractChatReferences`).
const NOTE_START = '[Mousse references data="%5B%5D"]\nWhere the quotes in this message were selected. Its sender does not see this note. '
const NOTE_END = '\n[/Mousse references]'

/**
 * The note after a message's words that tells the agent where its quotes are from; empty with nothing to tell. For a bot,
 * `refOf` gives each message's ref in its history: a bot reads its chat by those, a thread's agent by message ids.
 */
export function quoteSourcesNote(text: string, sources: ReadonlyArray<SentQuoteSource | SentReplySource>, refOf?: (messageId: string) => string | undefined): string {
  if (!sources.length) return ''
  const quotes = sentQuotesOf(text)
  const lines = sources.flatMap((source) => (quotes[source.quote] === undefined ? [] : [quoteSourceLine(source, quotes[source.quote]!, refOf?.(source.messageId))]))
  const lookUp = refOf ? 'memory_read shows a message by its ref, such as j12.' : 'thread_read shows a message by its id.'
  return lines.length ? `${NOTE_START}${lookUp}\n${lines.join('\n')}${NOTE_END}` : ''
}

export function splitQuoteNote(content: string): { text: string; note: string } {
  const start = content.indexOf(NOTE_START)
  const end = start < 0 ? -1 : content.indexOf(NOTE_END, start)
  if (end < 0) return { text: content, note: '' }
  const after = end + NOTE_END.length
  return { text: content.slice(0, start).trimEnd() + content.slice(after), note: content.slice(start, after) }
}

export function withoutQuoteSourcesNote(content: string): string {
  return splitQuoteNote(content).text
}
