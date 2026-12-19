import type { ReviewPick } from './modelReviewTargets'
import type { ChipSpan } from './composerThreadChips'

/**
 * The review chip in a thread's composer (issue #3496): the model the next message goes to as a read-only review,
 * `@Model` (`@Model · account` when several accounts offer it), at the place it was tagged. The text box holds a stand-in
 * token for it, bracketed by two invisible isolate marks, with a mark only review chips carry; the input backdrop paints
 * those same glyphs as the chip, so the caret never drifts (the thread chips' way, `composerThreadChips.ts`). It edits as
 * one character: Backspace, Delete, the arrows, a cut and Undo take or bring back all of it.
 *
 * The chip is what the composer shows of the thread's review target (`composerReview.ts`): one per draft, and taking it
 * out of the text removes the target. The token lives in a registry keyed by the token, kept across restarts as drafts
 * are, so a chip brought back (Undo, a draft kept) names its model again. The chip is never sent: a review's prompt
 * leaves it out (`stripReviewChips`), and any other reader gets the words it shows (`plainReviewChips`).
 */

const OPEN = '\u2068'
const CLOSE = '\u2069'
const NBSP = '\u00a0'
/** Joins its neighbours on one line and has no width; repeated at the end, it tells same-looking tokens apart. */
const JOIN = '\u2060'
/** Invisible, after the opening mark: only a review chip has it, so it never reads as a bot, thread or file chip. */
const REVIEW_MARK = '\u2062'
const MODEL_CHARS = 30
const ACCOUNT_CHARS = 16
const STORAGE_KEY = 'mousse.composerReviewChips'
const MAX_KEPT = 100

/** What starts every review token: the opening mark, the review mark and a join. */
export const REVIEW_CHIP_HEAD = `${OPEN}${REVIEW_MARK}${JOIN}`

/** What a token stands for: the model, the account it runs on, and the names it shows. */
export type ReviewChipEntry = Pick<ReviewPick, 'instanceId' | 'model' | 'modelLabel' | 'accountLabel'>

export type ReviewChipRegistry = Map<string, ReviewChipEntry>

export interface ReviewChipSpan extends ChipSpan {
  token: string
  pick: ReviewChipEntry
}

/** Any review token, registered or not. */
const TOKEN = new RegExp(`${REVIEW_CHIP_HEAD}[^${OPEN}${CLOSE}]*${CLOSE}`, 'g')

function shown(text: string, max: number): string {
  const flat = text.replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\s+/g, ' ').trim()
  const short = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
  // Kept on one line: spaces and hyphens that would let the chip wrap are their unbreaking forms.
  return short.replace(/ /g, NBSP).replace(/-/g, '\u2011')
}

const sameModel = (a: ReviewChipEntry, b: ReviewChipEntry) => a.instanceId === b.instanceId && a.model === b.model

/** The token for `entry`: the same model on the same account gives the same token; another that reads the same gets a mark. */
export function reviewChipTokenFor(entry: ReviewChipEntry, registry: ReviewChipRegistry): string {
  const account = entry.accountLabel?.trim() ? `${NBSP}·${NBSP}${shown(entry.accountLabel, ACCOUNT_CHARS)}` : ''
  const body = `${REVIEW_CHIP_HEAD}@${shown(entry.modelLabel, MODEL_CHARS) || 'Model'}${account}`
  for (let n = 0; ; n += 1) {
    const token = `${body}${JOIN.repeat(n)}${CLOSE}`
    const held = registry.get(token)
    if (held === undefined || sameModel(held, entry)) return token
  }
}

/** The token's parts, for drawing: the marks, the `@` and model name, the account (" · agy2", or empty), and the close. */
export function reviewChipParts(token: string): { head: string; model: string; account: string; tail: string } {
  const body = token.slice(REVIEW_CHIP_HEAD.length).replace(new RegExp(`[${JOIN}${CLOSE}]+$`), '')
  const split = body.indexOf(`${NBSP}·${NBSP}`)
  const model = split >= 0 ? body.slice(0, split) : body
  const account = split >= 0 ? body.slice(split) : ''
  return { head: REVIEW_CHIP_HEAD, model, account, tail: token.slice(REVIEW_CHIP_HEAD.length + body.length) }
}

/** Every registered review chip in `input`, in order. A token whose text was edited is no longer one. */
export function findReviewChips(input: string, registry: ReviewChipRegistry): ReviewChipSpan[] {
  const spans: ReviewChipSpan[] = []
  if (!input.includes(REVIEW_CHIP_HEAD) || registry.size === 0) return spans
  for (const match of input.matchAll(TOKEN)) {
    const pick = registry.get(match[0])
    if (pick) spans.push({ index: match.index, length: match[0].length, token: match[0], pick })
  }
  return spans
}

/** The words a token shows (`@Claude Opus 5.5 · agy2`), without its marks. */
export function reviewChipText(token: string): string {
  return token
    .replace(/[\u2060-\u2069]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\u2011/g, '-')
}

