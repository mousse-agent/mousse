/**
 * What a routed call changes on this computer reaches the windows of this computer: the protocol server
 * pushes an event a routed handler raised to its subscribers, and reports a sequence from its own ring.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { MmsThreadSource } from '../../../../src/mms/bridge/remote/MmsThreadSource'
import { liveFileWatchers } from '../../../../src/mms/diagnostics/liveCounts'
import { LocalMmsClient } from '../../../../src/mms/protocol/client'
import { MmsProtocolServer } from '../../../../src/mms/protocol/server'

describe('events raised by a routed call', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-routed-events-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui' })
    await client.connect()
  })

  afterEach(async () => {
    await client.close().catch(() => undefined)
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it("reach a window's subscription in order, with the sequence the routed call reports", async () => {
    const seen: Array<{ type: string; threadId?: string; sequence: number }> = []
    client.onEvent((event) =>
      seen.push({ type: event.type, threadId: event.threadId, sequence: event.sequence })
    )
    await client.subscribe(0)
    expect(mms.protocolSequence()).toBeGreaterThanOrEqual(0)

    mms.events.emit({
      channel: 'protocol:event',
      data: { type: 'actions.updated', data: { threadId: 't-1' }, threadId: 't-1' }
    })
    mms.events.emit({
      channel: 'protocol:event',
      data: { type: 'workspace.updated', data: { threadId: 't-1' }, threadId: 't-1' }
    })
    await vi.waitFor(() =>
      expect(seen.filter((event) => event.threadId === 't-1').map((event) => event.type)).toEqual([
        'actions.updated',
        'workspace.updated'
      ])
    )
    const [first, second] = seen.filter((event) => event.threadId === 't-1')
    expect(second!.sequence).toBe(first!.sequence + 1)
    expect(mms.protocolSequence()).toBe(second!.sequence)
  }, 60_000)

  it('says a file changed to the window that follows its folder and to the computer that follows its thread', async () => {
    const project = join(home, 'project')
    mkdirSync(project)
    execFileSync('git', ['init', '-q'], { cwd: project })
    const { id: projectId } = mms.projects.openProject(project)
    const thread = mms.threads.createThread('Followed', projectId, project, { worktreeEnabled: false })
    const before = liveFileWatchers()
    const window: unknown[] = []
    client.onEvent((event) => { if (event.type === 'files.changed') window.push(event.data) })
    await client.subscribe(0)
    await client.request('files.follow', { folders: [{ projectId, files: true }, { root: project, paths: ['.', 'src'] }] })
    writeFileSync(join(project, 'one.txt'), 'made by a terminal')
    await vi.waitFor(() => expect(window).toContainEqual({ projectId, changed: ['files'] }))
    await vi.waitFor(() => expect(window).toContainEqual({ root: project, changed: ['files'] }))
    await expect(client.request('files.follow', { folders: [{ projectId, threadId: thread.id }] })).rejects.toMatchObject({ code: 'invalid_params' })

    const computer: unknown[] = []
    const source = new MmsThreadSource(mms, undefined, { private: { limit: () => 'full' } } as never)
    const stop = source.onThread(thread.id, (event) => computer.push(event))
    await client.request('files.follow', { folders: [] })
    await vi.waitFor(() => {
      writeFileSync(join(project, 'two.txt'), String(Date.now()))
      expect(JSON.stringify(computer)).toContain('files.changed')
    }, { interval: 300, timeout: 10_000 })
    stop()
    await vi.waitFor(() => expect(liveFileWatchers()).toBe(before))
  }, 60_000)

  it('cannot be claimed by a client: a hello that says it is a bridge connection is refused', async () => {
    const claimed = new LocalMmsClient({
      homeDir: home,
      ownerToken: mms.getOwnerLease()!.owner.token,
      endpoint: server.endpoint!,
      clientType: 'bridge' as never
    })
    await expect(claimed.connect()).rejects.toBeTruthy()
    await claimed.close().catch(() => undefined)
  }, 60_000)
})
