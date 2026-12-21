import { createHash } from 'node:crypto'
import { helperCode } from '../../netEngine/helper/appChannel'
import { enginePlusOn } from '../../netEngine/plus'
import { SpacesTransportError, type SpacesRoute, type SpacesTransport } from './HostedGroups'

/** The bounded body the helper's `plus.spaces` takes (issue #3287, slice N1). */
export const SPACES_MAX_BODY = 16384
const SPACES_DEADLINE_MS = 15_000

type Helper = {
  request(op: string, fields?: Record<string, unknown>, deadlineMs?: number): Promise<Record<string, unknown>>
  features?(): readonly string[]
}
export type SpacesEngine = {
  currentHelper(): Helper | undefined
  plus: {
    linked(): boolean
    view(): { plus?: { linkedAccount?: string } }
    generation?(): number
    onLinkChange?(listener: (gen: number, linked: boolean, account?: string) => void): () => void
  }
}

/**
 * The Plus Spaces routes through the networking helper, which holds the Plus bearer and posts only to its
 * configured Plus origin. Whether a helper serves `plus.spaces` is asked once per helper with a route it must refuse
 * (`invalid`); an older helper answers `unknown_op`, and hosted Groups stay off.
 */
export function engineSpacesTransport(engine: SpacesEngine): SpacesTransport {
  const probes = new WeakMap<Helper, Promise<boolean>>()
  const helper = () => {
    const current = engine.currentHelper()
    if (!current) throw new SpacesTransportError('unavailable')
    return current
  }
  return {
    available() {
      if (!enginePlusOn()) return Promise.resolve(false)
      const current = engine.currentHelper()
      if (!current) return Promise.resolve(false)
      let probe = probes.get(current)
      if (!probe) {
        probe = current.request('plus.spaces', { route: 'probe', body: '' }, 5000).then(
          () => false,
          (error: unknown) => {
            const code = helperCode(error)
            if (code === 'invalid') return true
            // Busy or not answering: ask again next time.
            if (code !== 'unknown_op') probes.delete(current)
            return false
          }
        )
        probes.set(current, probe)
      }
      return probe
    },
    linked: () => engine.plus.linked(),
    linkGeneration: () => engine.plus.generation?.() ?? 0,
    onLinkChange: (listener) => engine.plus.onLinkChange?.(listener) ?? (() => undefined),
    features: () => engine.currentHelper()?.features?.() ?? [],
    account() {
      const email = engine.plus.view().plus?.linkedAccount
      return email ? createHash('sha256').update(email).digest('hex').slice(0, 32) : undefined
    },
    async post(route: SpacesRoute, body: Uint8Array) {
      if (body.length > SPACES_MAX_BODY) throw new SpacesTransportError('too_large')
      let reply: Record<string, unknown>
      try {
        reply = await helper().request(
          'plus.spaces',
          { route, body: Buffer.from(body).toString('base64') },
          SPACES_DEADLINE_MS
        )
      } catch (error) {
        throw new SpacesTransportError(helperCode(error) ?? 'unavailable')
      }
      const status = reply.status
      if (typeof status !== 'number' || typeof reply.body !== 'string')
        throw new SpacesTransportError('unavailable')
      return { status, body: Buffer.from(reply.body, 'base64') }
    }
  }
}
