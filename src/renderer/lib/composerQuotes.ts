/**
 * Quotes in the composer (#364): text selected in a conversation is replied to with a reply pill that sits in
 * the composer's text where it was inserted. The text box holds a short token for it, bracketed by two invisible
 * isolate marks, which the input backdrop paints as a pill with a reply icon in the token's first (blank) slot; the
 * quoted words live in a registry keyed by the token. On send each token becomes the quoted words as a Markdown quote
 * (every line starting with `>`), with one blank line above and below; the sent bubble shows those paragraphs as pills
 * again (`splitSentQuotes`). The quote is in the text itself, so a message shows its pills on every computer.
 */

import { MAX_QUOTE_SOURCES, parseQuoteSource, quoteSourcesNote, sentQuotesOf, type QuoteSource, type SentQuoteSource, type SentReplySource } from '../../shared/quoteSources'

export { splitSentQuotes, type QuoteSource, type SentSegment } from '../../shared/quoteSources'

const OPEN = '\u2068'
const CLOSE = '\u2069'
const NBSP = '\u00a0'
/** An em space: the blank slot, one character wide, where the pill's reply icon is drawn. */
const ICON_SLOT = '\u2003'
const PREVIEW_CHARS = 32
/** Zero-width: tells apart the tokens of the same words selected in two places, which look the same. */
const SAME_WORDS_MARK = '\u2060'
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

/**
 * The token for `text`: the same words give the same token; other words with the same opening get a number. A token that
 * is `elsewhere` holds the same words selected in another place: these get a token of their own, which looks the same.
 */
export function quoteTokenFor(text: string, registry: QuoteRegistry, elsewhere: (token: string) => boolean = () => false): string {
  const preview = previewOf(text)
  for (let n = 1, copy = 0; ; ) {
    const token = `${OPEN}${ICON_SLOT}${NBSP}“${preview}”${n > 1 ? `${NBSP}${n}` : ''}${SAME_WORDS_MARK.repeat(copy)}${CLOSE}`
    const held = registry.get(token)
    if (held === undefined || (held === text && !elsewhere(token))) return token
    if (held === text) copy += 1
    else n += 1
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
/** Where the words of a token were selected, and in which conversation, when that is known; kept and dropped with its words. */
const tokenSources = new Map<string, HeldSource>()
/** Tokens whose words are never written to disk (`registerQuote`). */
const unkept = new Set<string>()

interface HeldSource {
  source: QuoteSource
  /** The thread's or the bot's id: another conversation is never told of its messages. */
  conversation?: string
}

function heldSourceOf(value: unknown): HeldSource | null {
  const held = value as { source?: unknown; conversation?: unknown } | null | undefined
  const source = parseQuoteSource(held?.source)
  return source && { source, ...(typeof held?.conversation === 'string' ? { conversation: held.conversation } : {}) }
}

const sameSource = (a: HeldSource | undefined, b: HeldSource | undefined) =>
  a?.conversation === b?.conversation && a?.source.messageId === b?.source.messageId &&
  a?.source.part === b?.source.part && a?.source.start === b?.source.start && a?.source.end === b?.source.end

// Persist the place, never adjacent words. Remove those words from preview drafts on first read too.
const draftField = (field: string, value: unknown) => field === 'before' || field === 'after' ? undefined : value

/** The app's one registry, read from local storage on first use. */
export function quoteRegistry(): QuoteRegistry {
  if (shared) return shared
  shared = new Map()
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]'
    const saved = JSON.parse(raw, draftField) as unknown
    if (/"(?:before|after)":/.test(raw)) {
      try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(saved)) } catch { /* The draft is still readable when storage is full. */ }
    }
    if (Array.isArray(saved)) {
      for (const entry of saved) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') continue
        shared.set(entry[0], entry[1])
        const held = heldSourceOf(entry[2])
        if (held) tokenSources.set(entry[0], held)
      }
    }
  } catch {
    // A broken saved list starts empty: pills in old drafts then read as their plain text.
  }
  return shared
}

