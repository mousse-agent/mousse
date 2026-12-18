import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { closeAcpConnection, type AcpLaunchRequest } from '../../src/mms/harness/acp/connection'
import { shareAntigravityTurns } from '../../src/mms/harness/acp/presets/antigravity/shared'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'

const session = methods.agent.session
function fixture(version = '1.6.0', close = true, failure?: 'reject' | 'hang') {
  let key = 'account-1'
  let starts = 0
  const stopped: string[] = []
  const fake = inProcessAgent(app => {
    app.onRequest(methods.agent.initialize, () => {
      starts++
      return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'agy', version }, agentCapabilities: close ? { sessionCapabilities: { close: {} } } : {}, authMethods: [] }
    }).onRequest(session.new, async c => {
      const sessionId = c.params.cwd
      await c.client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } })
      return { sessionId }
    }).onRequest(session.resume, async c => {
      await c.client.notify(methods.client.session.update, { sessionId: c.params.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } })
      return {}
    }).onRequest(session.prompt, async c => {
      const sessionId = c.params.sessionId
      const file = await c.client.request(methods.client.fs.readTextFile, { sessionId, path: '/sample' })
      await c.client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: file.content } } })
      return { stopReason: 'end_turn' as const }
    }).onRequest(session.close, c => {
      if (failure === 'reject') throw new Error('Close refused')
      if (failure === 'hang') return new Promise<never>(() => {})
      stopped.push(c.params.sessionId)
      return {}
    })
  })
  const connect = shareAntigravityTurns(fake.connect, () => key)
  async function open(id: string, options: Partial<AcpLaunchRequest> = {}, resume = false) {
    const updates = vi.fn()
    const exit = vi.fn()
    const active = connect({
      purpose: 'turn', ...options, onExit: exit,
      handlers: {
        requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: id } }),
        readTextFile: async () => ({ content: id })
      }
    })
    active.onUpdate = updates
    const agent = active.connection.agent
    await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    if (resume) await agent.request(session.resume, { sessionId: id, cwd: id, mcpServers: [] })
    else await agent.request(session.new, { cwd: id, mcpServers: [] })
    return { active, updates, exit, prompt: () => agent.request(session.prompt, { sessionId: id, prompt: [] }) }
  }
  return { open, stopped, connections: fake.connections, starts: () => starts, change: () => { key = 'next-generation' } }
}

describe('two Antigravity chats sharing an agent', () => {
  it.each([false, true])('routes early updates, concurrent reads and approvals to their owner (resume %s)', async resume => {
    const f = fixture()
    const a = await f.open('/a')
    const b = await f.open('/b', {}, resume)
    expect(f.starts()).toBe(1)
    await Promise.all([a.prompt(), b.prompt()])
    for (const [chat, id] of [[a, '/a'], [b, '/b']] as const) {
      expect(chat.updates.mock.calls.map(call => call[1])).toEqual([id, id])
      expect(chat.updates.mock.calls[1][0].content.text).toBe(id)
    }
    const { handlers } = f.connections[0].request
    const approve = (sessionId: string) => handlers.requestPermission({ sessionId, options: [], toolCall: { toolCallId: 'test' } })
    expect(await approve('/b')).toMatchObject({ outcome: { optionId: '/b' } })
    expect(await approve('/unknown')).toEqual({ outcome: { outcome: 'cancelled' } })
    await expect(a.active.connection.agent.notify(session.cancel, { sessionId: '/b' })).rejects.toThrow()
    closeAcpConnection(a.active)
    await b.prompt()
    expect(f.stopped).toEqual(['/a'])
    expect(await approve('/a')).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(f.connections[0].killed).toBe(false)
    closeAcpConnection(b.active)
    expect(f.connections[0].killed).toBe(true)
  })

  it('rejects a stopped prompt while its sibling continues and ignores late messages', async () => {
    const f = fixture()
    const a = await f.open('/a')
    const b = await f.open('/b')
    const pending = a.prompt()
    closeAcpConnection(a.active)
    await expect(pending).rejects.toThrow()
    f.connections[0].connection.onUpdate?.({ sessionUpdate: 'agent_message_chunk' }, '/a')
    await b.prompt()
    expect(b.updates.mock.calls.map(call => call[1])).toEqual(['/b', '/b'])
    expect(a.updates).toHaveBeenCalledTimes(1)
    closeAcpConnection(b.active)
  })

  it.each(['reject', 'hang'] as const)('ends the process if session close fails (%s)', async failure => {
    const f = fixture('1.6.0', true, failure)
    const a = await f.open('/a')
    const b = await f.open('/b')
    vi.useFakeTimers()
    try {
      closeAcpConnection(a.active)
      await vi.advanceTimersByTimeAsync(3000)
      expect(f.connections[0].killed).toBe(true)
      expect(b.active.connection.signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
      closeAcpConnection(b.active)
    }
  })

  it('disconnects both on transport loss and opens the next chat on a fresh process', async () => {
    const f = fixture()
    const a = await f.open('/a')
    const b = await f.open('/b')
    f.connections[0].connection.child.kill()
    for (const chat of [a, b]) {
      expect(chat.active.connection.signal.aborted).toBe(true)
      expect(chat.exit).toHaveBeenCalledTimes(1)
    }
    const next = await f.open('/c')
    await next.prompt()
    expect(f.starts()).toBe(2)
    closeAcpConnection(next.active)
  })

  it('keeps bots, helper calls, changed launches and a third chat off a pair', async () => {
    const f = fixture()
    const chats = [await f.open('/a'), await f.open('/bot', { bot: true }), await f.open('/model', { purpose: 'models' }), await f.open('/b'), await f.open('/c')]
    expect(f.connections).toHaveLength(4)
    f.change()
    chats.push(await f.open('/d'))
    expect(f.connections).toHaveLength(5)
    for (const chat of chats) closeAcpConnection(chat.active)
  })

  it.each([['1.5.20', true], ['1.6.0', false]] as const)('keeps unsupported servers separate (%s, close %s)', async (version, close) => {
    const f = fixture(version, close)
    const a = await f.open('/a')
    const b = await f.open('/b')
    expect(f.connections).toHaveLength(2)
    closeAcpConnection(a.active)
    closeAcpConnection(b.active)
  })
})
