// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { branchNameError } from '../src/renderer/components/sideCard/gitSectionLogic'
import type { GitStatusSnapshot } from '../src/shared/types'

const repoStatus = (patch: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot => ({
  isRepo: true,
  branch: 'main',
  upstream: 'origin/main',
  tracking: 'tracked',
  ahead: 0,
  behind: 0,
  changes: [],
  ...patch
})

let currentStatus = repoStatus()

describe('branch name validation', () => {
  const existing = ['main', 'dev']

  it('refuses what Git would refuse', () => {
    for (const bad of ['-x', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[0]', 'a\\b', 'a..b', 'a@{1}', '@', 'a//b', '/a', 'a/', 'a.', 'a.lock', 'x/.hidden']) {
      expect(branchNameError(bad, existing), bad).not.toBeNull()
    }
  })

  it('refuses names under mousse/ in any case', () => {
    expect(branchNameError('mousse/x', existing)).toMatch(/managed by Mousse/)
    expect(branchNameError('MOUSSE/thread/x', existing)).toMatch(/managed by Mousse/)
    expect(branchNameError('Mousse/x', existing)).toMatch(/managed by Mousse/)
  })
})
