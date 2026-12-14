/**
 * Electron 44's clipboard as a unit-test fake, for `vi.mock('electron', ...)`. It behaves as the CI spikes on
 * Electron 44.12.2 showed: `read()` gives one item whose `types` are listed when it is read and whose `getType` reads
 * the live clipboard (rejecting a type that is not there now); `write()` puts one item's types at once; `writeText`
 * adds the OS companions each system lists beside plain text. Raw OS formats are named with `osType`.
 */

/** A raw OS format as Electron lists it (src/main/clipboard/systemClipboard.ts imports electron, so it is not used here). */
export const osType = (format: string) => `electron application/osclipboard;format="${format}"`

export type ClipboardValue = string | Blob | { title: string; url: string }

export const board = {
  /** What the clipboard holds now, by type. */
  data: {} as Record<string, ClipboardValue>,
  /** Called before each `read()` with its number (1 for the first), so a test can change the clipboard part way. */
  beforeRead: undefined as ((count: number) => void) | undefined,
  /** Called before each `readText()`, so a test can copy something between a list and the text. */
  beforeReadText: undefined as (() => void) | undefined,
  reads: 0,
  /** Every type a caller read the value of (`getType`, and `readText` as text/plain), in order. */
  readTypes: [] as string[],
  /** The values those reads gave, as the clipboard held them then. */
  readValues: [] as ClipboardValue[],
  /** Types whose `getType` rejects, as a busy clipboard does. */
  failing: new Set<string>(),
  /** A second item `read()` lists after the clipboard's own, as no system did in the spikes. */
  secondItem: undefined as Record<string, ClipboardValue> | undefined,
  /** Makes the next writes reject. */
  writeError: undefined as Error | undefined,
  writes: 0,
  clears: 0,
}

/** Empties the clipboard and forgets what earlier tests did. */
export function resetBoard(data: Record<string, ClipboardValue> = {}): void {
  Object.assign(board, { data: { ...data }, beforeRead: undefined, beforeReadText: undefined, secondItem: undefined, reads: 0, readTypes: [], readValues: [], failing: new Set(), writeError: undefined, writes: 0, clears: 0 })
}

/** The companions each system's clipboard listed beside plain text written by `writeText` (spike 4). */
export function textCompanions(platform: NodeJS.Platform = process.platform): Record<string, string> {
  const names = platform === 'darwin' ? ['NSStringPboardType']
    : platform === 'linux' ? ['STRING', 'TEXT', 'UTF8_STRING', 'text/plain;charset=utf-8'] : []
  return Object.fromEntries(names.map((name) => [osType(name), 'companion']))
}

export async function asText(value: ClipboardValue): Promise<string> {
  if (typeof value === 'string') return value
  if (value instanceof Blob) return value.text()
  return value.url
}

export class FakeClipboardItem {
  readonly types: string[]
  constructor(readonly data: Record<string, ClipboardValue>, private readonly live = false) {
    this.types = Object.keys(data)
  }

  async getType(type: string): Promise<Blob | { title: string; url: string }> {
    const source = this.live ? board.data : this.data
    if (this.live) board.readTypes.push(type)
    if (!(type in source) || (this.live && board.failing.has(type))) throw new Error(`The type '${type}' was not found in the ClipboardItem`)
    const value = source[type]!
    if (this.live) board.readValues.push(value)
    if (type === 'electron application/bookmark') return value as { title: string; url: string }
    return typeof value === 'string' ? new Blob([value], { type: type.toLowerCase() }) : value as Blob
  }
}

export const fakeClipboard = {
  async read(): Promise<FakeClipboardItem[]> {
    board.beforeRead?.(++board.reads)
    const items = Object.keys(board.data).length ? [new FakeClipboardItem(board.data, true)] : []
    return board.secondItem ? [...items, new FakeClipboardItem(board.secondItem)] : items
  },
  async readText(): Promise<string> {
    board.beforeReadText?.()
    board.readTypes.push('text/plain')
    const value = board.data['text/plain']
    if (value !== undefined) board.readValues.push(value)
    return value === undefined ? '' : asText(value)
  },
  async write(items: FakeClipboardItem[]): Promise<void> {
    if (board.writeError) throw board.writeError
    if (items.length !== 1) throw new Error(`write() was given ${items.length} items`)
    board.writes++
    board.data = { ...items[0]!.data }
  },
  async writeText(text: string): Promise<void> {
    if (board.writeError) throw board.writeError
    board.writes++
    board.data = { 'text/plain': text, ...textCompanions() }
  },
  clear(): void {
    board.clears++
    board.data = {}
  },
}

/** The clipboard's contents with every blob read as text, for comparing. */
export async function contents(data: Record<string, ClipboardValue> = board.data): Promise<Record<string, unknown>> {
  const entries = await Promise.all(Object.entries(data).map(async ([type, value]) =>
    [type, value instanceof Blob ? { blob: value.type, bytes: [...new Uint8Array(await value.arrayBuffer())] } : value] as const))
  return Object.fromEntries(entries)
}
