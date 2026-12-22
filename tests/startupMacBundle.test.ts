/**
 * The macOS login agent names the app bundle it runs from (`AssociatedBundleIdentifiers`), so macOS credits Mousse,
 * not the launcher script or the network helper, for it and for the prompts its processes cause (Apple TN3179).
 */
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/mms/startup/run', async (original) => ({
  ...(await original<typeof import('../src/mms/startup/run')>()),
  runCommand: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
}))
// The real `launchctl bootout` + `bootstrap` (`reloadLaunchAgent`) runs unless a test says otherwise.
vi.mock('../src/mms/startup/macos', async (original) => {
  const real = await original<typeof import('../src/mms/startup/macos')>()
  return { ...real, reloadLaunchAgent: vi.fn(real.reloadLaunchAgent) }
})
// `service run` stops here, where the daemon itself would begin to boot.
vi.mock('../src/mms/git/gitSpawn', async (original) => ({
  ...(await original<typeof import('../src/mms/git/gitSpawn')>()),
  resumeGitSpawnWorkers: vi.fn(async () => { throw new Error('daemon boot reached') })
}))

const {
  buildLaunchAgentPlist,
  getLaunchAgentPath,
  installMacosStartup,
  launchdJobUsesShim,
  reloadLaunchAgent,
  startMacosLaunchdService,
  tieLaunchAgentToBundle
} = await import('../src/mms/startup/macos')
const { runCommand } = await import('../src/mms/startup/run')
const { runCliMain } = await import('../src/cli/runCliMain')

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

  it('upgrades an old Contents/Resources/mousse-cli plist (even with AssociatedBundleIdentifiers) to Contents/MacOS/Mousse --cli', async () => {
    const { cli, home } = bundle(INFO)
    const oldShimPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ryspa.mousse.mms</string>
  <key>ProgramArguments</key>
  <array>
    <string>${cli}</string>
    <string>service</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MOUSSE_HOME</key>
    <string>/Users/alice/.mousse</string>
  </dict>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>com.ryspa.mousse</string>
  </array>
</dict>
</plist>
`
    installed(home, oldShimPlist)
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(true)
    const updated = readFileSync(getLaunchAgentPath(home), 'utf8')
    expect(updated).toBe(buildLaunchAgentPlist(cli, '/Users/alice/.mousse', 'com.ryspa.mousse'))
    expect(updated).toContain('Contents/MacOS/Mousse</string>')
    expect(updated).toContain('<string>--cli</string>')
    expect(updated).not.toContain('Contents/Resources/mousse-cli')
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(false)
  })
})

describe('starting the macOS LaunchAgent', () => {
  it('kickstarts first, falls back to bootstrap, treats already-loaded as success, and reloads cached shim jobs', async () => {
    const calls: string[][] = []
    const okRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print') return { code: 113, stdout: '', stderr: 'not loaded' }
      return { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(okRun, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'print-disabled', 'gui/501'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms']
    ])

    calls.length = 0
    const fallbackRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print') return { code: 113, stdout: '', stderr: 'not loaded' }
      if (args[0] === 'kickstart') return { code: 113, stdout: '', stderr: 'Could not find service' }
      return { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(fallbackRun, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'print-disabled', 'gui/501'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'bootstrap', 'gui/501', '/Users/alice/Library/LaunchAgents/com.ryspa.mousse.mms.plist']
    ])

    // Race: job gets loaded between failed kickstart and bootstrap ("already loaded").
    calls.length = 0
    let kickCount = 0
    const raceRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print') return { code: 113, stdout: '', stderr: 'not loaded' }
      if (args[0] === 'print-disabled') return { code: 0, stdout: 'disabled services = {\n}\n', stderr: '' }
      if (args[0] === 'kickstart') {
        kickCount++
        return kickCount === 1
          ? { code: 113, stdout: '', stderr: 'Could not find service' }
          : { code: 0, stdout: '', stderr: '' }
      }
      return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Service already loaded' }
    }
    expect(await startMacosLaunchdService(raceRun, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'print-disabled', 'gui/501'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'bootstrap', 'gui/501', '/Users/alice/Library/LaunchAgents/com.ryspa.mousse.mms.plist'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms']
    ])

    // Race: macOS reports the same race as "Bootstrap failed: 5: Input/output error"; recheck print confirms it registered.
    calls.length = 0
    let ioPrints = 0
    let ioKicks = 0
    const ioErrRaceRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print-disabled') return { code: 0, stdout: 'disabled services = {\n}\n', stderr: '' }
      if (args[0] === 'print') {
        ioPrints++
        return ioPrints === 1
          ? { code: 113, stdout: '', stderr: 'not loaded' }
          : { code: 0, stdout: 'gui/501/com.ryspa.mousse.mms = {\n\tprogram = /Applications/Mousse.app/Contents/MacOS/Mousse\n}\n', stderr: '' }
      }
      if (args[0] === 'kickstart') {
        ioKicks++
        return ioKicks === 1
          ? { code: 113, stdout: '', stderr: 'Could not find service' }
          : { code: 0, stdout: '', stderr: '' }
      }
      return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
    }
    expect(await startMacosLaunchdService(ioErrRaceRun, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'print-disabled', 'gui/501'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'bootstrap', 'gui/501', '/Users/alice/Library/LaunchAgents/com.ryspa.mousse.mms.plist'],
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'kickstart', 'gui/501/com.ryspa.mousse.mms']
    ])

    // Disabled LaunchAgent left on disk: return disabled=true without trying bootstrap.
    calls.length = 0
    const disabledRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print') return { code: 113, stdout: '', stderr: 'not loaded' }
      return { code: 0, stdout: 'disabled services = {\n\t"com.ryspa.mousse.mms" => disabled\n}\n', stderr: '' }
    }
    expect(await startMacosLaunchdService(disabledRun, 501, '/Users/alice')).toMatchObject({ ok: false, disabled: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'print-disabled', 'gui/501']
    ])

    // Cached shim job loaded in launchd after a detached start upgraded the plist on disk: bootout + bootstrap.
    calls.length = 0
    const staleShimRun = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (args[0] === 'print') {
        return {
          code: 0,
          stdout: 'gui/501/com.ryspa.mousse.mms = {\n\tprogram = /Applications/Mousse.app/Contents/Resources/mousse-cli\n}\n',
          stderr: ''
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(staleShimRun, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual([
      ['launchctl', 'print', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'bootout', 'gui/501/com.ryspa.mousse.mms'],
      ['launchctl', 'bootstrap', 'gui/501', '/Users/alice/Library/LaunchAgents/com.ryspa.mousse.mms.plist']
    ])

    const failRun = async (_cmd: string, args: string[]) => ({
      code: 1,
      stdout: '',
      stderr: args[0] === 'kickstart' ? 'not found' : 'bootstrap failed'
    })
    expect(await startMacosLaunchdService(failRun, 501, '/Users/alice')).toEqual({
      ok: false,
      detail: 'bootstrap failed'
    })
  })

  it('detects a cached shim job only when the plist on disk already points at Contents/MacOS/Mousse', async () => {
    const { cli, home } = bundle(INFO)
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
    const printShim = async () => ({
      code: 0,
      stdout: `gui/501/com.ryspa.mousse.mms = {\n\tprogram = ${cli}\n}\n`,
      stderr: ''
    })
    writeFileSync(getLaunchAgentPath(home), buildLaunchAgentPlist(cli, '/Users/alice/.mousse', 'com.ryspa.mousse'))
    expect(await launchdJobUsesShim(printShim, 501, home)).toBe(true)

    // Hand-edited shim plist still on disk: avoid a reload loop.
    writeFileSync(getLaunchAgentPath(home), `<plist><string>${cli}</string></plist>`)
    expect(await launchdJobUsesShim(printShim, 501, home)).toBe(false)
  })
})

describe('a registered LaunchAgent that launchd will not start', () => {
  // Each row reaches a job launchd already holds, then its kickstart fails: the start must fail with launchctl's error
  // at once, not report success and leave the app waiting out its start timeout.
  const target = 'gui/501/com.ryspa.mousse.mms'
  const kickError = { code: 37, stdout: '', stderr: 'Could not kickstart service: 37: Operation already in progress' }
  const notLoaded = { code: 113, stdout: '', stderr: 'Could not find service' }
  const loaded = (program: string) => ({ code: 0, stdout: `${target} = {\n\tprogram = ${program}\n}\n`, stderr: '' })
  const noneDisabled = { code: 0, stdout: 'disabled services = {\n}\n', stderr: '' }
  it.each([
    {
      row: 'bootstrap says already loaded',
      print: [notLoaded],
      bootstrap: { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Service already loaded' }
    },
    {
      row: 'bootstrap fails with an I/O error and print then finds the job',
      print: [notLoaded, loaded('/Applications/Mousse.app/Contents/MacOS/Mousse')],
      bootstrap: { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
    },
    {
      row: 'reloading a cached shim job fails and print then finds the job',
      print: [
        loaded('/Applications/Mousse.app/Contents/Resources/mousse-cli'),
        loaded('/Applications/Mousse.app/Contents/MacOS/Mousse')
      ],
      bootstrap: { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
    }
  ])('$row → fails with the kickstart error', async ({ print, bootstrap }) => {
    const prints = [...print]
    const run = async (_cmd: string, args: string[]) => {
      if (args[0] === 'print') return prints.shift() ?? notLoaded
      if (args[0] === 'print-disabled') return noneDisabled
      if (args[0] === 'bootstrap') return bootstrap
      if (args[0] === 'kickstart') return kickError
      return { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(run, 501, '/Users/alice')).toEqual({
      ok: false,
      detail: kickError.stderr
    })
  })
})

describe('reloading the LaunchAgent while its old job is still ending', () => {
  // As on macOS 15: `bootout` returns first, and until the old job has ended `bootstrap` fails and loads nothing.
  const ioError = 'Bootstrap failed: 5: Input/output error'

  it('the service reloading itself repeats bootstrap until the job loads', async () => {
    if (process.platform === 'win32') return
    const { home } = bundle(INFO)
    const log = join(home, 'calls')
    const fake = join(home, 'launchctl')
    writeFileSync(fake, `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" = bootstrap ] || exit 0\n[ "$(grep -c bootstrap "${log}")" -ge 3 ] || { echo "${ioError}" >&2; exit 5; }\n`)
    chmodSync(fake, 0o755)
    const { reloadLaunchAgent: reload } = await vi.importActual<typeof import('../src/mms/startup/macos')>('../src/mms/startup/macos')
    let ended: Promise<number | null> | undefined
    const start = ((cmd: string, args: string[], options: object) => {
      const child = spawn(cmd, args, { ...options, env: { ...process.env, PATH: `${home}:${process.env.PATH}` } })
      ended = new Promise((resolve) => child.on('exit', resolve))
      return child
    }) as unknown as typeof spawn
    expect(reload(home, 501, start)).toBe(true)
    expect(await ended).toBe(0)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['bootout', 'bootstrap', 'bootstrap', 'bootstrap'])
  })

  it('the app reloading an old shim job repeats bootstrap, and never kickstarts the job that is ending', async () => {
    const shim = { code: 0, stdout: 'gui/501/com.ryspa.mousse.mms = {\n\tprogram = /Applications/Mousse.app/Contents/Resources/mousse-cli\n}\n', stderr: '' }
    const gone = { code: 113, stdout: '', stderr: 'Could not find service' }
    // Loaded, then still ending, then gone.
    const prints = [shim, shim, gone]
    const calls: string[] = []
    const run = async (_cmd: string, args: string[]) => {
      calls.push(args[0]!)
      if (args[0] === 'print') return prints.shift() ?? gone
      if (args[0] === 'bootstrap') return calls.filter((call) => call === 'bootstrap').length < 3 ? { code: 5, stdout: '', stderr: ioError } : { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(run, 501, '/Users/alice')).toEqual({ ok: true })
    expect(calls).toEqual(['print', 'bootout', 'bootstrap', 'print', 'bootstrap', 'print', 'bootstrap'])
  })

  it('the app gives up with the bootstrap error when the job never loads', async () => {
    const shim = { code: 0, stdout: 'program = /Applications/Mousse.app/Contents/Resources/mousse-cli', stderr: '' }
    let prints = 0
    const run = async (_cmd: string, args: string[]) => {
      if (args[0] === 'print') return prints++ === 0 ? shim : { code: 113, stdout: '', stderr: 'Could not find service' }
      return args[0] === 'bootstrap' ? { code: 5, stdout: '', stderr: ioError } : { code: 0, stdout: '', stderr: '' }
    }
    expect(await startMacosLaunchdService(run, 501, '/Users/alice', 150)).toEqual({ ok: false, detail: ioError })
  })
})

