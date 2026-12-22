/**
 * The desktop app starts its service on a Mac with a login agent (`GuiMmsController.startThroughLaunchd`), against a
 * scripted `launchctl`. Whatever launchd does, the app ends connected to one service, and that service is its own.
 */
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { publishOwnRuntimeRecord } from '../src/cli/mmsRuntime'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import {
  buildLaunchAgentPlist,
  getLaunchAgentPath,
  launchdAgentRunsHome,
  macosLaunchdServiceRunning,
  startMacosLaunchdService
} from '../src/mms/startup/macos'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const cliOf = (app: string) => `${app}/Contents/Resources/mousse-cli`
const programOf = (app: string) => `${app}/Contents/MacOS/Mousse`

function makeApp(app: string): string {
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(programOf(app), '')
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<key>CFBundleIdentifier</key><string>com.ryspa.mousse</string>')
  return app
}

/** A user with this app, a login agent of `agentApp`, and a launchd that behaves as `launchd` says. */
function mac(opts: {
  agentApp?: (root: string) => string
  launchd?: 'works' | 'refuses' | 'runs nothing' | 'starts late'
  loaded?: boolean
  /** The home of the job launchd holds, when it is not the plist's. */
  jobHome?: string
}) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-launchd-start-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const app = makeApp(join(root, 'Applications', 'Mousse.app'))
  const home = join(root, 'mousse-home')
  const agentApp = opts.agentApp?.(root) ?? app
  const plist = getLaunchAgentPath(root)
  mkdirSync(dirname(plist), { recursive: true })
  writeFileSync(plist, buildLaunchAgentPlist(cliOf(agentApp), home, 'com.ryspa.mousse'))

  const started: string[] = []
  /** Takes the home as `service run` does; false when another service holds it. */
  const service = async (program: string): Promise<boolean> => {
    let mms: MousseMainService
    try {
      mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
    } catch {
      return false
    }
    started.push(program)
    await mms.start()
    const token = mms.getOwnerLease()!.owner.token
    const server = new MmsProtocolServer({ mms, ownerToken: token, version: 'test' })
    cleanups.push(async () => {
      await server.stop().catch(() => undefined)
      await mms.stop().catch(() => undefined)
    })
    mms.getOwnerLease()?.setEndpoint(await server.start())
    publishOwnRuntimeRecord(home, { ownerToken: token, version: 'test', ownerKind: 'daemon' })
    return true
  }

  const launchd = opts.launchd ?? 'works'
  let job: { program: string; home: string; pid?: number } | undefined =
    opts.loaded === false ? undefined : opts.jobHome ? { program: programOf(agentApp), home: opts.jobHome, pid: 7 } : { program: programOf(agentApp), home }
  let late: (() => Promise<boolean>) | undefined
  const startJob = async () => {
    const { program } = job!
    if (job!.home !== home) return
    if (launchd === 'starts late') late = () => service(program)
    if (launchd !== 'works' || !existsSync(program)) return
    if (await service(program)) job!.pid = 42
  }
  const ok = { code: 0, stdout: '', stderr: '' }
  const run = async (_command: string, args: string[]) => {
    if (args[0] === 'print') {
      if (!job) return { code: 113, stdout: '', stderr: 'Could not find service' }
      return { ...ok, stdout: `x = {\n\tprogram = ${job.program}\n\tenvironment = {\n\t\tMOUSSE_HOME => ${job.home}\n\t}\n${job.pid ? `\tpid = ${job.pid}\n` : ''}}\n` }
    }
    if (args[0] === 'bootout') {
      job = undefined
      return ok
    }
    if (launchd === 'refuses') return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
    if (args[0] === 'kickstart' && !job) return { code: 113, stdout: '', stderr: 'Could not find service' }
    if (args[0] === 'bootstrap') {
      if (job) return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
      job = { program: /<array>\s*<string>([^<]+)</u.exec(readFileSync(plist, 'utf8'))![1]!, home }
    }
    await startJob()
    return ok
  }

  const gui = new GuiMmsController({
    homeDir: home,
    systemdService: null,
    launchdService: {
      runsHome: (h) => launchdAgentRunsHome(h, root),
      start: (h) => startMacosLaunchdService(cliOf(app), h, run, 501, root),
      running: (h) => macosLaunchdServiceRunning(cliOf(app), h, run, 501, root)
    }
  })
  cleanups.push(() => gui.stop().catch(() => undefined))
  // The app's own start, without a second process: its service, or the exit of one that found the home taken.
  const spawned = vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<ChildProcess> }, 'spawnDaemon').mockImplementation(async () => {
    if (late) void late()
    await vi.waitFor(() => expect(!late || existsSync(join(home, 'mms.owner.json'))).toBe(true))
    const won = await service(`${programOf(app)} (started by the app)`)
    return { exitCode: won ? null : 1, signalCode: null } as ChildProcess
  })
  return { gui, spawned, started, plist, own: programOf(app), direct: `${programOf(app)} (started by the app)` }
}

describe.skipIf(process.platform === 'win32')('the app starting its service on a Mac with a login agent', () => {
  it('goes through launchd when the agent and its job run this app', async () => {
    for (const loaded of [true, false]) {
      const { gui, spawned, started, own } = mac({ loaded })
      await gui.start()
      expect(started).toEqual([own])
      expect(spawned).not.toHaveBeenCalled()
    }
  })

  it('starts it directly when launchd refuses', async () => {
    const { gui, started, direct } = mac({ launchd: 'refuses' })
    await gui.start()
    expect(started).toEqual([direct])
  })

  it('starts it directly, within seconds, when launchd says ok and runs nothing', async () => {
    const { gui, started, direct } = mac({ launchd: 'runs nothing' })
    const from = Date.now()
    await gui.start()
    expect(started).toEqual([direct])
    expect(Date.now() - from).toBeLessThan(10_000)
  }, 20_000)

  it('ends with one service when launchd starts its own after all, just as the app starts one', async () => {
    const { gui, spawned, started, own } = mac({ launchd: 'starts late' })
    await gui.start()
    expect(spawned).toHaveBeenCalledTimes(1)
    expect(started).toEqual([own])
  }, 20_000)

  it('repairs the agent of an app that is gone and starts through launchd', async () => {
    for (const loaded of [true, false]) {
      const { gui, spawned, started, plist, own } = mac({ loaded, agentApp: (root) => join(root, 'Downloads', 'Mousse.app') })
      await gui.start()
      expect(started).toEqual([own])
      expect(spawned).not.toHaveBeenCalled()
      expect(readFileSync(plist, 'utf8')).toContain(`<string>${own}</string>`)
    }
  })

  it('loads the job again when it still serves another home', async () => {
    const { gui, spawned, started, own } = mac({ jobHome: '/Users/alice/other' })
    await gui.start()
    expect(started).toEqual([own])
    expect(spawned).not.toHaveBeenCalled()
  }, 20_000)

  it('leaves the agent of another copy alone, does not start that copy, and starts its own service', async () => {
    const { gui, started, plist, direct } = mac({ agentApp: (root) => makeApp(join(root, 'Old', 'Mousse.app')) })
    const before = readFileSync(plist, 'utf8')
    await gui.start()
    expect(started).toEqual([direct])
    expect(readFileSync(plist, 'utf8')).toBe(before)
  })
})
