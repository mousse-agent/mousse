import type { PhoneSpeechKind } from '../../shared/speechRelay'
import type { ModelPlace, ModelRow } from './speechCatalogue'

/** What the model window shows of a model beside its name, and how it is sorted. */
export interface ModelColumn {
  id: 'name' | 'languages' | 'wrongWords' | 'voices' | 'maker' | 'size' | 'price'
  title: string
  hint?: string
  text(row: ModelRow): string
  /** What it is sorted by; undefined goes last, whichever way it is sorted. */
  order(row: ModelRow): number | string | undefined
}

const NONE = '—'

export function sizeText(bytes: number): string {
  return bytes < 999.5e6 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`
}

/** The characters of a usual spoken reply, about a quarter of a minute. */
const REPLY_CHARACTERS = 250

export function priceText(kind: PhoneSpeechKind, price: ModelRow['price']): string {
  if (price === undefined) return ''
  if (price === 'varies') return 'Varies'
  if (price === 0) return 'Free'
  if (kind === 'dictation') return price < 0.0005 ? 'under $0.001' : price < 0.1 ? `$${price.toFixed(3).replace(/0$/, '')}` : `$${price.toFixed(2)}`
  const cents = price * REPLY_CHARACTERS * 100
  return cents < 0.05 ? 'under 0.1¢' : `${cents.toFixed(1)}¢`
}

const LANGUAGES: ModelColumn = {
  id: 'languages',
  title: 'Languages',
  text: ({ languages }) => (languages ? (languages.count === 1 && languages.name ? languages.name : String(languages.count)) : NONE),
  order: ({ languages }) => languages?.count
}
const WRONG_WORDS: ModelColumn = {
  id: 'wrongWords',
  title: 'Wrong words',
  hint: 'How often it gets an English word wrong, in a published test',
  text: ({ wrongWords }) => (wrongWords ? `1 in ${Math.round(100 / wrongWords)}` : NONE),
  order: ({ wrongWords }) => wrongWords
}
const VOICES: ModelColumn = { id: 'voices', title: 'Voices', text: ({ voices }) => (voices ? String(voices) : NONE), order: ({ voices }) => voices }
const MAKER: ModelColumn = { id: 'maker', title: 'Maker', text: ({ maker }) => maker ?? NONE, order: ({ maker }) => maker }
const SIZE: ModelColumn = { id: 'size', title: 'Size', text: ({ bytes }) => (bytes ? sizeText(bytes) : ''), order: ({ bytes }) => bytes }

const price = (kind: PhoneSpeechKind): ModelColumn => ({
  id: 'price',
  title: kind === 'dictation' ? 'Per hour' : 'Per reply',
  hint: kind === 'dictation' ? 'The price of an hour of speech, from the provider’s own list' : `The price of a reply of ${REPLY_CHARACTERS} characters, from the provider’s own list`,
  text: (row) => priceText(kind, row.price),
  order: (row) => (typeof row.price === 'number' ? row.price : undefined)
})

/** The columns of a place, the name first and what a click does last. A column none of its models fills is left out. */
export function columnsOf(kind: PhoneSpeechKind, place: Pick<ModelPlace, 'kind' | 'rows'>): ModelColumn[] {
  const own = place.kind !== 'online'
  const middle = own ? [LANGUAGES, kind === 'dictation' ? WRONG_WORDS : VOICES] : [MAKER, ...(kind === 'readAloud' ? [VOICES] : [])]
  const last = own ? SIZE : price(kind)
  const filled = (column: ModelColumn): boolean => place.rows.some((row) => column.order(row) !== undefined || (column.id === 'price' && row.price !== undefined))
  return [{ id: 'name', title: 'Model', text: (row) => row.name, order: (row) => row.name }, ...middle.filter(filled), { ...last, title: filled(last) ? last.title : '' }]
}

export interface ModelSort {
  column: ModelColumn['id']
  down: boolean
}

/** `rows` sorted by a column, else by `rank` (highest first); equal ones keep their order. */
export function sortRows(rows: readonly ModelRow[], columns: readonly ModelColumn[], sort: ModelSort | null, rank: (row: ModelRow) => number): ModelRow[] {
  const column = sort && columns.find((entry) => entry.id === sort.column)
  if (!column) return [...rows].sort((a, b) => rank(b) - rank(a))
  return [...rows].sort((a, b) => {
    const x = column.order(a)
    const y = column.order(b)
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1
    const by = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))
    return sort.down ? -by : by
  })
}

/**
 * `rows` with every word of `query` in the model's name, maker or language. Of a model that comes per language the
 * languages found are rows of their own, so that a click is about that language.
 */
export function findRows(rows: readonly ModelRow[], query: string): ModelRow[] {
  const words = query.toLowerCase().split(/\s+/)
  const has = (text: string): boolean => words.every((word) => text.toLowerCase().includes(word))
  return rows.flatMap((row) => {
    if (has(`${row.name} ${row.maker ?? ''} ${row.packs ? '' : row.languages?.name ?? ''}`)) return [row]
    return (row.packs ?? []).filter(({ label }) => has(label)).map((pack): ModelRow => ({
      ...row,
      key: pack.id === row.model.modelId ? row.key : `${row.key}:${pack.code}`,
      model: { source: 'local', modelId: pack.id },
      name: pack.label,
      label: pack.label,
      title: undefined,
      ready: !row.blocked && pack.state.status === 'downloaded',
      state: pack.state,
      bytes: pack.bytes,
      languages: { count: 1, name: pack.language.split(' (')[0]! },
      packs: [pack]
    }))
  })
}
