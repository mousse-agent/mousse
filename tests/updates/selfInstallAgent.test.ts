/**
 * A Mousse with no desktop app installs update requests itself: from another computer, Update everywhere or the
 * command line, through the same hub as the desktop app, which takes over whenever it registers.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { consumeInstalledResult, restoreFailedRequest, settleInterruptedSwitch, switchWatchTick } from '../../src/mms/updates/selfInstall'
import { runHandoff } from '../../src/mms/updates/selfInstall/handoff'
import { RemoteUpdates, type UpdateRequester } from '../../src/mms/updates/remoteUpdates'
import { HeadlessUpdateAgent, SELF_INSTALLER } from '../../src/mms/updates/selfInstall/headlessAgent'
import type { BaseInstaller, Outcome } from '../../src/mms/updates/selfInstall/installer'
import { launcherTarget, readJournal, retargetLauncher, unitExecutable, writeJournal } from '../../src/mms/updates/selfInstall/linuxLayout'
import { launcherContent } from '../../src/mms/net/ssh/scripts'
import { parseRemoteUpdateStatus, REMOTE_UPDATE_LIMITS, type RemoteUpdateStep } from '../../src/shared/remoteUpdates'

const LIMITS = { ...REMOTE_UPDATE_LIMITS, countdownMs: 0 }
const flush = () => new Promise((resolve) => setTimeout(resolve, 5))

function setup(prepared: Outcome = { ok: true }, handoff: () => Promise<void> = async () => undefined) {
  const hub = new RemoteUpdates({ limits: LIMITS })
  const steps: RemoteUpdateStep[] = []
  let release!: (outcome: Outcome) => void
  const installer = {
    current: '0.1.0',
    root: '/nonexistent/root',
    target: { platform: 'darwin', root: '/nonexistent/root', app: '/nonexistent/Mousse.app', arch: 'arm64' },
    switchesAtActivate: false,
    rollbackVersion: () => '0.0.9',
    prepare: vi.fn(async (_version: string, report: { step?: (s: RemoteUpdateStep) => void; percent?: (p: number) => void }) => {
      report.step?.('checking')
      report.step?.('downloading')
      report.percent?.(40)
      return new Promise<Outcome>((resolve) => (release = resolve))
    }),
    activate: vi.fn(() => ({ from: '0.1.0', release: vi.fn() }))
  }
  const handoffs = vi.fn(handoff)
  const agent = new HeadlessUpdateAgent({ hub, installer: installer as unknown as BaseInstaller, limits: LIMITS, handoff: handoffs })
  hub.subscribe(() => {
    const step = hub.current()?.step
    if (step && steps.at(-1) !== step) steps.push(step)
  })
  const asker: UpdateRequester = { node: 'laptop', name: 'Laptop', stillAllowed: () => true }
  return { hub, agent, installer, handoffs, steps, asker, finishPrepare: () => release(prepared) }
}

describe('the service as its own installer', () => {
  it('takes a request from another computer, shows each step, and restarts through the handoff', async () => {
    const { hub, agent, installer, handoffs, steps, asker, finishPrepare } = setup()
    agent.start()
    expect(hub.accepts()).toBe(true)
    const { job } = hub.prepare(asker, '0.2.0')
    await flush()
    // What the asking computer reads, as an older computer's parser reads it too.
    expect(parseRemoteUpdateStatus(hub.status('laptop', job))).toMatchObject({ phase: 'preparing', step: 'downloading', percent: 40 })
    finishPrepare()
    await flush()
    expect(hub.status('laptop', job).phase).toBe('ready')
    hub.install('laptop', job, 0)
    await flush()
    // The request and the computer that asked go into the journal, so its failure can be answered after the restart.
    expect(installer.activate).toHaveBeenCalledWith('0.2.0', 'update', { id: job, node: 'laptop' })
    expect(handoffs).toHaveBeenCalledWith({ from: '0.1.0', to: '0.2.0', kind: 'update' })
    expect(hub.status('laptop', job)).toMatchObject({ phase: 'installing', step: 'restarting' })
    expect(steps).toEqual(['checking', 'downloading', 'installing', 'restarting'])
  })

  it('says why a request failed, in words the asking computer shows', async () => {
    const { hub, agent, asker, finishPrepare } = setup({ ok: false, error: 'download_failed', detail: "Checksum mismatch: the file does not match the release's SHA256SUMS." })
    agent.start()
    const { job } = hub.prepare(asker, '0.2.0')
    await flush()
    finishPrepare()
    await flush()
    expect(parseRemoteUpdateStatus(hub.status('laptop', job))).toMatchObject({ phase: 'failed', error: 'download_failed', detail: expect.stringContaining('Checksum mismatch') })
  })

  it('waits while more turns run than were confirmed, and never installs before', async () => {
    const { hub, agent, installer, asker, finishPrepare } = setup()
    let turns = 2
    hub.activeTurns = () => turns
    agent.start()
    const { job } = hub.prepare(asker, '0.2.0')
    await flush()
    finishPrepare()
    await flush()
    hub.install('laptop', job, 1)
    await flush()
    expect(hub.status('laptop', job).phase).toBe('waiting')
    expect(installer.activate).not.toHaveBeenCalled()
    turns = 1
    agent.stop()
  })

  it('fails the request with the reason when the restart cannot start', async () => {
    const { hub, agent, asker, finishPrepare } = setup({ ok: true }, async () => {
      throw new Error('systemd-run failed: no user bus')
    })
    agent.start()
    const { job } = hub.prepare(asker, '0.2.0')
    await flush()
    finishPrepare()
    await flush()
    hub.install('laptop', job, 0)
    await flush()
    expect(hub.status('laptop', job)).toMatchObject({ phase: 'failed', error: 'install_failed', detail: expect.stringContaining('no user bus') })
  })

  it('rolls back only through its own installer, which checks the kept version first', async () => {
    const { hub, agent, installer, handoffs, asker, finishPrepare } = setup()
    // No installer of its own (a desktop app that has no kept version): a Roll back request is refused.
    hub.attach('gui-connection')
    expect(hub.prepare(asker, '0.0.9', undefined, { rollback: true })).toMatchObject({ phase: 'failed', error: 'version_unavailable' })
    hub.detach('gui-connection')
    agent.start()
    const { job } = hub.prepare(asker, '0.0.9', undefined, { rollback: true })
    await flush()
    // The installer decides (only its kept version; checked, or downloaded again): see "the kept version" tests.
    expect(installer.prepare).toHaveBeenCalledWith('0.0.9', expect.anything(), expect.anything(), { rollback: true })
    finishPrepare()
    await flush()
    hub.install('laptop', job, 0)
    await flush()
    expect(installer.activate).toHaveBeenCalledWith('0.0.9', 'rollback', { id: job, node: 'laptop' })
    expect(handoffs).toHaveBeenCalledWith({ from: '0.1.0', to: '0.0.9', kind: 'rollback' })
  })

  it('lets a desktop app that registers take the requests, and takes them back when it goes', () => {
    const { hub, agent } = setup()
    agent.start()
    expect(hub.installs(SELF_INSTALLER)).toBe(true)
    hub.attach('gui-connection')
    expect(hub.installs(SELF_INSTALLER)).toBe(false)
    hub.detach('gui-connection')
    expect(hub.installs(SELF_INSTALLER)).toBe(true)
    agent.stop()
    expect(hub.accepts()).toBe(false)
  })
})

describe('a failed restart, answered after the service comes back', () => {
  it('answers the request that asked with the reason, to that computer only and while the request would live', () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-restore-'))
    try {
      let now = 1_000_000
      const hub = new RemoteUpdates({ limits: LIMITS, now: () => now })
      const installer = { root } as unknown as BaseInstaller
      writeJournal(root, {
        last: { kind: 'update', from: '0.1.0', to: '0.2.0', result: 'rolled_back', reason: 'Mousse 0.2.0 did not report ready within 180 s.', at: now, request: { id: 'job-1', node: 'laptop' } }
      })
      expect(restoreFailedRequest(installer, hub)).toBe(true)
      // What Update everywhere and the Devices dialog of the asking computer read with `update.status`.
      expect(parseRemoteUpdateStatus(hub.status('laptop', 'job-1'))).toMatchObject({ phase: 'failed', error: 'install_failed', detail: 'Mousse 0.2.0 did not report ready within 180 s.' })
      expect(hub.status('desk', 'job-1')).toMatchObject({ error: 'unknown_job' })
      // A new request may start right away.
      hub.attachFallback('self')
      expect(hub.prepare({ node: 'desk', name: 'Desk', stillAllowed: () => true }, '0.3.0').phase).not.toBe('failed')
      // Too old: nothing is restored.
      const later = new RemoteUpdates({ limits: LIMITS, now: () => now })
      now += LIMITS.requestTtlMs + 1
      expect(restoreFailedRequest(installer, later)).toBe(false)
      // A switch that went through restores nothing.
      writeJournal(root, { last: { kind: 'update', from: '0.1.0', to: '0.2.0', result: 'updated', at: now, request: { id: 'job-2', node: 'laptop' } } })
      expect(restoreFailedRequest(installer, new RemoteUpdates({ limits: LIMITS, now: () => now }))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/** A Mac-shaped install in a temporary folder: what starts is the bundle at `app`, compared with the kept ones. */
