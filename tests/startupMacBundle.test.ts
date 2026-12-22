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

  const agentOf = (app: string) => buildLaunchAgentPlist(`${app}/Contents/MacOS/Mousse`, '/h', 'com.ryspa.mousse')

  it('is pointed at this app when its own app is gone', async () => {
    const { cli, home } = bundle(INFO)
    const gone = '/Users/alice/Downloads/Mousse.app'
    const shim = agentOf(gone).replace('Contents/MacOS/Mousse</string>\n    <string>--cli<', 'Contents/Resources/mousse-cli<')
    for (const text of [agentOf(gone), shim]) {
      installed(home, text)
      expect(await tieLaunchAgentToBundle(cli, home)).toBe(true)
      expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(buildLaunchAgentPlist(cli, '/h', 'com.ryspa.mousse'))
    }
  })

  it('is not pointed at the Electron of a checkout, which would start without a script', async () => {
    const { home } = bundle(INFO)
    const electron = join(home, 'node_modules', 'electron', 'dist', 'Electron.app')
    mkdirSync(join(electron, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(electron, 'Contents', 'Info.plist'), INFO.replace('>Mousse<', '>Electron<').replace('com.ryspa.mousse', 'com.github.Electron'))
    const before = agentOf('/Users/alice/Downloads/Mousse.app')
    installed(home, before)
    expect(await tieLaunchAgentToBundle(`${electron}/Contents/MacOS/Electron`, home)).toBe(false)
    expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(before)
  })

  it('is pointed at a self-built app with another product name, and runs its binary', async () => {
    const { cli, home } = bundle(INFO.replace('>Mousse<', '>My Mousse<'))
    installed(home, agentOf('/Users/alice/Downloads/Mousse.app'))
    expect(await tieLaunchAgentToBundle(cli, home)).toBe(true)
    expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toContain(`<string>${cli.replace('Resources/mousse-cli', 'MacOS/My Mousse')}</string>\n    <string>--cli</string>`)
  })

  it('is left alone when its own app is still there, or was edited by hand', async () => {
    const { cli, home } = bundle(INFO)
    const other = bundle(INFO).cli.replace(/\/Contents\/Resources\/mousse-cli$/u, '')
    mkdirSync(join(other, 'Contents', 'MacOS'))
    writeFileSync(join(other, 'Contents', 'MacOS', 'Mousse'), '')
    for (const text of [agentOf(other), agentOf('/gone/Mousse.app').replace('<true/>', '<false/>')]) {
      installed(home, text)
      expect(await tieLaunchAgentToBundle(cli, home)).toBe(false)
      expect(readFileSync(getLaunchAgentPath(home), 'utf8')).toBe(text)
    }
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

/** `launchctl print` of a job that runs `program` for `home` (null: the job names none), as macOS 15 prints it. */
const printed = (program: string, home: string | null = '/Users/alice/.mousse') => ({
  code: 0,
  stdout: `gui/501/com.ryspa.mousse.mms = {
\tactive count = 1
\tprogram = ${program}
\targuments = {
\t\t${program}
\t}

\tinherited environment = {
\t\tSSH_AUTH_SOCK => /private/tmp/com.apple.launchd.x/Listeners
\t}

\tdefault environment = {
\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin
\t}

\tenvironment = {
${home === null ? '' : `\t\tMOUSSE_HOME => ${home}\n`}\t\tXPC_SERVICE_NAME => com.ryspa.mousse.mms
\t}

\tpid = 42
}
`,
  stderr: ''
})
const notLoaded = { code: 113, stdout: '', stderr: 'Could not find service' }
const done = { code: 0, stdout: '', stderr: '' }
const ioError = 'Bootstrap failed: 5: Input/output error'

/** A bundle whose own login agent is on disk, and a `launchctl` that answers from a script and records its calls. */
function agentOnDisk(answers: { print?: Array<{ code: number; stdout: string; stderr: string }>; bootstrap?: Array<typeof done>; kickstart?: Array<typeof done> }) {
  const { cli, home } = bundle(INFO)
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(getLaunchAgentPath(home), buildLaunchAgentPlist(cli, '/Users/alice/.mousse', 'com.ryspa.mousse'))
  const app = cli.replace(/\/Contents\/Resources\/mousse-cli$/u, '')
  const calls: string[] = []
  const next = (list: Array<typeof done> | undefined, otherwise: typeof done) => (list && list.length > 1 ? list.shift()! : list?.[0] ?? otherwise)
  const run = async (_cmd: string, args: string[]) => {
    calls.push(args[0]!)
    if (args[0] === 'print') return next(answers.print, notLoaded)
    if (args[0] === 'bootstrap') return next(answers.bootstrap, done)
    if (args[0] === 'kickstart') return next(answers.kickstart, done)
    return done
  }
  return { calls, app, start: (retryMs?: number) => startMacosLaunchdService(cli, '/Users/alice/.mousse', run, 501, home, retryMs) }
}

describe('starting the macOS LaunchAgent', () => {
  it('kickstarts, and loads an agent that is not loaded yet', async () => {
    const loaded = agentOnDisk({})
    expect(await loaded.start()).toEqual({ ok: true })
    expect(loaded.calls).toEqual(['print', 'kickstart'])

    const fresh = agentOnDisk({ kickstart: [notLoaded] })
    expect(await fresh.start()).toEqual({ ok: true })
    expect(fresh.calls).toEqual(['print', 'kickstart', 'bootstrap'])
  })

  it('kickstarts a job that got loaded meanwhile, however macOS words that', async () => {
    for (const stderr of ['Bootstrap failed: 5: Service already loaded', ioError]) {
      const print = [notLoaded]
      const agent = agentOnDisk({ print, kickstart: [notLoaded, done], bootstrap: [{ code: 5, stdout: '', stderr }] })
      print.push(printed(`${agent.app}/Contents/MacOS/Mousse`))
      expect(await agent.start()).toEqual({ ok: true })
      expect(agent.calls).toEqual(['print', 'kickstart', 'bootstrap', 'print', 'kickstart'])
    }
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

describe('a LaunchAgent that launchd will not start', () => {
  // The start fails with launchctl's error at once: the app then starts the service itself.
  const kickError = { code: 37, stdout: '', stderr: 'Could not kickstart service: 37: Operation already in progress' }

  it('fails with the bootstrap error when it cannot be loaded', async () => {
    const agent = agentOnDisk({ kickstart: [notLoaded], bootstrap: [{ code: 5, stdout: '', stderr: ioError }] })
    expect(await agent.start()).toEqual({ ok: false, detail: ioError })
  })

  it('fails with the kickstart error when it is loaded', async () => {
    const print = [notLoaded]
    const agent = agentOnDisk({ print, kickstart: [notLoaded, kickError], bootstrap: [{ code: 5, stdout: '', stderr: ioError }] })
    print.push(printed(`${agent.app}/Contents/MacOS/Mousse`))
    expect(await agent.start()).toEqual({ ok: false, detail: kickError.stderr })
  })
})

describe('reloading the LaunchAgent while its old job is still ending', () => {
  // As on macOS 15: `bootout` returns first, and until the old job has ended `bootstrap` fails and loads nothing.
  // `worksAt`: the bootstrap that loads the job; it is tried 5 times here instead of 100.
  it.each([
    { row: 'repeats bootstrap until the job loads', worksAt: 3, calls: ['bootout', 'bootstrap', 'bootstrap', 'bootstrap'] },
    { row: 'tries `load -w` when bootstrap never works', worksAt: 99, calls: ['bootout', ...Array<string>(5).fill('bootstrap'), 'load -w'] }
  ])('the process that reloads the agent $row', async ({ worksAt, calls }) => {
    if (process.platform === 'win32') return
    const { home } = bundle(INFO)
    const log = join(home, 'calls')
    const fake = join(home, 'launchctl')
    writeFileSync(fake, `#!/bin/sh\ncase "$1" in load) echo "$1 $2" ;; *) echo "$1" ;; esac >> "${log}"\n[ "$1" = bootstrap ] || exit 0\n[ "$(grep -c bootstrap "${log}")" -ge ${worksAt} ] || { echo "${ioError}" >&2; exit 5; }\n`)
    chmodSync(fake, 0o755)
    const { reloadLaunchAgent: reload } = await vi.importActual<typeof import('../src/mms/startup/macos')>('../src/mms/startup/macos')
    let ended: Promise<number | null> | undefined
    const start = ((cmd: string, args: string[], options: object) => {
      expect(args.at(-1)).toBe('100')
      const child = spawn(cmd, [...args.slice(0, -1), '5'], { ...options, env: { ...process.env, PATH: `${home}:${process.env.PATH}` } })
      ended = new Promise((resolve) => child.on('exit', resolve))
      return child
    }) as unknown as typeof spawn
    expect(reload(home, 501, start)).toBe(true)
    expect(await ended).toBe(0)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(calls)
  })

  it('the app reloading an old shim job repeats bootstrap, and never kickstarts the job that is ending', async () => {
    // Loaded, then still ending, then gone.
    const print: Array<typeof done> = []
    const failed = { code: 5, stdout: '', stderr: ioError }
    const agent = agentOnDisk({ print, bootstrap: [failed, failed, done] })
    const shim = printed(`${agent.app}/Contents/Resources/mousse-cli`)
    print.push(shim, shim, notLoaded)
    expect(await agent.start()).toEqual({ ok: true })
    expect(agent.calls).toEqual(['print', 'bootout', 'bootstrap', 'print', 'bootstrap', 'print', 'bootstrap'])
  })

  it('the app gives up with the bootstrap error when the job never loads', async () => {
    const print: Array<typeof done> = []
    const agent = agentOnDisk({ print, bootstrap: [{ code: 5, stdout: '', stderr: ioError }] })
    print.push(printed(`${agent.app}/Contents/Resources/mousse-cli`), notLoaded)
    expect(await agent.start(150)).toEqual({ ok: false, detail: ioError })
  })
})

describe('installing the login agent while launchd holds one for another program', () => {
  // `service install`, and "Start at login" in a window: the new agent runs now, not from the next login on.
  const install = async (program: (app: string) => string, jobHome?: string | null, target = (_home: string) => '/Users/alice/.mousse') => {
    const { cli, home } = bundle(INFO)
    const app = cli.replace(/\/Contents\/Resources\/mousse-cli$/u, '')
    const calls: string[] = []
    let loaded: string | undefined = program(app)
    vi.mocked(runCommand).mockImplementation(async (_cmd, args) => {
      calls.push(args[0]!)
      if (args[0] === 'print') return loaded ? printed(loaded, jobHome) : notLoaded
      if (args[0] === 'bootout') loaded = undefined
      if (args[0] !== 'bootstrap') return done
      if (loaded) return { code: 5, stdout: '', stderr: ioError }
      loaded = `${app}/Contents/MacOS/Mousse`
      return done
    })
    try {
      await installMacosStartup(cli, target(home), home)
    } finally {
      vi.mocked(runCommand).mockImplementation(async () => done)
    }
    return { calls, runsThisApp: loaded === `${app}/Contents/MacOS/Mousse` }
  }

  it('loads the new one at once', async () => {
    expect(await install(() => '/Users/alice/Downloads/Mousse.app/Contents/MacOS/Mousse')).toEqual({
      calls: ['print', 'bootout', 'bootstrap'],
      runsThisApp: true
    })
  })

  it("does not end this app's own job", async () => {
    const { calls } = await install((app) => `${app}/Contents/MacOS/Mousse`)
    expect(calls).not.toContain('bootout')
  })

  it.each([
    { row: 'the job serves another home', job: '/Users/alice/other', target: () => '/Users/alice/.mousse', reloads: true },
    { row: 'the job names no home and the new one is not the default', job: null, target: () => '/Users/alice/other', reloads: true },
    { row: 'the job names no home and the new one is the default', job: null, target: (home: string) => join(home, '.mousse'), reloads: false },
    { row: 'the same home written another way', job: '/Users/alice/./.mousse/', target: () => '/Users/alice/.mousse', reloads: false }
  ])('$row → loads it again: $reloads', async ({ job, target, reloads }) => {
    const { calls } = await install((app) => `${app}/Contents/MacOS/Mousse`, job, target)
    expect(calls.includes('bootout')).toBe(reloads)
  })

  it("in a terminal of the agent's own service, leaves the reload to a process that outlives it", async () => {
    const saved = process.env.XPC_SERVICE_NAME
    const savedHome = process.env.HOME
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    process.env.XPC_SERVICE_NAME = 'com.ryspa.mousse.mms'
    const { home } = bundle(INFO)
    const fake = join(home, 'launchctl')
    const log = join(home, 'calls')
    writeFileSync(fake, `#!/bin/sh\necho "$1" >> "${log}"\n`)
    chmodSync(fake, 0o755)
    const path = process.env.PATH
    process.env.PATH = `${home}:${path}`
    try {
      const { calls } = await install((app) => `${app}/Contents/MacOS/Mousse`, '/Users/alice/other')
      expect(calls).toEqual(['print'])
      await vi.waitFor(() => expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['bootout', 'bootstrap']))

      // The command says that much, and does not ask launchd for a result it cannot have yet.
      vi.mocked(runCommand).mockClear()
      vi.mocked(runCommand).mockImplementation(async () => printed('/Applications/Mousse.app/Contents/MacOS/Mousse', '/Users/alice/other'))
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      process.env.HOME = home
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      await runCliMain(['service', 'install', '--home', join(home, '.mousse')])
      const said = stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
      stdout.mockRestore()
      expect(said).toContain('has not finished yet')
      expect(vi.mocked(runCommand)).toHaveBeenCalledTimes(1)
    } finally {
      vi.mocked(runCommand).mockImplementation(async () => done)
      Object.defineProperty(process, 'platform', platform)
      if (savedHome === undefined) delete process.env.HOME
      else process.env.HOME = savedHome
      process.env.PATH = path
      if (saved === undefined) delete process.env.XPC_SERVICE_NAME
      else process.env.XPC_SERVICE_NAME = saved
    }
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
