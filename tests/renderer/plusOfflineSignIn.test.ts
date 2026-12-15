// @vitest-environment jsdom
/**
 * Sign in with networking off turns networking on, waits for Mousse ID, then starts the sign-in. A switch to another
 * profile meanwhile ends it quietly: no sign-in is started for the other profile, and no error shows. The daemon is
 * stubbed at `platformRequest`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { signInTurningNetworkingOn, useOfflineSignIn } = await import('../../src/renderer/components/netEngine/usePlusAccount')

let calls: string[]
beforeEach(() => {
  calls = []
  useAppStore.setState({ profileId: 'prf_a' })
  useOfflineSignIn.setState({ busy: false, error: '' })
})

const daemon = (onEnable: () => void) => {
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: {
      request: vi.fn(async (method: string) => {
        calls.push(method)
        if (method === 'netEngine.enable') onEnable()
        if (method === 'netEngine.status')
          return { on: true, helper: { state: 'running' }, plus: { configured: true, linked: false }, devices: [], approvals: [] }
        return {}
      })
    },
    providers: { openLoginUrl: vi.fn() }
  }
}

describe('Sign in with networking off, and a profile switch', () => {
  it('ends quietly when the profile changes while networking comes on', async () => {
    daemon(() => useAppStore.setState({ profileId: 'prf_b' }))
    await expect(signInTurningNetworkingOn()).resolves.toBeUndefined()
    expect(calls).not.toContain('netEngine.plus.signIn')
    expect(useOfflineSignIn.getState()).toEqual({ busy: false, error: '' })
  })

  it('signs in when the profile stays', async () => {
    daemon(() => undefined)
    await signInTurningNetworkingOn()
    expect(calls).toEqual(['netEngine.enable', 'netEngine.status', 'netEngine.plus.signIn'])
  })
})
