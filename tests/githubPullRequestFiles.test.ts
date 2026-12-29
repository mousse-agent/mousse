/**
 * What a pull request changes, read from GitHub through `gh` without a checkout: which commit and path each side of a
 * file comes from, and that nothing outside the pull request is read through it. The answers are hand-authored in the
 * shapes gh 2.106.1 printed for these questions, so this proves Mousse's side only.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { parseDiffFromFile } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import { GitHubCodeHost } from '../src/mms/git/GitHubCodeHost'
import { FILE_JQ } from '../src/mms/git/githubPullRequestFiles'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { gapAround, isDrawn } from '../src/renderer/components/pullRequestFiles/filesModel'
import { anchorAt, canComment, commentRange, findAnchor } from '../src/renderer/components/pullRequestFiles/lineComments'
import { PULL_REQUEST_MAX_FILE_BYTES, type DiffPart } from '../src/shared/pullRequestFiles'

const identity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const sha = (letter: string) => letter.repeat(40)
/** The base branch went on after the pull request's branch left it at `LEFT_AT`. */
const [HEAD, BASE, LEFT_AT, NEWER, ONE, PARENT, OLDEST, FOREIGN] = ['a', 'b', 'c', 'd', 'e', 'f', '1', '2'].map(sha)
const MEGABYTE = 1_048_576

type Entry = { path: string; from?: string; status: string; additions?: number; deletions?: number; patched?: boolean; submodule?: string | null; sha?: string; patch?: string }
const entry = (value: Entry) => ({ from: null, additions: 1, deletions: 1, sha: sha('9'), patched: true, submodule: null, ...value })

/** GitHub as `gh api` answers for it: `contents` holds a file's bytes by `<commit>:<path>`. */
function github(files: Entry[], contents: Record<string, string | Buffer> = {}) {
  const state = { head: HEAD, now: 0, asked: [] as string[] }
  const run: ExecutableRunner = async (_gh, args) => {
    if (args[0] !== 'api') return { stdout: args[0] === '--version' ? '' : '[]', stderr: '' }
    const endpoint = args[3]
    state.asked.push(endpoint)
    const answer = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: '' })
    if (endpoint === 'graphql') {
      const older = args.includes('before=older')
      const commit = (oid: string, title: string, body = '') => ({ commit: { oid, message: { title, body }, committedDate: '2026-12-01T10:00:00Z', author: { name: 'Ada', user: older ? null : { login: 'ada' } }, statusCheckRollup: older ? null : { state: 'SUCCESS' } } })
      return answer(older
        ? { totalCount: 3, pageInfo: { hasPreviousPage: false, startCursor: 'first' }, nodes: [commit(OLDEST, 'Start')] }
        : { totalCount: 3, pageInfo: { hasPreviousPage: true, startCursor: 'older' }, nodes: [commit(ONE, 'Middle'), commit(HEAD, 'Newest', '\nWhy it is.\n\n- and how\n')] })
    }
    const path = endpoint.replace('repos/acme/app/', '')
    if (path === 'pulls/7') return answer({ head: state.head, base: BASE, files: files.length })
    if (path.startsWith('pulls/7/files')) {
      const page = Number(/&page=(\d+)/.exec(path)![1])
      return answer(files.slice((page - 1) * 100, page * 100).map(entry))
    }
    if (path.startsWith(`compare/${BASE}...`)) return answer({ base: LEFT_AT })
    if (path.startsWith(`commits/${ONE}`)) return answer({ parent: PARENT, files: files.slice(0, 1).map(entry) })
    const file = /^contents\/(.+)\?ref=(\w+)$/.exec(path)
    const bytes = file && contents[`${file[2]}:${decodeURIComponent(file[1])}`]
    if (bytes === null || bytes === undefined) throw Object.assign(new Error('exit 1'), { stderr: 'gh: Not Found (HTTP 404)' })
    if (args.includes('Accept: application/vnd.github.raw+json')) return { stdout: String(bytes), stderr: '' }
    const small = bytes.length <= MEGABYTE
    return answer({ size: bytes.length, encoding: small ? 'base64' : 'none', address: `https://raw.githubusercontent.com/acme/app/${file![2]}/${file![1]}`, content: small ? Buffer.from(bytes).toString('base64') : '' })
  }
  return { host: new GitHubCodeHost(run, () => state.now), state }
}

