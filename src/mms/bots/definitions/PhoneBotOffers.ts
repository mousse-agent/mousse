import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isId } from '../../../shared/net/ids'
import { atomicWriteJsonSync } from '../../data/AtomicFs'

/**
 * The account's phones that have already been put on every bot once (`<profile>/bots/phone-bot-offers.json`, beside
 * `device-access.json`):
 *
 *     { "version": 1, "nodes": ["nod_…"] }
 *
 * A phone that joins the account from another of the owner's computers never sees the bot access question a directly paired phone answers, so it is put
 * on every bot the first time this computer sees it with bot access on (Settings → Devices), as Yes to that question
 * would. Listed here, it is never put on them again by joining or reconnecting: a bot the owner turns off for it in About
 * stays off. Turning its bot access from Off to Use or Full puts it on every bot again (`phoneBotOffers.ts`).
 *
 * - No file: never written (`state` says `new`), so the caller decides which phones already had their chance.
 * - Not JSON, or a version this build does not know: also `new` (the phones on the account then are only remembered,
 *   never put on a bot); the next write replaces it.
 * - Can't be read now (not a missing file): `unavailable`, and nothing is written over it, so no phone is put on a bot
 *   on a guess.
 */
export const PHONE_BOT_OFFERS_FILE = 'phone-bot-offers.json'
/** More than an account holds devices; past it the oldest entries go first. */
const MAX_NODES = 1_000

export type PhoneBotOffersState = { kind: 'listed' | 'new'; nodes: ReadonlySet<string> } | { kind: 'unavailable' }

export class PhoneBotOffers {
  readonly path: string
  private cached?: { kind: 'listed' | 'new'; nodes: Set<string> }

  constructor(
    /** `<profile>/bots`. */
    private readonly folder: string
  ) {
    this.path = join(folder, PHONE_BOT_OFFERS_FILE)
  }

  state(): PhoneBotOffersState {
    return this.read() ?? { kind: 'unavailable' }
  }

  /** Lists `nodes` beside those listed (written when one is new, or the file was never written). */
  add(nodes: readonly string[]): void {
    const state = this.read()
    if (!state) return
    const fresh = [...new Set(nodes)].filter((node) => isId('node', node) && !state.nodes.has(node))
    if (!fresh.length && state.kind === 'listed') return
    this.write([...state.nodes, ...fresh])
  }

  /** Takes `nodes` off the list: a phone that could not be put on the bots after all. */
  forget(nodes: readonly string[]): void {
    const state = this.read()
    if (!state || !nodes.some((node) => state.nodes.has(node))) return
    this.write([...state.nodes].filter((node) => !nodes.includes(node)))
  }

  /** Takes off phones no longer on the account (`present` says which are), so one linked again counts as new. */
  keep(present: (node: string) => boolean): void {
    const state = this.read()
    if (!state || state.kind !== 'listed') return
    const kept = [...state.nodes].filter(present)
    if (kept.length !== state.nodes.size) this.write(kept)
  }

  private write(nodes: string[]): void {
    mkdirSync(this.folder, { recursive: true })
    const list = nodes.slice(-MAX_NODES)
    atomicWriteJsonSync(this.path, { version: 1, nodes: list })
    this.cached = { kind: 'listed', nodes: new Set(list) }
  }

  private read(): { kind: 'listed' | 'new'; nodes: Set<string> } | undefined {
    if (this.cached) return this.cached
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined
      return (this.cached = { kind: 'new', nodes: new Set() })
    }
    try {
      const value = JSON.parse(text) as { version?: unknown; nodes?: unknown } | null
      if (value && value.version === 1 && Array.isArray(value.nodes))
        return (this.cached = { kind: 'listed', nodes: new Set(value.nodes.filter((node): node is string => isId('node', node))) })
    } catch {
      // Not JSON: as if never written.
    }
    return (this.cached = { kind: 'new', nodes: new Set() })
  }
}
