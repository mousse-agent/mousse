/**
 * Computer use: threads get it by default, a thread a bot started (or anything below it) only while that bot holds
 * "use the computer", and nothing while Settings → Computer use is off. Cua Driver is found (the chosen file, the PATH,
 * the installer's folder) or installed, and Settings is told what was found.
 */
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ComputerUseDriver, installerReason, locateDriver, parseDriverVersion, type DriverConnection } from '../src/mms/computerUse/ComputerUseDriver'
import { DriverUpdates } from '../src/mms/computerUse/driverUpdates'
import { computerTools, computerUseAllowed, type ComputerUseLineage, type ComputerUseToolHost } from '../src/mms/run/mcp/appTools/computer'
import type { AppToolHost } from '../src/mms/run/mcp/appTools/host'
import type { ComputerUseStatus } from '../src/shared/computerUse'
import { normalizeAgentAccessSettings } from '../src/shared/settings'

describe('which threads may use the computer', () => {
  // Bot "yes" holds the permission, bot "no" doesn't.
  const threads: Record<string, ComputerUseLineage> = {
    plain: {},
    child: { lineage: { parentThreadId: 'plain' } },
    'bot-yes': { startedByBot: { botId: 'yes' } },
    'bot-no': { startedByBot: { botId: 'no' } },
    'sub-of-bot-no': { lineage: { parentThreadId: 'bot-no' } },
    'started-by-agent-of-bot-no': { createdByThreadId: 'bot-no' },
    'deep-under-bot-yes': { lineage: { parentThreadId: 'sub-of-bot-yes' } },
    'sub-of-bot-yes': { lineage: { parentThreadId: 'bot-yes' } },
    // The nearest bot decides: "no" started a thread that "yes"'s agent then started work below.
    'bot-yes-under-bot-no': { startedByBot: { botId: 'yes' }, lineage: { parentThreadId: 'bot-no' } },
    // Its parent is gone: it may have been a bot's thread.
    orphan: { lineage: { parentThreadId: 'deleted' } },
    'loop-a': { lineage: { parentThreadId: 'loop-b' } },
    'loop-b': { lineage: { parentThreadId: 'loop-a' } }
  }
  const allowed = (id: string) => computerUseAllowed(id, (thread) => threads[thread], (bot) => bot === 'yes')

  it.each([
    ['plain', true],
    ['child', true],
    ['not-in-store', true],
    ['bot-yes', true],
    ['bot-no', false],
    ['sub-of-bot-no', false],
    ['started-by-agent-of-bot-no', false],
    ['deep-under-bot-yes', true],
    ['bot-yes-under-bot-no', true],
    ['orphan', false],
    ['loop-a', false]
  ] as const)('%s → %s', (id, expected) => {
    expect(allowed(id)).toBe(expected)
  })

  it('a chain longer than any real lineage allows nothing', () => {
    const chain = (id: string): ComputerUseLineage => ({ lineage: { parentThreadId: `t${Number(id.slice(1)) + 1}` } })
    expect(computerUseAllowed('t0', chain, () => true)).toBe(false)
  })
})

