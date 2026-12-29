import {
  COMMIT_SHA,
  PULL_REQUEST_COMMITS_PAGE,
  PULL_REQUEST_MAX_FILES,
  PULL_REQUEST_MAX_FILE_BYTES,
  isPicturePath,
  type CommitChecks,
  type DiffPart,
  type PullRequestCommit,
  type PullRequestCommits,
  type PullRequestFile,
  type PullRequestFileContent,
  type PullRequestFiles
} from '../../shared/pullRequestFiles'
import type { PullRequestIdentity } from '../../shared/pullRequests'
import { REVIEW_MAX_FILE_LINES, type ReviewFileSide, type ReviewFileStatus } from '../../shared/review'
import { processMessage, type ExecutableRunner } from './ghRunner'
import { rethrowGitPolicyError } from './gitPolicy'

/**
 * What a pull request changes, read from GitHub: the list of its files or of one commit's, both sides of one file, and
 * its commits. Nothing needs a checkout, so any pull request the account can see is read the same way, one from a fork
 * included: GitHub serves a fork's commits through the repository the pull request is in.
 */

/** A list of files with what reading one of them needs. */
export interface ListedFiles {
  list: PullRequestFiles
  /** The commit the files are compared with; null for a repository's first commit. */
  base: () => Promise<string | null>
  byPath: ReadonlyMap<string, PullRequestFile>
  /** The lines of a submodule's change, by its path: there is no file to read for one. */
  submodules: ReadonlyMap<string, string>
}

const PAGE = 100
/** Pages of one list read side by side. */
const PAGES_AT_ONCE = 6
/** Both sides as base64 in JSON, or one raw. */
const MAX_OUTPUT = PULL_REQUEST_MAX_FILE_BYTES + 1_048_576
/** Files over a megabyte come without their content. */
const RAW = 'Accept: application/vnd.github.raw+json'
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** The patch is left out but for where its parts are: whole files are read instead, and it would make the list a hundred times larger. */
export const FILE_JQ = '{path: .filename, from: .previous_filename, status, additions, deletions, sha, patched: (.patch != null), parts: (if .patch == null then null else [.patch | scan("(?:^|\\n)@@ -([0-9]+)(?:,([0-9]+))? [+]([0-9]+)(?:,([0-9]+))? @@") | map(if . == null then 1 else tonumber end)] end), submodule: (if ((.patch // "") | test("^@@[^\\n]*@@\\n[-+]Subproject commit ")) then .patch else null end)}'

const STATUS: Record<string, ReviewFileStatus> = { added: 'added', copied: 'added', removed: 'deleted', renamed: 'renamed', changed: 'typechange' }

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const repositoryPath = (identity: PullRequestIdentity): string => `repos/${identity.nameWithOwner.split('/').map(encodeURIComponent).join('/')}`
const filePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/')

async function api(run: ExecutableRunner, identity: PullRequestIdentity, args: readonly string[]): Promise<unknown> {
  const { stdout } = await run('gh', ['api', '--hostname', identity.host, ...args], { maxOutput: MAX_OUTPUT })
  return stdout.trim() ? JSON.parse(stdout) : null
}

function sha(value: unknown): string {
  if (!COMMIT_SHA.test(text(value))) throw new Error('GitHub CLI returned an unexpected commit.')
  return value as string
}

function listedFiles(entries: readonly unknown[], headSha: string, truncated: boolean, base: ListedFiles['base']): ListedFiles {
  const submodules = new Map<string, string>()
  const files = entries.map(record).flatMap((entry): PullRequestFile[] => {
    const path = text(entry.path)
    if (!path) return []
    if (entry.submodule) submodules.set(path, text(entry.submodule))
    const status = STATUS[text(entry.status)] ?? 'modified'
    const additions = count(entry.additions)
    const deletions = count(entry.deletions)
    const parts = list(entry.parts).filter((part): part is DiffPart => Array.isArray(part) && part.length === 4 && part.every(Number.isSafeInteger))
    return [{
      path,
      ...(status === 'renamed' && text(entry.from) ? { oldPath: text(entry.from) } : {}),
      status,
      additions,
      deletions,
      // GitHub does not say; a changed file it gives no lines for is one, or is empty.
      binary: entry.patched === false && additions + deletions === 0 && status !== 'renamed',
      countsExact: true,
      version: text(entry.sha),
      ...(parts.length > 0 ? { parts } : {})
    }]
  })
  return { list: { headSha, files, truncated }, base, byPath: new Map(files.map((file) => [file.path, file])), submodules }
}

/** Pages `from` to `to`, a few at a time, in their order. */
async function pages(from: number, to: number, read: (page: number) => Promise<unknown[]>): Promise<unknown[]> {
  const found: unknown[][] = []
  for (let page = from; page <= to; page += PAGES_AT_ONCE) {
    const batch = Array.from({ length: Math.min(PAGES_AT_ONCE, to - page + 1) }, (_, index) => read(page + index))
    found.push(...await Promise.all(batch))
  }
  return found.flat()
}