describe('`mousse-cli service run` under launchd, while launchd still runs the old shim job', () => {
  // The plist on disk was already moved to Contents/MacOS/Mousse (nothing to rewrite), but launchd still runs the job it
  // loaded from the old Contents/Resources/mousse-cli plist. The command reloads the agent before the daemon boots.
  it.each([
    { row: 'launchd runs the old shim', program: 'Contents/Resources/mousse-cli', reloads: true },
    { row: 'launchd runs the app binary', program: 'Contents/MacOS/Mousse', reloads: false }
  ])('$row → reloads: $reloads', async ({ program, reloads }) => {
    const { cli, home } = bundle(INFO)
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
    const plist = buildLaunchAgentPlist(cli, '/Users/alice/.mousse', 'com.ryspa.mousse')
    writeFileSync(getLaunchAgentPath(home), plist)
    const app = cli.replace(/\/Contents\/Resources\/mousse-cli$/u, '')
    vi.mocked(runCommand).mockImplementation(async (_cmd, args) =>
      args[0] === 'print'
        ? { code: 0, stdout: `gui/501/com.ryspa.mousse.mms = {\n\tprogram = ${app}/${program}\n}\n`, stderr: '' }
        : { code: 0, stdout: '', stderr: '' }
    )
    const { reloadLaunchAgent: realReload } = await vi.importActual<typeof import('../src/mms/startup/macos')>('../src/mms/startup/macos')
    vi.mocked(reloadLaunchAgent).mockClear()
    // A reload that did not start lets the command go on at once (no 10 s wait for launchd to end it).
    vi.mocked(reloadLaunchAgent).mockImplementation(() => false)
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const saved = { HOME: process.env.HOME, XPC: process.env.XPC_SERVICE_NAME, VERSION: process.env.MOUSSE_VERSION }
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    process.env.HOME = home
    process.env.XPC_SERVICE_NAME = 'com.ryspa.mousse.mms'
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`) }) as typeof process.exit)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let reloadCalls: number
    try {
      // `exit 1` with "daemon boot reached": the command went on to boot the daemon.
      await expect(runCliMain(['service', 'run', '--home', join(home, '.mousse')])).rejects.toThrow('exit 1')
      reloadCalls = vi.mocked(reloadLaunchAgent).mock.calls.length
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('daemon boot reached')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      for (const [key, value] of [['HOME', saved.HOME], ['XPC_SERVICE_NAME', saved.XPC], ['MOUSSE_VERSION', saved.VERSION]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      vi.mocked(runCommand).mockReset()
      vi.mocked(runCommand).mockImplementation(async () => ({ code: 0, stdout: '', stderr: '' }))
      vi.mocked(reloadLaunchAgent).mockImplementation(realReload)
    }
    // The daemon boot was reached either way; only the stale shim job is reloaded first.
    expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(plist)
    expect(reloadCalls).toBe(reloads ? 1 : 0)
  })
})
