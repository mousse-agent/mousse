/**
 * Quotes in the composer (#364): text selected in a conversation is replied to with a reply pill that sits in
 * the composer's text where it was inserted. The text box holds a short token for it, bracketed by two invisible
 * isolate marks, which the input backdrop paints as a pill with a reply icon in the token's first (blank) slot; the
 * quoted words live in a registry keyed by the token. On send each token becomes the quoted words as a Markdown quote
 * (every line starting with `>`), with one blank line above and below; the sent bubble shows those paragraphs as pills
 * again (`splitSentQuotes`). The quote is in the text itself, so a message shows its pills on every computer.
 */

const OPEN = '\u2068'
const CLOSE = '\u2069'
const NBSP = '\u00a0'
/** An em space: the blank slot, one character wide, where the pill's reply icon is drawn. */
const ICON_SLOT = '\u2003'
const PREVIEW_CHARS = 32
const STORAGE_KEY = 'mousse.composerQuotes'
const MAX_KEPT = 200

/** The opening mark and the icon slot that start every token: where the pill's icon goes. */
export const QUOTE_TAG_LENGTH = OPEN.length + ICON_SLOT.length

/** Token → quoted words. Kept across thread switches and restarts, as drafts are. */
export type QuoteRegistry = Map<string, string>

export interface QuoteTokenSpan {
  index: number
  length: number
  token: string
  text: string
}

function previewOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const short = flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : flat
  return short.replace(/ /g, NBSP)
}

/** The token for `text`: the same words give the same token; other words with the same opening get a number. */
export function quoteTokenFor(text: string, registry: QuoteRegistry): string {
  const preview = previewOf(text)
  for (let n = 1; ; n += 1) {
    const token = `${OPEN}${ICON_SLOT}${NBSP}“${preview}”${n > 1 ? `${NBSP}${n}` : ''}${CLOSE}`
    const held = registry.get(token)
    if (held === undefined || held === text) return token
  }
}

/** Every registered quote token in `input`, in order. A token whose text was edited is no longer one. */
export function findQuoteTokens(input: string, registry: QuoteRegistry): QuoteTokenSpan[] {
  const spans: QuoteTokenSpan[] = []
  if (!input.includes(OPEN)) return spans
  const pattern = new RegExp(`${OPEN}[^${OPEN}${CLOSE}]*${CLOSE}`, 'g')
  for (const match of input.matchAll(pattern)) {
    const text = registry.get(match[0])
    if (text !== undefined) spans.push({ index: match.index, length: match[0].length, token: match[0], text })
  }
  return spans
}

/** `text` as a Markdown quote: every line starts with `>`, a blank one with `>` alone. */
function asBlockquote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*\n|\s+$/g, '')
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
}

/**
 * `message` opened by `quote`, as `expandQuoteTokens` writes a quote: a Markdown quote alone in its paragraph, then the
 * message. Replying to a whole message (`composerReply.ts`) sends its opening this way, so the bubble shows its pill.
 */
export function withLeadingQuote(message: string, quote: string): string {
  const quoted = asBlockquote(quote)
  if (!quoted) return message
  const rest = message.replace(/^\s+/, '')
  return rest ? `${quoted}\n\n${rest}` : quoted
}

/** The message text an agent gets: each quote as a Markdown quote, alone in its paragraph. */
export function expandQuoteTokens(input: string, registry: QuoteRegistry): string {
  const spans = findQuoteTokens(input, registry)
  if (!spans.length) return input
  let out = ''
  let from = 0
  for (const span of spans) {
    // Words after an earlier pill start their own paragraph: the spaces typed after that pill go.
    const between = input.slice(from, span.index)
    const before = (out + (from > 0 ? between.replace(/^\s+/, '') : between)).replace(/\s+$/, '')
    out = `${before}${before ? '\n\n' : ''}${asBlockquote(span.text)}\n\n`
    from = span.index + span.length
  }
  const rest = input.slice(from).replace(/^\s+/, '')
  return rest ? out + rest : out.replace(/\s+$/, '')
}

/**
 * Inserts the pill for `text` over `start`..`end` of `input`, with a space on either side where it touches other
 * words. Returns the new value and the caret after the pill.
 */
export function insertQuoteToken(input: string, start: number, end: number, token: string): { value: string; caret: number } {
  const before = input.slice(0, start)
  const after = input.slice(end)
  const lead = before && !/\s$/.test(before) ? ' ' : ''
  const trail = after.startsWith(' ') ? '' : ' '
  const head = `${before}${lead}${token}${trail}`
  return { value: head + after, caret: head.length }
}

/** The span a collapsed caret sits strictly inside, so the caret can be moved off the pill. */
export function quoteTokenAround(spans: QuoteTokenSpan[], caret: number): QuoteTokenSpan | undefined {
  return spans.find((span) => caret > span.index && caret < span.index + span.length)
}

/** Backspace right after a pill, or Delete right before one, removes the whole pill. */
export function deleteQuoteTokenAt(
  input: string,
  spans: QuoteTokenSpan[],
  caret: number,
  key: 'Backspace' | 'Delete'
): { value: string; caret: number } | null {
  const span = spans.find((item) => (key === 'Backspace' ? item.index + item.length === caret : item.index === caret))
  if (!span) return null
  return { value: input.slice(0, span.index) + input.slice(span.index + span.length), caret: span.index }
}

let shared: QuoteRegistry | null = null
/** Tokens whose words are never written to disk (`registerQuote`). */
const unkept = new Set<string>()

/** The app's one registry, read from local storage on first use. */
export function quoteRegistry(): QuoteRegistry {
  if (shared) return shared
  shared = new Map()
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]') as unknown
    if (Array.isArray(saved)) {
      for (const entry of saved) if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') shared.set(entry[0], entry[1])
    }
  } catch {
    // A broken saved list starts empty: pills in old drafts then read as their plain text.
  }
  return shared
}

/**
 * Registers `text` and returns its token. The newest quotes are kept; the oldest go past the limit. `memoryOnly`: the
 * words stay out of local storage, as a Group's messages are never on disk unencrypted. Its drafts end with the window too.
 */
export function registerQuote(text: string, memoryOnly = false): string {
  const registry = quoteRegistry()
  const token = quoteTokenFor(text, registry)
  if (!memoryOnly) unkept.delete(token)
  else if (!registry.has(token)) unkept.add(token)
  registry.delete(token)
  registry.set(token, text)
  while (registry.size > MAX_KEPT) {
    const oldest = registry.keys().next().value as string
    registry.delete(oldest)
    unkept.delete(oldest)
  }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...registry].filter(([held]) => !unkept.has(held))))
  } catch {
    // Storage full or unavailable: the quote still works until the app closes.
  }
  return token
}

export type SentSegment = { kind: 'text'; text: string } | { kind: 'quote'; text: string }

/** Splits a sent message at Markdown quote paragraphs, as written by `expandQuoteTokens`. */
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

/** `expandQuoteTokens` with the app's registry. */
export function expandComposerQuotes(input: string): string {
  return expandQuoteTokens(input, quoteRegistry())
}

/** Asks the composer of the conversation `source` is in to take a quote. */
export const COMPOSER_QUOTE_EVENT = 'mousse:composer-quote'

export interface ComposerQuoteDetail {
  target: HTMLTextAreaElement
  text: string
}