describe('a changed file of a pull request', () => {
  const long = 'x'.repeat(MEGABYTE + 1)
  it.each<[string, Entry, Record<string, string | Buffer>, unknown]>([
    ['is compared with the commit its branch left the base at', { path: 'a.ts', status: 'modified' },
      { [`${LEFT_AT}:a.ts`]: 'old\n', [`${BASE}:a.ts`]: 'moved on\n', [`${HEAD}:a.ts`]: 'new\n' }, { original: { content: 'old\n' }, modified: { content: 'new\n' } }],
    ['is read at its old name when it was renamed', { path: 'src/new name.ts', from: 'old#1.ts', status: 'renamed' },
      { [`${LEFT_AT}:old#1.ts`]: 'old\n', [`${HEAD}:src/new name.ts`]: 'new\n' }, { original: { content: 'old\n' }, modified: { content: 'new\n' } }],
    ['has no first side when it is new', { path: 'a.ts', status: 'added' }, { [`${HEAD}:a.ts`]: '' }, { original: null, modified: { content: '' } }],
    ['has no second side when it was deleted', { path: 'a.ts', status: 'removed' }, { [`${LEFT_AT}:a.ts`]: 'old\n' }, { original: { content: 'old\n' }, modified: null }],
    ['is still read when it is over the megabyte GitHub puts in an answer', { path: 'a.ts', status: 'added' }, { [`${HEAD}:a.ts`]: long }, { modified: { content: long } }],
    ['is not read when it is larger than Mousse shows', { path: 'a.ts', status: 'added' }, { [`${HEAD}:a.ts`]: 'x'.repeat(PULL_REQUEST_MAX_FILE_BYTES + 1) }, { modified: { tooLarge: true, reason: 'bytes' } }],
    ['is binary when its bytes are not text', { path: 'a.bin', status: 'added', patched: false }, { [`${HEAD}:a.bin`]: Buffer.from([0xff, 0xfe, 0x41]) }, { modified: { binary: true, size: 3 } }],
    ['is binary over a megabyte too', { path: 'a.bin', status: 'added', patched: false }, { [`${HEAD}:a.bin`]: `\0${long}` }, { modified: { binary: true } }],
    ['is shown from its addresses when it is a picture', { path: 'a.png', status: 'modified', patched: false },
      { [`${LEFT_AT}:a.png`]: 'one', [`${HEAD}:a.png`]: 'three' }, { original: { binary: true, size: 3 }, images: { original: expect.stringContaining(LEFT_AT), modified: expect.stringContaining(HEAD) } }],
    ['is a submodule\'s two commits, which are no files', { path: 'vendor/lib', status: 'modified', submodule: `@@ -1 +1 @@\n-Subproject commit ${PARENT}\n+Subproject commit ${ONE}` },
      {}, { original: { content: `Subproject commit ${PARENT}\n` }, modified: { content: `Subproject commit ${ONE}\n` } }]
  ])('%s', async (_name, file, contents, expected) => {
    const { host } = github([file], contents)
    const { headSha } = await host.listPullRequestFiles(identity)
    expect(await host.readPullRequestFile(identity, { path: file.path, headSha })).toMatchObject(expected as object)
  })

  it('is read from the commit its list showed, and says so once that is no longer the newest', async () => {
    const { host, state } = github([{ path: 'a.ts', status: 'added' }], { [`${HEAD}:a.ts`]: 'shown\n', [`${NEWER}:a.ts`]: 'newer\n' })
    await host.listPullRequestFiles(identity)
    state.head = NEWER
    state.now = 60_000
    expect(await host.readPullRequestFile(identity, { path: 'a.ts', headSha: HEAD })).toMatchObject({ modified: { content: 'shown\n' } })
    await host.listPullRequestFiles(identity)
    await expect(host.readPullRequestFile(identity, { path: 'a.ts', headSha: HEAD })).rejects.toThrow('new commits')
  })

  it('is one of many: every page of the list is read', async () => {
    const { host } = github(Array.from({ length: 1_234 }, (_, index) => ({ path: `f${index}.ts`, status: 'modified' })))
    const { files, truncated } = await host.listPullRequestFiles(identity)
    expect([files.length, new Set(files.map((file) => file.path)).size, truncated]).toEqual([1_234, 1_234, false])
  })
})

