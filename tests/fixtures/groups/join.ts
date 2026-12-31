import type { GroupJoinAdapter } from '../../../src/shared/groups'
import type { atlas } from './atlas'

// Non-redeemable input for mounted previews. No locator decoding or network.
export const exampleInvite = 'msj2_ZXhhbXBsZS1vbmx5'

export function enableJoin(api: ReturnType<typeof atlas>, mode = 'join-private') {
  const managed = mode === 'join-managed' || mode === 'join-signin'
  let admitted = mode === 'join-returning'
  const group = api.other
  group.name = 'Studio'
  group.myMemberId = 'jo'
  group.role = 'member'
  group.channels = [{ channelId: 'studio-home', name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  group.members.push({ memberId: 'jo', name: 'Jo', role: 'member' })
  const list = api['groups.list']
  api['groups.list'] = async (input) => {
    const page = await list(input)
    if (!admitted) page.groups = page.groups.filter((g) => g.groupId !== group.groupId)
    return page
  }
  const candidateId = 'reviewed-example'
  const expires = Date.now() + 3600000
  const receipt = { groupId: 'second', memberId: 'jo' }
  const port: GroupJoinAdapter = {
    recoveryScope: 'preview',
    protectInput: (value) =>
      value === exampleInvite || value === 'mousse://spaces/join#' + exampleInvite
        ? 'invitation'
        : 'other',
    'groups.connect': async ({ codeHandle }) => {
      if (codeHandle !== 'invitation') throw new Error('Invalid preview')
      if (mode === 'join-expired') throw { code: 'expired' }
      return managed
        ? { kind: 'managed', candidateId, expires }
        : {
            kind: 'standalone',
            candidateId,
            expires,
            host: '[fd12:3456::7]:8443',
            fingerprint: 'ad01'.repeat(16)
          }
    },
    'groups.confirm': async ({ operationId, candidateId, decision }) => ({
      operationId,
      candidateId,
      state: mode === 'join-signin' && decision === 'connect' ? 'sign_in' : 'ready'
    }),
    'groups.join': async ({ opId: operationId, candidateId }) => {
      if (mode === 'join-denied')
        return { operationId, candidateId, state: 'failed', errorCode: 'denied' }
      if (admitted) return { operationId, candidateId, state: 'existing', ...receipt }
      return { operationId, candidateId, state: 'pending', comparison: 'A74B91F32E8D', expires }
    },
    'groups.status': async (binding) => {
      admitted = true
      return { ...binding, state: 'joined', ...receipt }
    },
    'groups.cancel': async ({ operationId }) => ({ operationId, state: 'cancelled' })
  }
  api.join = port
  return port
}