/** `input` with each review token as the words it shows: what is copied, or sent to the thread itself. */
export function plainReviewChips(input: string): string {
  return input.includes(REVIEW_CHIP_HEAD) ? input.replace(TOKEN, reviewChipText) : input
}

/** `input` with each token no longer registered (a draft kept past the registry) as its words; chips stay. */
export function plainOrphanReviewChips(input: string, registry: ReviewChipRegistry): string {
  return input.includes(REVIEW_CHIP_HEAD) ? input.replace(TOKEN, (token) => (registry.has(token) ? token : reviewChipText(token))) : input
}

/**
 * Where a chip at `index`..`end` goes from: with the space beside it when it sits between spaces (or at an edge), so
 * taking it out leaves one space, never two, and no space at the start.
 */
export function reviewChipRemoval(value: string, index: number, end: number): { start: number; end: number } {
  const before = index === 0 || /\s/.test(value[index - 1]!)
  if (before && value[end] === ' ') return { start: index, end: end + 1 }
  if (end === value.length && index > 0 && value[index - 1] === ' ') return { start: index - 1, end }
  return { start: index, end }
}

/**
 * `input` without its review tokens, registered or not: the prompt a review is sent. The space each one leaves is taken
 * with it (`reviewChipRemoval`), so words on either side meet as they were typed; nothing else is touched.
 */
export function stripReviewChips(input: string): string {
  if (!input.includes(REVIEW_CHIP_HEAD)) return input
  let value = input
  const matches = [...input.matchAll(TOKEN)].reverse()
  for (const match of matches) {
    const range = reviewChipRemoval(value, match.index, match.index + match[0].length)
    value = value.slice(0, range.start) + value.slice(range.end)
  }
  return value
}

/** An edit of the draft and where its caret goes. */
export interface ReviewChipEdit {
  value: string
  caret: number
}

/**
 * The draft with its review chips made to say `token` (null: none), keeping the person's words and caret: the first
 * chip (or the one that already says it) becomes `token` where it is and any other goes; with none, `token` and a space
 * go in at the start, the caret after them when the draft held nothing else. Null when the draft already says it.
 */
export function syncReviewChips(value: string, spans: readonly ChipSpan[], token: string | null, caret: number): ReviewChipEdit | null {
  const tokens = spans.map((span) => value.slice(span.index, span.index + span.length))
  if (token === null ? spans.length === 0 : spans.length === 1 && tokens[0] === token) return null
  if (token !== null && spans.length === 0) {
    const gap = /^\s/.test(value) ? '' : ' '
    const inserted = token.length + gap.length
    return { value: `${token}${gap}${value}`, caret: value.trim() ? caret + inserted : inserted }
  }
  const keep = token === null ? -1 : Math.max(0, tokens.indexOf(token))
  let next = value
  let at = caret
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!
    const range = i === keep ? { start: span.index, end: span.index + span.length } : reviewChipRemoval(next, span.index, span.index + span.length)
    const text = i === keep ? token! : ''
    next = next.slice(0, range.start) + text + next.slice(range.end)
    if (at >= range.end) at += text.length - (range.end - range.start)
    else if (at > range.start) at = range.start + text.length
  }
  return { value: next, caret: at }
}

let shared: ReviewChipRegistry | null = null

/** The app's one registry, read from local storage on first use: a draft kept across a restart keeps its chip. */
export function reviewChipRegistry(): ReviewChipRegistry {
  if (shared) return shared
  shared = new Map()
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]') as unknown
    if (Array.isArray(saved)) {
      for (const entry of saved) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
        const value = entry[1] as Partial<ReviewChipEntry> | undefined
        if (typeof value?.instanceId !== 'string' || typeof value.model !== 'string' || typeof value.modelLabel !== 'string') continue
        shared.set(entry[0], {
          instanceId: value.instanceId,
          model: value.model,
          modelLabel: value.modelLabel,
          ...(typeof value.accountLabel === 'string' ? { accountLabel: value.accountLabel } : {})
        })
      }
    }
  } catch {
    // A broken saved list starts empty: chips in old drafts then read as their plain words.
  }
  return shared
}

/** Registers the model and account of `pick` and returns its token. The newest are kept; the oldest go past the limit. */
export function registerReviewChip(pick: ReviewChipEntry): string {
  const registry = reviewChipRegistry()
  const entry: ReviewChipEntry = {
    instanceId: pick.instanceId,
    model: pick.model,
    modelLabel: pick.modelLabel,
    ...(pick.accountLabel ? { accountLabel: pick.accountLabel } : {})
  }
  const token = reviewChipTokenFor(entry, registry)
  const held = registry.get(token)
  if (held && sameModel(held, entry)) return token
  registry.set(token, entry)
  while (registry.size > MAX_KEPT) registry.delete(registry.keys().next().value as string)
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...registry]))
  } catch {
    // Storage full or unavailable: the chip still works until the app closes.
  }
  return token
}

/** For tests: forgets the registry, so the next read starts from local storage. */
export function resetReviewChipsForTest(): void {
  shared = null
}
