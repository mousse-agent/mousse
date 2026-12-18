/**
 * `scripts/net-engine-package-smoke.mjs` (Phase 1b `phase1b.desktop-builds`, M14): which targets this computer
 * packages and runs, and the electron-builder config it packages with: the helper under test as
 * `resources/net-helper`, its own output folder, and only the extra resources this computer has built.
 */
import { describe, expect, it } from 'vitest'
import { homeParent } from '../../scripts/net-engine-package-smoke.mjs'

describe('the package smoke', () => {
  it("keeps the packaged daemon's socket within the Unix socket path limit", () => {
    const deep = '/Users/someone/' + 'a-deep-run-folder/'.repeat(5)
    // macOS takes 104 bytes, Linux 108: a deep temporary folder gives way to /tmp.
    expect(homeParent('darwin', deep)).toBe('/tmp')
    expect(homeParent('linux', deep)).toBe('/tmp')
    expect(homeParent('darwin', '/var/folders/ab/cdefgh/T')).toBe('/var/folders/ab/cdefgh/T')
    // Windows listens on a named pipe: any folder will do.
    expect(homeParent('win32', deep)).toBe(deep)
  })
})
