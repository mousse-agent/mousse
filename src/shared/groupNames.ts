import { fencedBlocks } from './chatOnly'
import { TURNS } from './groupWords'

/**
 * Where a Group's message says the names of the bots and people it names by ID (`mentions`). The ID says who it is, the
 * words only where: an `@word` of nobody the message names is a word. Browser-safe, and the phone app does the same.
 */

type Named = { id: string; name: string }
export type GroupNames = {
  at: RegExp
  /** Who each name in the words is. */
  ids: ReadonlyMap<string, string>
  /** Those the words do not name: renamed since, only in code or a link, or two with one name. */
  after: string[]
}

/** More than anybody writes in one message. Each one drawn is a face, and there is room for thousands. */
const MOST_NAMES = 100
/** Code inside a line, a link with its words, and an address: a name is only text there. */
const NO_NAMES = /(?<!`)(`+)(?!`)(?:[^`\n]|\n(?![ \t]*\n))*\1(?!`)|\[[^[\]\n]*\]\([^\s()]*(?:\([^\s()]*\)[^\s()]*)*\)|(?:https?:\/\/|www\.)\S*/g

const asShown = (words: string) => words.replace(TURNS, '')
const literally = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The words of `text` that are not code, a link or an address. */
function wordsOf(text: string): string {
  let words = ''
  let from = 0
  for (const { start, end } of [...fencedBlocks(text), { start: text.length, end: text.length }]) {
    words += text.slice(from, start).replace(NO_NAMES, ' ') + '\n'
    from = end
  }
  return asShown(words)
}

/** How `text`, which names `ids`, names them. `everyone` is in its Group; undefined when none of `ids` is any more. */
export function groupNames(text: string, ids: readonly string[], everyone: readonly Named[]): GroupNames | undefined {
  const named = everyone.filter(({ id }) => ids.includes(id)).map(({ id, name }) => ({ id, name: asShown(name) }))
  if (!named.length) return undefined
  // Longest first, and with the names of others that go on where one of these ends: "@tester 2" is never "@tester".
  const longer = everyone.map(({ name }) => asShown(name)).filter((name) => named.some((one) => name.startsWith(one.name)))
  const names = [...new Set(longer)].sort((a, b) => b.length - a.length)
  const at = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_/@])@(${names.map(literally).join('|')})(?![\\p{L}\\p{N}\\p{M}_-])`, 'gu')
  const said = [...wordsOf(text).matchAll(at)].map((match) => match[1]!)
  // Two with one name can't be told apart by it, and the order of `mentions` says nothing.
  const clear = named.filter(({ name }) => said.length <= MOST_NAMES && said.includes(name) && named.filter((one) => one.name === name).length === 1)
  return {
    at,
    ids: new Map(clear.map(({ id, name }) => [name, id])),
    after: named.filter((one) => !clear.includes(one)).map(({ id }) => id)
  }
}

/** `words` in pieces: as written, and who stands in place of an `@name`. */
export function splitNames(words: string, { at, ids }: GroupNames): (string | { id: string })[] {
  const pieces: (string | { id: string })[] = []
  let from = 0
  for (const { 0: written, 1: name, index } of words.matchAll(at)) {
    const id = ids.get(name!)
    if (id === undefined) continue
    pieces.push(words.slice(from, index), { id })
    from = index + written.length
  }
  return [...pieces, words.slice(from)].filter((piece) => piece !== '')
}
