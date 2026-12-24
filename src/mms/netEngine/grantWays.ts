import { NetError } from '../../shared/net/errors'
import { grantWays, type GrantWay } from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'

export interface EngineGrantWaysPort {
  helper(): EngineHelper | undefined
  changed(): void
  /** The helper listed the grants. */
  listed?(): void
}

/** The helper's events after which a grant's ways may read differently. */
const GRANT_EVENTS = new Set(['enrolled', 'grant.committed', 'grant.closed', 'grant.ways_changed'])

/**
 * Which ways each device that uses this computer may reach it over: its grant's ways, as the helper last listed them
 * (`grants.list[].ways`), by grant. Only the helper enforces them. They are read after the helper starts, after an
 * event that makes, changes or closes a grant, and once for a grant not listed yet (one just made).
 */
export class EngineGrantWays {
  private ways = new Map<string, GrantWay[]>()
  /** Grants a read was asked for because they were not listed: each one once per helper. */
  private readonly asked = new Set<string>()
  private reading?: Promise<void>
  private again = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly port: EngineGrantWaysPort) {}

  /** `grant`'s ways as last listed; a grant not listed yet is asked for once. */
  of(grant: string): GrantWay[] | undefined {
    const ways = this.ways.get(grant)
    if (!ways && !this.asked.has(grant)) {
      this.asked.add(grant)
      this.reread()
    }
    return ways
  }

  /** The helper stopped or another took over: what the last one listed is forgotten. */
  reset(): void {
    this.ways = new Map()
    this.asked.clear()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.again = false
  }

  heard(event: Record<string, unknown>): void {
    if (typeof event.ev === 'string' && GRANT_EVENTS.has(event.ev)) this.reread()
  }

  /** Reads the ways again; requests meanwhile share one read. */
  reread(): void {
    if (this.reading) {
      this.again = true
      return
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const helper = this.port.helper()
      if (!helper) return
      this.reading = this.read(helper)
        .catch(() => undefined)
        .finally(() => {
          this.reading = undefined
          if (!this.again) return
          this.again = false
          this.reread()
        })
    }, engineLimits().relayReadDebounceMs)
    this.timer.unref?.()
  }

  private async read(helper: EngineHelper): Promise<void> {
    const listed = await helper.request('grants.list')
    if (this.port.helper() !== helper) return
    const next = new Map<string, GrantWay[]>()
    for (const item of Array.isArray(listed.grants) ? (listed.grants as Array<Record<string, unknown>>) : []) {
      const ways = grantWays(item?.ways)
      if (ways && (typeof item.grant === 'number' || typeof item.grant === 'string')) next.set(String(item.grant), ways)
    }
    const same =
      next.size === this.ways.size &&
      [...next].every(([grant, ways]) => this.ways.get(grant)?.join() === ways.join())
    if (!same) {
      this.ways = next
      this.port.changed()
    }
    this.port.listed?.()
  }

  /**
   * Lets `grant`'s device reach this computer over `ways` only (`grant.set_ways`), at the revision the helper lists
   * now; a change made meanwhile (`revision_conflict`) is read again and the change sent once more. The helper closes
   * the device's live connections over a way turned off. Answers the ways the helper keeps; when it fails, they are
   * read from the helper first.
   */
  async set(grant: string, ways: GrantWay[]): Promise<GrantWay[]> {
    for (let attempt = 1; ; attempt++) {
      const helper = this.port.helper()
      if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
      const listed = await helper.request('grants.list')
      const held = (Array.isArray(listed.grants) ? (listed.grants as Array<Record<string, unknown>>) : []).find(
        (item) => String(item?.grant) === grant
      )
      if (!held) throw gone()
      try {
        const answer = await helper.request('grant.set_ways', {
          grant: Number(grant),
          expected_revision: typeof held.revision === 'number' ? held.revision : 1,
          ways
        })
        const kept = grantWays(answer.ways) ?? ways
        if (this.port.helper() === helper) {
          this.ways.set(grant, kept)
          this.port.changed()
        }
        return kept
      } catch (error) {
        const code = helperCode(error)
        if (code === 'revision_conflict' && attempt < 2) continue
        if (code === 'no_grant') throw gone()
        // A failed save can leave the change in place: the ways are the helper's, read again before anyone is told.
        await this.read(helper).catch(() => undefined)
        throw new NetError(
          code === 'bad_request' ? 'bad_request' : 'peer_offline',
          code === 'paused'
            ? 'Networking is paused.'
            : code === 'bad_request'
              ? 'At least one way must stay on.'
              : "Couldn't change its ways; try again.",
          { details: { reason: code ?? 'helper' } }
        )
      }
    }
  }
}

const gone = (): NetError =>
  new NetError('bad_request', 'It no longer uses this computer.', { details: { reason: 'no_grant' } })
