import { createHash } from 'node:crypto'
import type { GroupPermissionCalls, PhoneBotState } from '../../../shared/groupPermissions'
import type { GroupComputerWireAddRequest } from '../../../shared/groupsComputerPersonal'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'
import { digest as inputDigest } from '../abilities/inputs'
import { GroupPersonalBots, type PersonalAdmission, type PersonalCatalogue } from '../abilities/personal'
import { validComputerProposal } from '../validation'
import { phoneJournal, phoneOutcome } from './phoneAuthority'

/** From the current verified same-account computer connection and owner session, never the request body. */
export interface ComputerEvidence {
  node: string
  user: string
  kind: string
  device: string
  pairing: string
  computer: string
  profileId: string
  login: string
  spaceId: string
  groupId: string
  memberId: string
  stay: string
  signer: string
}

export type ComputerBotState =
  | { state: 'added'; botId: string }
  | { state: 'refused'; reason: Extract<PhoneBotState, { state: 'refused' }>['code'] }
  | { state: 'unknown' }

export type ComputerFlight = { digest: string; work: Promise<ComputerBotState> }

type AddInput = GroupPermissionCalls['groups.personal.add'][0]

type Connection = {
  caller: BridgeCaller
  agent: boolean
  evidence(): ComputerEvidence | undefined
  /** False when the bot is explicitly private (`BotPrivacyStore.private`), unreadable, or caller binding ended. */
  botAllowed(botId: string): boolean
  lifetime: AbortSignal
  call(method: string, input: Record<string, string>): Promise<unknown>
  catalogue(): Promise<PersonalCatalogue>
  confirm(request: {
    input: AddInput
    snapshot: PersonalCatalogue
    admission: PersonalAdmission
    digest: string
  }): Promise<ComputerBotState>
}

function unavailable(): never {
  throw new DomainRpcError('not_available', 'This request is unavailable.')
}

function check(ok: unknown): asserts ok {
  if (!ok) unavailable()
}

function sha(...fields: string[]) {
  if (fields.some(field => typeof field !== 'string' || !field)) unavailable()
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

const hex = (value: unknown, length: number): value is string =>
  typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)

/** Project only proven terminal outcomes; absence, pending or malformed replies stay `unknown`. */
export function computerOutcome(raw: unknown): ComputerBotState {
  return toComputerState(phoneOutcome(raw))
}

function toComputerState(outcome: PhoneBotState): ComputerBotState {
  if (outcome.state === 'added') return outcome
  if (outcome.state === 'refused') return { state: 'refused', reason: outcome.code }
  return { state: 'unknown' }
}

/** Direct same-account computer calls only. Full access is not required; re-read authority around every async step. */
export function computerAuthority(caller: BridgeCaller, read: () => ComputerEvidence | undefined, routedAgent: boolean) {
  if (routedAgent !== false || caller.starter !== caller.node) unavailable()
  function current() {
    let e: ComputerEvidence | undefined
    try { e = read() } catch { unavailable() }
    if (!e || e.kind !== 'computer' || e.node !== caller.node || e.user !== caller.user) unavailable()
    // Domain-separated from phone requests so a computer and phone can never share a journal slot or binding.
    // Bind to cross-device spaceId (not B's per-device groupId handle) so retries stay identical.
    const deviceId = sha('groups-computer-device-v1', e.computer, e.device)
    const binding = sha('groups-computer-request-v1', deviceId, e.profileId, e.node, e.user,
      e.pairing, e.login, e.spaceId, e.memberId, e.stay, e.signer)
    return { deviceId, binding, spaceId: e.spaceId, groupId: e.groupId, memberId: e.memberId, stay: e.stay }
  }
  const initial = current()
  function verify() {
    if (current().binding !== initial.binding) unavailable()
  }
  return {
    ...initial,
    check: verify,
    async run<T>(step: () => Promise<T>): Promise<T> {
      verify()
      try {
        return await step()
      } finally {
        verify()
      }
    }
  }
}

function verifyCatalogue(auth: ReturnType<typeof computerAuthority>, snapshot: PersonalCatalogue) {
  check(snapshot.current && snapshot.groupId === auth.groupId && snapshot.owner === auth.stay &&
    snapshot.members.some(m => m.memberId === auth.memberId && m.stay === auth.stay && !m.guest) &&
    hex(snapshot.nativeSnapshotId, 64))
}

/**
 * Option A consent: the owner's Add on the asking computer, bound to the snapshot ID and digest, authorizes B to
 * reserve and admit without prompting on B. Reuses the native owner journal so retries return the current state
 * without adding twice and changed intents under the same opId conflict.
 */
