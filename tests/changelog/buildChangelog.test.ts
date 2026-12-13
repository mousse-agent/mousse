import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildChangelog, compareVersions, parseChangelog } from '../../scripts/changelog.mjs'

let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const write = (text: string) => writeFileSync(join(repo, 'CHANGELOG.md'), text)
const commit = (message: string, date = '2026-12-01T10:00:00Z') => {
  git('add', '-A')
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } })
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'changelog-'))
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'tag.gpgsign', 'false')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const versions = (list: { version: string }[]) => list.map((entry) => entry.version)

describe('buildChangelog files each Unreleased line under the release that first had it', () => {
  beforeEach(() => {
    write('# Changelog\n\n## Unreleased\n\n- First change.\n\n## 0.1.0 (2026-11-01)\n\n- Old change.\n')
    commit('first', '2026-12-04T10:00:00Z')
    git('tag', 'v0.1.1-nightly.20261204.1')
    write('# Changelog\n\n## Unreleased\n\n- Second change.\n- First change.\n\n## 0.1.0 (2026-11-01)\n\n- Old change.\n')
    commit('second', '2026-12-05T10:00:00Z')
    git('tag', 'v0.1.1-nightly.20261205.2')
    write('# Changelog\n\n## Unreleased\n\n- Third change.\n- Second change.\n- First change.\n\n## 0.1.0 (2026-11-01)\n\n- Old change.\n')
    commit('third', '2026-12-06T10:00:00Z')
  })

  it('a nightly build lists each nightly with its own lines, and new lines under itself', () => {
    const list = buildChangelog({ root: repo, version: '0.1.1-nightly.20261206.3', today: '2026-12-06' })
    expect(list).toEqual([
      { version: '0.1.1-nightly.20261206.3', date: '2026-12-06', items: ['Third change.'] },
      { version: '0.1.1-nightly.20261205.2', date: '2026-12-05', items: ['Second change.'] },
      { version: '0.1.1-nightly.20261204.1', date: '2026-12-04', items: ['First change.'] },
      { version: '0.1.0', date: '2026-11-01', items: ['Old change.'] }
    ])
  })

  it('a stable build folds the nightlies into the stable version, newest line first', () => {
    const list = buildChangelog({ root: repo, version: '0.1.1', today: '2026-12-06' })
    expect(versions(list)).toEqual(['0.1.1', '0.1.0'])
    expect(list[0]!.items).toEqual(['Third change.', 'Second change.', 'First change.'])
  })

  it('an older build lists nothing newer than itself', () => {
    expect(versions(buildChangelog({ root: repo, version: '0.1.0' }))).toEqual(['0.1.0'])
  })

  it('a stable tag wins over the nightlies for a stable build', () => {
    git('tag', 'v0.1.1')
    git('commit', '-q', '--allow-empty', '-m', 'bump')
    write(readFileSync(join(repo, 'CHANGELOG.md'), 'utf8').replace('## Unreleased\n\n', '## Unreleased\n\n- Fourth change.\n'))
    commit('fourth', '2026-12-08T10:00:00Z')
    const list = buildChangelog({ root: repo, version: '0.1.2', today: '2026-12-08' })
    expect(list.slice(0, 2)).toEqual([
      { version: '0.1.2', date: '2026-12-08', items: ['Fourth change.'] },
      { version: '0.1.1', date: '2026-12-06', items: ['Third change.', 'Second change.', 'First change.'] }
    ])
  })

  it('without the git history, a release build fails instead of filing every line under itself', () => {
    const shallow = mkdtempSync(join(tmpdir(), 'changelog-shallow-'))
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow])
      expect(() => buildChangelog({ root: shallow, version: '0.1.1-nightly.20261206.3', strict: true })).toThrow(/full git history/)
      // A development build still works, with every Unreleased line under its own version.
      const list = buildChangelog({ root: shallow, version: '0.1.1-nightly.20261206.3', today: '2026-12-06' })
      expect(list[0]!.items).toEqual(['Third change.', 'Second change.', 'First change.'])
    } finally {
      rmSync(shallow, { recursive: true, force: true })
    }
  })

  it('a full clone without tags fails a release build too', () => {
    const tagless = mkdtempSync(join(tmpdir(), 'changelog-tagless-'))
    try {
      execFileSync('git', ['clone', '-q', '--no-tags', `file://${repo}`, tagless])
      expect(() => buildChangelog({ root: tagless, version: '0.1.1-nightly.20261206.3', strict: true })).toThrow(/release tags/)
    } finally {
      rmSync(tagless, { recursive: true, force: true })
    }
  })

  it('a line not committed yet belongs to this build', () => {
    write(readFileSync(join(repo, 'CHANGELOG.md'), 'utf8').replace('## Unreleased\n\n', '## Unreleased\n\n- Working change.\n'))
    expect(buildChangelog({ root: repo, version: '0.1.1-nightly.20261206.3' })[0]!.items).toEqual(['Working change.', 'Third change.'])
  })
})

describe('parseChangelog', () => {
  it('refuses a heading that is not a version', () => {
    expect(() => parseChangelog('## Next release\n\n- A change.\n')).toThrow(/not "Unreleased"/)
  })
  it('joins an indented continuation to its line', () => {
    expect(parseChangelog('## 0.1.0\n\n- A long\n  change.\n').releases[0]!.items).toEqual(['A long change.'])
  })
})

describe("the app's CHANGELOG.md", () => {
  const text = readFileSync(resolve(__dirname, '../../CHANGELOG.md'), 'utf8')
  const { unreleased, releases } = parseChangelog(text)
  const lines = [...unreleased.map((item) => item.text), ...releases.flatMap((release) => release.items)]

  it('has a section for every released version, newest first, each with a date', () => {
    expect(releases.length).toBeGreaterThan(0)
    for (const release of releases) expect(release.date, release.version).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const sorted = [...releases].sort((a, b) => compareVersions(b.version, a.version))
    expect(versions(releases)).toEqual(versions(sorted))
  })

  it('is written in short plain lines with no em or en dashes', () => {
    for (const line of lines) {
      expect(line, line).not.toMatch(/[–—]/)
      expect(line.length, line).toBeLessThanOrEqual(120)
    }
  })
})
