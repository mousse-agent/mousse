import type { BotRights, GroupPermissionCalls } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { GroupPersonalBots, personalBotStore, type PersonalOwnerStream } from '../abilities/personal'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'
import { createPersonalRightsHandlers, type PersonalRightsPort } from './personalRights'

export const personalMethods = ['groups.personal.list', 'groups.personal.add'] as const
type Rights = 'groups.rights.read' | 'groups.rights.save'
type Classification = {
  current: true
  profileId: string
  groupId: string
  memberId: string
  stay: string
  botId: string
} & ({ kind: 'group' } | { kind: 'personal'; ownerStay: string })

/** Bound by the trusted profile service to one live membership. Revoke lifetime on
 * changes to that binding. The stream and rights writer must check it again at commit.
 * Classification is authenticated independently of the local bot list and tool discovery. */
export interface PersonalManagementPort extends PersonalRightsPort {
  memberId: string
  stay: string
  methods: readonly string[]
  chat: Parameters<typeof personalBotStore>[0]
  stream: PersonalOwnerStream
  classify(botId: string, signal: AbortSignal): Promise<Classification | undefined>
}

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'Bot permissions could not be confirmed.')
}

const id = (value: string) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

export function personalManagement(profileId: string, groupId: string, port: PersonalManagementPort,
  ordinary: GroupPermissionHandlers): GroupPermissionHandlers {
  const { memberId, stay, lifetime } = port
  const methods = new Set(port.methods)
  const handlers = { ...ordinary }
  for (const method of [...personalMethods, 'groups.rights.read', 'groups.rights.save'] as const) delete handlers[method]
  const bound = () => !lifetime.aborted && port.lifetime === lifetime && port.profileId === profileId &&
    port.groupId === groupId && port.memberId === memberId && port.stay === stay
  if (!profileId || !id(groupId) || !id(memberId) || typeof stay !== 'string' || !stay.trim() || !bound()) return handlers

  async function run<T>(caller: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>) {
    const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
    check(bound() && !signal.aborted)
    try {
      const result = await action(signal)
      check(bound() && !signal.aborted)
      return result
    } catch (error) {
      const code = bound() && !signal.aborted && error instanceof DomainRpcError &&
        ['invalid_params', 'access_denied', 'not_available', 'stale_revision', 'id_conflict', 'uncertain'].includes(error.code)
        ? error.code : 'cannot_check'
      throw new DomainRpcError(code, 'Bot permissions could not be confirmed.')
    }
  }

  async function classify(botId: string, signal: AbortSignal) {
    check(bound() && !signal.aborted)
    const proof = await port.classify(botId, signal)
    check(bound() && !signal.aborted && proof?.current === true && proof.profileId === profileId &&
      proof.groupId === groupId && proof.memberId === memberId && proof.stay === stay && proof.botId === botId)
    if (proof.kind === 'personal') check(proof.ownerStay === stay, 'access_denied')
    else check(proof.kind === 'group' && !('ownerStay' in proof))
    return proof.kind
  }

  const personal = createPersonalRightsHandlers({
    profileId, groupId, lifetime,
    async read(input, signal) {
      const snapshot = await port.read(input, signal)
      check(bound() && !signal.aborted && snapshot.memberId === memberId)
      return snapshot
    },
    async save(input, signal) {
      check(await classify(input.botId, signal) === 'personal' && port.methods.includes('groups.rights.save'))
      return port.save(input, signal)
    }
  })

  function route<M extends Rights>(method: M) {
    return (input: GroupPermissionCalls[M][0], caller?: AbortSignal) => run(caller, async signal => {
      check(validPermissionInput(method, input) && input.groupId === groupId, 'invalid_params')
      const copy = structuredClone(input)
      const { botId } = copy
      const kind = await classify(botId, signal)
      const selected = kind === 'personal' ? personal : ordinary
      if (kind === 'personal') check(methods.has(method) && port.methods.includes(method), 'not_available')
      const handle = selected[method] as ((p: GroupPermissionCalls[M][0], s: AbortSignal) => Promise<BotRights>) | undefined
      check(handle, 'not_available')
      const result = await handle(copy, signal)
      check(result.groupId === groupId && result.botId === botId && result.personal === (kind === 'personal'))
      check(await classify(botId, signal) === kind && (kind === 'group' || port.methods.includes(method)))
      return result
    })
  }
  if (ordinary['groups.rights.read'] || methods.has('groups.rights.read')) handlers['groups.rights.read'] = route('groups.rights.read')
  if (ordinary['groups.rights.save'] || methods.has('groups.rights.save')) handlers['groups.rights.save'] = route('groups.rights.save')

  function bots(method: typeof personalMethods[number], signal: AbortSignal) {
    check(port.methods.includes(method))
    function verify(snapshot: Awaited<ReturnType<PersonalOwnerStream['list']>>) {
      check(bound() && !signal.aborted && port.methods.includes(method) && snapshot.current === true && snapshot.groupId === groupId &&
        snapshot.owner === stay && snapshot.members.some(m => m.stay === stay && m.memberId === memberId))
      return snapshot
    }
    return new GroupPersonalBots(personalBotStore(port.chat, {
      async list(group) { return verify(await port.stream.list(group)) },
      admit(key, build) {
        return port.stream.admit(key, snapshot => build(verify(snapshot)))
      }
    }))
  }
  if (methods.has('groups.personal.list')) handlers['groups.personal.list'] = (input, caller) => run(caller, signal => {
    check(validPermissionInput('groups.personal.list', input) && input.groupId === groupId, 'invalid_params')
    return bots('groups.personal.list', signal).list({ groupId })
  })
  if (methods.has('groups.personal.add')) handlers['groups.personal.add'] = (input, caller) => run(caller, async signal => {
    check(validPermissionInput('groups.personal.add', input) && input.groupId === groupId, 'invalid_params')
    const { botId } = await bots('groups.personal.add', signal).add(input)
    // The add has already returned a receipt. A failed disclosure check cannot
    // settle it as refused. Keep the operation ID for an exact journal retry.
    check(id(botId) && await classify(botId, signal).catch(() => undefined) === 'personal' &&
      port.methods.includes('groups.personal.add'))
    return { botId }
  })
  return handlers
}
