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

// Create waits briefly for the helper. Join follows its own invitation through the account change.
const SIGN_IN_WAIT_MS = 8000

export interface HostedAdapter extends GroupCreationAdapter {
  'groups.confirm': (
    input: Parameters<GroupCreationAdapter['groups.confirm']>[0],
    joining?: () => boolean
  ) => Promise<Prepared>
}

export type HostedCreationOptions = {
  signIn?: () => Promise<void>
  submitCode?: (code: string) => Promise<unknown>
  /** Calls back when the networking helper's state changes, a sign-in included. Returns how to stop. */
  onChanged?: (listener: () => void) => (() => void) | undefined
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
): HostedAdapter {
  const {
    signIn = startPlusSignIn,
    submitCode = (code: string) =>
      window.mousse.platformRequest.request('netEngine.plus.code', { code }),
    onChanged = (listener) => window.mousse.netEngine?.onChanged?.(() => listener())
  } = options
  const inputs = new Map<string, string>()
  const prepare = () => call('groups.hosted.prepare', { draftId: crypto.randomUUID().replaceAll('-', ''), target: 'hosted' })
  async function waitForSignIn(): Promise<Prepared> {
    let over = false
    let changed = false
    let wake = () => undefined as void
    const tell = () => {
      changed = true
      wake()
    }
    // Heard from before the first look, so a sign-in that ends during it is not missed.
    const off = onChanged(tell)
    const limit = setTimeout(() => {
      over = true
      wake()
    }, SIGN_IN_WAIT_MS)
    try {
      for (;;) {
        changed = false
        const prepared = await prepare()
        if (prepared.state !== 'sign_in' || over) return prepared
        if (!changed) await new Promise<void>((resolve) => (wake = resolve))
        if (over && !changed) return prepared
      }
    } finally {
      clearTimeout(limit)
      off?.()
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
    async 'groups.confirm'(input, joining) {
      if (input.decision !== 'sign_in') return { state: 'failed', errorCode: 'unsupported' }
      const code = input.codeHandle && inputs.get(input.codeHandle)
      if (input.codeHandle) inputs.delete(input.codeHandle)
      const before = await prepare()
      if (before.state !== 'sign_in') return before
      // Back, closing the dialog or changing profiles during prepare must not launch a sign-in.
      if (joining && !joining()) return { state: 'failed', errorCode: 'closed' }
      if (input.codeHandle) {
        if (!code) return { state: 'failed', errorCode: 'invalid_request' }
        await submitCode(code)
      } else await signIn()
      return joining ? before : waitForSignIn()
    },
    'groups.cancel': (input) => call('groups.hosted.cancel', input),
    'groups.create': (input) => call('groups.hosted.create', input),
    'groups.status': (input) => call('groups.hosted.status', input)
  }
}