// The guide is written from these: what a person reads and what the model was sent must be the same change.
describe('the diff of a pull request, as its list showed it', () => {
  it('has the host\'s lines for each file, or none', async () => {
    const { host } = github([{ path: 'a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }, { path: 'a.png', status: 'added', patched: false }])
    await host.listPullRequestFiles(identity)
    expect(await host.readPullRequestDiff(identity, HEAD, 1_000)).toMatchObject([{ path: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }, { path: 'a.png', patch: null }])
  })

  it('has no lines of a file that a push changed meanwhile, and none at all once the list is of a newer commit', async () => {
    const files: Entry[] = [{ path: 'a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]
    const { host, state } = github(files)
    await host.listPullRequestFiles(identity)
    files[0] = { ...files[0], sha: sha('8'), patch: '@@ -1 +1 @@\n-a\n+newer' }
    state.head = NEWER
    expect(await host.readPullRequestDiff(identity, HEAD, 1_000)).toMatchObject([{ path: 'a.ts', patch: null }])
    state.now = 60_000
    await host.listPullRequestFiles(identity)
    await expect(host.readPullRequestDiff(identity, HEAD, 1_000)).rejects.toThrow('new commits')
  })
})

// Another computer or an agent may read one pull request with this computer's login, never the rest of the repository.
describe('what can be read through a pull request', () => {
  const contents = { [`${PARENT}:a.ts`]: 'before\n', [`${ONE}:a.ts`]: 'after\n', [`${HEAD}:secret.ts`]: 'secret\n' }

  it('is one of its commits, against that commit\'s parent, also one of an earlier page', async () => {
    const { host } = github([{ path: 'a.ts', status: 'modified' }], contents)
    await host.listPullRequestFiles(identity, { commit: ONE })
    expect(await host.readPullRequestFile(identity, { path: 'a.ts', headSha: ONE, commit: ONE })).toMatchObject({ original: { content: 'before\n' }, modified: { content: 'after\n' } })
    const first = await host.listPullRequestCommits(identity)
    expect(first).toMatchObject({ total: 3, before: 'older', commits: [{ sha: HEAD, title: 'Newest', body: 'Why it is.\n\n- and how', author: 'ada', checks: 'passing' }, { sha: ONE, body: '' }] })
    expect(await host.listPullRequestCommits(identity, { before: 'older' })).toMatchObject({ before: null, commits: [{ sha: OLDEST, author: 'Ada', checks: null }] })
  })

  it('is no commit and no file it does not have', async () => {
    const { host, state } = github([{ path: 'a.ts', status: 'modified' }], contents)
    await expect(host.listPullRequestFiles(identity, { commit: FOREIGN })).rejects.toThrow('is not in #7')
    await host.listPullRequestFiles(identity)
    await expect(host.readPullRequestFile(identity, { path: 'secret.ts', headSha: HEAD })).rejects.toThrow('is not changed there')
    expect(state.asked.filter((endpoint) => endpoint.includes(FOREIGN) || endpoint.includes('secret'))).toEqual([])
  })
})

it('finds every line of a file in the diff: drawn, or in one hidden stretch that opening shows', () => {
  const lines = (change: Record<number, string | null>) => Array.from({ length: 60 }, (_, index) => change[index + 1] === undefined ? `line ${index + 1}` : change[index + 1]).filter((line) => line !== null).join('\n') + '\n'
  const metadata = parseDiffFromFile({ name: 'a.ts', contents: lines({ 41: null }) }, { name: 'a.ts', contents: lines({ 10: 'changed', 30: null, 31: null }) }, { context: 3 })
  for (const [side, total] of [['additions', 58], ['deletions', 59]] as const) {
    const hidden = new Map<number, number>()
    let drawn = 0
    for (let line = 1; line <= total; line++) {
      const gap = gapAround(metadata, { side, line })
      expect(isDrawn(metadata, { side, line })).toBe(gap === null)
      if (gap) hidden.set(gap.index, gap.lines)
      else drawn++
    }
    expect(drawn).toBeGreaterThan(0)
    expect(hidden.size).toBe(metadata.hunks.length + 1)
    expect([...hidden.values()].reduce((sum, count) => sum + count, drawn)).toBe(total)
    expect(gapAround(metadata, { side, line: total + 1 })).toBeNull()
  }
})

it.skipIf(spawnSync('jq', ['--version'], { stdio: 'ignore' }).status !== 0)('knows which lines the host\'s own diff shows', () => {
  const read = (patch?: string) => JSON.parse(execFileSync('jq', ['-c', FILE_JQ], { input: JSON.stringify({ filename: 'a.ts', status: 'modified', additions: 1, deletions: 1, sha: '1', ...(patch ? { patch } : {}) }), encoding: 'utf8' })).parts
  // A line of the file can read as the head of a part.
  expect(read('@@ -1,4 +1,5 @@ function a() {\n one\n+@@ -9 +9 @@\n two\n@@ -20 +21,2 @@\n-x\n+y\n+z')).toEqual([[1, 4, 1, 5], [20, 1, 21, 2]])
  expect(read()).toBeNull()
})

describe('lines a comment is written on', () => {
  const file = (change: Record<number, string>) => Array.from({ length: 40 }, (_, index) => change[index + 1] ?? `line ${index + 1}`)
  // Old 10 became 10 and 11; everything after it is one line further down.
  const now = file({ 10: 'new 10\nnew 11' }).join('\n').split('\n')
  const metadata = parseDiffFromFile({ name: 'a.ts', contents: file({}).join('\n') }, { name: 'a.ts', contents: now.join('\n') }, { context: 3 })
  const parts: DiffPart[] = [[7, 7, 7, 8]]
  const at = (side: 'additions' | 'deletions', line: number) => ({ side, line })

  it.each([
    ['one line', at('additions', 11), at('additions', 11), { side: 'additions', start: 11, end: 11 }],
    ['a removed line', at('deletions', 10), at('deletions', 10), { side: 'deletions', start: 10, end: 10 }],
    ['several, chosen upward', at('additions', 12), at('additions', 9), { side: 'additions', start: 9, end: 12 }],
    ['a removed line down to one that stayed, which are both on the old side', at('deletions', 10), at('additions', 12), { side: 'deletions', start: 10, end: 11 }],
    ['a removed line and an added one, which no side has both of', at('deletions', 10), at('additions', 11), { side: 'additions', start: 10, end: 11 }],
    ['more than the part has', at('additions', 1), at('additions', 8), { side: 'additions', start: 7, end: 8 }],
    ['a line the diff does not show', at('additions', 30), at('additions', 30), null]
  ])('are %s', (_name, from, to, range) => {
    expect(commentRange({ parts }, metadata, from, to)).toEqual(range)
  })

  it('are only ones the host takes', () => {
    expect([canComment({ parts }, metadata, at('additions', 14)), canComment({ parts: [[7, 6, 7, 7]] }, metadata, at('additions', 14)), canComment({}, metadata, at('additions', 14))]).toEqual([true, false, true])
    expect(commentRange({ parts: [[9, 2, 9, 3]] }, metadata, at('additions', 7), at('additions', 11))).toEqual({ side: 'additions', start: 9, end: 11 })
  })

  const brackets = ['a() {', '  x()', '}', 'b() {', '  y()', '}']
  it.each<[string, string[], { start: number; end: number }, string[], number | null]>([
    ['go along when lines are put before them', now, { start: 10, end: 11 }, ['first', ...now], 11],
    ['stay when only the lines around them change', now, { start: 20, end: 20 }, now.map((line, index) => (index === 18 || index === 20 ? 'other' : line)), 20],
    ['are lost when one of them changes', now, { start: 10, end: 11 }, now.map((line, index) => (index === 10 ? 'other' : line)), null],
    ['are told from others that read the same', brackets, { start: 6, end: 6 }, ['// top', ...brackets], 7],
    ['are lost when nothing tells them from others', brackets, { start: 6, end: 6 }, ['a() {', '  x()', '}', 'c() {', '  z()', '}'], null]
  ])('%s after a push', (_name, before, range, after, found) => {
    expect(findAnchor(anchorAt(before, range), after)).toBe(found)
  })
})
