import { afterEach, describe, expect, it, vi } from 'vitest'
import { devGuiBridge } from '../src/mms/devgui/DevGuiBridge'

afterEach(() => {
  // Keep the process singleton isolated between cases.
  devGuiBridge.resetForTests()
})

describe('DevGuiBridge', () => {
  it('refuses to queue outside dev sessions', async () => {
    vi.stubEnv('MOUSSE_DEV_GUI_TOOLS', '0')
    try {
      await expect(devGuiBridge.request('reload')).rejects.toThrow(/only available in development/)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
