import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const userData = mkdtempSync(join(tmpdir(), 'self-update-userdata-'))
const { windowCreated } = vi.hoisted(() => ({ windowCreated: [] as Array<(event: unknown, window: unknown) => void> }))
vi.mock('electron', () => ({
  app: {
    getVersion: () => '1.2.0',
    isPackaged: false,
    getPath: () => userData,
    on: (event: string, listener: (event: unknown, window: unknown) => void) => {
      if (event === 'browser-window-created') windowCreated.push(listener)
    },
    removeListener: vi.fn(),
    quit: vi.fn()
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { removeHandler: vi.fn(), handle: vi.fn() },
  nativeImage: { createFromPath: vi.fn() }
}))

import { updatesDisabledReason } from '../../src/main/updates'

const homes: string[] = []
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true })
})
afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('whether a macOS build updates itself', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => Object.defineProperty(process, 'platform', platform))
  // A development build pointed at a feed passes the installed-build rule, so only the signature decides.
  const feed = { MOUSSE_UPDATE_FEED_URL: 'http://127.0.0.1:1/feed' }

  it.each([
    ['a build signed by a team (Developer ID) updates itself', true, undefined],
    ['an ad-hoc or unsigned build cannot', false, 'Updates on macOS need a signed build.']
  ])('%s', (_name, teamSigned, reason) => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    expect(updatesDisabledReason(feed, () => teamSigned)).toBe(reason)
  })
})
