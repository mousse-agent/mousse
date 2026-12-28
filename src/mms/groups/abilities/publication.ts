import type { AbilityWork } from './actions'
import type { AnswerWork, Fence } from './execute'
import { digest } from './inputs'

export type AbilityMessage =
  | { kind: 'answer'; result: Parameters<AnswerWork['publish']>[1] }
  | { kind: 'pass'; to: string; call: Parameters<AbilityWork['pass']>[2]; confirmed: Parameters<AbilityWork['pass']>[3] }
  | { kind: 'result'; data: Parameters<AbilityWork['deliver']>[1]; item: Parameters<AbilityWork['deliver']>[2] }

type Receipt = { opId: string; commitment: string }

/** Local verified transport. No body, digest or routing metadata goes on a public Group log.
 * Lookup checks current authority. Commit revalidates the signed chain, readers, versions and
 * expiry atomically, seals locally and admits at most one successor per step across devices.
 * A passed result returns only to its predecessor. */
export interface AbilityTransport {
  lookup(groupId: string, opId: string): Promise<Receipt | 'absent' | 'unknown'>
  commit(input: Receipt & { fence: Fence; message: AbilityMessage }): Promise<Receipt | 'stale'>
}

export function publication(transport: AbilityTransport, check: (group: string) => void):
  Pick<AnswerWork, 'publish'> & Pick<AbilityWork, 'pass' | 'deliver'> {
  async function send(fence: Fence, message: AbilityMessage) {
    const { group, requestId, step } = fence
    // The originating step may hand off and later publish the returned result.
    const opId = digest(['group-ability', group, requestId, step, message.kind === 'pass' ? 'pass' : 'reply'])
    const commitment = digest({ fence, message })
    const input = structuredClone({ opId, commitment, fence, message })
    check(group)
    let receipt: Receipt | 'absent' | 'unknown' | 'stale' = await transport.lookup(group, opId)
    check(group)
    if (receipt === 'absent') {
      try {
        receipt = await transport.commit(input)
      } catch {
        check(group)
        receipt = await transport.lookup(group, opId)
      }
      check(group)
    }
    if (typeof receipt === 'string' || receipt.opId !== opId || receipt.commitment !== commitment)
      throw new Error('Unable to verify Group delivery')
  }

  return {
    publish: (fence, result) => send(fence, { kind: 'answer', result }),
    pass: (fence, to, call, confirmed) => send(fence, { kind: 'pass', to, call, confirmed }),
    deliver: (fence, data, item) => send(fence, { kind: 'result', data, item })
  }
}
