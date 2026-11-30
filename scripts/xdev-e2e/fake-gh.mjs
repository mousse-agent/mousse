#!/usr/bin/env node
// A fake GitHub CLI for `node scripts/xdev-e2e.mjs`, installed as `gh` in each container. It answers the calls Start
// from pull request and Clone into make for the repository `xdev/app`, whose "GitHub" is that computer's local
// `git daemon` (git://localhost/xdev/app.git, served from /data/git). Pull request N is the ref `refs/pull/N/head`
// there. It never reaches the network and has no account. tests/xdevE2eFakes.test.ts reads its answers with the app's
// own parsers.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const REPO = 'xdev/app'
export const REPO_URL = `https://localhost/${REPO}`
/** The `origin` a project of this repository has, as `git remote -v` shows it. */
export const REMOTE_URL = `git://localhost/${REPO}.git`
const BARE = `/data/git/${REPO}.git`

/** Pull request `number` as `gh pr view --json …` gives it, at head commit `head`. */
export function pullRequestView(number, head) {
  return {
    number,
    title: `xdev change ${number}`,
    url: `${REPO_URL}/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    body: 'A pull request of the xdev-e2e harness.',
    author: { login: 'xdev' },
    baseRefName: 'main',
    headRefName: `change-${number}`,
    headRefOid: head,
    headRepository: { name: 'app' },
    headRepositoryOwner: { login: 'xdev' },
    isCrossRepository: false,
    reviewDecision: '',
    reviews: [],
    comments: [],
    statusCheckRollup: [],
    updatedAt: '2026-11-30T00:00:00Z',
    mergedAt: null,
    closedAt: null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN'
  }
}

/**
 * What `gh <args>` prints: `{ out }` (a string or JSON), or `{ error }` with gh's words. `headOf(n)` is pull request n's
 * head commit, undefined when there is none; `clone(repository, folder)` makes the clone.
 */
export function answer(args, { headOf, clone }) {
  const [command, sub] = args
  if (command === '--version') return { out: 'gh version 2.99.0 (xdev-e2e)' }
  if (command === 'auth') return { out: 'Logged in to localhost as xdev' }
  if (command === 'repo' && sub === 'clone') {
    const [repository, destination] = args.slice(2)
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !destination) return { error: 'usage: gh repo clone <owner>/<name> <folder>' }
    clone(repository, destination)
    return { out: '' }
  }
  if (command === 'repo' && sub === 'view') return { out: args.includes('defaultBranchRef') ? 'main' : { nameWithOwner: REPO, url: REPO_URL } }
  if (command === 'pr' && sub === 'view') {
    const number = Number(args[2])
    const head = headOf(number)
    if (!head) return { error: `GraphQL: Could not resolve to a PullRequest with the number of ${number}. (repository.pullRequest)` }
    return { out: pullRequestView(number, head) }
  }
  if (command === 'pr' && sub === 'list') return { out: [] }
  if (command === 'api') {
    const path = args.find((arg) => arg.startsWith('repos/')) ?? ''
    if (path.includes('/comments')) return { out: [] }
    if (args.includes('.author_association')) return { out: 'OWNER' }
    return { out: {} }
  }
  return { error: `xdev-e2e fake gh: unsupported call: gh ${args.join(' ')}` }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = answer(process.argv.slice(2), {
    headOf: (number) => {
      try {
        return execFileSync('git', ['--git-dir', BARE, 'rev-parse', '--verify', `refs/pull/${number}/head^{commit}`], { encoding: 'utf8' }).trim()
      } catch {
        return undefined
      }
    },
    clone: (repository, destination) => execFileSync('git', ['clone', '--quiet', `git://localhost/${repository}.git`, destination], { stdio: 'inherit' })
  })
  if (result.error) {
    process.stderr.write(`${result.error}\n`)
    process.exit(1)
  }
  if (result.out !== '') process.stdout.write(typeof result.out === 'string' ? `${result.out}\n` : `${JSON.stringify(result.out)}\n`)
}
