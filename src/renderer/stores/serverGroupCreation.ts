import type {
  CreationResult,
  GroupCalls,
  GroupCreationAdapter,
  GroupServerCalls,
  Prepared
} from '../../shared/groups'
import { GROUP_SERVER_METHODS } from '../../shared/groups'

type Call = <M extends keyof GroupServerCalls>(
  method: M,
  input: GroupCalls[M][0]
) => Promise<GroupCalls[M][1]>

/** Whether the chat Group client offers pairing with its own server and creating there (Rule 7). */
export const offersServers = (capabilities: readonly string[]) =>
  GROUP_SERVER_METHODS.every((method) => capabilities.includes(method))

const unsupported = (): Prepared => ({ state: 'failed', errorCode: 'unsupported' })

/**
 * Creating a Group on the profile's own private server (issue #3287, slice D4), in front of the hosted adapter
 * when there is one. The setup link and code stay in this window only until `groups.connect`, which hands them to
 * the client once through `groups.protect`; the client keeps the creator and owner keys. A private create is sent
 * only by `groups.create`; `groups.status` looks it up and never sends it (Rule 4).
 */
export function serverCreation(
  call: Call,
  scope: { recoveryScope: string; displayName: string },
  hosted?: GroupCreationAdapter
): GroupCreationAdapter {
  const inputs = new Map<string, string>()
  // Creates sent to the private server in this window; status for any other goes to the hosted adapter first.
  const ours = new Set<string>()
  const take = (handle: string) => {
    const value = inputs.get(handle)
    inputs.delete(handle)
    return value
  }
  return {
    recoveryScope: hosted?.recoveryScope ?? scope.recoveryScope,
    displayName: hosted?.displayName ?? scope.displayName,
    servers: true,
    signedIn: hosted?.signedIn,
    usage: hosted?.usage,
    protectInput(value) {
      const handle = crypto.randomUUID()
      inputs.set(handle, value)
      return handle
    },
    'groups.prepare': (input) => (hosted ? hosted['groups.prepare'](input) : Promise.resolve(unsupported())),
    async 'groups.connect'(input) {
      const value = take(input.codeHandle)
      if (!value) throw Object.assign(new Error('Server link missing'), { code: 'invalid_request' })
      const { codeHandle } = await call('groups.protect', { value })
      return call('groups.connect', { intent: 'create', locator: 'server_link', codeHandle })
    },
    async 'groups.confirm'(input) {
      if (input.decision === 'connect') return call('groups.confirm', input)
      if (!hosted) return unsupported()
      // A pasted sign-in code belongs to the hosted adapter: hand it over under its own handle.
      if (input.decision === 'sign_in' && input.codeHandle) {
        const value = take(input.codeHandle)
        if (!value) return { state: 'failed', errorCode: 'invalid_request' }
        return hosted['groups.confirm']({ ...input, codeHandle: hosted.protectInput(value) })
      }
      return hosted['groups.confirm'](input)
    },
    'groups.cancel': (input) =>
      hosted ? hosted['groups.cancel'](input) : Promise.resolve({ state: 'cancelled' as const }),
    async 'groups.create'(request): Promise<CreationResult> {
      if (request.target === 'hosted')
        return hosted ? hosted['groups.create'](request) : { state: 'failed', errorCode: 'unsupported' }
      ours.add(request.opId)
      // Project and agent choices stay in this window: the server gets only what it needs.
      const { opId, target, name, displayName } = request
      return call('groups.create', { opId, target, name, displayName })
    },
    async 'groups.status'(input): Promise<CreationResult> {
      if (!ours.has(input.operationId) && hosted) {
        const result = await hosted['groups.status'](input)
        if (!(result.state === 'failed' && result.errorCode === 'not_found')) return result
      }
      return call('groups.status', input)
    }
  }
}
