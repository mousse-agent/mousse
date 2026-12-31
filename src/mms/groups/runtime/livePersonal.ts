import type { AbilityResource, BotRights, GroupRoles } from '../../../shared/groupPermissions'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'
import { GroupPersonalBots, personalBotStore, type BotAnswersLookup } from '../abilities/personal'
import { nativePersonal, readPlacement, type NativePersonalSession } from './nativePersonal'
import { phoneAuthority, phoneJournal, phoneOutcome, type PhoneEvidence } from './phoneAuthority'
import { phoneRequest } from './phoneRequests'
import { computerAuthority, computerOutcome, computerPersonalRequest, type ComputerEvidence, type ComputerFlight } from './computerPersonal'
import { validRunner } from './personalAnswer'
import type { PhoneReviews } from './phoneReviews'
import type { PersonalManagementPort } from './personalManagement'
import type { CalendarIdentity, CalendarOwner, PersonalCalendars } from './calendarSettings'

export const admissionOps = ['groups.owner.session', 'groups.personal.list', 'groups.personal.add',
  'groups.personal.status'] as const
export const phoneOps = ['groups.personal.phone.reserve', 'groups.personal.phone.pending',
  'groups.personal.phone.status', 'groups.personal.phone.expire', 'groups.personal.phone.end',
  'groups.personal.phone.confirm', 'groups.personal.phone.revoke'] as const
export type PersonalOp = typeof admissionOps[number] | typeof phoneOps[number] | 'groups.rights.read' | 'groups.rights.save' |
  'groups.owner.tools.observe'
export type PersonalProfile = Pick<PersonalManagementPort, 'chat'> & Pick<NativePersonalSession, 'choices'> & {
  botAnswers?: BotAnswersLookup
  drafts?: ReturnType<typeof import('./approvalDraftWorker').profileDrafts>
  admitted?(binding: PersonalBinding): Promise<void>
  /** Looks, in sessions of its own, for this person's bots that are in a Group and don't run here yet. */
  seek?(): void
  calendarOwner?: CalendarOwner
}
export type PersonalBinding = {
  groupId: string; channelId: string; botId: string; mousseBotId: string; opId: string
  memberId: string; epoch: string; owner: string
  admission: import('../abilities/personal').PersonalAdmission
}
export type PhonePeer = {
  caller: BridgeCaller
  agent: boolean
  phone: string
  lifetime: AbortSignal
  evidence(): Pick<PhoneEvidence, 'device' | 'pairing' | 'period' | 'computer'> | undefined
}
export type ComputerPeer = {
  caller: BridgeCaller
  agent: boolean
  computerName: string
  lifetime: AbortSignal
  evidence(): Pick<ComputerEvidence, 'device' | 'pairing' | 'computer'> | undefined
  isBotPrivate(botId: string): boolean
}
type Live = {
  profileId: string
  groupId: string
  lifetime: AbortSignal
  methods: readonly string[]
  current(): boolean
  calendars?(identity: CalendarIdentity): PersonalCalendars | undefined
  invalidateCalendars?(): void
  send(op: PersonalOp, input: Record<string, unknown>, signal: AbortSignal, guard?: () => boolean): Promise<Record<string, unknown>>
  track?(lifetime: AbortSignal, binding: string, deviceId: string): void
}

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'Cannot verify the current bot owner.')
}
function hex(value: unknown, length = 32): value is string {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
}

