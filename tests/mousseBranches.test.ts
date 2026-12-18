import { describe, expect, it } from 'vitest'
import { isIdNamedMousseBranch, isMousseBranchName, isMousseOwnedRef } from '../src/shared/mousseBranches'

describe('Mousse-owned branches by name (the rule older records rely on)', () => {
  it('are every valid name under mousse/, the id-named ones included, and nothing else', () => {
    for (const name of ['mousse/fix-the-login-button', 'mousse/1a2b3c4d', 'mousse/thread/0f/main', 'mousse/agent/worker', 'mousse/workflow/x/y']) expect(isMousseBranchName(name)).toBe(true)
    for (const name of ['main', 'feature/x', 'mousse', 'mousse/', 'mousse/../main', 'mousse/a..b', 'mousse/x.lock', 'mousse/.hidden', 'mousse/-x', 'mousse/a b', 'refs/heads/mousse/x', undefined, null]) expect(isMousseBranchName(name)).toBe(false)
    expect(isIdNamedMousseBranch('mousse/thread/0f/main')).toBe(true)
    expect(isIdNamedMousseBranch('mousse/fix-the-login-button')).toBe(false)
    expect(isIdNamedMousseBranch('mousse/thread-ab12cd34')).toBe(false)
  })

  it('as refs: Mousse\'s own refs and branches under refs/heads/mousse/', () => {
    expect(isMousseOwnedRef('refs/mousse/threads/t/main')).toBe(true)
    expect(isMousseOwnedRef('refs/heads/mousse/fix-the-login-button')).toBe(true)
    expect(isMousseOwnedRef('refs/heads/mousse/thread/t/main')).toBe(true)
    expect(isMousseOwnedRef('refs/heads/feature/x')).toBe(false)
    expect(isMousseOwnedRef('refs/heads/mousse')).toBe(false)
    expect(isMousseOwnedRef('refs/tags/mousse/x')).toBe(false)
  })
})