describe('the computer tools a thread is listed and may call', () => {
  function tools(opts: { enabled?: boolean; known?: ComputerUseStatus['state']; allowed?: (threadId: string) => boolean }) {
    const cu: ComputerUseToolHost = {
      enabled: () => opts.enabled ?? true,
      known: () => (opts.known ? { state: opts.known, enabled: true, installable: true } : undefined),
      allowedFor: opts.allowed ?? (() => true),
      listTools: async () => ({ tools: [{ name: 'click', description: 'Clicks an element. More text.', inputSchema: {} }], instructions: 'Read the window first.' }),
      call: vi.fn(async () => ({ content: [{ type: 'text', text: 'clicked' }] })),
      requestSetup: vi.fn(async () => ({ text: '[computer-use:setup_needed] Computer use is not set up on Ada: off.' }))
    }
    const list = computerTools({ computerUse: () => cu } as unknown as AppToolHost)
    const named = (name: string) => list.find((tool) => tool.name === name)!
    const listedFor = (threadId: string, listing: Record<string, unknown> = {}) => list.filter((tool) => tool.listed?.({ threadId, ...listing } as never) !== false).map((tool) => tool.name)
    return { cu, list, named, listedFor }
  }

  it('lists the setup request for a subagent too, and never for a bot turn that does not hold it', () => {
    expect(tools({}).listedFor('t1', { subagent: true })).toEqual(['computer_use_request', 'computer_tools', 'computer_use'])
    expect(tools({}).listedFor('t1', { botRole: 'consult', botTurnTools: new Set(['computer_use_request']) })).not.toContain('computer_use_request')
    expect(tools({}).listedFor('t1', { botRole: 'activation', botTurnTools: new Set() })).not.toContain('computer_use_request')
    expect(tools({}).listedFor('t1', { botRole: 'activation', botTurnTools: new Set(['computer_use_request']) })).toContain('computer_use_request')
  })

  it('refuses a call from a thread that may not use it, and runs one that may', async () => {
    const denied = tools({ allowed: () => false })
    expect(denied.named('computer_use').available?.({ threadId: 'bot-thread' } as never)).toMatch(/started by a bot/)
    const off = tools({ enabled: false })
    expect(off.named('computer_use').available?.({ threadId: 't1' } as never)).toMatch(/off in Settings/)
    const ok = tools({})
    expect(ok.named('computer_use').available?.({ threadId: 't1' } as never)).toBe(true)
    const result = await ok.named('computer_use').handler({ tool: 'click', arguments: { element: 3 } }, { signal: new AbortController().signal, turn: { threadId: 't1' } } as never)
    // The thread goes along: the driver is not updated under its turn.
    expect(ok.cu.call).toHaveBeenCalledWith('click', { element: 3 }, expect.any(AbortSignal), 't1')
    expect(result).toMatchObject({ text: 'clicked' })
    const listing = await ok.named('computer_tools').handler({}, {} as never)
    expect(listing.text).toContain('Read the window first.')
    expect(listing.text).toContain('- click: Clicks an element.')
  })

  it('the setup request is refused to a thread a bot without the computer started, and passes on the thread and why', async () => {
    const ok = tools({ enabled: false })
    const request = ok.named('computer_use_request')
    expect(tools({ allowed: () => false }).named('computer_use_request').available?.({ threadId: 'bot-thread' } as never)).toMatch(/started by a bot/)
    expect(request.available?.({ threadId: 't1' } as never)).toBe(true)
    expect(request.available?.({ threadId: 't1', subagent: true } as never)).toBe(true)
    const signal = new AbortController().signal
    expect(await request.handler({ reason: '  ' }, { turn: { threadId: 't1' }, signal } as never)).toMatchObject({ isError: true })
    expect(ok.cu.requestSetup).not.toHaveBeenCalled()
    expect(await request.handler({ reason: 'Open Figma' }, { turn: { threadId: 't1' }, signal } as never)).toMatchObject({ text: expect.stringContaining('[computer-use:setup_needed]') })
    expect(ok.cu.requestSetup).toHaveBeenCalledWith({ threadId: 't1', reason: 'Open Figma', signal })
  })
})

