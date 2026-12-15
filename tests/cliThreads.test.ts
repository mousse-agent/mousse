/** `mousse-cli threads get <thread>`: a reference, its link or an id here, read through the service. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/cli/parseArgs'
import { runThreads } from '../src/cli/commands/threads'
import { openMms } from '../src/cli/mmsContext'

vi.mock('../src/cli/mmsContext', () => ({ openMms: vi.fn(), closeMmsContext: vi.fn(async () => undefined) }))

const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
afterEach(() => stdout.mockClear())
const REF = `cmp_${'a'.repeat(26)}:thread-1`

function daemon(answer: (params: { threadId: string }) => unknown) {
  const request = vi.fn(async (_method: string, params: { threadId: string }) => answer(params))
  vi.mocked(openMms).mockResolvedValue({ homeDir: '', client: { request } as never })
  return request
}

describe('threads get', () => {
  it('reads a thread by its reference, or by its link', async () => {
    const request = daemon(({ threadId }) => ({ thread: { id: 'thread-1', name: `read ${threadId}` } }))
    await runThreads(parseArgs(['--mode', 'json', 'threads', 'get', REF]))
    await runThreads(parseArgs(['--mode', 'json', 'threads', 'get', `mousse://thread/${REF}`]))
    expect(request.mock.calls).toEqual([['threads.get', { threadId: REF }], ['threads.get', { threadId: REF }]])
    expect(String(stdout.mock.calls[0]?.[0])).toContain(`read ${REF}`)
  })

  it('says why a reference can’t be opened', async () => {
    daemon(() => { throw Object.assign(new Error("This is on a computer this device isn't connected to."), { code: 'unknown_computer' }) })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit') }) as never)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      await expect(runThreads(parseArgs(['threads', 'get', REF]))).rejects.toThrow('exit')
      expect(stderr.mock.calls.map(([text]) => String(text)).join('')).toContain("This is on a computer this device isn't connected to.")
    } finally {
      exit.mockRestore()
      stderr.mockRestore()
    }
  })
})
