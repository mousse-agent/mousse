/**
 * A Mousse with no desktop app installs update requests itself: from another computer, Update everywhere or the
 * command line, through the same hub as the desktop app, which takes over whenever it registers.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { settleInterruptedSwitch } from '../../src/mms/updates/selfInstall'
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
    expect(installer.activate).toHaveBeenCalledWith('0.2.0', 'update')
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

  it('rolls back only to the version this computer kept, and only through its own installer', async () => {
    const { hub, agent, installer, handoffs, asker } = setup()
    // No installer of its own (a desktop app that has no kept version): a Roll back request is refused.
    hub.attach('gui-connection')
    expect(hub.prepare(asker, '0.0.9', undefined, { rollback: true })).toMatchObject({ phase: 'failed', error: 'version_unavailable' })
    hub.detach('gui-connection')
    agent.start()
    // Any older version but the kept one is refused, so no computer can downgrade another.
    const other = hub.prepare(asker, '0.0.5', undefined, { rollback: true })
    await flush()
    expect(hub.status('laptop', other.job)).toMatchObject({ phase: 'failed', error: 'version_unavailable', detail: expect.stringContaining('0.0.9') })
    const { job } = hub.prepare(asker, '0.0.9', undefined, { rollback: true })
    await flush()
    expect(hub.status('laptop', job).phase).toBe('ready')
    expect(installer.prepare).not.toHaveBeenCalled()
    hub.install('laptop', job, 0)
    await flush()
    expect(installer.activate).toHaveBeenCalledWith('0.0.9', 'rollback')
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

describe('a switch left in the journal', () => {
  it('is settled by the service only once no handoff runs for it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-journal-'))
    try {
      const installer = { current: '0.2.0', root, switchesAtActivate: false, lock: () => () => undefined } as unknown as BaseInstaller
      const pending = { kind: 'update' as const, from: '0.1.0', to: '0.2.0', at: 0 }
      // Its handoff (here: this test's parent process) still runs: it settles the switch itself, with the reason.
      writeJournal(root, { pending: { ...pending, handoff: process.ppid } })
      await settleInterruptedSwitch(installer, 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      // Too recent to be left over.
      writeJournal(root, { pending: { ...pending, at: 9_500 } })
      await settleInterruptedSwitch(installer, 1_000, 10_000)
      expect(readJournal(root).pending).toBeDefined()
      // Long gone, and the version it switched to runs: done, and the one before is kept for Roll back.
      writeJournal(root, { pending })
      await settleInterruptedSwitch(installer, 1_000, 10_000)
      expect(readJournal(root)).toMatchObject({ previous: '0.1.0', last: { result: 'updated', from: '0.1.0', to: '0.2.0' } })
      expect(readJournal(root).pending).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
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

  it('keeps --cli for the full package, and refuses a file that is not a Mousse launcher or an unusual path', () => {
    const full = '#!/bin/sh\n# mousse-managed manual\nexec "/opt/mousse/0.1.0/squashfs-root/mousse" --cli "$@"\n'
    expect(retargetLauncher(full, '/opt/mousse/0.2.0')).toContain('exec "/opt/mousse/0.2.0/squashfs-root/mousse" --cli "$@"')
    expect(launcherTarget('#!/bin/sh\nexec "/opt/mousse/0.1.0/squashfs-root/mousse-cli" "$@"\n')).toBeUndefined()
    expect(() => retargetLauncher(full, '/opt/mousse/0.2.0"; rm -rf ~; "')).toThrow(/unusual/)
  })

  it('reads the program a systemd unit starts', () => {
    expect(unitExecutable('[Service]\nExecStart=/home/u/.local/bin/mousse-cli service run --disable-gpu\n')).toBe('/home/u/.local/bin/mousse-cli')
    expect(unitExecutable('[Service]\nExecStart=relative service run\n')).toBeUndefined()
  })
})