describe('finding Cua Driver', () => {
  const home = join('/home', 'me')

  it("on Windows, looks for cua-driver.exe in the installer's folder under LOCALAPPDATA", () => {
    const exe = join('C:\\Users\\me\\AppData\\Local', 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe')
    expect(locateDriver({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, home, exists: (path) => path === exe })).toEqual({ path: exe, source: 'default' })
  })

  it('takes the installer\'s own folder before an older copy earlier on the PATH, so the driver Mousse updated is the one it runs', () => {
    const onPath = join('/usr', 'bin', 'cua-driver')
    const installed = join(home, '.local', 'bin', 'cua-driver')
    const both = (path: string) => path === onPath || path === installed
    expect(locateDriver({ platform: 'linux', env: { PATH: join('/usr', 'bin') }, home, exists: both })).toEqual({ path: installed, source: 'default' })
    expect(locateDriver({ platform: 'linux', env: { PATH: join('/usr', 'bin') }, home, exists: (path) => path === onPath })).toEqual({ path: onPath, source: 'path' })
  })

  it('reads the version the driver prints', () => {
    expect(parseDriverVersion('cua-driver 0.38.0 — Cua Driver for Windows')).toBe('0.38.0')
    expect(parseDriverVersion('cua-driver v1.2.3-beta.1\n')).toBe('1.2.3-beta.1')
    expect(parseDriverVersion('no version here')).toBeUndefined()
  })
})

describe('what Settings is told about the driver', () => {
  const exe = join('/home', 'me', '.local', 'bin', 'cua-driver')

  function driver(opts: { files?: string[]; version?: () => Promise<string>; installer?: () => Promise<void>; chosen?: string }) {
    const files = new Set(opts.files ?? [])
    const runInstaller = vi.fn(async () => { await opts.installer?.(); files.add(exe) })
    const telemetryOff = vi.fn(async () => undefined)
    const d = new ComputerUseDriver({
      settings: () => ({ enabled: true, ...(opts.chosen ? { driverPath: opts.chosen } : {}) }),
      platform: 'linux', env: { PATH: '' }, home: join('/home', 'me'),
      version: opts.version ?? (async () => 'cua-driver 0.38.0 — test'),
      runInstaller,
      telemetryOff,
      exists: (path: string) => files.has(path),
      pinnedVersion: '0.38.0',
      updates: new DriverUpdates(1)
    })
    return { d, runInstaller, telemetryOff }
  }

  it('says installed with its version and where it came from, and turns its telemetry off once', async () => {
    const { d, telemetryOff } = driver({ files: [exe] })
    expect(await d.status(true)).toMatchObject({ state: 'found', version: '0.38.0', path: exe, source: 'default' })
    await d.status(true)
    expect(telemetryOff.mock.calls).toEqual([[exe]])
  })

  it('says missing with the install command, installs once for two clicks, then says installed', async () => {
    const { d, runInstaller } = driver({})
    expect(await d.status(true)).toMatchObject({ state: 'missing', installable: true, installCommand: expect.stringContaining('cua.ai/driver/install.sh') })
    const [first, second] = await Promise.all([d.install(), d.install()])
    expect(runInstaller).toHaveBeenCalledTimes(1)
    expect(first).toMatchObject({ state: 'found', version: '0.38.0' })
    expect(second).toBe(first)
  })

  it('never runs an action twice when the driver goes away during it; the next call starts it again', async () => {
    const callTool = vi.fn(async () => { throw new Error('Connection closed') })
    const connect = vi.fn(async () => ({ listTools: async () => [], instructions: () => undefined, callTool, close: async () => undefined }))
    const d = new ComputerUseDriver({ settings: () => ({ enabled: true }), platform: 'linux', env: { PATH: '' }, home: join('/home', 'me'), telemetryOff: async () => undefined, version: async () => 'cua-driver 0.38.0', exists: (path) => path === exe, connect, pinnedVersion: '0.38.0', updates: new DriverUpdates(1) })
    await expect(d.call('click', {}, new AbortController().signal)).rejects.toThrow(/may or may not have run/)
    expect(callTool).toHaveBeenCalledTimes(1)
    await expect(d.call('click', {}, new AbortController().signal)).rejects.toThrow()
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('runs nothing when computer use is switched off while the driver is being checked', async () => {
    const setting = { enabled: true }
    const connect = vi.fn()
    const d = new ComputerUseDriver({
      settings: () => setting, platform: 'linux', env: { PATH: '' }, home: join('/home', 'me'), telemetryOff: async () => undefined, exists: (path) => path === exe, connect,
      version: async () => { setting.enabled = false; return 'cua-driver 0.38.0' }, pinnedVersion: '0.38.0', updates: new DriverUpdates(1)
    })
    await expect(d.call('click', {}, new AbortController().signal)).rejects.toThrow(/off in Settings/)
    expect(connect).not.toHaveBeenCalled()
  })

  it('an older look that ends after a newer one does not replace it', async () => {
    const other = join('/opt', 'cua-driver')
    const setting: { enabled: boolean; driverPath?: string } = { enabled: true }
    let finishOld: (output: string) => void = () => undefined
    const d = new ComputerUseDriver({
      settings: () => setting, platform: 'linux', env: { PATH: '' }, home: join('/home', 'me'), telemetryOff: async () => undefined, exists: (path) => path === exe || path === other, pinnedVersion: '0.38.0', updates: new DriverUpdates(1),
      version: (path) => (path === exe ? new Promise<string>((resolve) => { finishOld = resolve }) : Promise.resolve('cua-driver 0.39.0'))
    })
    const old = d.status(true)
    setting.driverPath = other
    expect(await d.status(true)).toMatchObject({ path: other, version: '0.39.0' })
    finishOld('cua-driver 0.38.0')
    await old
    expect(d.known()).toMatchObject({ path: other, version: '0.39.0' })
  })

  it('counts as installing until the look after the installer has answered: a second click and a status in between start nothing', async () => {
    let finishLook: (output: string) => void = () => undefined
    let looks = 0
    const { d, runInstaller } = driver({ version: () => (++looks === 1 ? new Promise<string>((resolve) => { finishLook = resolve }) : Promise.resolve('cua-driver 0.38.0')) })
    const first = d.install()
    await vi.waitFor(() => expect(looks).toBe(1))
    // The installer has finished; the look after it has not.
    expect(d.known()).toMatchObject({ state: 'installing' })
    expect(await d.status(true)).toMatchObject({ state: 'installing' })
    expect(d.install()).toBe(first)
    finishLook('cua-driver 0.38.0')
    expect(await first).toMatchObject({ state: 'found', version: '0.38.0' })
    expect(runInstaller).toHaveBeenCalledTimes(1)
    expect(d.known()).toMatchObject({ state: 'found' })
  })

  it.each([
    ['missing', [] as string[], 'missing'],
    ['broken', [join('/opt', 'mine')], 'broken']
  ] as const)('a chosen driver that is %s says chosen, and the PATH or the default folder is not taken instead', async (_name, files, state) => {
    const chosen = join('/opt', 'mine')
    const { d } = driver({ files: [exe, ...files], chosen, version: async () => { throw new Error('bad') } })
    expect(await d.status(true)).toMatchObject({ state, source: 'chosen' })
  })
})

/**
 * The driver version this Mousse uses (`CUA_DRIVER_VERSION`). Inputs: where the driver came from (found by Mousse, chosen
 * in Settings), its version against the pinned one (older, a pre-release of it, the same, newer), computer use on or
 * off, a turn using the driver while the update waits or runs, the installer failing, and a second profile's driver.
 */
describe('the driver version this Mousse uses', () => {
  const home = join('/home', 'me')
  const exe = join(home, '.local', 'bin', 'cua-driver')
  const mine = join('/opt', 'mine', 'cua-driver')
  const signal = new AbortController().signal

  /** A driver on a computer whose installed Cua Driver is `version`; the installer installs the version it is given. */
  function computer(opts: { version: string; chosen?: boolean; enabled?: boolean; installer?: () => Promise<void> }) {
    const disk = { version: opts.version }
    const updates = new DriverUpdates(1)
    const runInstaller = vi.fn(async (_platform: NodeJS.Platform, version: string) => { await opts.installer?.(); disk.version = version })
    return { disk, updates, runInstaller, profile: (turns = new Set<string>()) => {
      // A started driver keeps running the version it started as, as a real process does.
      const connect = async (): Promise<DriverConnection> => {
        const ran = disk.version
        return {
          listTools: async () => [{ name: 'click', description: 'Clicks.', inputSchema: {} }, { name: 'check_for_update', description: 'Checks GitHub.', inputSchema: {} }],
          instructions: () => undefined,
          callTool: async () => ({ content: [{ type: 'text', text: `ran on ${ran}` }] }),
          close: async () => undefined
        }
      }
      const d = new ComputerUseDriver({
        settings: () => ({ enabled: opts.enabled ?? true, ...(opts.chosen ? { driverPath: mine } : {}) }),
        platform: 'linux', env: { PATH: '' }, home,
        exists: (path) => path === exe || path === mine,
        version: async () => `cua-driver ${disk.version}`,
        telemetryOff: async () => undefined,
        runInstaller, connect, pinnedVersion: '0.82.1', updates,
        turnActive: (threadId) => turns.has(threadId)
      })
      return { d, turns }
    } }
  }

  it.each([
    ['older, found by Mousse', true, 'same', { version: '0.73.3' }],
    ['a pre-release of the pinned version', true, 'same', { version: '0.82.1-nightly.20261201.1' }],
    ['the pinned version', false, 'same', { version: '0.82.1' }],
    ['newer, updated by hand or another app', false, 'newer', { version: '0.83.0' }],
    ['older, chosen in Settings', false, 'older', { version: '0.73.3', chosen: true }],
    ['older, with computer use off', false, 'older', { version: '0.73.3', enabled: false }]
  ] as const)('a driver that is %s: updated by itself %s, then %s', async (_name, updated, pinAfter, opts) => {
    const { profile, updates, runInstaller } = computer(opts)
    const { d } = profile()
    const first = await d.status(true)
    expect(first).toMatchObject({ state: 'found', pinnedVersion: '0.82.1' })
    expect(updates.phase() !== undefined).toBe(updated)
    if (updated) await d.install()
    expect(runInstaller.mock.calls).toEqual(updated ? [['linux', '0.82.1']] : [])
    expect(await d.status(true)).toMatchObject({ pin: pinAfter })
  })

  it('waits for the turn using the driver to end, refuses calls while the installer runs, and the next call starts the new driver', async () => {
    let finish: () => void = () => undefined
    const { profile, runInstaller } = computer({ version: '0.73.3', installer: () => new Promise<void>((resolve) => { finish = resolve }) })
    const { d, turns } = profile(new Set(['t1']))
    expect(await d.call('click', {}, signal, 't1')).toMatchObject({ content: [{ text: 'ran on 0.73.3' }] })
    expect(await d.status(true)).toMatchObject({ version: '0.73.3', pin: 'older', update: 'waiting' })
    // The turn goes on with the driver it has.
    expect(await d.call('click', {}, signal, 't1')).toMatchObject({ content: [{ text: 'ran on 0.73.3' }] })
    expect(runInstaller).not.toHaveBeenCalled()
    turns.delete('t1')
    await vi.waitFor(() => expect(runInstaller).toHaveBeenCalledWith('linux', '0.82.1'))
    // Its tools stay listed; a call is refused, not run under the installer.
    expect(d.known()).toMatchObject({ state: 'found', update: 'running' })
    await expect(d.call('click', {}, signal, 't2')).rejects.toThrow(/being updated to 0\.82\.1/)
    finish()
    expect(await d.install()).toMatchObject({ version: '0.82.1', pin: 'same' })
    expect(await d.call('click', {}, signal, 't2')).toMatchObject({ content: [{ text: 'ran on 0.82.1' }] })
  })

  it("waits for another profile's turn too: the install is the computer's", async () => {
    const { profile, updates, runInstaller } = computer({ version: '0.73.3' })
    const a = profile()
    const b = profile(new Set(['b1']))
    expect(await b.d.call('click', {}, signal, 'b1')).toMatchObject({ content: [{ text: 'ran on 0.73.3' }] })
    await a.d.status(true)
    expect(updates.phase()).toBe('waiting')
    expect(await b.d.status(true)).toMatchObject({ update: 'waiting' })
    b.turns.delete('b1')
    await a.d.install()
    expect(runInstaller).toHaveBeenCalledTimes(1)
    expect(await b.d.call('click', {}, signal, 'b2')).toMatchObject({ content: [{ text: 'ran on 0.82.1' }] })
  })

  it('a failed update says why and is not run again by itself; Retry runs it again', async () => {
    let offline = true
    const { profile, runInstaller } = computer({ version: '0.73.3', installer: async () => { if (offline) throw new Error('curl: (6) Could not resolve host: github.com') } })
    const { d } = profile()
    await d.status(true)
    expect(await d.install()).toMatchObject({ version: '0.73.3', pin: 'older', update: 'failed', updateError: expect.stringContaining('Could not resolve host') })
    expect(await d.status(true)).toMatchObject({ update: 'failed' })
    expect(runInstaller).toHaveBeenCalledTimes(1)
    offline = false
    expect(await d.install()).toMatchObject({ version: '0.82.1', pin: 'same' })
    expect((await d.status(true)).update).toBeUndefined()
  })

  it('a call a broken driver refused does not hold up its Reinstall until that turn ends', async () => {
    const { profile, runInstaller } = computer({ version: 'none' })
    const { d } = profile(new Set(['t1']))
    await expect(d.call('click', {}, signal, 't1')).rejects.toThrow(/didn't start/)
    const reinstall = d.install()
    await vi.waitFor(() => expect(runInstaller).toHaveBeenCalledWith('linux', '0.82.1'))
    expect(await reinstall).toMatchObject({ state: 'found', version: '0.82.1' })
  })

  it("says the installer's own reason for a failed download, not its retries or its hint to pin a version", () => {
    // The lines install.sh's `err` prints when a download fails (_install-rust.sh, December 2026); the last one was seen
    // in a real failed update.
    const url = 'http://127.0.0.1:9/cua-driver-rs-v0.82.1/cua-driver-rs-0.82.1-x86_64-unknown-linux-gnu.tar.gz'
    const output = [
      '==> downloading cua-driver 0.82.1',
      `error: download attempt 1 of 7 failed (HTTP 000, curl exit 7); retrying ${url} in 5s`,
      `error: could not download ${url} after 7 attempt(s) (HTTP 000, curl exit 7)`,
      'error: download failed; try CUA_DRIVER_RS_VERSION=<version> to pin a specific release'
    ].join('\n')
    expect(installerReason(output, 1)).toBe(`could not download ${url} after 7 attempt(s) (HTTP 000, curl exit 7)`)
    expect(installerReason('', 1)).toBe('The installer stopped with code 1.')
  })

  it("leaves the driver's own update check out of what agents see and run", async () => {
    const { d } = computer({ version: '0.82.1' }).profile()
    expect((await d.listTools('t1')).tools.map((tool) => tool.name)).toEqual(['click'])
    await expect(d.call('check_for_update', {}, signal, 't1')).rejects.toThrow(/updates with Mousse/)
  })
})

describe('the computer use settings', () => {
  it('are on by default, keep a valid chosen driver and drop anything else', () => {
    expect(normalizeAgentAccessSettings().computerUse).toBe(true)
    expect(normalizeAgentAccessSettings({ computerUse: false }).computerUse).toBe(false)
    const chosen = process.platform === 'win32' ? 'C:\\Tools\\cua-driver.exe' : '/opt/cua-driver'
    expect(normalizeAgentAccessSettings({ computerDriver: chosen }).computerDriver).toBe(chosen)
    for (const bad of ['cua-driver', 'bin/cua-driver', '', `${chosen}\nrm -rf`])
      expect(normalizeAgentAccessSettings({ computerDriver: bad }).computerDriver, JSON.stringify(bad)).toBeUndefined()
  })
})
