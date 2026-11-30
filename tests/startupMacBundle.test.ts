/**
 * The macOS login agent names the app bundle it runs from (`AssociatedBundleIdentifiers`), so macOS credits Mousse,
 * not the launcher script or the network helper, for it and for the prompts its processes cause (Apple TN3179).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/mms/startup/run', async (original) => ({
  ...(await original<typeof import('../src/mms/startup/run')>()),
  runCommand: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
}))

const { installMacosStartup, getLaunchAgentPath } = await import('../src/mms/startup/macos')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function bundle(infoPlist: string | undefined): { cli: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), 'mousse-mac-agent-'))
  dirs.push(root)
  const app = join(root, 'Mousse.app')
  mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true })
  if (infoPlist !== undefined) writeFileSync(join(app, 'Contents', 'Info.plist'), infoPlist)
  const home = join(root, 'home')
  mkdirSync(home)
  return { cli: `${app.replace(/\\/g, '/')}/Contents/Resources/mousse-cli`, home }
}

const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Mousse</string>
  <key>CFBundleIdentifier</key>
  <string>com.ryspa.mousse</string>
</dict></plist>`

describe('the macOS login agent', () => {
  it('is tied to the bundle identifier of the app it runs from', async () => {
    const { cli, home } = bundle(INFO)
    await installMacosStartup(cli, '/Users/alice/.mousse', home)
    const plist = readFileSync(getLaunchAgentPath(home), 'utf8')
    expect(plist).toMatch(
      /<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>com\.ryspa\.mousse<\/string>\s*<\/array>/u
    )
  })

  it('names no bundle for a launcher outside an app bundle, or one whose Info.plist cannot be read', async () => {
    const outside = bundle(INFO)
    await installMacosStartup('/usr/local/bin/mousse-cli', '/Users/alice/.mousse', outside.home)
    expect(readFileSync(getLaunchAgentPath(outside.home), 'utf8')).not.toContain(
      'AssociatedBundleIdentifiers'
    )

    const unreadable = bundle(undefined)
    await installMacosStartup(unreadable.cli, '/Users/alice/.mousse', unreadable.home)
    expect(readFileSync(getLaunchAgentPath(unreadable.home), 'utf8')).not.toContain(
      'AssociatedBundleIdentifiers'
    )
  })
})
