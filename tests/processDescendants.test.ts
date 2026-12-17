import { afterEach, describe, expect, it, vi } from 'vitest'

const os = vi.hoisted(() => ({
  output: '10 1\n20 10\n30 20\n40 1\n',
  failed: false,
  list: vi.fn(),
  read: vi.fn(async (children: Array<{ pid: number; kind: string }>) => children.map((child) => ({ kind: child.kind, mb: child.pid === 30 ? null : 2 })))
}))
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => {
  os.list(...args.slice(0, 3))
  const done = args[3] as (error: Error | null, text: string) => void
  done(os.failed ? new Error('private path or command') : null, os.output)
} }))
vi.mock('../src/mms/diagnostics/processMemory', () => ({ readChildMemory: os.read }))
vi.mock('../src/mms/diagnostics/liveCounts', () => ({ liveChildProcesses: () => [{ pid: 10, kind: 'codex' }] }))
import { parseProcessParents, readChildTreeMemory } from '../src/mms/diagnostics/processDescendants'

const actualProcess = process
function platform(value: string) {
  vi.stubGlobal('process', new Proxy(actualProcess, { get: (target, key) => key === 'platform' ? value : Reflect.get(target, key) }))
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); os.failed = false; os.output = '10 1\n20 10\n30 20\n40 1\n' })

describe('on-demand process ancestry', () => {
  it('accepts only numeric PID/parent rows and caps the OS table', () => {
    expect(parseProcessParents(' PID PPID\n10 1\r\n 20 10 \n0 1\n3 -1\n4 1 /home/private/token\n9007199254740992 1')).toEqual({ parents: [{ pid: 10, ppid: 1 }, { pid: 20, ppid: 10 }], limited: false })
    const capped = parseProcessParents('10 1\n'.repeat(65_537))
    expect(capped.parents).toHaveLength(65_536)
    expect(capped.limited).toBe(true)
  })

  it.each(['linux', 'darwin', 'win32'])('reads descendants with one numeric ancestry listing on %s, preserving unavailable memory', async (target) => {
    platform(target)
    const result = await readChildTreeMemory([{ pid: 10, kind: 'codex' }])
    expect(result).toMatchObject({ discovery: 'complete', children: [
      { kind: 'codex', mb: 2, relationship: 'tracked' },
      { kind: 'codex', mb: 2, relationship: 'descendant' },
      { kind: 'codex', mb: null, relationship: 'descendant' }
    ] })
    expect(os.list).toHaveBeenCalledTimes(1)
    // Only ancestry fields, never process names, paths or command lines, are requested from the OS.
    const query = os.list.mock.calls[0][1].join(' ')
    if (target === 'win32') expect(query).toContain("'{0} {1}' -f $_.ProcessId, $_.ParentProcessId")
    else expect(query).toContain('pid=,ppid=')
    expect(query).not.toMatch(/CommandLine|ExecutablePath|args=|comm=/)
    expect(os.list.mock.calls[0][2]).toMatchObject({ timeout: 5_000, maxBuffer: 2 * 1024 * 1024 })
  })
})
