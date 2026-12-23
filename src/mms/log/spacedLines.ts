/** Keys remembered at once; the oldest is forgotten first. */
const KEYS_KEPT = 256

/**
 * Keeps a log line that can come many times a second to one per key every `everyMs`, and counts the ones left out, so
 * the next line can say how many there were.
 */
export class SpacedLines {
  private readonly last = new Map<string, { at: number; quiet: number }>()

  constructor(private readonly everyMs: number) {}

  /** Undefined when a line for `key` is too soon; otherwise it may be written now, and this is how many were left out since the last. */
  take(key: string, now: number): number | undefined {
    const last = this.last.get(key)
    if (last && now - last.at < this.everyMs) {
      last.quiet += 1
      return undefined
    }
    this.last.set(key, { at: now, quiet: 0 })
    if (this.last.size > KEYS_KEPT) this.last.delete(this.last.keys().next().value!)
    return last?.quiet ?? 0
  }

  clear(): void {
    this.last.clear()
  }
}
