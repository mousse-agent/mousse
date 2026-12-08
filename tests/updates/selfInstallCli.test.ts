import { expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/parseArgs'
import { runUpdate } from '../../src/cli/commands/update'

const { install } = vi.hoisted(() => ({
  install: {
    prepare: vi.fn(async () => ({ ok: false, error: 'download_failed', detail: 'Checksum mismatch.' })),
    activate: vi.fn(async () => {
      throw new Error('Handoff unexpectedly attempted.')
    })
  }
}))

vi.mock('../../src/mms/updates/selfInstall', () => ({
  consumeInstalledResult: async () => false,
  detectSelfInstall: () => ({ ok: true, installer: install })
}))
vi.mock('../../src/mms/updates/selfInstall/handoff', () => ({ readyService: () => undefined }))
vi.mock('../../src/mms/appVersion', () => ({ mousseVersion: () => '0.1.0' }))

it('stops before activation when a CLI update fails to prepare', async () => {
  // In a packaged Electron CLI, process.exit can request exit without ending the current JavaScript call.
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const args = parseArgs(['update', 'install', '0.2.0', '--yes'])
    await expect(runUpdate(args)).rejects.toThrow('Failed: Checksum mismatch.')
    expect(install.prepare).toHaveBeenCalledWith('0.2.0', expect.anything())
    expect(install.activate).not.toHaveBeenCalled()
  } finally {
    exit.mockRestore()
    stderr.mockRestore()
  }
})
