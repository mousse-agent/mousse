import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import {
  antigravityInstallState, cancelAntigravityInstall, runSharedAntigravityInstall
} from '../src/mms/harness/acp/presets/antigravity/installation'
import { type NativeRelease } from '../src/mms/harness/acp/presets/antigravity/nativeRelease'

// The real install path, with a fake download: nothing here reaches the network.
const payload = Buffer.from('agy executable bytes'.repeat(8))
const assetUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.13-1/windows-x64/cli_windows_x64.exe'
const release: NativeRelease = { version: '1.5.13', url: assetUrl, format: 'exe', sha512: createHash('sha512').update(payload).digest('hex') }
const homes: string[] = []
const services: AntigravityProviderService[] = []
afterEach(() => {
  for (const service of services.splice(0)) service.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})
const newHome = () => { const home = mkdtempSync(join(tmpdir(), 'mousse-agy-installation-')); homes.push(home); return home }
/** An install that runs until it is cancelled. */
const pending = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal.addEventListener('abort', () => reject(new DOMException('Antigravity install cancelled', 'AbortError')), { once: true })
})

describe('the install shared by an installation', () => {
  it('allows one install per installation and several installations at once, each cancelled through its installation', async () => {
    const home = newHome()
    const first = runSharedAntigravityInstall(home, undefined, undefined, (signal) => pending(signal))
    const firstRejected = expect(first).rejects.toThrow('cancelled')
    await expect(runSharedAntigravityInstall(home, undefined, undefined, (signal) => pending(signal))).rejects.toThrow('already being installed')
    const other = newHome()
    const second = runSharedAntigravityInstall(other, undefined, undefined, (signal) => pending(signal))
    const secondRejected = expect(second).rejects.toThrow('cancelled')
    expect(antigravityInstallState(other).installing).toBe(true)
    expect(cancelAntigravityInstall(home)).toBe(true)
    expect(cancelAntigravityInstall(other)).toBe(true)
    await Promise.all([firstRejected, secondRejected])
    expect(cancelAntigravityInstall(home)).toBe(false)
    expect(antigravityInstallState(home)).toEqual({ installing: false })
  })
})
