import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  cliEntryScript,
  detectCliMode,
  headlessSwitchesIn,
  resolveCliInvocation,
  stripCliModeArgs,
  windowsServiceExe
} from '../src/cli/cliLaunch'

describe('cliLaunch', () => {
  it('detects --cli and MOUSSE_CLI', () => {
    expect(detectCliMode(['node', 'app', '--cli', '--version'])).toBe(true)
    const prev = process.env.MOUSSE_CLI
    process.env.MOUSSE_CLI = '1'
    try {
      expect(detectCliMode(['node', 'app'])).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.MOUSSE_CLI
      else process.env.MOUSSE_CLI = prev
    }
    expect(detectCliMode(['node', 'app', '--version'])).toBe(false)
  })

  it('strips only the dual-mode flag', () => {
    expect(stripCliModeArgs(['--cli', 'service', 'status'])).toEqual(['service', 'status'])
    expect(stripCliModeArgs(['service', 'status'])).toEqual(['service', 'status'])
  })

  it('strips the headless display switches so they are not read as flags or values', () => {
    expect(
      stripCliModeArgs([
        'service',
        'status',
        '--json',
        '--ozone-platform=headless',
        '--disable-gpu',
        '--password-store=gnome-libsecret'
      ])
    ).toEqual(['service', 'status', '--json'])
    // A switch given a value of its own is not one of ours and stays.
    expect(stripCliModeArgs(['--ozone-platform=x11', 'service'])).toEqual([
      '--ozone-platform=x11',
      'service'
    ])
  })

  it('keeps the display switches for a daemon it starts', () => {
    expect(headlessSwitchesIn(['app', '--cli', '--disable-gpu', 'service'])).toEqual([
      '--disable-gpu'
    ])
    expect(
      headlessSwitchesIn(['app', '--ozone-platform=headless', '--disable-gpu', 'service', 'run'])
    ).toEqual(['--ozone-platform=headless', '--disable-gpu'])
    expect(headlessSwitchesIn(['app', '--password-store=gnome-libsecret', 'service'])).toEqual([
      '--password-store=gnome-libsecret'
    ])
    expect(headlessSwitchesIn(['app', 'service'])).toEqual([])
  })

  it('resolves node-style invocation when not in electron main', () => {
    // Under vitest we run as plain node (no electron versions.electron in typical CI).
    if (process.versions.electron) return
    const inv = resolveCliInvocation('/tmp/mousse/out/cli/index.js')
    expect(inv.command).toBe(process.execPath)
    expect(inv.argsPrefix).toEqual(['/tmp/mousse/out/cli/index.js'])
  })
})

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

  it('names index.js beside a bundle chunk as the runnable CLI script, and a source module as itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-cli-entry-'))
    try {
      const bundle = join(dir, 'out', 'cli')
      mkdirSync(bundle, { recursive: true })
      writeFileSync(join(bundle, 'index.js'), '')
      expect(cliEntryScript(pathToFileURL(join(bundle, 'chunk-ABC123.js')).href)).toBe(join(bundle, 'index.js'))
      const source = join(dir, 'src', 'cli', 'commands', 'service.ts')
      expect(cliEntryScript(pathToFileURL(source).href)).toBe(source)
    } finally {
      rmSync(dir, { recursive: true, force: true })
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
