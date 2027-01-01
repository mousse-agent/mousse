/**
 * Setups that run to their end or are cancelled, and their undo. In a file of its own so it runs beside
 * `bootstrap.test.ts`, as `bootstrapRecovery.test.ts` does.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { sshApprovalsPath } from '../../../src/mms/net/transports/ssh'
import { validDeviceName } from '../../../src/mms/net/ssh/bootstrap'
import { bed, fingerprint, finish, KEY_A, probed, type Bed } from './bed'

const fixtures = vi.hoisted(() => ({ binaries: new Set<string>() }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: ((...input: unknown[]) => {
      if (process.platform === 'win32' && fixtures.binaries.has(input[0] as string))
        return Reflect.apply(actual.spawn, undefined, [
          process.execPath,
          [input[0], ...(input[1] as string[])],
          ...input.slice(2)
        ])
      return Reflect.apply(actual.spawn, undefined, input)
    }) as typeof actual.spawn
  }
})

const cleanup: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  fixtures.binaries.clear()
})
const make = (overrides = {}, config?: string[]) =>
  bed(cleanup, fixtures.binaries, overrides, config)

const approvals = async (b: Bed) =>
  JSON.parse(await readFile(sshApprovalsPath(b.profileDir), 'utf8')) as Record<string, any>
const runs = async (b: Bed) => (await b.calls()).filter((call) => call.kind === 'run')

describe('setup', () => {
  it('runs the steps in order through the absolute launcher and writes the approval itself', async () => {
    const b = await make()
    // The invitation id is on disk before the fake ssh receives the invitation text.
    let manifestInviteId: string | undefined
    b.stub.onListener = async () => {
      const dirName = join(b.profileDir, 'net', 'ssh')
      const { readdir } = await import('node:fs/promises')
      const [file] = (await readdir(dirName)).filter(
        (name) => name.endsWith('.json') && name !== 'approvals.json'
      )
      manifestInviteId = JSON.parse(await readFile(join(dirName, file!), 'utf8')).inviteId
    }
    const { ssh } = await probed(b)
    const name = "it's; $(touch pwned) `id` here"
    const begun = await ssh.begin({ host: 'box', name })
    expect(begun.id).toBeTruthy()
    const status = await finish(ssh, begun.id!)
    expect(status, status.error).toMatchObject({ phase: 'done', recoverable: false })
    expect(manifestInviteId).toBe(b.stub.invites[0]!.id)

    const steps = await runs(b)
    const order = steps.map((call) => call.step)
    expect(order.filter((step) => !['probe', 'service-status'].includes(step))).toEqual([
      'install-fetch',
      'install-verify',
      'check-libs',
      'install-launcher',
      'service-install',
      'cat-file',
      'linger-enable',
      'join',
      'net-status',
      'transports',
      'addon-configure',
      'routes'
    ])
    expect(order).not.toContain('service-start')
    // `net init` never runs: it would make the host its own authority.
    expect(
      steps.some((call) => call.script.includes('net init') || call.cli.includes('init'))
    ).toBe(false)
    const host = await b.host()
    expect(host.launcher).toContain('ELECTRON_DISABLE_SANDBOX=1')
    expect(host.launcher).toMatch(/^# mousse-managed ssh_/m)
    expect(host.serviceInstalled).toBe(true)
    // The invitation is on stdin: not in any argv, and no invite file.
    const joinCall = steps.find((call) => call.step === 'join')!
    expect(joinCall.args.join(' ')).not.toContain('mj1_')
    expect(joinCall.script).not.toContain('invite-file')
    expect(joinCall.cli).toEqual(expect.arrayContaining(['bridge', 'join', '--name', name]))
    expect(joinCall.args).toContain('ExitOnForwardFailure=yes')
    expect(joinCall.args).not.toContain('ClearAllForwardings=yes')
    expect(host.joinedAs).toBe(name)
    expect(String(host.joinedVia)).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/mousse-net$/)
    // The ssh add-on settings go through a private temporary file.
    expect(host.settingsViaFile).toBe(true)
    expect(host.transports).toEqual([
      { id: 'ssh', enabled: true, settings: { endpoint: 'box', port: expect.any(Number) } }
    ])
    // The approval is written by this computer, with the fingerprint, and the host's routes adopted.
    expect((await approvals(b))[host.node as string]).toMatchObject({
      endpoint: 'box',
      fingerprint: fingerprint(KEY_A)
    })
    expect(b.stub.adopted).toEqual([host.node])
    // The enrollment listener was closed and nothing else was opened.
    expect(b.stub.listeners).toBe(1)
    expect(b.stub.closed).toBe(1)
    // Every remote script was one `exec /bin/sh -c` word with no backslash.
    for (const call of steps) {
      const command = call.args[call.args.length - 1] as string
      expect(command.startsWith('exec /bin/sh -c ')).toBe(true)
      expect(command).not.toContain('\\')
    }
  })

  it('rejects a name with a backslash or a control character before any spawn', async () => {
    const b = await make()
    const { ssh } = await probed(b)
    const before = (await b.calls()).length
    // A leading dash would be read as a flag by the machine's own CLI parser (`--home=/tmp/x`).
    for (const name of ['a\\b', 'line\nbreak', ' padded', '', '--home=/tmp/x', '-h']) {
      expect(validDeviceName(name)).toBe(false)
      expect((await ssh.begin({ host: 'box', name })).error).toBeTruthy()
    }
    expect((await b.calls()).length).toBe(before)
  })

  it('aborts on a checksum mismatch before the service is installed', async () => {
    const b = await make({ badChecksum: true })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    const status = await finish(ssh, id!)
    expect(status.phase).toBe('failed')
    expect(status.recoverable).toBe(true)
    expect(await b.steps()).not.toContain('service-install')
  })

  it('cancel kills the active command and runs no further step', async () => {
    const b = await make({ hangOn: 'service-install' })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    for (let i = 0; i < 400 && !(await b.steps()).includes('service-install'); i++)
      await new Promise((resolve) => setTimeout(resolve, 25))
    const status = await ssh.cancel(id!)
    expect(status.phase).toBe('cancelled')
    expect(status.recoverable).toBe(true)
    expect(status.steps.find((step) => step.step === 'service')?.state).toBe('unknown')
    expect(await b.steps()).not.toContain('join')
  })

  it('an external running daemon gets only join, add-on and approval; undo restores its previous ssh settings', async () => {
    const before = { id: 'ssh', enabled: true, settings: { endpoint: 'old', port: 41000 } }
    const b = await make({
      externalCli: '/opt/m/mousse-cli',
      serviceInstalled: true,
      running: true,
      transports: [before]
    })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    expect((await finish(ssh, id!)).phase).toBe('done')
    const order = (await b.steps()).filter((step) => step !== 'probe')
    expect(order).not.toContain('install-fetch')
    expect(order).not.toContain('service-install')
    expect(order).not.toContain('service-uninstall')
    const undone = await ssh.undo(id!)
    expect(undone.ok).toBe(true)
    expect((await b.host()).transports).toEqual([before])
    // Mousse did not install it, so it is never stopped or uninstalled.
    expect(await b.steps()).not.toContain('service-uninstall')
    expect((await b.host()).serviceInstalled).toBe(true)
  })
})

describe('undo', () => {
  it('reverses what setup journaled, revokes the node, and leaves a rewritten launcher alone', async () => {
    const b = await make()
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    await finish(ssh, id!)
    const node = (await b.host()).node as NodeId
    const result = await ssh.undo(id!)
    expect(result.ok).toBe(true)
    expect(result.report.map((item) => item.result)).not.toContain('left')
    expect(result.commands.join('\n')).toContain('rm -rf ~/.mousse')
    const host = await b.host()
    expect(host.launcher).toBeUndefined()
    expect(host.serviceInstalled).toBe(false)
    expect(host.removedInstall).toBe(true)
    expect(host.transports).toEqual([{ id: 'ssh', enabled: false, settings: expect.any(Object) }])
    expect(b.stub.revokedNodes).toEqual([node])
    expect(await approvals(b)).toEqual({})
    expect((await ssh.list()).records).toEqual([])
    // No other record uses the host name, so its known_hosts line is dropped.
    expect(await readFile(b.mousseKnownHosts, 'utf8')).toBe('')
  })

  it('reports a launcher the user changed and keeps the record', async () => {
    const b = await make()
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    await finish(ssh, id!)
    await b.patch({ launcher: '#!/bin/sh\nexport ELECTRON_DISABLE_SANDBOX=1\necho mine\n' })
    const result = await ssh.undo(id!)
    expect(result.ok).toBe(false)
    expect(result.report.find((item) => item.result === 'left')?.detail).toMatch(
      /launcher was changed/
    )
    expect((await b.host()).launcher).toContain('mine')
    expect((await ssh.list()).records).toHaveLength(1)
  })
})

describe('one operation at a time, and serialized writes', () => {
  it('accepts exactly one of two setups started together', async () => {
    const b = await make()
    const { ssh } = await probed(b)
    const results = await Promise.all([
      ssh.begin({ host: 'box', name: 'one' }),
      ssh.begin({ host: 'box', name: 'two' })
    ])
    expect(results.filter((result) => result.id)).toHaveLength(1)
    expect(results.filter((result) => result.error)).toHaveLength(1)
    const accepted = results.find((result) => result.id)!
    expect((await finish(ssh, accepted.id!)).phase).toBe('done')
    expect((await ssh.list()).records).toHaveLength(1)
    expect(b.stub.invites).toHaveLength(1)
  })

  it('refuses a retry or an undo while a setup is running', async () => {
    const b = await make({ hangOn: 'service-install' })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    await expect(ssh.undo(id!)).rejects.toMatchObject({ code: 'conflict' })
    await expect(ssh.retry(id!)).rejects.toMatchObject({ code: 'conflict' })
    await ssh.cancel(id!)
  })

  it('keeps both approvals when two are written together', async () => {
    const b = await make()
    const first = ('nod_' + 'a'.repeat(26)) as NodeId,
      second = ('nod_' + 'b'.repeat(26)) as NodeId
    b.stub.known.add(first)
    b.stub.known.add(second)
    const ssh = b.make()
    const check = await ssh.approve(first, 'box')
    await ssh.trust({ host: 'box', fingerprint: check.hostKey!.fingerprint })
    const results = await Promise.all([ssh.approve(first, 'box'), ssh.approve(second, 'box')])
    expect(results.every((result) => result.approved)).toBe(true)
    expect(Object.keys(await approvals(b)).sort()).toEqual([first, second])
  })
})
