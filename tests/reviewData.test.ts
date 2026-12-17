import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readWorkspaceAvailability } from '../src/renderer/components/review/reviewData'

describe('readWorkspaceAvailability', () => {
  const getStatus = vi.fn()

  beforeEach(() => {
    getStatus.mockReset()
    vi.stubGlobal('window', { mousse: { workspace: { getStatus } } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reports a ready worktree of its own', async () => {
    getStatus.mockResolvedValue({
      metadata: { lifecycle: 'ready' },
      execution: { lifecycle: 'ready', workspacePath: '/wt/thread', primaryPath: '/repo' }
    })
    expect(await readWorkspaceAvailability('t1')).toBe('own')
  })

  it.each([
    ['a thread that was never provisioned', { metadata: null, execution: { lifecycle: 'unprovisioned', workspacePath: '/repo', primaryPath: '/repo' } }],
    ['a workspace that needs recovery', { metadata: { lifecycle: 'degraded' }, execution: { lifecycle: 'degraded', workspacePath: '/wt/thread', primaryPath: '/repo' } }],
    ['a thread working in the primary checkout', { metadata: { lifecycle: 'ready' }, execution: { lifecycle: 'ready', workspacePath: '/repo', primaryPath: '/repo' } }]
  ])('reports shared for %s', async (_name, status) => {
    getStatus.mockResolvedValue(status)
    expect(await readWorkspaceAvailability('t1')).toBe('shared')
  })

  it('reports shared when the status cannot be read', async () => {
    getStatus.mockRejectedValue(new Error('daemon down'))
    expect(await readWorkspaceAvailability('t1')).toBe('shared')
  })
})
