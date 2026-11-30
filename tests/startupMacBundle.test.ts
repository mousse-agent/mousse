/**
 * The macOS login agent names the app bundle it runs from (`AssociatedBundleIdentifiers`), so macOS credits Mousse,
 * not the launcher script or the network helper, for it and for the prompts its processes cause (Apple TN3179).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/mms/startup/run', async (original) => ({
  ...(await original<typeof import('../src/mms/startup/run')>()),
  runCommand: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
}))

const {
  buildLaunchAgentPlist,
  getLaunchAgentPath,
  installMacosStartup,
  reloadLaunchAgent,
  tieLaunchAgentToBundle
} = await import('../src/mms/startup/macos')

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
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

describe('a login agent installed before agents named their bundle', () => {
  const installed = (home: string, text: string) => {
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
    writeFileSync(getLaunchAgentPath(home), text)
  }

  it('names the bundle from the next service start, keeping where it runs and its home', async () => {
    const { cli, home } = bundle(INFO)
    installed(home, buildLaunchAgentPlist(cli, '/Users/alice/My & .mousse'))
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(true)
    expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(
      buildLaunchAgentPlist(cli, '/Users/alice/My & .mousse', 'com.ryspa.mousse')
    )
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(false)
  })

  it.each([
    [
      'edited by hand',
      (cli: string) => buildLaunchAgentPlist(cli, '/h').replace('<true/>', '<false/>'),
      (cli: string) => cli
    ],
    [
      'written for another launcher',
      () => buildLaunchAgentPlist('/opt/other/mousse-cli', '/h'),
      (cli: string) => cli
    ]
  ])('leaves one %s alone', async (_name, text, launcher) => {
    const { cli, home } = bundle(INFO)
    const before = text(cli)
    installed(home, before)
    expect(await tieLaunchAgentToBundle(launcher(cli), home)).toBe(false)
    expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(before)
  })

  it('leaves alone a plist changed while it was rewriting it', async () => {
    const { cli, home } = bundle(INFO)
    const live = getLaunchAgentPath(home)
    installed(home, buildLaunchAgentPlist(cli, '/h'))
    // An install or an edit lands between its read and its replace.
    const edited = buildLaunchAgentPlist(cli, '/elsewhere')
    const write = fsp.writeFile
    vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...(args as Parameters<typeof write>))
      writeFileSync(live, edited)
    })
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(false)
    expect(readFileSync(live, 'utf8')).toBe(edited)
    expect(readdirSync(join(home, 'Library', 'LaunchAgents'))).toEqual(['com.ryspa.mousse.mms.plist'])
  })
})

describe('loading the login agent again', () => {
  it('runs bootout then bootstrap of its plist from a session of its own', () => {
    const start = vi.fn(() => ({ pid: 4242, on: vi.fn(), unref: vi.fn() }))
    expect(reloadLaunchAgent('/Users/alice', 501, start as never)).toBe(true)
    const [command, args, options] = start.mock.calls[0] as unknown as [string, string[], Record<string, unknown>]
    expect(command).toBe('/bin/sh')
    expect(args.slice(3)).toEqual([
      'gui/501/com.ryspa.mousse.mms',
      'gui/501',
      '/Users/alice/Library/LaunchAgents/com.ryspa.mousse.mms.plist'
    ])
    expect(args[1]).toBe('launchctl bootout "$1" >/dev/null 2>&1; launchctl bootstrap "$2" "$3"')
    expect(options).toMatchObject({ detached: true, stdio: 'ignore' })
  })
})
