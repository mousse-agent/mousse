import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/cli/parseArgs'
import { runAgents } from '../src/cli/commands/agents'
import { openMms } from '../src/cli/mmsContext'

vi.mock('../src/cli/mmsContext', () => ({ openMms: vi.fn(), closeMmsContext: vi.fn(async () => undefined) }))

const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
afterEach(() => stdout.mockClear())

/** A daemon with the given threads; it records each method it is asked for. */
function daemon(threads: { id: string; archivedAt?: string }[]) {
  const methods: string[] = []
  const client = {
    request: vi.fn(async (method: string, params?: { threadId?: string }) => {
      methods.push(method)
      if (method === 'threads.list') return { threads }
      if (method === 'agents.list') return { agents: [{ id: `agent-of-${params?.threadId}`, cliType: 'claude', status: 'running', task: 'task' }] }
      throw new Error(`unexpected ${method}`)
    })
  }
  vi.mocked(openMms).mockResolvedValue({ homeDir: '', client: client as never })
  return { methods, client }
}

describe('agents list', () => {
  it('reads the named thread without listing every thread', async () => {
    const { methods, client } = daemon([{ id: 'a' }, { id: 'b' }])
    await runAgents(parseArgs(['--session', 'b', '--mode', 'json', 'agents', 'list']))
    expect(methods).toEqual(['agents.list'])
    expect(client.request).toHaveBeenCalledWith('agents.list', { threadId: 'b' })
  })

  it('without --session, uses the only open thread', async () => {
    const { methods, client } = daemon([{ id: 'a' }, { id: 'old', archivedAt: '2026-11-01T00:00:00.000Z' }])
    await runAgents(parseArgs(['--mode', 'json', 'agents', 'list']))
    expect(methods).toEqual(['threads.list', 'agents.list'])
    expect(client.request).toHaveBeenCalledWith('agents.list', { threadId: 'a' })
  })
})
