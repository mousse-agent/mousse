import type { AskTrust, GroupTrustCalls, Prepared } from '../../shared/groups'

export type TrustCall = <M extends keyof GroupTrustCalls>(
  method: M,
  input: GroupTrustCalls[M][0]
) => Promise<GroupTrustCalls[M][1]>
type Failed = { state: 'failed'; errorCode: string }

/** What the client says for certain. Any other failure leaves open whether the server was saved. */
const TOLD = new Set(['trust_failed', 'changed', 'expired', 'blocked_address', 'unavailable', 'not_confirmed'])
const failed = (errorCode: string): Failed => ({ state: 'failed', errorCode })
function told(error: unknown): Failed {
  const code = (error as { code?: string } | null)?.code
  if (code && TOLD.has(code)) return failed(code)
  throw error
}

/** One spelling of `host[:port]` or an origin, to compare two. Undefined for anything that is not one. */
function address(host: string): string | undefined {
  try {
    const url = new URL(host.includes('://') ? host : 'https://' + host)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/'
      ? url.host
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Trusting the private server that one link names, when this profile doesn't know it. The link only names it: `review`
 * asks the server who it is and saves nothing, and what it answers must be what the link named. `trust` takes the
 * fingerprint the person was shown. Nothing else trusts a server: not the link, and not pairing.
 */
export function serverTrust(call: TrustCall, locator: string, named: { host: string; fingerprint: string }) {
  let reviewed: { candidateId: string; operationId: string; fingerprint: string } | undefined
  return {
    async review(): Promise<AskTrust | Failed> {
      reviewed = undefined
      try {
        const { candidateId, ...server } = await call('groups.server.review', { locator })
        const at = address(server.host)
        if (!at || at !== address(named.host) || server.fingerprint !== named.fingerprint) return failed('trust_failed')
        if (server.expires <= Date.now()) return failed('expired')
        reviewed = { candidateId, operationId: crypto.randomUUID().replaceAll('-', ''), fingerprint: server.fingerprint }
        return { state: 'trust', server: { ...server, host: named.host } }
      } catch (error) {
        return told(error)
      }
    },
    async trust(fingerprint: string): Promise<Prepared> {
      const asked = reviewed
      if (!asked || fingerprint !== asked.fingerprint) return failed('trust_failed')
      const { candidateId, operationId } = asked
      try {
        // A lost answer is asked for again as the same operation.
        const { state } = await call('groups.server.trust', { operationId, candidateId, fingerprint })
        return state === 'trusted' ? { state: 'ready' } : failed('trust_failed')
      } catch (error) {
        const answer = told(error)
        // Declined or not reached: the same server can be asked about again. Otherwise it has to be reviewed again.
        if (reviewed === asked && !['not_confirmed', 'unavailable'].includes(answer.errorCode)) reviewed = undefined
        return answer
      }
    }
  }
}
