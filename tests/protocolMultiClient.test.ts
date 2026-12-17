import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'

/**
 * Several clients of one daemon: settings, scheduled jobs, skills and MCP
 * snapshots are daemon-owned and survive any single client disconnecting.
 */
describe('daemon protocol across clients', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string

  beforeEach(async () => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-protocol-clients-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
  })

  afterEach(async () => {
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  async function connect(type: 'gui' | 'cli' | 'test' = 'test'): Promise<LocalMmsClient> {
    const c = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: type })
    await c.connect()
    return c
  }

  it('a forced-queue send survives the sending client disconnecting', async () => {
    const gui = await connect('gui')
    const created = await gui.request<{ thread: { id: string } }>('threads.create', { name: 'fault-thread' })
    const threadId = created.thread.id
    await gui.request('orchestrator.send', { threadId, content: 'hello fault', source: 'gui', forceQueue: true })
    await gui.close()

    const cli = await connect('cli')
    const snap = await cli.request<{ messages: { content?: string }[]; queue: unknown[] }>('thread.snapshot', { threadId })
    const texts = (snap.messages ?? []).map((m) => m.content).join(' ')
    expect(texts.includes('hello fault') || (Array.isArray(snap.queue) && snap.queue.length > 0)).toBe(true)
    await cli.close()
  })

  it('health does not leak the owner token', async () => {
    const c = await connect()
    const health = await c.request<Record<string, unknown>>('health')
    expect(JSON.stringify(health)).not.toContain(ownerToken)
    await c.close()
  })
})
