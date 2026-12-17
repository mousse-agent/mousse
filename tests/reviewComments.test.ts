import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createReviewComment, type ChatReference } from '../src/shared/chatReferences'
import { commentsForFile } from '../src/renderer/components/review/reviewComments'
import { useAppStore } from '../src/renderer/stores/appStore'
import { useChangesStore } from '../src/renderer/stores/changesStore'

// The composer pulls in the microphone worklet, which needs browser audio APIs; only its message builder is used here.
vi.mock('../src/renderer/dictation/microphone', () => ({}))

const TURN_1 ='run:thread:t1:ordinal:1'

function comment(overrides: Partial<Parameters<typeof createReviewComment>[0]> = {}): ChatReference {
  return createReviewComment({
    root: '/repo',
    path: 'src/a.ts',
    line: 12,
    endLine: 15,
    comment: 'Rename this',
    excerpt: 'const a = 1\nconst b = 2',
    reviewScope: `turn:${TURN_1}`,
    scopeLabel: 'Turn 1',
    ...overrides
  })
}

describe('review comments', () => {
  describe('commentsForFile', () => {
    const base = { absolutePath: '/repo/src/a.ts', platform: 'linux' }

    it('matches a backslash root against a forward-slash path on Windows only', () => {
      const reference = comment({ root: 'C:\\repo' })
      const query = { reviewScope: `turn:${TURN_1}`, absolutePath: 'C:/repo/src/A.ts' }
      expect(commentsForFile([reference], { ...query, platform: 'win32' })).toEqual([reference])
      expect(commentsForFile([reference], { ...query, platform: 'linux' })).toEqual([])
    })
  })

})

describe('review comments in the composer', () => {
  beforeEach(() => {
    useAppStore.setState({ composerReferences: {}, activeThreadId: 't1' })
    useChangesStore.setState({ byThread: {} })
  })

  it('keeps two comments on the same path and line, and removes only the one asked for', () => {
    const first = comment({ line: 5, endLine: undefined, comment: 'first' })
    const second = comment({ line: 5, endLine: undefined, comment: 'second' })
    expect(first.id).not.toBe(second.id)
    const store = useAppStore.getState()
    store.addComposerReference('t1', first)
    store.addComposerReference('t1', second)
    expect(useAppStore.getState().composerReferences.t1.map((item) => item.comment)).toEqual(['first', 'second'])
    store.removeComposerReference('t1', first.id)
    expect(useAppStore.getState().composerReferences.t1.map((item) => item.comment)).toEqual(['second'])
  })
})