// Native owns the stored selection. Display names come from this profile,
// and a saved calendar pin must never be replaced with a newly discovered one.
function ownerRights(row: Record<string, unknown>, choices: Awaited<ReturnType<PersonalProfile['choices']>>) {
  check(row.personal === true && row.canEdit === true && Array.isArray(row.skills) && Array.isArray(row.abilities))
  const skills = row.skills.map(saved => {
    check(typeof saved?.id === 'string' && typeof saved.on === 'boolean')
    const present = choices.skills.find(skill => skill.id === saved.id)
    return { id: saved.id, on: saved.on, name: present?.name ?? 'Unavailable skill' }
  })
  const abilities = row.abilities.map(ability => {
    check(ability && typeof ability === 'object')
    if (ability.scope === undefined) {
      if (ability.tools === undefined) return ability
      // Native personal_rights::project omits an empty scope while still emitting tools: [].
      check((ability.abilityId === 'free_busy' || ability.abilityId === 'create_event') &&
        Array.isArray(ability.tools) && ability.tools.length === 0)
      const rest = { ...ability }
      delete rest.tools
      return rest
    }
    check(Array.isArray(ability.scope) && (ability.tools === undefined || Array.isArray(ability.tools)))
    const pins = new Map<string, string>()
    for (const tool of ability.tools ?? []) {
      check(hex(tool?.id, 64) && hex(tool.digest, 64) && !pins.has(tool.id))
      pins.set(tool.id, tool.digest)
    }
    const scope = ability.scope.map((item: AbilityResource) => {
      check(item && typeof item.on === 'boolean')
      const digest = pins.get(item.id)
      check(!item.on || digest)
      pins.delete(item.id)
      return { id: item.id, name: 'Unavailable calendar', on: item.on, ...(digest && { tool: { digest } }) }
    })
    check(!pins.size)
    return { ...ability, scope }
  })
  // Keep native runner details, including sealed skill text, out of the rights snapshot.
  const { groupId, botId, version, set, about, privateAnswers, groupOwner, agreements } = row
  return { groupId, botId, version, personal: true, canEdit: true, about, skills, abilities,
    groupOwner, agreements, ...(set !== undefined && { set }),
    ...(privateAnswers !== undefined && { privateAnswers }) } as BotRights
}

/** Compare native identities only with native identities. The desktop profile
 * names the local process and is not the signed-in native profile ID. */
