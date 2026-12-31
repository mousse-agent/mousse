/**
 * Setups that crash or are undone. In a file of its own so it runs beside `bootstrap.test.ts`: each test starts many
 * programs, which takes Windows about a second a test.
 */
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { sshApprovalsPath } from '../../../src/mms/net/transports/ssh'
import { bed, finish, probed } from './bed'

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

describe('crashes and retries are recoverable from the journal', () => {
  /** A bootstrap whose `fault` hook throws once at `point`: the process "dies" there. */
  async function crashAt(point: string, overrides = {}) {
    const b = await make(overrides)
    let armed = true
    let crash!: () => void
    const crashed = new Promise<void>((resolve) => {
      crash = resolve
    })
    const first = b.make({
      fault: (name) => {
        if (armed && name === point) {
          armed = false
          crash()
          throw new Error('crash')
        }
      }
    })
    const check = await first.check('box')
    await first.trust({ host: 'box', fingerprint: check.hostKey!.fingerprint })
    await first.check('box')
    const { id } = await first.begin({ host: 'box', name: 'x' })
    // A crash leaves the manifest `running` on disk and writes nothing more.
    await crashed
    const text = JSON.parse(await readFile(join(b.profileDir, 'net', 'ssh', `${id}.json`), 'utf8'))
    return { b, id: id!, text }
  }

  it('install: a crash after the remote change leaves a pending step that retry reconciles without downloading again', async () => {
    const { b, id, text } = await crashAt('install.afterEffect')
    expect(text.phase).toBe('running')
    expect(text.steps.find((step: any) => step.step === 'install')).toMatchObject({
      state: 'pending',
      resource: expect.stringContaining('.local/bin/mousse-cli')
    })
    const ssh = b.make()
    await ssh.start()
    expect((await ssh.status(id)).phase).toBe('interrupted')
    await ssh.check('box')
    const fetchesBefore = (await b.steps()).filter((step) => step === 'install-fetch').length
    await ssh.retry(id)
    expect((await finish(ssh, id)).phase).toBe('done')
    expect((await b.steps()).filter((step) => step === 'install-fetch').length).toBe(fetchesBefore)
  })

  it('join: retry recovers the admitted node by invite id and issues no second invitation', async () => {
    const { b, id } = await crashAt('join.afterEffect')
    expect(b.stub.invites).toHaveLength(1)
    // Another device with the same display name must not be mistaken for the one this invite admitted.
    const ssh = b.make()
    await ssh.start()
    await ssh.retry(id)
    expect((await finish(ssh, id)).phase).toBe('done')
    expect(b.stub.invites).toHaveLength(1)
    expect((await ssh.status(id)).node).toBe((await b.host()).node)
    const undone = await ssh.undo(id)
    expect(undone.ok).toBe(true)
    expect(b.stub.revokedNodes).toEqual([(await b.host()).node])
  })

  it('a lost join reply is recognised from the invitation row', async () => {
    const b = await make({ dropJoinReply: true })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    expect((await finish(ssh, id!)).phase).toBe('done')
    expect(b.stub.invites).toHaveLength(1)
    expect((await ssh.status(id!)).node).toBe((await b.host()).node)
  })

  it('a consumed row that disagrees with the host stays interrupted and revokes nothing', async () => {
    const b = await make({ dropJoinReply: true })
    const { ssh } = await probed(b)
    const stranger = ('nod_' + 'z'.repeat(26)) as NodeId
    const original = b.stub.host.inviteOutcome
    b.stub.host.inviteOutcome = (invite) => {
      const real = original(invite)
      return real.state === 'consumed' ? { ...real, node: stranger } : real
    }
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    const status = await finish(ssh, id!)
    expect(status.phase).toBe('interrupted')
    expect(status.node).toBeUndefined()
    // The invitation did admit a device, so Undo never says nothing was added: it reports the
    // contradiction, revokes nothing on its own and keeps the record.
    const undone = await ssh.undo(id!)
    expect(b.stub.revokedNodes).toEqual([])
    expect(undone.ok).toBe(false)
    expect(
      undone.report.some((item) => item.result === 'left' && item.detail.includes(stranger))
    ).toBe(true)
    expect(undone.report.some((item) => /No device was added|never used/.test(item.detail))).toBe(
      false
    )
    expect((await ssh.list()).records).toHaveLength(1)
  })

  it('undo right after a join crash revokes the admitted device, without any retry', async () => {
    const { b, id } = await crashAt('join.afterRemote')
    const ssh = b.make()
    await ssh.start()
    // The crash left the manifest with the invitation id and no node.
    const text = JSON.parse(await readFile(join(b.profileDir, 'net', 'ssh', `${id}.json`), 'utf8'))
    expect(text.node).toBeUndefined()
    expect(text.inviteIds).toHaveLength(1)
    const node = (await b.host()).node as NodeId
    const undone = await ssh.undo(id)
    expect(b.stub.revokedNodes).toEqual([node])
    expect(
      undone.report.some((item) => item.step.includes('Join') && item.result === 'undone')
    ).toBe(true)
    expect(undone.ok).toBe(true)
    expect((await ssh.list()).records).toEqual([])
  })

  it('undo after a cancelled join revokes the invitation still in flight', async () => {
    const b = await make({ hangOn: 'join' })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    for (let i = 0; i < 400 && !(await b.steps()).includes('join'); i++)
      await new Promise((resolve) => setTimeout(resolve, 25))
    expect((await ssh.cancel(id!)).phase).toBe('cancelled')
    const undone = await ssh.undo(id!)
    expect(b.stub.revokedInvites).toEqual([b.stub.invites[0]!.id])
    expect(undone.report.some((item) => /unused invitation was revoked/.test(item.detail))).toBe(
      true
    )
    expect(b.stub.revokedNodes).toEqual([])
  })

  it('takes the node id from the invitation row, and stops when the machine names another device', async () => {
    const stranger = ('nod_' + 'y'.repeat(26)) as NodeId
    const b = await make({ reportNode: stranger })
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    const status = await finish(ssh, id!)
    expect(status.phase).toBe('interrupted')
    expect(status.error).toMatch(/different device/)
    // No approval for the machine's claim, and nothing adopted.
    expect(existsSync(sshApprovalsPath(b.profileDir))).toBe(false)
    expect(b.stub.adopted).toEqual([])
    expect(await b.steps()).not.toContain('addon-configure')
    // Undo revokes what the invitation admitted (the real node), never the claimed one.
    const real = (await b.host()).node as NodeId
    await ssh.undo(id!)
    expect(b.stub.revokedNodes).not.toContain(stranger)
    expect(b.stub.revokedNodes).toEqual([real])
  })

  it('a join that printed a node while this computer saw no admission is not trusted', async () => {
    const b = await make()
    const { ssh } = await probed(b)
    b.stub.host.inviteOutcome = () => ({ state: 'active' })
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    const status = await finish(ssh, id!)
    expect(status.phase).toBe('interrupted')
    expect(existsSync(sshApprovalsPath(b.profileDir))).toBe(false)
    expect(b.stub.revokedInvites).toHaveLength(1)
  })

  it('service: a crash after the unit was installed is reconciled from the host', async () => {
    const { b, id } = await crashAt('service.afterEffect')
    const ssh = b.make()
    await ssh.start()
    await ssh.check('box')
    await ssh.retry(id)
    expect((await finish(ssh, id)).phase).toBe('done')
    expect((await b.steps()).filter((step) => step === 'service-install')).toHaveLength(1)
  })

  it('approval: a crash after the approval was written still ends with the node open', async () => {
    const { b, id } = await crashAt('approval.afterApproval')
    const ssh = b.make()
    await ssh.start()
    await ssh.retry(id)
    expect((await finish(ssh, id)).phase).toBe('done')
    expect(b.stub.invites).toHaveLength(1)
  })
})

