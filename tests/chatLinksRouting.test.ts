import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../src/shared/types'
import { useAppStore } from '../src/renderer/stores/appStore'
import { openProjectReference } from '../src/renderer/utils/chatLinks'

const original = { id: 'original', projectId: 'project-a' } as Thread
const referenced = { id: 'referenced', projectId: 'project-b' } as Thread

function setup() {
  const api = {
    projects: { listThreads: vi.fn(async () => [] as Thread[]) },
    threads: {
      create: vi.fn(async () => referenced),
      select: vi.fn(async () => {})
    }
  }
  vi.stubGlobal('window', { mousse: api })
  return api
}

beforeEach(() => {
  useAppStore.setState({ profileId: 'one', activeThreadId: original.id, threads: [original], mainView: 'browser', mainAreaOpen: false, messages: [] })
})

describe('project reference routing', () => {









  it('does not activate a created draft after the profile changes', async () => {
    const api = setup()
    api.threads.create.mockImplementation(async () => {
      useAppStore.setState({ profileId: 'two', threads: [] })
      return referenced
    })
    await openProjectReference('project-b')
    expect(api.threads.select).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ profileId: 'two', threads: [], mainView: 'browser', mainAreaOpen: false })
  })


})
