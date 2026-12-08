import { describe, expect, it } from 'vitest'
import type { Thread } from '../src/shared/types'
import { findUnstartedThread, isThreadStarted } from '../src/shared/threadTitle'

function thread(
  id: string,
  updatedAt: string,
  patch: Partial<Thread> = {}
): Thread {
  return {
    id,
    name: 'New Chat',
    createdAt: updatedAt,
    updatedAt,
    order: 0,
    ...patch
  }
}

describe('new-chat draft selection', () => {
  it('keeps an empty active draft out of the sidebar', () => {
    expect(isThreadStarted(thread('draft', '2026-09-17T10:00:00.000Z'))).toBe(false)
  })

  it('restores the newest draft in the requested project context', () => {
    const threads = [
      thread('standalone', '2026-09-17T12:00:00.000Z'),
      thread('old-project-draft', '2026-09-17T10:00:00.000Z', { projectId: 'project-a' }),
      thread('new-project-draft', '2026-09-17T11:00:00.000Z', {
        projectId: 'project-a',
        modelOverride: { llmProvider: 'openai', model: 'gpt-test' }
      }),
      thread('started-project-chat', '2026-09-17T13:00:00.000Z', {
        projectId: 'project-a',
        startedAt: '2026-09-17T13:00:00.000Z'
      }),
      thread('other-project-draft', '2026-09-17T14:00:00.000Z', { projectId: 'project-b' })
    ]

    expect(findUnstartedThread(threads, 'project-a')?.id).toBe('new-project-draft')
    expect(findUnstartedThread(threads)?.id).toBe('standalone')
  })

  it('ignores archived drafts', () => {
    expect(findUnstartedThread([
      thread('archived', '2026-09-17T10:00:00.000Z', {
        archivedAt: '2026-09-17T11:00:00.000Z'
      })
    ])).toBeUndefined()
  })
})

describe('empty threads on another computer', () => {
  const remote = (patch: Record<string, unknown>) => ({ id: 'nod_a:r', name: 'New Thread', updatedAt: '2026-01-02T00:00:00Z', node: 'nod_a', ...patch })
  const local = (patch: Record<string, unknown>) => ({ id: 'l', name: 'New Thread', updatedAt: '2026-01-01T00:00:00Z', ...patch })

  it('are not the new chat of this computer, which starts here unless another is picked', () => {
    expect(findUnstartedThread([remote({})])).toBeUndefined()
    expect(findUnstartedThread([remote({}), local({})])?.id).toBe('l')
  })

  it('are not the new chat of a project of that computer either: it starts fresh there', () => {
    expect(findUnstartedThread([remote({ projectId: 'nod_a:p' })], 'nod_a:p')).toBeUndefined()
    expect(findUnstartedThread([remote({ projectId: 'nod_a:p' }), local({ projectId: 'p' })], 'nod_a:p')).toBeUndefined()
    expect(findUnstartedThread([remote({ projectId: 'nod_a:p' })], 'p')).toBeUndefined()
  })

  it('made here by that computer while its person types the first message, are not the new chat of this one', () => {
    const typedThere = local({ id: 'typed', projectId: 'p', startedFrom: { node: 'nod_a' }, updatedAt: '2026-01-03T00:00:00Z' })
    expect(findUnstartedThread([typedThere], 'p')).toBeUndefined()
    expect(findUnstartedThread([typedThere, local({ projectId: 'p' })], 'p')?.id).toBe('l')
  })
})