/**
 * Registers `text`, selected at `source` in `conversation` when that is known, and returns its token. The newest quotes are kept; the
 * oldest go past the limit. `memoryOnly`: the words stay out of local storage, as a Group's messages are never on disk
 * unencrypted. Its drafts end with the window too.
 */
export function registerQuote(text: string, memoryOnly = false, source?: QuoteSource, conversation?: string): string {
  const registry = quoteRegistry()
  const place = source && { source, ...(conversation ? { conversation } : {}) }
  const token = quoteTokenFor(text, registry, (held) => !sameSource(tokenSources.get(held), place))
  if (place) tokenSources.set(token, place)
  if (!memoryOnly) unkept.delete(token)
  else if (!registry.has(token)) unkept.add(token)
  registry.delete(token)
  registry.set(token, text)
  while (registry.size > MAX_KEPT) {
    const oldest = registry.keys().next().value as string
    registry.delete(oldest)
    tokenSources.delete(oldest)
    unkept.delete(oldest)
  }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...registry].filter(([held]) => !unkept.has(held)).map(([held, words]) => [held, words, tokenSources.get(held)]), draftField))
  } catch {
    // Storage full or unavailable: the quote still works until the app closes.
  }
  return token
}

/** `expandQuoteTokens` with the app's registry. */
export function expandComposerQuotes(input: string): string {
  return expandQuoteTokens(input, quoteRegistry())
}

/**
 * Where the quotes of `sent` (the draft `input` as it goes to `conversation`) were selected, for the agent that reads it.
 * `reply`: the message of that conversation it replies to, whose opening goes first. A quote whose words the message
 * quotes more often than the draft had pills for them (typed by hand as well) has no source, nor has one selected in
 * another conversation.
 */
export function sentQuoteSourcesOf(input: string, sent: string, conversation: string, reply?: { messageId: string; text: string }): Array<SentQuoteSource | SentReplySource> {
  const words = (text: string) => text.replace(/\s+/g, ' ').trim()
  const pills: Array<{ text: string; source?: QuoteSource | { messageId: string } }> = findQuoteTokens(input, quoteRegistry()).map(({ token, text }) => {
    const held = tokenSources.get(token)
    return { text, ...(held?.conversation === conversation ? { source: held.source } : {}) }
  })
  if (reply?.text) pills.unshift({ text: reply.text, source: { messageId: reply.messageId } })
  if (!pills.some((pill) => pill.source)) return []
  const quotes = sentQuotesOf(sent).map(words)
  return quotes.flatMap((quote, index) => {
    const same = pills.filter((pill) => words(pill.text) === quote)
    if (same.length !== quotes.filter((other) => other === quote).length) return []
    const source = same[quotes.slice(0, index).filter((other) => other === quote).length]!.source
    // The window's own copy of a message on its way has an id no agent can look up.
    return source && !/^(?:optimistic|pending):/.test(source.messageId) ? [{ quote: index, ...source }] : []
  }).slice(0, MAX_QUOTE_SOURCES)
}

/** A thread's message `sent` with the note of where its quotes were selected (`sentQuoteSourcesOf`), when that fits in `max`. */
export function withQuoteSources(sent: string, input: string, conversation: string, max: number, reply?: { messageId: string; text: string }): string {
  const note = quoteSourcesNote(sent, sentQuoteSourcesOf(input, sent, conversation, reply))
  return note && sent.length + note.length + 2 <= max ? `${sent}\n\n${note}` : sent
}

/** Asks the composer of the conversation `source` is in to take a quote. */
export const COMPOSER_QUOTE_EVENT = 'mousse:composer-quote'

export interface ComposerQuoteDetail {
  target: HTMLTextAreaElement
  text: string
  /** Where the words were selected, when they are a message's. */
  source?: QuoteSource
}
