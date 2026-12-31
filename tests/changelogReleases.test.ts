import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildChangelog } from '../scripts/changelog.mjs'

/**
 * A line under Unreleased belongs to the first release that contains the commit that added it. The history below has
 * the case that goes wrong most easily: a pull request started before a release and merged after it.
 */
describe('the version each changelog line is filed under', () => {
  let root = ''
  const lines = ['- first']
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  const write = (items: string[]) => writeFileSync(join(root, 'CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n${items.join('\n')}\n`)
  const commit = (message: string) => {
    git('add', '-A')
    git('commit', '-qm', message)
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'changelog-releases-'))
    git('init', '-q', '-b', 'main')
    write(lines)
    commit('first')
    git('switch', '-qc', 'late')
    write([...lines, '- merged late'])
    commit('merged late')
    git('switch', '-q', 'main')
    git('tag', 'v0.2.0-nightly.20260101.1')
    git('merge', '-q', '--no-ff', '-m', 'merge late', 'late')
    git('tag', '-a', 'v0.2.0-nightly.20260102.2', '-m', 'annotated')
    git('tag', 'v0.2.0')
    // Not one of ours: it must not be taken for a release.
    git('tag', 'vendor-import')
    write([...lines, '- merged late', '- not released'])
    commit('not released')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const build = (version: string) => buildChangelog({ root, version, today: '2026-01-03', strict: true })

  it('a nightly lists the nightly that first had each line', () => {
    expect(build('0.2.1-nightly.20260103.3')).toEqual([
      { version: '0.2.1-nightly.20260103.3', date: '2026-01-03', items: ['not released'] },
      { version: '0.2.0-nightly.20260102.2', date: '2026-01-02', items: ['merged late'] },
      { version: '0.2.0-nightly.20260101.1', date: '2026-01-01', items: ['first'] }
    ])
  })

  it('a stable release lists stable versions only', () => {
    const releases = build('0.2.1')
    expect(releases.map(({ version, items }) => ({ version, items }))).toEqual([
      { version: '0.2.1', items: ['not released'] },
      { version: '0.2.0', items: ['first', 'merged late'] }
    ])
  })
})