/** The files of the whole pull request, against the commit its branch left the base at. */
export async function listGitHubPullRequestFiles(run: ExecutableRunner, identity: PullRequestIdentity): Promise<ListedFiles> {
  const repository = repositoryPath(identity)
  const pull = `${repository}/pulls/${identity.number}`
  const page = async (number: number) => list(await api(run, identity, [`${pull}/files?per_page=${PAGE}&page=${number}`, '--jq', `[.[] | ${FILE_JQ}]`]))
  const [facts, first] = await Promise.all([
    api(run, identity, [pull, '--jq', '{head: .head.sha, base: .base.sha, files: .changed_files}']).then(record),
    page(1)
  ])
  const headSha = sha(facts.head)
  const baseSha = sha(facts.base)
  const total = Math.max(count(facts.files), first.length)
  // Every file has the same, and the first one is opened as soon as the list is there. One that failed is asked for again.
  let mergeBase: Promise<string> | null = null
  const base = () => {
    mergeBase ??= api(run, identity, [`${repository}/compare/${baseSha}...${headSha}?per_page=1&page=2`, '--jq', '{base: .merge_base_commit.sha}'])
      .then((answer) => sha(record(answer).base))
    mergeBase.catch(() => { mergeBase = null })
    return mergeBase
  }
  void base().catch(() => undefined)
  const rest = await pages(2, Math.ceil(Math.min(total, PULL_REQUEST_MAX_FILES) / PAGE), page)
  const entries = [...first, ...rest]
  return listedFiles(entries, headSha, total > entries.length, base)
}

/** The files of one commit, against its first parent. */
export async function listGitHubCommitFiles(run: ExecutableRunner, identity: PullRequestIdentity, commit: string): Promise<ListedFiles> {
  const entries: unknown[] = []
  let parent: string | null = null
  let full = true
  for (let page = 1; full && page <= PULL_REQUEST_MAX_FILES / PAGE; page++) {
    const answer = record(await api(run, identity, [`${repositoryPath(identity)}/commits/${commit}?per_page=${PAGE}&page=${page}`, '--jq', `{parent: .parents[0].sha, files: [.files[] | ${FILE_JQ}]}`]))
    parent = answer.parent ? sha(answer.parent) : null
    const files = list(answer.files)
    entries.push(...files)
    full = files.length === PAGE
  }
  return listedFiles(entries, commit, full, async () => parent)
}

/**
 * The diffs of the files of a list, by path, as the host prints them. One longer than `max` characters is left out, and so
 * is a file the host gives no lines for, or that a push changed after the list was read.
 */
export async function readGitHubPullRequestPatches(run: ExecutableRunner, identity: PullRequestIdentity, { list: { files }, byPath }: ListedFiles, max: number): Promise<Map<string, string>> {
  const page = async (number: number) => {
    const { stdout } = await run('gh', [
      'api', '--hostname', identity.host, `${repositoryPath(identity)}/pulls/${identity.number}/files?per_page=${PAGE}&page=${number}`,
      '--jq', `[.[] | select(.patch != null and (.patch | length) <= ${max}) | {path: .filename, sha, patch}]`
    ], { maxOutput: PAGE * max })
    return list(stdout.trim() ? JSON.parse(stdout) : null)
  }
  const entries = (await pages(1, Math.ceil(files.length / PAGE), page)).map(record)
  return new Map(entries.filter((entry) => byPath.get(text(entry.path))?.version === entry.sha).map((entry) => [text(entry.path), text(entry.patch)]))
}

function textSide(bytes: Buffer): ReviewFileSide {
  if (bytes.includes(0)) return { binary: true, size: bytes.length }
  let content: string
  try {
    content = UTF8.decode(bytes)
  } catch {
    return { binary: true, size: bytes.length }
  }
  let lines = 1
  for (let at = content.indexOf('\n'); at >= 0; at = content.indexOf('\n', at + 1)) lines++
  return lines > REVIEW_MAX_FILE_LINES ? { tooLarge: true, size: bytes.length, lines, reason: 'lines' } : { content, size: bytes.length }
}

/** Where a window may load a picture from: GitHub's own file host, or the Enterprise Server the pull request is on. */
function pictureAddress(identity: PullRequestIdentity, address: string): string | null {
  if (address.startsWith('https://raw.githubusercontent.com/')) return address
  if (!address.startsWith('https://')) return null
  const { hostname } = new URL(address)
  return hostname === identity.host || hostname.endsWith(`.${identity.host}`) ? address : null
}

