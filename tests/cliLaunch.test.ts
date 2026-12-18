import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { windowsServiceExe } from '../src/cli/cliLaunch'

describe('the CLI a startup entry runs', () => {
  it('is the launcher in Contents/Resources of a macOS app, not the app binary that would open a window', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { resolveCliPathForInstall } = await import('../src/cli/cliLaunch')
    const app = join(mkdtempSync(join(tmpdir(), 'mac-app-')), 'Mousse.app', 'Contents')
    try {
      mkdirSync(join(app, 'MacOS'), { recursive: true })
      mkdirSync(join(app, 'Resources'), { recursive: true })
      const execPath = join(app, 'MacOS', 'Mousse')
      writeFileSync(execPath, '')
      // Without the launcher, the binary is all there is.
      expect(resolveCliPathForInstall('--cli', { execPath, platform: 'darwin' })).not.toContain('Resources')
      writeFileSync(join(app, 'Resources', 'mousse-cli'), '')
      expect(resolveCliPathForInstall('--cli', { execPath, platform: 'darwin' })).toBe(
        join(app, 'Resources', 'mousse-cli')
      )
    } finally {
      rmSync(join(app, '..', '..'), { recursive: true, force: true })
    }
  })
})

describe('the program the Windows service runs as', () => {
  const dir = 'C:\Users\a\AppData\Local\Programs\Mousse'
  it('is Mousse.exe when the console copy starts it, so the firewall sees one program however it starts', () => {
    const at = (name: string) => join(dir, name)
    expect(windowsServiceExe(at('mousse-cli.exe'), (path) => path === at('Mousse.exe'))).toBe(at('Mousse.exe'))
    expect(windowsServiceExe(at('Mousse.exe'), () => true)).toBe(at('Mousse.exe'))
    // A console copy with no app beside it (an unusual install) keeps running as itself.
    expect(windowsServiceExe(at('mousse-cli.exe'), () => false)).toBe(at('mousse-cli.exe'))
  })
})
