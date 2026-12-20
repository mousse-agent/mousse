export type GroupMentionBot = { botId: string; name: string }

export type MentionQuery = { start: number; query: string }

const BEFORE_AT = /[\s([{"']/u
const WORD_CHAR = /[\p{L}\p{N}_]/u

/** Finds an active `@query` ending at `caret`, ignoring email-like tokens and newlines. */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const end = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, end)
  const at = before.lastIndexOf('@')
  if (at === -1) return null
  if (at > 0 && !BEFORE_AT.test(before[at - 1])) return null
  const query = before.slice(at + 1)
  if (query.length > 64 || /[\r\n]/u.test(query)) return null
  return { start: at, query }
}

/** Replaces the `@query` token with `@<name> ` and returns the updated text and caret position. */
export function applyMention(
  text: string,
  start: number,
  caret: number,
  name: string
): { text: string; caret: number } {
  const after = text.slice(caret)
  const trailing = after.startsWith(' ') ? '' : ' '
  const insert = `@${name}${trailing}`
  return { text: text.slice(0, start) + insert + after, caret: start + insert.length }
}

/**
 * Resolves typed `@Name` references against `bots` (case-insensitive, word boundaries, longest name first).
 * Returned list is deduplicated and sorted by `botId`, matching `spaces-core`'s `Meta::for_message` order.
 */
export function resolveBotMentions<T extends GroupMentionBot>(
  text: string,
  bots: readonly T[],
  limit = 32
): T[] {
  if (!text.includes('@') || !bots.length) return []
  const lower = text.toLowerCase()
  const ordered = [...bots].filter((b) => b.name.length > 0).sort((a, b) => b.name.length - a.name.length)
  const claimed: [number, number][] = []
  const found = new Map<string, T>()
  for (const bot of ordered) {
    const needle = `@${bot.name.toLowerCase()}`
    let from = 0
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from)
      if (idx === -1) break
      const end = idx + needle.length
      from = idx + 1
      if (idx > 0 && WORD_CHAR.test(lower[idx - 1])) continue
      if (end < lower.length && WORD_CHAR.test(lower[end])) continue
      if (claimed.some(([s, e]) => idx < e && end > s)) continue
      claimed.push([idx, end])
      found.set(bot.botId, bot)
      if (found.size >= limit) break
    }
    if (found.size >= limit) break
  }
  return [...found.values()].sort((a, b) => (a.botId < b.botId ? -1 : a.botId > b.botId ? 1 : 0))
}

export function formatMentionList(names: readonly string[], prefix = '@'): string {
  const labelled = names.map((n) => `${prefix}${n}`)
  if (labelled.length <= 1) return labelled[0] ?? ''
  if (labelled.length === 2) return `${labelled[0]} and ${labelled[1]}`
  return `${labelled.slice(0, -1).join(', ')}, and ${labelled[labelled.length - 1]}`
}
