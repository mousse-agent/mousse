import type {
  GroupCreationAdapter,
  HostedGroupCalls,
  HostedGroupMethod,
  HostedGroupsState,
  Prepared
} from '../../shared/groups'
import { startPlusSignIn } from '../components/netEngine/usePlusAccount'

type Call = <M extends HostedGroupMethod>(
  method: M,
  input: HostedGroupCalls[M][0]
) => Promise<HostedGroupCalls[M][1]>

// The dialog bounds each call at 10 seconds: a sign-in that finishes later is picked up by the next click.
const SIGN_IN_WAIT_MS = 8000
const SIGN_IN_POLL_MS = 1500

export type HostedCreationOptions = {
  signIn?: () => Promise<void>
  submitCode?: (code: string) => Promise<unknown>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * The creation adapter for Groups hosted by Mousse Plus (issue #3287, slice A1). Keys, request IDs and the Plus
 * bearer stay in the profile and the helper; this side only relays the user's choices. Creating on a private
 * server is slice S1, so `groups.connect` refuses and `groups.confirm` answers only sign-in.
 */
export function hostedCreation(
  state: HostedGroupsState,
  call: Call,
  options: HostedCreationOptions = {}
): GroupCreationAdapter {
  const {
    signIn = startPlusSignIn,
    submitCode = (code: string) =>
      window.mousse.platformRequest.request('netEngine.plus.code', { code }),
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = Date.now
  } = options
  const inputs = new Map<string, string>()
  const prepare = () => call('groups.hosted.prepare', { draftId: crypto.randomUUID().replaceAll('-', ''), target: 'hosted' })
  async function waitForSignIn(): Promise<Prepared> {
    const until = now() + SIGN_IN_WAIT_MS
    for (;;) {
      const prepared = await prepare()
      if (prepared.state !== 'sign_in' || now() >= until) return prepared
      await sleep(SIGN_IN_POLL_MS)
    }
  }
  return {
    usage: async () => (await call('groups.hosted.state', { usage: true })).usage,
    recoveryScope: state.recoveryScope,
    displayName: state.displayName,
    signedIn: state.linked,
    protectInput(value) {
      const handle = crypto.randomUUID()
      inputs.set(handle, value)
      return handle
    },
    'groups.prepare': (input) => call('groups.hosted.prepare', input),
    'groups.connect': () =>
      Promise.reject(Object.assign(new Error('Private servers are not available yet'), { code: 'unsupported' })),
    async 'groups.confirm'(input) {
      if (input.decision !== 'sign_in') return { state: 'failed', errorCode: 'unsupported' }
      const before = await prepare()
      if (before.state !== 'sign_in') return before
      if (input.codeHandle) {
        const code = inputs.get(input.codeHandle)
        inputs.delete(input.codeHandle)
        if (!code) return { state: 'failed', errorCode: 'invalid_request' }
        await submitCode(code)
      } else await signIn()
      return waitForSignIn()
    },
    'groups.cancel': (input) => call('groups.hosted.cancel', input),
    'groups.create': (input) => call('groups.hosted.create', input),
    'groups.status': (input) => call('groups.hosted.status', input)
  }
}
