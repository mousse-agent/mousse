import type { GroupCalls, GroupJoinAdapter, JoinResult, Prepared } from '../../shared/groups'
import type { HostedAdapter } from './hostedGroupCreation'
import { serverTrust, type TrustCall } from './serverTrust'

type JoinMethod = 'groups.join.preview' | 'groups.join' | 'groups.join.status' | 'groups.join.cancel'
type Call = <M extends JoinMethod | 'groups.devices' | 'groups.info'>(method: M, input: GroupCalls[M][0]) => Promise<GroupCalls[M][1]>
export const CHAT_JOIN_METHODS: readonly JoinMethod[] = [
  'groups.join.preview',
  'groups.join',
  'groups.join.status',
  'groups.join.cancel'
]

const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
const fail = () => Object.assign(new Error(), { code: 'unavailable' })
const random = () => crypto.randomUUID().replaceAll('-', '')

/**
 * The client names a server by its origin (`https://spaces.example:8443`). The review shows `host[:port]`, so
 * reduce an `https` origin to that and refuse anything else (a path, credentials, another scheme).
 */
export function serverHost(origin: string): string {
  if (!origin.includes('://')) return origin
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw fail()
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw fail()
  if (!/^https:\/\/[^/]+\/?$/i.test(origin)) throw fail()
  return url.host
}

/**
 * Join a Group through the profile's chat Group client (issue #3287): on a private server, or hosted by Mousse Plus.
 *
 * The pasted locator stays in this closure behind one-use handles and an opaque candidate: it reaches the
 * client only in `groups.join.preview` and `groups.join`. The client journals each join under its operation
 * ID with a new key before contacting the server; a lost reply is read back with `groups.join.status`. Its
 * `uncertain` answer rejects the call, so only an explicit user retry sends the same operation again.
 */