async function readSide(run: ExecutableRunner, identity: PullRequestIdentity, path: string, commit: string): Promise<{ side: ReviewFileSide; address: string | null }> {
  const endpoint = `${repositoryPath(identity)}/contents/${filePath(path)}?ref=${commit}`
  const picture = isPicturePath(path)
  const answer = record(await api(run, identity, [endpoint, '--jq', `{size, encoding, address: .download_url, content: ${picture ? 'null' : '.content'}}`]))
  const size = count(answer.size)
  if (picture) return { side: { binary: true, size }, address: pictureAddress(identity, text(answer.address)) }
  if (size > PULL_REQUEST_MAX_FILE_BYTES) return { side: { tooLarge: true, size, reason: 'bytes' }, address: null }
  if (answer.encoding === 'base64') return { side: textSide(Buffer.from(text(answer.content), 'base64')), address: null }
  const { stdout } = await run('gh', ['api', '--hostname', identity.host, endpoint, '-H', RAW], { maxOutput: MAX_OUTPUT })
  // Read as text, so what is not text came with replacement marks in it.
  return { side: stdout.includes('\0') || stdout.includes('\ufffd') ? { binary: true, size } : textSide(Buffer.from(stdout)), address: null }
}

/** Both sides of one file of a list. */
export async function readGitHubPullRequestFile(run: ExecutableRunner, identity: PullRequestIdentity, listed: ListedFiles, file: PullRequestFile): Promise<PullRequestFileContent> {
  const submodule = listed.submodules.get(file.path)
  if (submodule !== undefined) {
    const side = (mark: string): ReviewFileSide => {
      const line = submodule.split('\n').find((candidate) => candidate.startsWith(`${mark}Subproject commit `))
      return line ? { content: `${line.slice(1)}\n`, size: line.length } : null
    }
    return { original: side('-'), modified: side('+') }
  }
  const base = file.status === 'added' ? null : await listed.base()
  const [original, modified] = await Promise.all([
    base === null ? null : readSide(run, identity, file.oldPath ?? file.path, base),
    file.status === 'deleted' ? null : readSide(run, identity, file.path, listed.list.headSha)
  ])
  const images = original?.address || modified?.address ? { original: original?.address ?? null, modified: modified?.address ?? null } : undefined
  return { original: original?.side ?? null, modified: modified?.side ?? null, ...(images ? { images } : {}) }
}

const COMMITS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { commits(last: ${PULL_REQUEST_COMMITS_PAGE}, before: $before) {
    totalCount pageInfo { hasPreviousPage startCursor }
    nodes { commit { oid message committedDate author { name user { login } } statusCheckRollup { state } } }
  } } }
}`

/** The most characters kept of a commit's description. */
const COMMIT_BODY_CHARS = 8_000
/** GitHub's own headline is cut at 72 characters, so the title is the message's first line. */
const COMMITS_JQ = `.data.repository.pullRequest.commits | .nodes[].commit.message |= {title: (split("\\n")[0] | .[:500]), body: (split("\\n")[1:] | join("\\n") | .[:${COMMIT_BODY_CHARS + 1}])}`

const CHECKS: Record<string, CommitChecks> = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' }

/** A page of commits, newest first. Only GitHub's GraphQL API says how the checks of many commits stand in one request. */
export async function listGitHubPullRequestCommits(run: ExecutableRunner, identity: PullRequestIdentity, before: string | null): Promise<PullRequestCommits> {
  const [owner, name] = identity.nameWithOwner.split('/')
  const answer = record(await api(run, identity, [
    'graphql', '-f', `query=${COMMITS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${identity.number}`,
    ...(before ? ['-f', `before=${before}`] : []), '--jq', COMMITS_JQ
  ]))
  if (!Array.isArray(answer.nodes)) throw new Error('GitHub CLI returned an unexpected commits response.')
  const page = record(answer.pageInfo)
  const commits = answer.nodes.map((node) => record(record(node).commit)).map((commit): PullRequestCommit => {
    const author = record(commit.author)
    const message = record(commit.message)
    const body = text(message.body).trim()
    return {
      sha: sha(commit.oid),
      title: text(message.title),
      body: body.length > COMMIT_BODY_CHARS ? `${body.slice(0, COMMIT_BODY_CHARS)}…` : body,
      author: text(record(author.user).login) || text(author.name),
      committedAt: text(commit.committedDate),
      checks: CHECKS[text(record(commit.statusCheckRollup).state)] ?? null
    }
  })
  return { commits: commits.reverse(), total: count(answer.totalCount), before: page.hasPreviousPage === true ? text(page.startCursor) || null : null }
}

/** Whether a failed call says that the host has no such commit or file. */
export function saysNotFound(error: unknown): boolean {
  rethrowGitPolicyError(error)
  return /\(HTTP (?:404|422)\)/.test(processMessage(error))
}
