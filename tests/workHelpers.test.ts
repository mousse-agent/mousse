import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getPath, mergeNotes, setPath, workingTreeFingerprint } from '../scripts/work-lib.mjs'

describe('output digesting', () => {
  it.each([0, 0.9998])('sees an edit of the same length made in the second the file was staged (index written %s s into it)', (part) => {
    const dir = mkdtempSync(join(tmpdir(), 'fingerprint-test-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      const file = join(dir, 'a.txt')
      const second = Math.floor(Date.now() / 1000) - 10
      git('init', '-q')
      git('config', 'user.name', 'T'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false')
      // This time can't be set, and would give the edit away once the test itself crosses a second.
      git('config', 'core.trustctime', 'false')
      writeFileSync(file, 'one\n'); utimesSync(file, second, second)
      git('add', 'a.txt'); git('commit', '-qm', 'init')
      writeFileSync(file, 'two\n'); utimesSync(file, second, second)
      utimesSync(join(dir, '.git', 'index'), second + part, second + part)
      expect(workingTreeFingerprint(dir).dirty).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fingerprints the exact working-tree contents, and survives a commit of the same contents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fingerprint-test-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      git('init', '-q')
      git('config', 'user.name', 'T'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false')
      writeFileSync(join(dir, 'a.txt'), 'one\n')
      git('add', 'a.txt'); git('commit', '-qm', 'init')
      const clean = workingTreeFingerprint(dir)
      expect(clean.dirty).toBe(false)
      writeFileSync(join(dir, 'a.txt'), 'two\n')
      const edited = workingTreeFingerprint(dir)
      expect(edited.dirty).toBe(true)
      expect(edited.tree).not.toBe(clean.tree)
      writeFileSync(join(dir, 'new.txt'), 'x')
      const withNew = workingTreeFingerprint(dir)
      expect(withNew.tree).not.toBe(edited.tree)
      expect(git('status', '--porcelain')).toContain('?? new.txt') // the real index is untouched
      git('add', '-A'); git('commit', '-qm', 'second')
      const committed = workingTreeFingerprint(dir)
      expect(committed).toMatchObject({ tree: withNew.tree, dirty: false })
      unlinkSync(join(dir, 'new.txt'))
      expect(workingTreeFingerprint(dir).tree).not.toBe(committed.tree)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('task notes and arguments', () => {
  it('sets dotted keys on a copy, refuses unsafe keys, and merges with null removal', () => {
    const original = { tier: 3 }
    const next = setPath(original, 'related.review', 'done')
    expect(next).toEqual({ tier: 3, related: { review: 'done' } })
    expect(original).toEqual({ tier: 3 })
    expect(getPath(next, 'related.review')).toBe('done')
    expect(getPath(next, 'related.missing.deeper')).toBeUndefined()
    expect(() => setPath({}, '__proto__.x', 1)).toThrow()
    const merged = mergeNotes({ tier: 3, claim: { task: 't' } }, { claim: null, pr: 12 }, new Date('2026-01-01T00:00:00Z'))
    expect(merged).toEqual({ tier: 3, pr: 12, updatedAt: '2026-01-01T00:00:00.000Z' })
  })
})