export async function livePersonal(live: Live, profile: PersonalProfile) {
  const { groupId, profileId, methods } = live
  let lifetime = live.lifetime
  const current = () => !lifetime.aborted && live.current()
  check(current() && admissionOps.every(op => methods.includes(op)))
  async function identity(signal: AbortSignal) {
    check(current() && !signal.aborted)
    const row = await live.send('groups.owner.session', { groupId }, signal)
    const actor = row.actor as Record<string, unknown> | undefined
    check(current() && !signal.aborted && row.groupId === groupId && hex(row.profileId) &&
      hex(row.ownerId, 64) && hex(row.epoch, 64) && hex(actor?.memberId) && hex(actor.stay))
    return { nativeProfile: row.profileId, owner: row.ownerId, epoch: row.epoch, memberId: actor.memberId, stay: actor.stay }
  }
  const initial = await identity(lifetime)
  const { memberId, stay } = initial
  const calendars = live.calendars?.({ profileId, groupId, ...initial })
  if (calendars) {
    check(calendars.isolatedProfileId.trim() && calendars.isolatedProfileId !== profileId &&
      calendars.isolatedProfileId !== initial.nativeProfile)
    lifetime = AbortSignal.any([lifetime, calendars.lifetime])
  }
  async function verify(signal: AbortSignal) {
    const next = await identity(signal)
    if (next.nativeProfile !== initial.nativeProfile || next.owner !== initial.owner || next.epoch !== initial.epoch ||
        next.memberId !== memberId || next.stay !== stay) {
      live.invalidateCalendars?.()
      check(false)
    }
  }
  async function call(op: PersonalOp, input: Record<string, unknown>, signal: AbortSignal, guard?: () => boolean) {
    check(methods.includes(op) && input.groupId === groupId)
    await verify(signal)
    const allowed = () => current() && !signal.aborted && (!guard || guard())
    check(allowed())
    // A save can invalidate its own epoch. Only its version goes to the
    // confirmation reader, which must establish the original identity again.
    // A `withdrawn` refusal on add proves the frame was never written; keep it
    // instead of masking it with a post-call identity check on the dead session.
    let notSent = false
    try {
      return await live.send(op, input, signal, allowed)
    } catch (error) {
      notSent = op === 'groups.personal.add' && error instanceof DomainRpcError && error.code === 'withdrawn'
      throw error
    } finally {
      if (!notSent && (op !== 'groups.rights.save' || current())) await verify(signal)
    }
  }
  async function startResponder(binding: PersonalBinding, signal: AbortSignal) {
    if (!profile.admitted) return
    // Native admission has committed. A local runner failure leaves the bot
    // silent, but cannot undo that commit or justify a second admission.
    try { await profile.admitted(binding) } catch {
      console.warn('[Groups] Could not start the admitted personal bot.')
    }
    await verify(signal)
  }
  // Internal only. Never pass this projection through the management port.
  async function runner(botId: string, signal: AbortSignal, guard?: () => boolean) {
    const row = await call('groups.rights.read', { groupId, botId, includeRunner: true }, signal, guard)
    if (row.groupId !== groupId || row.botId !== botId || row.personal !== true || row.canEdit !== true ||
        row.set !== true || typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1 ||
        typeof row.rolesVersion !== 'number' || !Number.isSafeInteger(row.rolesVersion) || row.rolesVersion < 0) return
    if (!validRunner(row.runner) || (guard && !guard())) return
    const { mousseBotId, opId, channelId, admission } = row.runner
    if (admission.owner !== stay || admission.about !== row.about) return
    const binding: PersonalBinding = { groupId, memberId, botId, channelId, mousseBotId, opId,
      admission, epoch: initial.epoch, owner: initial.owner }
    return { binding, version: row.version, rolesVersion: row.rolesVersion }
  }
  async function restore(botId: string, opId: string, signal: AbortSignal, guard?: () => boolean) {
    if (!profile.admitted) return
    const record = await runner(botId, signal, guard).catch(() => undefined)
    check(current() && !signal.aborted && (!guard || guard()))
    if (record?.binding.opId === opId) await startResponder(record.binding, signal)
    await verify(signal)
  }
  const stream = nativePersonal({
    profileId, memberId, stay, groupId, methods, lifetime, current,
    async choices(signal) {
      const base = await profile.choices(signal)
      const enabled = base.enabled.filter(kind => kind === 'answer' || kind === 'private_answers')
      if (!calendars) return { skills: base.skills, enabled, calendars: [] }
      await verify(signal)
      const rows = await calendars.choices(signal)
      await verify(signal)
      const kinds = (['free_busy', 'create_event'] as const).filter(kind => rows.some(row => row.tools?.[kind]))
      return { skills: base.skills, enabled: [...enabled, ...kinds], calendars: rows }
    },
    async call(method, input, signal) {
      check(method === 'groups.personal.list' || method === 'groups.personal.add')
      const result = await call(method, input as Record<string, unknown>, signal)
      if (method === 'groups.personal.add' && hex(result.botId) &&
          Object.keys(result).every(key => key === 'botId' || key === 'placed' || key === 'placement')) {
        readPlacement(result)
        const { channelId, mousseBotId, opId, admission } = input as PersonalBinding
        await startResponder({ groupId, channelId, mousseBotId, opId, admission, botId: result.botId,
          memberId, epoch: initial.epoch, owner: initial.owner }, signal)
      }
      return result
    },
    async lookup(key, signal) {
      const result = await call('groups.personal.status', key, signal)
      if (result.state === 'committed' && hex(result.botId)) {
        check(Object.keys(result).every(key => key === 'state' || key === 'botId' || key === 'placed' || key === 'placement'))
        const placed = readPlacement(result)
        await restore(result.botId, key.opId, signal)
        return { state: 'committed', botId: result.botId, ...placed }
      }
      check(result.state === 'absent' || result.state === 'pending' || result.state === 'conflict')
      check(Object.keys(result).length === 1)
      return { state: result.state }
    }
  })
  const port: PersonalManagementPort = {
    profileId, groupId, memberId, stay, lifetime, methods, chat: profile.chat, stream, botAnswers: profile.botAnswers,
    async classify(botId, signal) {
      const row = await call('groups.rights.read', { groupId, botId }, signal)
      check(row.groupId === groupId && row.botId === botId && typeof row.personal === 'boolean')
      const proof = { current: true as const, profileId, groupId, botId, memberId, stay }
      if (!row.personal) return { ...proof, kind: 'group' }
      check(row.canEdit === true, 'access_denied')
      return { ...proof, kind: 'personal', ownerStay: stay }
    },
    async read(input, signal) {
      const row = await call('groups.rights.read', input, signal)
      check(row.personal === true && row.canEdit === true, 'access_denied')
      const choices = await stream.list(groupId)
      check(row.rolesVersion === undefined || row.rolesVersion === choices.rolesVersion, 'stale_revision')
      const rights = ownerRights(row, choices)
      // Only the locally discovered pin goes into the native owner journal.
      // Never substitute the saved digest when the live account disappeared.
      if (calendars) for (const ability of rights.abilities) {
        const { abilityId } = ability
        if (abilityId !== 'free_busy' && abilityId !== 'create_event') continue
        for (const { id: resourceId, tools } of choices.calendars) {
          const digest = tools?.[abilityId]?.digest
          if (!digest) continue
          const observed = await call('groups.owner.tools.observe', {
            groupId, botId: input.botId, abilityId, resourceId, digest, ...calendars.installation(resourceId)
          }, signal)
          check(typeof observed.paused === 'boolean')
          if (observed.paused) ability.paused = 'changed'
        }
      }
      await verify(signal)
      const rolesVersion = choices.rolesVersion
      return { current: true, profileId, memberId, botOwnerId: memberId, rolesVersion,
        rights, calendars: choices.calendars, isolatedProfileId: calendars?.isolatedProfileId }
    },
    async save(input, signal) {
      const row = await call('groups.rights.save', input, signal)
      check(row.groupId === groupId && row.botId === input.botId && row.personal === true &&
        row.canEdit === true && row.set === true && typeof row.version === 'number')
      return { version: row.version }
    }
  }
  async function phone(reviews: PhoneReviews, peer: PhonePeer, method: string, raw: unknown, directory: () => Promise<GroupRoles>) {
    check(phoneOps.every(op => methods.includes(op)), 'not_available')
    const signal = AbortSignal.any([lifetime, peer.lifetime])
    const evidence = () => {
      const trusted = peer.evidence()
      if (!trusted || signal.aborted || !current()) return
      return { ...trusted, node: peer.caller.node, user: peer.caller.user, kind: 'phone',
        profileId, login: initial.epoch, groupId, memberId, stay, signer: initial.owner }
    }
    const auth = phoneAuthority(peer.caller, evidence, peer.agent)
    const authorized = () => {
      try { auth.check(); return true } catch { return false }
    }
    const journalCall = async (method: string, params: Record<string, string>) => {
      const op = phoneOps.find(candidate => candidate === method)
      check(op && op !== 'groups.personal.phone.confirm' && op !== 'groups.personal.phone.revoke')
      const result = await call(op, params, signal, authorized)
      if ((op === 'groups.personal.phone.status' || op === 'groups.personal.phone.expire') &&
          result.state === 'added' && hex(result.botId)) {
        auth.check()
        await restore(result.botId, params.opId, signal, authorized)
        auth.check()
      }
      return result
    }
    live.track?.(peer.lifetime, auth.binding, auth.deviceId)
    const catalogue = () => personalBotStore(profile.chat, stream).list(groupId)
    return phoneRequest(reviews, {
      ...peer, evidence, lifetime: signal, catalogue, directory,
      call: journalCall,
      async confirm(sheet, opId, digest) {
        auth.check()
        const snapshot = await catalogue()
        auth.check()
        const input = { ...sheet.input, opId }
        let admission
        try {
          admission = GroupPersonalBots.prepare(input, snapshot)
        } catch (error) {
          if (error instanceof DomainRpcError && error.code === 'stale_revision')
            return phoneJournal(auth, journalCall).end(opId, 'stale')
          throw error
        }
        check(hex(snapshot.nativeSnapshotId, 64))
        const add = { groupId, channelId: input.channelId, mousseBotId: input.mousseBotId, opId, digest,
          snapshotId: snapshot.nativeSnapshotId, rolesVersion: snapshot.rolesVersion, admission }
        try {
          const result = await call('groups.personal.phone.confirm', {
            groupId, opId, phoneIdentity: auth.deviceId, binding: auth.binding, add
          }, signal, authorized)
          auth.check()
          if (result.state === 'added' && hex(result.botId)) await startResponder({
            groupId, channelId: input.channelId, mousseBotId: input.mousseBotId, opId, admission,
            botId: result.botId, memberId, epoch: initial.epoch, owner: initial.owner
          }, signal)
          auth.check()
          return phoneOutcome(result)
        } catch (error) {
          // The add is a change of rights itself, and that ends this session. The bot can be in the Group by now, and
          // nobody else starts it: the phone may be put away.
          profile.seek?.()
          throw error
        }
      }
    }, method, raw)
  }
  async function computer(peer: ComputerPeer, spaceId: string, method: string, raw: unknown, inFlight?: Map<string, ComputerFlight>) {
    check(phoneOps.every(op => methods.includes(op)), 'not_available')
    const signal = AbortSignal.any([lifetime, peer.lifetime])
    const evidence = () => {
      const trusted = peer.evidence()
      if (!trusted || signal.aborted || !current()) return
      return { ...trusted, node: peer.caller.node, user: peer.caller.user, kind: 'computer',
        profileId, login: initial.epoch, spaceId, groupId, memberId, stay, signer: initial.owner }
    }
    const auth = computerAuthority(peer.caller, evidence, peer.agent)
    const botAllowed = (botId: string) => {
      try { return peer.isBotPrivate(botId) === false } catch { return false }
    }
    const targetBotId = raw && typeof raw === 'object' && 'mousseBotId' in raw && typeof raw.mousseBotId === 'string'
      ? raw.mousseBotId : undefined
    const authorized = (botId?: string) => {
      try {
        auth.check()
        return botId === undefined || botAllowed(botId)
      } catch {
        return false
      }
    }
    const journalCall = async (method: string, params: Record<string, string>) => {
      const op = phoneOps.find(candidate => candidate === method)
      check(op && op !== 'groups.personal.phone.confirm' && op !== 'groups.personal.phone.revoke')
      const result = await call(op, params, signal, () => authorized(targetBotId))
      if ((op === 'groups.personal.phone.reserve' || op === 'groups.personal.phone.status' || op === 'groups.personal.phone.expire') &&
          result.state === 'added' && hex(result.botId)) {
        auth.check()
        check(targetBotId !== undefined && botAllowed(targetBotId), 'not_available')
        await restore(result.botId, params.opId, signal, () => authorized(targetBotId))
        auth.check()
        check(targetBotId !== undefined && botAllowed(targetBotId), 'not_available')
      }
      return result
    }
    live.track?.(peer.lifetime, auth.binding, auth.deviceId)
    const catalogue = () => personalBotStore(profile.chat, stream, profile.botAnswers).list(groupId)
    return computerPersonalRequest({
      caller: peer.caller, agent: peer.agent, evidence, botAllowed, lifetime: signal, catalogue,
      call: journalCall,
      async confirm({ input, snapshot, admission, digest }) {
        auth.check()
        check(botAllowed(input.mousseBotId), 'not_available')
        check(hex(snapshot.nativeSnapshotId, 64))
        const add = { groupId, channelId: input.channelId, mousseBotId: input.mousseBotId, opId: input.opId, digest,
          snapshotId: snapshot.nativeSnapshotId, rolesVersion: snapshot.rolesVersion, admission }
        const result = await call('groups.personal.phone.confirm', {
          groupId, opId: input.opId, phoneIdentity: auth.deviceId, binding: auth.binding, add
        }, signal, () => authorized(input.mousseBotId))
        auth.check()
        check(botAllowed(input.mousseBotId), 'not_available')
        if (result.state === 'added' && hex(result.botId)) await startResponder({
          groupId, channelId: input.channelId, mousseBotId: input.mousseBotId, opId: input.opId, admission,
          botId: result.botId, memberId, epoch: initial.epoch, owner: initial.owner
        }, signal)
        auth.check()
        check(botAllowed(input.mousseBotId), 'not_available')
        return computerOutcome(result)
      }
    }, method, raw, inFlight)
  }
  return { port, phone, computer, runner, ownerKey: JSON.stringify(initial), epoch: initial.epoch, owner: initial.owner,
    nativeProfile: initial.nativeProfile, verify }
}
