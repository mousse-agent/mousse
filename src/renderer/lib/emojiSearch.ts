import { useEffect, useState } from 'react'

/** The everyday emoji of a messaging app: a bot chat's emoji grid, and the first of equal matches for a `:name`. */
export const EVERYDAY_EMOJI = [
  '😀', '😂', '🙂', '😉', '😍', '🥰', '😎', '🤔',
  '😅', '😬', '🙃', '😴', '😮', '😢', '😡', '🤯',
  '👍', '👎', '👌', '🙏', '👏', '🙌', '💪', '👋',
  '❤️', '🔥', '✅', '❌', '⭐', '🎉', '💡', '⚠️',
  '☕', '🍕', '🌧️', '☀️', '📌', '📎', '🗓️', '⏰'
] as const

export interface EmojiMatch {
  emoji: string
  /** Its main name, as typed after the `:`. */
  name: string
}

interface EmojiEntry {
  emoji: string
  names: string[]
  tags: string[]
  /** Its place among emoji that match equally well: the everyday ones first, then Unicode's order. */
  order: number
}

/** How many a strip shows: one row, which fits a side chat too. */
const EMOJI_LIMIT = 8
/** Below this many letters nearly every emoji matches. */
const EMOJI_QUERY_MIN = 2

let loading: Promise<EmojiEntry[]> | undefined

/** The emoji and their names (`scripts/generate-emoji.mjs`), read when a `:name` is first typed. */
export function loadEmoji(): Promise<EmojiEntry[]> {
  loading ??= import('../assets/emoji.json').then(({ default: rows }) => rows.map(([emoji, names, tags], index) => {
    const everyday = (EVERYDAY_EMOJI as readonly string[]).indexOf(emoji!)
    return { emoji: emoji!, names: names!.split(' '), tags: tags!.split(' '), order: everyday < 0 ? EVERYDAY_EMOJI.length + index : everyday }
  }), (error) => {
    loading = undefined
    throw error
  })
  return loading
}

let named: { entries: readonly EmojiEntry[]; names: ReadonlyMap<string, string> } | undefined

/** Each emoji of `entries` by every name it has. */
export function emojiByName(entries: readonly EmojiEntry[]): ReadonlyMap<string, string> {
  if (named?.entries !== entries) named = { entries, names: new Map(entries.flatMap((entry) => entry.names.map((name) => [name, entry.emoji] as const))) }
  return named.names
}

/** How well an emoji fits: its own name, then a word people use for it, then the start of either; -1 for no match. */
function rank(entry: EmojiEntry, query: string): number {
  if (entry.names.includes(query)) return 0
  if (entry.tags.includes(query)) return 1
  if (entry.names.some((name) => name.startsWith(query))) return 2
  if (entry.names.some((name) => name.includes(`_${query}`))) return 3
  if (entry.tags.some((tag) => tag.startsWith(query))) return 4
  return -1
}

/** The emoji a `:name` offers, best first. */
export function matchEmoji(entries: readonly EmojiEntry[], query: string): EmojiMatch[] {
  if (query.length < EMOJI_QUERY_MIN) return []
  const wanted = query.toLowerCase().replace(/-/g, '_')
  return entries
    .map((entry) => ({ entry, rank: rank(entry, wanted) }))
    .filter((found) => found.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.entry.order - b.entry.order)
    .slice(0, EMOJI_LIMIT)
    .map(({ entry }) => ({ emoji: entry.emoji, name: entry.names[0]! }))
}

/** The loaded emoji once a `:name` is being typed (`wanted`); none until then. */
export function useEmoji(wanted: boolean): readonly EmojiEntry[] {
  const [entries, setEntries] = useState<readonly EmojiEntry[]>([])
  useEffect(() => {
    if (!wanted || entries.length > 0) return
    let live = true
    void loadEmoji().then((loaded) => { if (live) setEntries(loaded) }, () => undefined)
    return () => { live = false }
  }, [wanted, entries.length])
  return entries
}