describe('undo compares the launcher, the unit and linger with what setup wrote', () => {
  async function setUp(overrides = {}) {
    const b = await make(overrides)
    const { ssh } = await probed(b)
    const { id } = await ssh.begin({ host: 'box', name: 'x' })
    expect((await finish(ssh, id!)).phase).toBe('done')
    return { b, ssh, id: id! }
  }

  it('leaves a wrapper that was edited with its marker kept, and the service and install with it', async () => {
    const { b, ssh, id } = await setUp()
    const before = (await b.host()).launcher as string
    await b.patch({ launcher: before + 'echo added by the user\n' })
    const result = await ssh.undo(id)
    expect(result.ok).toBe(false)
    expect(result.report.filter((item) => item.result === 'left')).toHaveLength(2)
    const host = await b.host()
    expect(host.launcher).toContain('added by the user')
    expect(host.serviceInstalled).toBe(true)
    expect(host.removedInstall).toBeUndefined()
    expect(await b.steps()).not.toContain('service-uninstall')
    expect((await ssh.list()).records).toHaveLength(1)
  })

  it('turns linger off again only when this setup turned it on', async () => {
    const { b, ssh, id } = await setUp()
    expect((await b.host()).linger).toBe('yes')
    const result = await ssh.undo(id)
    expect(result.ok).toBe(true)
    expect((await b.host()).linger).toBe('no')
    expect(result.report.some((item) => /Lingering was turned off/.test(item.detail))).toBe(true)
  })
})
