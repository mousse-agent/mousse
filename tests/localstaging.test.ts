/**
 * The localstaging script (scripts/localstaging.mjs): combining ready PRs onto master without a checkout, and
 * updating the second app in place. The combine runs on a real git repository with PR refs; the update runs a fake
 * app binary that reports its version the way the service does, so a version that does not start is rolled back.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  combineReport,
  fetchHeads,
  foldPullRequests,
  git,
  leftOutLine,
  listPullRequests,
  manifestPullRequest,
  nothingToTry,
  orderPullRequests,
  pullRequestSummary,
  SUMMARY_CHARS,
  writeUnionAttributes
} from '../scripts/localstaging/combine.mjs'
import {
  appEnvironment,
  assertLocalstagingHome,
  currentVersion,
  desktopEntry,
  listVersions,
  localstagingVersion,
  pruneVersions,
  stageVersion,
  stopLocalstaging,
  switchAndRestart
} from '../scripts/localstaging/install.mjs'
import { parse, readCulprits, rememberCulprits } from '../scripts/localstaging.mjs'

const root = mkdtempSync(join(tmpdir(), 'localstaging-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
function sh(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim()
}
function write(dir: string, file: string, text: string) {
  writeFileSync(join(dir, file), text)
}
const lines = (n: number, change?: [number, string]) => Array.from({ length: n }, (_, i) => (change && change[0] === i ? change[1] : `line ${i}`)).join('\n') + '\n'

/** An "origin" with master and PR heads under refs/pull/<n>/head, like GitHub. */
function originWithPullRequests() {
  const origin = join(root, 'origin')
  mkdirSync(origin)
  sh(origin, 'init', '--quiet', '-b', 'master')
  write(origin, 'a.txt', lines(20))
  write(origin, 'b.txt', lines(20))
  write(origin, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Older change\n')
  sh(origin, 'add', '.')
  sh(origin, 'commit', '--quiet', '-m', 'base')
  const pr = (n: number, edit: () => void) => {
    sh(origin, 'checkout', '--quiet', '-b', `pr-${n}`, 'master')
    edit()
    sh(origin, 'commit', '--quiet', '-am', `pr ${n}`)
    sh(origin, 'update-ref', `refs/pull/${n}/head`, 'HEAD')
    sh(origin, 'checkout', '--quiet', 'master')
  }
  pr(1, () => write(origin, 'a.txt', lines(20, [2, 'one'])))
  pr(2, () => write(origin, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Two\n- Older change\n'))
  pr(3, () => write(origin, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Three\n- Older change\n'))
  pr(4, () => write(origin, 'b.txt', lines(20, [5, 'four'])))
  pr(5, () => write(origin, 'a.txt', lines(20, [2, 'five'])))
  // Master moves after #4 branched, on the same line: #4 clashes with master itself.
  write(origin, 'b.txt', lines(20, [5, 'master']))
  sh(origin, 'commit', '--quiet', '-am', 'master moves')
  return origin
}

const pull = (number: number, files: string[], extra: Partial<{ named: boolean; headRef: string; baseRef: string }> = {}) =>
  ({ number, title: `PR ${number}`, head: '', headRef: `pr-${number}`, baseRef: 'master', url: `https://example/${number}`, files, named: false, ...extra })

describe('combine', () => {
  it('folds PRs onto master, joins CHANGELOG lines, and names what each left-out PR clashes with', () => {
    const origin = originWithPullRequests()
    const mirror = join(root, 'mirror.git')
    mkdirSync(mirror)
    git(mirror, ['init', '--quiet', '--bare'])
    git(mirror, ['remote', 'add', 'origin', origin])
    const prs = [pull(1, ['a.txt']), pull(2, ['CHANGELOG.md']), pull(3, ['CHANGELOG.md']), pull(4, ['b.txt']), pull(5, ['a.txt'])]
    fetchHeads(mirror, prs)
    const attributes = writeUnionAttributes(root)

    const fold = foldPullRequests({ mirror, base: 'refs/heads/master', order: prs, attributes })

    expect(fold.included.map((pr) => pr.number)).toEqual([1, 2, 3])
    expect(fold.leftOut.map((pr) => [pr.number, pr.reason, pr.with, pr.files])).toEqual([
      [4, 'clash-master', undefined, ['b.txt']],
      [5, 'clash-pr', 1, ['a.txt']]
    ])
    const changelog = git(mirror, ['show', `${fold.commit}:CHANGELOG.md`])
    expect(changelog).toContain('- Two')
    expect(changelog).toContain('- Three')
    expect(git(mirror, ['show', `${fold.commit}:a.txt`])).toContain('one')
    expect(fold.tree).toBe(git(mirror, ['rev-parse', `${fold.commit}^{tree}`]))
    // Nothing was written outside the mirror: the origin's branches are as they were.
    expect(sh(origin, 'rev-parse', 'master')).toBe(fold.base)

    expect(combineReport(fold)).toBe([
      `3 PRs in on master ${fold.base.slice(0, 7)}: #1 (and #2 #3, nothing to try in the app).`,
      '2 left out:',
      '- #4 clashes with master in b.txt',
      '- #5 clashes with #1 in a.txt'
    ].join('\n'))
  })

  it('orders named PRs first, a stacked PR after its base, and PRs sharing fewer files before others', () => {
    const order = orderPullRequests([
      pull(10, ['shared.ts', 'big.ts']),
      pull(11, ['own.ts']),
      pull(12, ['shared.ts']),
      pull(13, ['stacked.ts'], { baseRef: 'pr-14' }),
      pull(14, ['base.ts']),
      pull(15, ['late.ts'], { named: true })
    ])
    expect(order.map((pr) => pr.number)).toEqual([15, 11, 14, 13, 10, 12])
  })

  it('says why in plain words, and knows which PRs have nothing to try in the app', () => {
    expect(leftOutLine({ number: 3028, reason: 'typecheck', errors: 29, files: ['src/mms/extensions/registerMethods.ts'] }))
      .toBe("#3028 merges, but the typecheck fails with it on today's master (29 errors in src/mms/extensions/registerMethods.ts)")
    expect(leftOutLine({ number: 7, reason: 'typecheck-together', with: [5, 6], files: ['x.ts'] })).toBe('#7 breaks the typecheck together with #5, #6 in x.ts')
    expect(nothingToTry(['tests/a.test.ts', 'docs/x.md', 'CHANGELOG.md'])).toBe(true)
    expect(nothingToTry(['tests/a.test.ts', 'src/main/index.ts'])).toBe(false)
  })
})

describe('one-line summary for the checklist', () => {
  // Bodies as PRs write them from .github/pull_request_template.md, and the ways they stray from it.
  it.each([
    ['the Problem section\'s first sentence', '## Problem\n\nThe sidebar forgot its width. It also flickered.\n\n## Change\n\nIt remembers.', 'The sidebar forgot its width.'],
    ['Change when Problem is empty', '## Problem\n\n<!-- One or two sentences: what is broken. -->\n\n## Change\n\nThe sidebar keeps its width now.', 'The sidebar keeps its width now.'],
    ['Change when there is no Problem', '## Change\n\nAdds a panel.\n', 'Adds a panel.'],
    ['a list\'s first item, a colon read as an end', '## Problem\n\n- Agents were refused for `find /home/me`:\n- and more', 'Agents were refused for find /home/me.'],
    ['a sentence ending at a colon', '## Problem\r\n\r\nAgents were refused for harmless commands:\r\n\r\n- find', 'Agents were refused for harmless commands.'],
    ['links and bold as plain text', '### Problem\n**Hide all** missed [OpenRouter](https://x.test) models.', 'Hide all missed OpenRouter models.'],
    ['the title with no body', '', 'fix(x): the title'],
    ['the title with neither section', '## Notes\n\nNo issue', 'fix(x): the title']
  ])('%s', (_name, body, expected) => {
    expect(pullRequestSummary(body, 'fix(x): the title')).toBe(expected)
  })

  it('cuts a long sentence at a word, within the limit', () => {
    const summary = pullRequestSummary(`## Problem\n\n${'Several words in a row '.repeat(12)}end.`, 'T')
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_CHARS)
    expect(summary.endsWith('…')).toBe(true)
    expect(summary).toMatch(/row…$/)
  })

  it('reads each PR body from gh and puts the summary in the manifest, with the title as the fallback', () => {
    const asked: string[][] = []
    const prs = listPullRequests({
      repo: 'mousse-agent/mousse',
      run: (args: string[]) => {
        asked.push(args)
        return [
          { number: 7, title: 'fix(a): one', body: '## Problem\n\nOne was broken.', headRefOid: 'a'.repeat(40), headRefName: 'one', baseRefName: 'master', isDraft: false, url: 'u7', files: [{ path: 'src/a.ts' }] },
          { number: 8, title: 'docs: two', body: null, headRefOid: 'b'.repeat(40), headRefName: 'two', baseRefName: 'master', isDraft: false, url: 'u8', files: [{ path: 'docs/b.md' }] }
        ]
      }
    })
    expect(asked[0][asked[0].indexOf('--json') + 1].split(',')).toContain('body')
    expect(prs.map(manifestPullRequest)).toEqual([
      expect.objectContaining({ number: 7, summary: 'One was broken.', nothingToTry: false }),
      expect.objectContaining({ number: 8, summary: 'docs: two', nothingToTry: true })
    ])
    expect(manifestPullRequest({ number: 9, title: 'From --prs-json', head: 'c', url: 'u9', files: ['src/x.ts'] }).summary).toBe('From --prs-json')
  })
})

/** A stand-in for Electron: started with no arguments, it reports its app version as the service does and stays up. */
const FAKE_APP = `#!/bin/bash
[ "$1" = "--cli" ] && exit 0
dir=$(cd "$(dirname "$0")" && pwd)
[ -f "$dir/resources/app/broken" ] && exit 3
version=$(sed -n 's/.*"version": "\\(.*\\)".*/\\1/p' "$dir/resources/app/package.json" | head -1)
printf '{"pid":%d,"version":"%s"}' $$ "$version" > "$MOUSSE_HOME/mms.runtime.json"
exec -a "$0" sleep 300
`

function fakeBuild() {
  const src = join(root, 'build-src')
  const nodeModules = join(root, 'build-nm')
  mkdirSync(join(src, 'out', 'main'), { recursive: true })
  writeFileSync(join(src, 'out', 'main', 'index.js'), '')
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'mousse', version: '0.3.1', main: './out/main/index.js', type: 'module' }))
  mkdirSync(join(nodeModules, 'electron', 'dist', 'resources'), { recursive: true })
  writeFileSync(join(nodeModules, 'electron', 'package.json'), JSON.stringify({ version: '99.0.0' }))
  writeFileSync(join(nodeModules, 'electron', 'dist', 'electron'), FAKE_APP)
  chmodSync(join(nodeModules, 'electron', 'dist', 'electron'), 0o755)
  return { src, nodeModules }
}

describe.skipIf(process.platform !== 'linux')('update in place', () => {
  it('stages each version beside the last, restarts on it, rolls back one that does not start, and keeps two', async () => {
    const install = join(root, 'install')
    const home = join(root, 'ls-home')
    mkdirSync(home)
    const build = fakeBuild()
    const env = appEnvironment({ ...process.env, MOUSSE_HOME: join(homedir(), '.mousse'), MOUSSE_ELECTRON_USER_DATA: '/x' }, { home, defaultHome: join(homedir(), '.mousse-localstaging') })
    expect(env.MOUSSE_HOME).toBe(home)
    expect(env.MOUSSE_ELECTRON_USER_DATA).toBeUndefined()
    const stage = (id: string) => {
      const version = localstagingVersion('0.3.1', id)
      stageVersion({ install, id, build, appVersion: version, manifest: { id, version, electron: '99.0.0' }, depsHash: 'deps1' })
      return version
    }
    const runtime = () => JSON.parse(readFileSync(join(home, 'mms.runtime.json'), 'utf8'))

    try {
      const v1 = stage('v1')
      expect(readFileSync(join(install, 'versions', 'v1', 'resources', 'app', 'package.json'), 'utf8')).toContain('"mousseFlavour": "localstaging"')
      expect(await switchAndRestart({ install, id: 'v1', home, env, expectVersion: v1, timeoutMs: 10000 })).toMatchObject({ ok: true })
      expect(runtime().version).toBe(v1)

      const v2 = stage('v2')
      writeFileSync(join(install, 'versions', 'v2', 'resources', 'app', 'broken'), '')
      const failed = await switchAndRestart({ install, id: 'v2', previous: 'v1', previousVersion: v1, home, env, expectVersion: v2, timeoutMs: 5000 })
      expect(failed).toMatchObject({ ok: false, rolledBack: 'v1', previousRunning: true })
      expect(currentVersion(install)).toBe('v1')
      expect(runtime().version).toBe(v1)

      const v3 = stage('v3')
      expect(await switchAndRestart({ install, id: 'v3', previous: 'v1', previousVersion: v1, home, env, expectVersion: v3, timeoutMs: 10000 })).toMatchObject({ ok: true })
      expect(readlinkSync(join(install, 'current'))).toBe(join('versions', 'v3'))
      expect(pruneVersions(install, 2).sort()).toEqual(['v2', 'v3'])
      expect(listVersions(install)).toEqual(['v2', 'v3'])
      expect(existsSync(join(install, 'electron', '99.0.0'))).toBe(true)
    } finally {
      await stopLocalstaging({ install, env, timeoutMs: 5000 })
    }
  }, 60000)
})

describe('safety', () => {
  it("refuses Mousse's own home", () => {
    expect(() => assertLocalstagingHome(join(homedir(), '.mousse'))).toThrow(/Mousse's own home/)
    expect(() => assertLocalstagingHome(join(homedir(), '.mousse-localstaging'))).not.toThrow()
  })

  it('the launcher entry points at current, so it survives every update', () => {
    const entry = desktopEntry('/home/aen/.local/share/mousse-localstaging', ['--no-sandbox'])
    expect(entry).toContain('Exec=/home/aen/.local/share/mousse-localstaging/current/mousse-localstaging --no-sandbox')
    expect(entry).toContain('Name=Mousse localstaging')
    expect(entry).not.toMatch(/MimeType|x-scheme-handler/)
  })

  it('remembers a PR that broke the typecheck for that master and PR head only', () => {
    const cache = mkdtempSync(join(root, 'cache-'))
    rememberCulprits(cache, 'base1', [{ number: 3028, head: 'h1', reason: 'typecheck', errors: 29, files: ['x.ts'] }])
    expect(readCulprits(cache)).toEqual({ 'base1:3028:h1': { reason: 'typecheck', errors: 29, files: ['x.ts'] } })
    rememberCulprits(cache, 'base2', [{ number: 7, head: 'h7', reason: 'typecheck-together', with: [5], files: ['y.ts'] }])
    expect(Object.keys(readCulprits(cache))).toEqual(['base2:7:h7'])
  })

  it('reads PR numbers and options', () => {
    expect(parse(['update', '--prs', '#3298, 3311', '--cores=4', '--app-env', 'HOME=/x'])).toMatchObject({ command: 'update', prs: [3298, 3311], cores: 4, appEnv: { HOME: '/x' } })
    expect(() => parse(['--prs', 'abc'])).toThrow(/PR numbers/)
  })
})
