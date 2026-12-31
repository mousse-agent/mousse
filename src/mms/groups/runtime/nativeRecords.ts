import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput, validReceiptPage } from '../validation'
import type { RoleRuntime } from './roles'

export const recordMethods = ['groups.rights.agree', 'groups.receipts.list'] as const

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'The Group record could not be confirmed.')
}

// The native cursor starts with a fixed-width, descending sequence. Only
// native can authenticate its reader, bot, Group and process binding.
const cursor = /^[0-9a-f]{48}$/

function ownerView(value: unknown, groupId: string, botId: string) {
  const row = value as Record<string, unknown> | undefined
  check(row?.groupId === groupId && row.botId === botId && row.personal === true && row.canEdit === true &&
    typeof row.groupOwner === 'string' && /^[0-9a-f]{32}$/.test(row.groupOwner) &&
    typeof row.version === 'number' && Number.isSafeInteger(row.version) && row.version >= 0 &&
    Array.isArray(row.agreements))
  const waiting = new Set<string>()
  for (const entry of row.agreements) {
    const id = entry?.agreementId
    check(typeof id === 'string' && id.length > 0 && !waiting.has(id))
    waiting.add(id)
  }
  return { groupOwner: row.groupOwner, version: row.version, waiting }
}

/** Native verifies the audience and owns the decision journal. Never replay a
 * decision here or deliver its raw owner record to a window. */
export function nativeRecords(groupId: string, session: Pick<RoleRuntime, 'methods' | 'still' | 'call'>,
  lifetime: AbortSignal, read: GroupPermissionHandlers['groups.rights.read']): GroupPermissionHandlers {
  const handlers: GroupPermissionHandlers = {}
  async function run<T>(method: typeof recordMethods[number], caller: AbortSignal | undefined,
    step: (signal: AbortSignal, current: () => boolean) => Promise<T>) {
    const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
    const current = () => !signal.aborted && session.still() && session.methods?.includes(method) === true
    check(current())
    try {
      const result = await step(signal, current)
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
    check(page.cursor === undefined || cursor.test(page.cursor), 'invalid_params')
    return run('groups.receipts.list', caller, async signal => {
      const reply = await session.call('groups.receipts.list', page, signal)
      // What is read back takes any number of bots: a newer writer may record more than three.
      check(validReceiptPage(page, reply))
      if (reply.next !== undefined) {
        check(reply.receipts.length === 50 && cursor.test(reply.next) &&
          (!page.cursor || reply.next.slice(0, 16) < page.cursor.slice(0, 16)))
      }
      return structuredClone(reply)
    })
  }
  if (read && session.methods?.includes('groups.rights.agree')) handlers['groups.rights.agree'] = async (input, caller) => {
    check(validPermissionInput('groups.rights.agree', input) && input.groupId === groupId, 'invalid_params')
    const decision = structuredClone(input)
    return run('groups.rights.agree', caller, async (signal, current) => {
      // The personal reader checks the native account, member and stay. An
      // already-consumed agreement may be an explicit retry after a lost reply.
      // Only the journal can distinguish that from an obsolete owner term.
      const before = await read({ groupId, botId: decision.botId }, signal)
      const { groupOwner, version } = ownerView(before, groupId, decision.botId)
      check(current())
      check(version >= decision.expectedVersion, 'stale_revision')
      const result = await session.call('groups.rights.agree', decision, signal)
      const row = ownerView(result, groupId, decision.botId)
      check(current() && row.groupOwner === groupOwner && row.version >= version)
      check(!row.waiting.has(decision.agreementId))
      const rights = await read({ groupId, botId: decision.botId }, signal)
      const after = ownerView(rights, groupId, decision.botId)
      check(after.groupOwner === groupOwner && after.version === row.version &&
        after.waiting.size === row.waiting.size && [...after.waiting].every(id => row.waiting.has(id)))
      return structuredClone(rights)
    })
  }
  return handlers
}
