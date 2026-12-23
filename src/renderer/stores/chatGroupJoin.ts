import type { GroupCalls, GroupCreationAdapter, GroupJoinAdapter, JoinResult, Prepared } from '../../shared/groups'

type JoinMethod = 'groups.join.preview' | 'groups.join' | 'groups.join.status' | 'groups.join.cancel'
type Call = <M extends JoinMethod>(method: M, input: GroupCalls[M][0]) => Promise<GroupCalls[M][1]>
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
  hosted: () => GroupCreationAdapter | undefined = () => undefined
): GroupJoinAdapter {
  const handles = new Map<string, string>()
  // A previewed locator. `operationId` binds it once the person confirms the reviewed destination.
  const candidates = new Map<string, { locator: string; managed: boolean; operationId?: string }>()
  // Each submitted operation keeps the candidate it was bound to: status never trusts the caller's.
  const operations = new Map<string, string>()
  // The child's answer for one operation, with the candidate the window bound to it.
  const result = (candidateId: string, value: GroupCalls['groups.join'][1]): JoinResult => {
    const binding = { operationId: value.operationId, candidateId }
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
    async 'groups.connect'({ codeHandle }) {
      const locator = handles.get(codeHandle)
      handles.delete(codeHandle)
      if (!locator) throw fail()
      const preview = await call('groups.join.preview', { locator })
      const candidateId = random()
      if (preview.kind === 'managed') {
        candidates.set(candidateId, { locator, managed: true })
        return { candidateId, expires: preview.expires, kind: 'managed' }
      }
      const host = serverHost(preview.host)
      candidates.set(candidateId, { locator, managed: false })
      return { candidateId, expires: preview.expires, kind: 'standalone', host, fingerprint: preview.fingerprint }
    },
    // A standalone server needs no sign-in. A Mousse Plus invitation needs this profile signed in to Plus.
    async 'groups.confirm'(input) {
      const { operationId, candidateId, decision } = input
      const candidate = candidates.get(candidateId)
      const refused = { operationId, candidateId, state: 'failed' as const, errorCode: 'unsupported' }
      if (!candidate || (candidate.operationId !== undefined && candidate.operationId !== operationId)) return refused
      if (!candidate.managed) {
        if (decision !== 'connect') return refused
        candidate.operationId = operationId
        return { operationId, candidateId, state: 'ready' }
      }
      const adapter = hosted()
      if (!adapter) return refused
      let prepared: Prepared
      if (decision === 'connect') prepared = await adapter['groups.prepare']({ draftId: random(), target: 'hosted' })
      else {
        const code = input.codeHandle === undefined ? undefined : handles.get(input.codeHandle)
        if (input.codeHandle !== undefined) handles.delete(input.codeHandle)
        if (input.codeHandle !== undefined && !code) throw fail()
        prepared = await adapter['groups.confirm']({
          operationId,
          decision: 'sign_in',
          ...(code ? { codeHandle: adapter.protectInput(code) } : {})
        })
      }
      const answer = plus(operationId, candidateId, prepared)
      if (answer.state === 'ready') candidate.operationId = operationId
      return answer
    },
    // Only a confirmed candidate, and only under the operation it was confirmed for.
    async 'groups.join'({ opId, candidateId, displayName }) {
      const candidate = candidates.get(candidateId)
      if (!candidate || candidate.operationId !== opId) throw fail()
      const bound = operations.get(opId)
      if (bound !== undefined && bound !== candidateId) throw fail()
      operations.set(opId, candidateId)
      const { locator } = candidate
      try {
        return result(candidateId, await call('groups.join', { operationId: opId, locator, displayName }))
      } catch (error) {
        // Already a member through another invitation: say so instead of a generic failure.
        if (codeOf(error) === 'existing')
          return { operationId: opId, candidateId, state: 'failed', errorCode: 'existing' }
        throw error
      }
    },
    async 'groups.status'({ operationId, candidateId: asked }) {
      const candidateId = operations.get(operationId)
      if (!candidateId || candidateId !== asked) throw fail()
      try {
        return result(candidateId, await call('groups.join.status', { operationId }))
      } catch (error) {
        // The client never journaled this operation: nothing was sent and nothing can still commit.
        if (codeOf(error) === 'unknown_operation') return { operationId, candidateId, state: 'retry' }
        throw error
      }
    },
    async 'groups.cancel'({ operationId }) {
      const value = await call('groups.join.cancel', { operationId })
      // Nothing is held on the server: there is nothing left to withdraw.
      if (value.state === 'retry') return { state: 'cancelled', operationId }
      // An approval that committed first is not a withdrawal: let status report the join.
      if (value.state !== 'cancelled') throw fail()
      return { state: 'cancelled', operationId }
    }
  }
}
