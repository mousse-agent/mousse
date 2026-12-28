import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput, validReceiptPage } from '../validation'
import type { RoleRuntime } from './roles'

export const recordMethods = ['groups.rights.agree', 'groups.receipts.list'] as const

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'The Group record could not be confirmed.')
}

/** Native verifies the audience and owns the decision journal. Never replay a
 * decision here or deliver its raw owner record to a window. */
export function nativeRecords(groupId: string, session: Pick<RoleRuntime, 'methods' | 'still' | 'call'>,
  lifetime: AbortSignal, read: GroupPermissionHandlers['groups.rights.read']): GroupPermissionHandlers {
  const handlers: GroupPermissionHandlers = {}
  async function run<T>(caller: AbortSignal | undefined, step: (signal: AbortSignal) => Promise<T>) {
    const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
    const current = () => !signal.aborted && session.still()
    check(current())
    try {
      const result = await step(signal)
      check(current())
      return result
    } catch (error) {
      const code = current() && error instanceof DomainRpcError &&
        ['not_available', 'access_denied', 'id_conflict', 'stale_revision', 'limit'].includes(error.code)
        ? error.code : 'cannot_check'
      throw new DomainRpcError(code, 'The Group record could not be confirmed.')
    }
  }
  if (session.methods?.includes('groups.receipts.list')) handlers['groups.receipts.list'] = async (input, caller) => {
    check(validPermissionInput('groups.receipts.list', input) && input.groupId === groupId, 'invalid_params')
    const page = structuredClone(input)
    return run(caller, async signal => {
      const reply = await session.call('groups.receipts.list', page, signal)
      check(validReceiptPage(page, reply))
      return structuredClone(reply)
    })
  }
  if (read && session.methods?.includes('groups.rights.agree')) handlers['groups.rights.agree'] = async (input, caller) => {
    check(validPermissionInput('groups.rights.agree', input) && input.groupId === groupId, 'invalid_params')
    const decision = structuredClone(input)
    return run(caller, async signal => {
      const row = await session.call('groups.rights.agree', decision, signal) as Record<string, unknown>
      check(!signal.aborted && session.still() && row?.groupId === groupId && row.botId === decision.botId &&
        row.personal === true && row.canEdit === true)
      const rights = await read({ groupId, botId: decision.botId }, signal)
      check(rights.groupId === groupId && rights.botId === decision.botId && rights.personal && rights.canEdit &&
        rights.version === row.version && rights.version >= decision.expectedVersion &&
        !rights.agreements.some(a => a.agreementId === decision.agreementId))
      return rights
    })
  }
  return handlers
}