function macShaped() {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-settle-'))
  const root = join(dir, '.mousse-versions')
  const app = join(dir, 'Mousse.app')
  const bundle = (path: string, seal: string) => {
    mkdirSync(join(path, 'Contents', '_CodeSignature'), { recursive: true })
    writeFileSync(join(path, 'Contents', 'Info.plist'), seal)
    writeFileSync(join(path, 'Contents', '_CodeSignature', 'CodeResources'), seal)
  }
  bundle(join(root, '0.1.0', 'Mousse.app'), 'seal 0.1.0')
  bundle(join(root, '0.2.0', 'Mousse.app'), 'seal 0.2.0')
  const target = { platform: 'darwin' as const, root, app, arch: 'arm64' as const }
  const installer = (current: string) =>
    ({ current, root, target, lockFolder: join(app, 'Contents', 'MacOS'), switchesAtActivate: false, lock: () => () => undefined }) as unknown as BaseInstaller
  return { dir, root, app, target, installer, bundle }
}

describe('a switch left in the journal', () => {
  it('is settled by the service only once no handoff runs for it, and only once what starts is confirmed', async () => {
    const { dir, root, app, installer, bundle } = macShaped()
    try {
      bundle(app, 'seal 0.2.0')
      const pending = { kind: 'update' as const, from: '0.1.0', to: '0.2.0', at: 0 }
      // Its handoff (here: this test's parent process) still runs: it settles the switch itself, with the reason.
      writeJournal(root, { pending: { ...pending, handoff: process.ppid } })
      await settleInterruptedSwitch(installer('0.2.0'), 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      // Too recent to be left over.
      writeJournal(root, { pending: { ...pending, at: 9_500 } })
      await settleInterruptedSwitch(installer('0.2.0'), 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      // What starts is not confirmed as the version that runs (the bundle is neither kept one): nothing settles,
      // nothing is removed.
      bundle(app, 'seal of something else')
      writeJournal(root, { pending })
      await settleInterruptedSwitch(installer('0.2.0'), 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      expect(existsSync(join(root, '0.1.0'))).toBe(true)
      // Long gone, the version it switched to runs and is what starts: done, the one before kept for Roll back.
      bundle(app, 'seal 0.2.0')
      await settleInterruptedSwitch(installer('0.2.0'), 1_000, 10_000)
      expect(readJournal(root)).toMatchObject({ previous: '0.1.0', last: { result: 'updated', from: '0.1.0', to: '0.2.0' } })
      expect(readJournal(root).pending).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** An installed Windows app in a temporary folder; `holds` is the FileVersion of the folder's Mousse.exe. */
function winInstalled() {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-wininst-'))
  const root = join(dir, 'updates')
  mkdirSync(root)
  const target = { platform: 'win32' as const, shape: 'installed' as const, root, installDir: join(dir, 'Programs', 'Mousse'), arch: 'x64' as const }
  const state = { busy: false, holds: '0.2.0.195', locks: 0 }
  const installer = (current = '0.1.0') =>
    ({
      current,
      root,
      target,
      lockFolder: target.installDir,
      switchesAtActivate: false,
      lock: () => {
        if (state.busy) return null
        state.locks++
        return () => undefined
      }
    }) as unknown as BaseInstaller
  const readVersion = async () => state.holds
  const result = (value: Record<string, unknown>) => writeFileSync(join(root, 'handoff-result.json'), JSON.stringify({ from: '0.1.0', to: '0.2.0', kind: 'update', at: 1, ...value }))
  const hasResult = () => existsSync(join(root, 'handoff-result.json'))
  const armed = (on: boolean) => (on ? writeFileSync(join(root, 'handoff-state.json'), '{"phase":"reverting"}') : rmSync(join(root, 'handoff-state.json'), { force: true }))
  return { dir, root, state, installer, readVersion, result, hasResult, armed }
}

describe("an installed Windows app's handoff result", () => {
  const pending = { kind: 'update' as const, from: '0.1.0', to: '0.2.0', at: Date.now(), request: { id: 'job-1', node: 'laptop' } }

  it('is settled by whoever comes first (a command with no service, or the service), once, and only for the switch it ended', async () => {
    const { dir, root, state, installer, readVersion, result, hasResult, armed } = winInstalled()
    try {
      writeJournal(root, { pending })
      result({ result: 'updated' })
      // Still armed (the script runs, or waits for the next sign-in): left to it.
      armed(true)
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(readJournal(root).pending).toBeDefined()
      armed(false)
      // Another update holds the install: nothing read or changed until it lets go.
      state.busy = true
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(hasResult()).toBe(true)
      state.busy = false
      // The result of another switch: never applied to this one.
      result({ result: 'updated', to: '0.3.0' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(readJournal(root).pending).toMatchObject({ from: '0.1.0', to: '0.2.0' })
      expect(readJournal(root).pending?.failure).toBeUndefined()
      // Its own result, with the folder confirmed to hold 0.2.0: settled with the request, the result file gone.
      result({ result: 'updated' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(true)
      expect(readJournal(root)).toMatchObject({ previous: '0.1.0', last: { result: 'updated', from: '0.1.0', to: '0.2.0', request: { id: 'job-1' } } })
      expect(hasResult()).toBe(false)
      // Again (the service and a command both looking): nothing more happens.
      const settled = readFileSync(join(root, '.mousse-update.json'), 'utf8')
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(readFileSync(join(root, '.mousse-update.json'), 'utf8')).toBe(settled)
      // A copy of the same result appearing late is removed without touching the journal.
      result({ result: 'updated' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(hasResult()).toBe(false)
      expect(readFileSync(join(root, '.mousse-update.json'), 'utf8')).toBe(settled)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the switch pending with why when the folder does not hold the version the result names', async () => {
    const { dir, root, state, installer, readVersion, result } = winInstalled()
    try {
      writeJournal(root, { pending })
      result({ result: 'updated' })
      state.holds = '0.1.0.190'
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(readJournal(root).pending).toMatchObject({ from: '0.1.0', to: '0.2.0', failure: expect.stringContaining('holds version 0.1.0.190, not 0.2.0') })
      expect(readJournal(root).last).toBeUndefined()
      // Put back, and the folder confirmed to hold 0.1.0: settled as rolled back with the script's reason.
      result({ result: 'rolled_back', reason: 'Mousse 0.2.0 did not report ready within 180 s.' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(true)
      expect(readJournal(root).last).toMatchObject({ result: 'rolled_back', reason: 'Mousse 0.2.0 did not report ready within 180 s.', request: { id: 'job-1' } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('records a failed put-back while the script stays armed for the next sign-in, and settles once that one succeeds', async () => {
    const { dir, root, state, installer, readVersion, result, hasResult, armed } = winInstalled()
    try {
      writeJournal(root, { pending })
      armed(true)
      result({ result: 'failed', reason: 'Putting 0.1.0 back failed too: Mousse is running. It tries again at the next sign-in.' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(false)
      expect(readJournal(root).pending).toMatchObject({ failure: expect.stringContaining('tries again at the next sign-in') })
      expect(hasResult()).toBe(true)
      // The next attempt put 0.1.0 back and ended.
      armed(false)
      state.holds = '0.1.0.190'
      result({ result: 'rolled_back', reason: 'The update was interrupted.' })
      expect(await consumeInstalledResult(installer(), readVersion)).toBe(true)
      expect(readJournal(root).last).toMatchObject({ result: 'rolled_back', from: '0.1.0', to: '0.2.0' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the service following a pending switch', () => {
  const pending = { kind: 'update' as const, from: '0.1.0', to: '0.2.0', at: Date.now() }
  it('keeps watching while a newer request is pending, whatever an older failure restored, and settles it as soon as its result is written', async () => {
    const { dir, root, installer, readVersion, result } = winInstalled()
    try {
      const restoreFailed = vi.fn(() => true)
      const hub = { restoreFailed } as unknown as RemoteUpdates
      const restored = new Set<string>()
      // The service came back after an older request failed, and a newer request's switch is under way.
      writeJournal(root, {
        last: { kind: 'update', from: '0.1.0', to: '0.1.5', result: 'rolled_back', reason: 'old', at: Date.now(), request: { id: 'job-old', node: 'laptop' } },
        pending: { ...pending, request: { id: 'job-new', node: 'desk' } }
      })
      expect(await switchWatchTick(installer('0.2.0'), hub, restored, 60_000, readVersion)).toBe(true)
      expect(restoreFailed).toHaveBeenCalledTimes(1)
      expect(restoreFailed).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'job-old' }))
      // Nothing yet: still watching, the old failure not restored twice.
      expect(await switchWatchTick(installer('0.2.0'), hub, restored, 60_000, readVersion)).toBe(true)
      expect(restoreFailed).toHaveBeenCalledTimes(1)
      // The new request's script put 0.1.0 back: settled on the next tick, and that failure answered too.
      result({ result: 'rolled_back', reason: 'Mousse 0.2.0 did not report ready within 180 s.' })
      expect(await switchWatchTick(installer('0.1.0'), hub, restored, 60_000, async () => '0.1.0.190')).toBe(false)
      expect(readJournal(root).last).toMatchObject({ result: 'rolled_back', request: { id: 'job-new' } })
      expect(restoreFailed).toHaveBeenCalledTimes(2)
      expect(restoreFailed).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'job-new', detail: 'Mousse 0.2.0 did not report ready within 180 s.' }))
      // The same failure is answered once, however often it is read.
      expect(restoreFailedRequest(installer('0.1.0'), hub, restored)).toBe(false)
      expect(restoreFailed).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a handoff whose switch fails', () => {
  it('settles on the previous version once what starts is confirmed back on it', async () => {
    const { dir, root, app, target, bundle } = macShaped()
    try {
      bundle(app, 'seal 0.1.0')
      writeJournal(root, { previous: '0.0.9', pending: { kind: 'update', from: '0.1.0', to: '0.2.0', at: Date.now() } })
      // No atomic swap where this test runs (or a failing one): the switch fails before the bundle changes.
      const result = await runHandoff({ home: dir, target, from: '0.1.0', to: '0.2.0', kind: 'update', supervisor: { kind: 'none' }, timeoutMs: 1_000, lockHolder: 1, switched: false, log: () => undefined })
      expect(result.ok).toBe(false)
      expect(readJournal(root)).toMatchObject({ previous: '0.0.9', last: { result: 'rolled_back', from: '0.1.0', to: '0.2.0' } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the switch pending and both versions when what starts can not be confirmed back', async () => {
    const { dir, root, app, target, bundle } = macShaped()
    try {
      bundle(app, 'a bundle that is neither version')
      writeJournal(root, { pending: { kind: 'update', from: '0.1.0', to: '0.2.0', at: Date.now() } })
      const result = await runHandoff({ home: dir, target, from: '0.1.0', to: '0.2.0', kind: 'update', supervisor: { kind: 'none' }, timeoutMs: 1_000, lockHolder: 1, switched: false, log: () => undefined })
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('Both versions are kept') })
      expect(readJournal(root).pending).toMatchObject({ from: '0.1.0', to: '0.2.0', failure: expect.any(String) })
      expect(existsSync(join(root, '0.1.0', 'Mousse.app'))).toBe(true)
      expect(existsSync(join(root, '0.2.0', 'Mousse.app'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('keeps the candidate a launcher still names when it can not be rewritten back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-launcher-'))
    try {
      const root = join(dir, 'app')
      for (const version of ['0.0.9', '0.1.0', '0.2.0']) {
        mkdirSync(join(root, version, 'squashfs-root'), { recursive: true })
        writeFileSync(join(root, version, 'squashfs-root', 'mousse'), '')
      }
      const launcher = join(dir, 'mousse-cli')
      writeFileSync(launcher, `#!/bin/sh\n# mousse-managed manual\nexec "${root}/0.2.0/squashfs-root/mousse" --cli "$@"\n`)
      const target = { platform: 'linux' as const, root, launcher, exe: 'mousse' as const, flavor: 'full' as const, arch: 'x64' as const }
      const installer = { current: '0.1.0', root, target, lockFolder: root, switchesAtActivate: true, lock: () => () => undefined } as unknown as BaseInstaller
      writeJournal(root, { previous: '0.0.9', pending: { kind: 'update', from: '0.1.0', to: '0.2.0', at: 0 } })
      // The launcher can't be rewritten (here: it is a folder now, as a full disk or a changed file would refuse it).
      const named = readFileSync(launcher, 'utf8')
      rmSync(launcher)
      mkdirSync(launcher)
      await settleInterruptedSwitch(installer, 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      expect(existsSync(join(root, '0.2.0'))).toBe(true)
      // Once it can be, the service puts its own version back and settles; the candidate goes, the kept one stays.
      rmSync(launcher, { recursive: true })
      writeFileSync(launcher, named)
      await settleInterruptedSwitch(installer, 1_000, 10_000)
      expect(launcherTarget(readFileSync(launcher, 'utf8'))?.directory).toBe(join(root, '0.1.0'))
      expect(readJournal(root)).toMatchObject({ previous: '0.0.9', last: { result: 'rolled_back' } })
      expect(existsSync(join(root, '0.2.0'))).toBe(false)
      expect(existsSync(join(root, '0.0.9'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the launcher, the pointer an update switches', () => {
  it('rewrites only the version folder of a launcher Add over SSH wrote', () => {
    const text = launcherContent('m1', '/home/u/.local/share/mousse/cli/0.1.0')
    expect(launcherTarget(text)).toEqual({ directory: '/home/u/.local/share/mousse/cli/0.1.0', exe: 'mousse-cli' })
    const next = retargetLauncher(text, '/home/u/.local/share/mousse/cli/0.2.0')
    // Byte for byte what Add over SSH writes for that folder, so it still recognises its own launcher.
    expect(next).toBe(launcherContent('m1', '/home/u/.local/share/mousse/cli/0.2.0'))
  })

  it('keeps --cli for the full package, takes any home path quoted for the shell, and refuses a file that is not a Mousse launcher', () => {
    const full = '#!/bin/sh\n# mousse-managed manual\nexec "/opt/mousse/0.1.0/squashfs-root/mousse" --cli "$@"\n'
    expect(retargetLauncher(full, '/opt/mousse/0.2.0')).toContain('exec "/opt/mousse/0.2.0/squashfs-root/mousse" --cli "$@"')
    expect(launcherTarget('#!/bin/sh\nexec "/opt/mousse/0.1.0/squashfs-root/mousse-cli" "$@"\n')).toBeUndefined()
    // A home with spaces, quotes or `$` stays one literal word inside the shell's double quotes.
    for (const odd of ['/home/Ada Lovelace/.local/share/mousse/app/0.2.0', '/home/o"neil/$HOME/`x`/0.2.0']) {
      const next = retargetLauncher(full, odd)
      expect(launcherTarget(next)).toEqual({ directory: odd, exe: 'mousse' })
      expect(next).toContain('--cli "$@"')
    }
    expect(retargetLauncher(full, '/opt/a"b')).toContain('exec "/opt/a\\"b/squashfs-root/mousse"')
    expect(() => retargetLauncher(full, '/opt/a\nb')).toThrow(/unusual/)
  })

  it('reads the program a systemd unit starts, quoted or not', () => {
    expect(unitExecutable('[Service]\nExecStart=/home/u/.local/bin/mousse-cli service run --disable-gpu\n')).toBe('/home/u/.local/bin/mousse-cli')
    expect(unitExecutable('[Service]\nExecStart="/home/Ada Lovelace/.local/bin/mousse-cli" service run\n')).toBe('/home/Ada Lovelace/.local/bin/mousse-cli')
    expect(unitExecutable('[Service]\nExecStart=-/home/a\\x20b/100%%/mousse service run\n')).toBe('/home/a b/100%/mousse')
    expect(unitExecutable('[Service]\nExecStart=relative service run\n')).toBeUndefined()
  })
})