export async function computerPersonalRequest(
  connection: Connection,
  method: string,
  raw: unknown,
  inFlight?: Map<string, ComputerFlight>
) {
  const { caller, agent, lifetime } = connection
  check(validComputerProposal(method, raw) && !lifetime.aborted)
  const auth = computerAuthority(caller, () => lifetime.aborted ? undefined : connection.evidence(), agent)
  const request = structuredClone(raw) as { spaceId: string }
  check(request.spaceId === auth.spaceId)

  return auth.run(async () => {
    if (method === 'groups.computer.personal.list') {
      // A roster this computer can't vouch for (not current, another owner, a guest) is refused like any other
      // mismatch: a list reserves nothing, so there is no outcome to keep unknown.
      const snapshot = await connection.catalogue().catch(() => unavailable())
      auth.check()
      verifyCatalogue(auth, snapshot)
      const choices = GroupPersonalBots.choices(snapshot, auth.groupId, { includeAnswers: true })
      // Keep B's per-device groupId and local installation account labels off the wire.
      const { groupId: _localGroupId, ...template } = choices.template
      for (const ability of template.abilities)
        for (const resource of ability.scope ?? []) if (resource.tool) delete resource.tool.account
      // Only explicitly private bots are hidden (`BotPrivacyStore.private`); per-device sharing is not required.
      // `choices` (not `GroupPersonalBots.list`) also ensures `joinedElsewhere` stays desktop-only.
      const bots = choices.bots.filter(bot => connection.botAllowed(bot.mousseBotId))
      auth.check()
      return { ...choices, template, bots }
    }

    check(method === 'groups.computer.personal.add')
    const wireAdd = request as GroupComputerWireAddRequest
    check(connection.botAllowed(wireAdd.mousseBotId))
    // Rewrite spaceId -> B's local groupId before admission & journal; bind digest to spaceId + caller binding.
    const { spaceId, ...rest } = wireAdd
    const input: AddInput = { ...rest, groupId: auth.groupId }
    const requestDigest = inputDigest({ binding: auth.binding, spaceId, opId: wireAdd.opId, input: wireAdd })
    const flightKey = `${auth.binding}:${wireAdd.opId}`
    const existing = inFlight?.get(flightKey)
    if (existing) {
      if (existing.digest !== requestDigest)
        throw new DomainRpcError('id_conflict', 'Another request has this ID.')
      const result = await existing.work
      auth.check()
      check(connection.botAllowed(input.mousseBotId))
      return result
    }

    const work = runAdd(auth, connection, input, requestDigest)
    inFlight?.set(flightKey, { digest: requestDigest, work })
    try {
      const result = await work
      auth.check()
      check(connection.botAllowed(input.mousseBotId))
      return result
    } finally {
      if (inFlight?.get(flightKey)?.work === work) inFlight.delete(flightKey)
    }
  })
}

async function runAdd(
  auth: ReturnType<typeof computerAuthority>,
  connection: Connection,
  input: AddInput,
  requestDigest: string
): Promise<ComputerBotState> {
  check(connection.botAllowed(input.mousseBotId))
  const journal = phoneJournal(auth, (method, params) => connection.call(method, params))
  const reserved = await journal.reserve(input.opId, input.mousseBotId, requestDigest)
  auth.check()
  check(connection.botAllowed(input.mousseBotId))
  if (reserved.state !== 'confirm_on_computer') return toComputerState(reserved)
  if (!reserved.expires || Date.now() >= reserved.expires) {
    const ended = await journal.end(input.opId, 'expired')
    auth.check()
    check(connection.botAllowed(input.mousseBotId))
    return toComputerState(ended)
  }

  const snapshot = await connection.catalogue().then(value => structuredClone(value))
  auth.check()
  check(connection.botAllowed(input.mousseBotId))
  verifyCatalogue(auth, snapshot)
  let admission: PersonalAdmission
  try {
    admission = GroupPersonalBots.prepare(input, snapshot)
  } catch (error) {
    if (error instanceof DomainRpcError && (error.code === 'stale_revision' || error.code === 'not_available')) {
      const ended = await journal.end(input.opId, 'stale')
      auth.check()
      check(connection.botAllowed(input.mousseBotId))
      return toComputerState(ended)
    }
    throw error
  }

  auth.check()
  check(connection.botAllowed(input.mousseBotId))
  try {
    const result = await connection.confirm({ input, snapshot, admission, digest: requestDigest })
    auth.check()
    check(connection.botAllowed(input.mousseBotId))
    return result
  } catch (error) {
    auth.check()
    check(connection.botAllowed(input.mousseBotId))
    if (error instanceof DomainRpcError &&
        (error.code === 'not_available' || error.code === 'earlier_access' || error.code === 'id_conflict')) {
      throw error
    }
    // Submission may have committed. Never call end() after an uncertain confirm.
    return { state: 'unknown' }
  }
}