export function chatGroupJoin(
  scope: string,
  call: Call,
  /** The Mousse Plus adapter, when this profile offers hosted Groups: a Plus invitation signs in through it first. */
  hosted: () => HostedAdapter | undefined = () => undefined,
  /** Only when the client can review and trust a server this profile doesn't know. */
  trust?: TrustCall
): GroupJoinAdapter {
  const handles = new Map<string, string>()
  // Bind each local preview to its operation before parsing, so Back can retire even an unfinished preview.
  const candidates = new Map<
    string,
    { candidateId: string; locator: string; managed: boolean; ready: boolean; changed?: boolean; device?: boolean; server?: ReturnType<typeof serverTrust> }
  >()
  // Each submitted operation keeps the candidate it was bound to: status never trusts the caller's.
  const operations = new Map<string, string>()
  // Those that add this computer to a member instead: the client finishes one by the same call, so its link is kept.
  const devices = new Map<string, string>()
  // It asks nothing of the Group's admins. The member approves it on their other device, by the code shown on both.
  async function addDevice(operationId: string, candidateId: string, locator: string): Promise<JoinResult> {
    const binding = { operationId, candidateId }
    try {
      const value = await call('groups.devices', { action: 'add', operationId, locator })
      if (!('operationId' in value) || value.operationId !== operationId) throw fail()
      if (value.state === 'pending') return { ...binding, state: 'pending', comparison: value.comparison, expires: value.expires }
      const { groupId, myMemberId } = await call('groups.info', { groupId: value.groupId })
      if (groupId !== value.groupId) throw fail()
      devices.delete(operationId)
      return { ...binding, state: 'joined', groupId, memberId: myMemberId }
    } catch (error) {
      const code = codeOf(error)
      if (code !== 'existing' && code !== 'access_denied' && code !== 'trust_failed') throw error
      devices.delete(operationId)
      return { ...binding, state: 'failed', errorCode: code === 'trust_failed' ? code : 'device_' + code }
    }
  }
  // The child's answer for one operation, with the candidate the window bound to it.
  const result = (candidateId: string, value: GroupCalls['groups.join'][1]): JoinResult => {
    const binding = { operationId: value.operationId, candidateId }
    // Terminal receipts need only their IDs for later status reads. Only a retry can need the locator again.
    if (value.state === 'failed' || value.state === 'cancelled' || value.state === 'joined') {
      if (candidates.get(value.operationId)?.candidateId === candidateId) candidates.delete(value.operationId)
    }
    switch (value.state) {
      case 'pending':
        return { ...binding, state: 'pending', comparison: value.comparison, expires: value.expires }
      case 'joined':
        return {
          ...binding,
          state: 'joined',
          groupId: value.groupId,
          memberId: value.memberId,
          ...(value.channelId ? { channelId: value.channelId } : {})
        }
      case 'failed':
        return { ...binding, state: 'failed', errorCode: value.errorCode }
      case 'cancelled':
        return { ...binding, state: 'cancelled' }
      // The server holds no request and the proof window has passed: the same operation may be applied again,
      // but only when the person asks (Apply again sends it through groups.join).
      // A hosted application whose reply was lost before any receipt: the same, explicit retry.
      case 'retry':
      case 'replay':
        return { ...binding, state: 'retry' }
    }
  }
  // Plus must be signed in and ready (its issuer keys pinned in the client) before a hosted application.
  const plus = (operationId: string, candidateId: string, prepared: Prepared) =>
    prepared.state === 'failed'
      ? { operationId, candidateId, state: 'failed' as const, errorCode: prepared.errorCode ?? 'unavailable' }
      : prepared.state === 'sign_in'
        ? { operationId, candidateId, state: 'sign_in' as const }
        : { operationId, candidateId, state: 'ready' as const }
  return {
    recoveryScope: scope,
    protectInput(value) {
      const handle = random()
      handles.set(handle, value)
      return handle
    },
    async 'groups.connect'({ codeHandle, operationId }) {
      const locator = handles.get(codeHandle)
      handles.delete(codeHandle)
      if (!locator || candidates.has(operationId)) throw fail()
      const candidateId = random()
      const candidate: NonNullable<ReturnType<typeof candidates.get>> = { candidateId, locator, managed: false, ready: false }
      candidates.set(operationId, candidate)
      try {
        const preview = await call('groups.join.preview', { locator })
        if (candidates.get(operationId) !== candidate) throw fail()
        if (preview.kind === 'managed') {
          candidate.managed = true
          return { candidateId, expires: preview.expires, kind: 'managed' }
        }
        const host = serverHost(preview.host)
        const { fingerprint } = preview
        const device = preview.kind === 'device'
        candidate.device = device
        const shown = { candidateId, expires: preview.expires, kind: 'standalone' as const, host, fingerprint, ...(device && { device }) }
        // The link never makes a server known. A changed one is shown, and nothing leads on from it.
        if (preview.trust === 'changed') {
          candidate.changed = true
          return { ...shown, trust: 'changed' }
        }
        if (preview.trust !== 'new') return shown
        if (!trust) throw Object.assign(new Error(), { code: 'trust_failed' })
        candidate.server = serverTrust(trust, locator, { host, fingerprint })
        return { ...shown, trust: 'new' }
      } catch (error) {
        if (candidates.get(operationId) === candidate) candidates.delete(operationId)
        throw error
      }
    },
    // A standalone server needs no sign-in. A Mousse Plus invitation needs this profile signed in to Plus.
    async 'groups.confirm'(input) {
      const { operationId, candidateId, decision } = input
      const candidate = candidates.get(operationId)
      const refused = { operationId, candidateId, state: 'failed' as const, errorCode: 'unsupported' }
      if (!candidate || candidate.candidateId !== candidateId) return refused
      if (!candidate.managed) {
        if (candidate.changed) return { ...refused, errorCode: 'changed' }
        if (decision === 'sign_in') return refused
        if (candidate.server && !candidate.ready) {
          // An answer that was lost may have saved it already: then there is nothing left to ask.
          const known = decision === 'connect' && (await call('groups.join.preview', { locator: candidate.locator }))
          const answer =
            decision === 'trust'
              ? await candidate.server.trust(input.fingerprint)
              : known && known.kind !== 'managed' && known.trust === 'known'
                ? { state: 'ready' as const }
                : await candidate.server.review()
          if (candidates.get(operationId) !== candidate) return refused
          if (answer.state !== 'ready') return { operationId, candidateId, ...answer }
        } else if (decision === 'trust') return refused
        candidate.ready = true
        return { operationId, candidateId, state: 'ready' }
      }
      if (decision === 'trust') return refused
      const adapter = hosted()
      if (!adapter) return refused
      let prepared: Prepared
      if (decision === 'connect') prepared = await adapter['groups.prepare']({ draftId: random(), target: 'hosted' })
      else {
        const code = input.codeHandle === undefined ? undefined : handles.get(input.codeHandle)
        if (input.codeHandle !== undefined) handles.delete(input.codeHandle)
        if (input.codeHandle !== undefined && !code) throw fail()
        prepared = await adapter['groups.confirm'](
          {
            operationId,
            decision: 'sign_in',
            ...(code ? { codeHandle: adapter.protectInput(code) } : {})
          },
          () => candidates.get(operationId) === candidate && hosted() === adapter
        )
      }
      if (candidates.get(operationId) !== candidate) return refused
      const answer = plus(operationId, candidateId, prepared)
      if (answer.state === 'ready') candidate.ready = true
      return answer
    },
    // Only a confirmed candidate, and only under the operation it was confirmed for.
    async 'groups.join'({ opId, candidateId, displayName }) {
      const candidate = candidates.get(opId)
      if (!candidate?.ready || candidate.candidateId !== candidateId) throw fail()
      const bound = operations.get(opId)
      if (bound !== undefined && bound !== candidateId) throw fail()
      operations.set(opId, candidateId)
      const { locator } = candidate
      if (candidate.device) {
        devices.set(opId, locator)
        candidates.delete(opId)
      }
      if (devices.has(opId)) return addDevice(opId, candidateId, locator)
      try {
        return result(candidateId, await call('groups.join', { operationId: opId, locator, displayName }))
      } catch (error) {
        // Already a member through another invitation: say so instead of a generic failure.
        if (codeOf(error) === 'existing') {
          candidates.delete(opId)
          return { operationId: opId, candidateId, state: 'failed', errorCode: 'existing' }
        }
        throw error
      }
    },
    async 'groups.status'({ operationId, candidateId: asked }) {
      const candidateId = operations.get(operationId)
      if (!candidateId || candidateId !== asked) throw fail()
      const link = devices.get(operationId)
      if (link !== undefined) return addDevice(operationId, candidateId, link)
      try {
        return result(candidateId, await call('groups.join.status', { operationId }))
      } catch (error) {
        // The client never journaled this operation: nothing was sent and nothing can still commit.
        if (codeOf(error) === 'unknown_operation') return { operationId, candidateId, state: 'retry' }
        throw error
      }
    },
    async 'groups.cancel'({ operationId }) {
      // A dismissed preview never sent an application. Release its locator locally, without a server call.
      if (!operations.has(operationId)) {
        candidates.delete(operationId)
        return { state: 'cancelled', operationId }
      }
      // Adding a device can't be withdrawn, and gives nothing before it is approved. It is not finished from here any more,
      // and runs out by itself.
      if (devices.delete(operationId)) return { state: 'cancelled', operationId }
      const value = await call('groups.join.cancel', { operationId })
      // An approval that committed first is not a withdrawal: let status report the join.
      if (value.state !== 'cancelled' && value.state !== 'retry') throw fail()
      candidates.delete(operationId)
      return { state: 'cancelled', operationId }
    }
  }
}
