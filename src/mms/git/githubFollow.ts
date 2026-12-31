import type { PullRequestStanding } from '../../shared/pullRequests'
import type { FoundPullRequest, PushedBranch } from './CodeHost'
import { CHECK_COUNT_FIELDS, checkCounts, count, nodes, object, text, type Fields } from './githubLists'
import type { ExecutableRunner } from './ghRunner'
import { upper } from './githubStates'

/** Which pull requests hold what was pushed, and where the listed ones stand: one GraphQL request for all of them. */

const STANDING_FIELDS = `number title url state isDraft repository{nameWithOwner} ${CHECK_COUNT_FIELDS}`
/** The newest pull requests of a branch name, and the newest commits of each, that a pushed commit is looked for in. */
const BRANCH_PULLS = 5
const PULL_COMMITS = 20
/** How far this computer's clock and the host's may be apart. */
const CLOCK_SKEW_MS = 60_000

function followQuery(pushes: number, urls: number): string {
  const pushed = Array.from({ length: pushes }, (_, index) => {
    const pulls = `pullRequests(headRefName:$b${index},first:${BRANCH_PULLS},orderBy:{field:CREATED_AT,direction:DESC}){nodes{${STANDING_FIELDS} closedAt headRepository{nameWithOwner} commits(last:${PULL_COMMITS}){nodes{commit{oid}}}}}`
    // A fork's pull requests are in the repository it was forked from.
    return `p${index}:repository(owner:$o${index},name:$n${index}){nameWithOwner ${pulls} parent{${pulls}}}`
  })
  const listed = Array.from({ length: urls }, (_, index) => `l${index}:resource(url:$u${index}){...on PullRequest{${STANDING_FIELDS}}}`)
  const variables = [
    ...pushed.flatMap((_, index) => [`$o${index}:String!`, `$n${index}:String!`, `$b${index}:String!`]),
    ...listed.map((_, index) => `$u${index}:URI!`)
  ]
  return `query(${variables.join(',')}){viewer{login} ${[...pushed, ...listed].join(' ')}}`
}

function foundPullRequest(node: Fields, askedAt: number): FoundPullRequest[] {
  const state = upper(node.state).toLowerCase()
  const nameWithOwner = text(object(node.repository).nameWithOwner)
  if (!count(node.number) || !text(node.url) || !nameWithOwner || (state !== 'open' && state !== 'closed' && state !== 'merged')) return []
  return [{ number: count(node.number), nameWithOwner, url: text(node.url), title: text(node.title), state, isDraft: node.isDraft === true, checkCounts: checkCounts(node.statusCheckRollup), askedAt }]
}

/**
 * The pull requests from exactly the pushed branch (another fork can have one of that name) that hold the pushed commit.
 * One that was merged or closed before the push had it from an earlier one, before the branch was made anew. Null when
 * the host did not answer about the repository.
 */
function pullRequestsOf(answer: unknown, { commit, at }: PushedBranch, askedAt: number): FoundPullRequest[] | null {
  const repository = object(answer)
  const pushedTo = text(repository.nameWithOwner).toLowerCase()
  if (!pushedTo) return null
  return [...nodes(repository.pullRequests), ...nodes(object(repository.parent).pullRequests)]
    .filter((node) => text(object(node.headRepository).nameWithOwner).toLowerCase() === pushedTo
      && !(Date.parse(text(node.closedAt)) < at - CLOCK_SKEW_MS)
      && nodes(node.commits).some((entry) => object(entry.commit).oid === commit))
    .flatMap((node) => foundPullRequest(node, askedAt))
}

/** What GitHub answered, also when it names some repository or address it does not have; null when it answered nothing. */
function answered(stdout: unknown): Fields | null {
  try {
    const data = object(object(JSON.parse(text(stdout))).data)
    return data.viewer ? data : null
  } catch {
    return null
  }
}

export async function followGitHubPullRequests(
  run: ExecutableRunner,
  host: string,
  pushes: readonly PushedBranch[],
  urls: readonly string[],
  askedAt: number
): Promise<{ found: Array<FoundPullRequest[] | null>; standings: PullRequestStanding[] }> {
  const values = [
    ...pushes.flatMap(({ nameWithOwner, branch }, index) => {
      const [owner, name] = nameWithOwner.split('/')
      return [`o${index}=${owner}`, `n${index}=${name}`, `b${index}=${branch}`]
    }),
    ...urls.map((url, index) => `u${index}=${url}`)
  ]
  let data: Fields | null = null
  try {
    const { stdout } = await run('gh', ['api', 'graphql', '--hostname', host, '-f', `query=${followQuery(pushes.length, urls.length)}`, ...values.flatMap((value) => ['-f', value])], { maxOutput: 4 * 1024 * 1024 })
    data = answered(stdout)
  } catch (error) {
    // gh fails when any part of the answer does (a repository that is gone); the rest of it still counts.
    data = answered((error as { stdout?: unknown } | null)?.stdout)
    if (!data) throw error
  }
  if (!data) throw new Error('GitHub CLI returned an unexpected answer.')
  const answers = data
  const found = pushes.map((push, index) => pullRequestsOf(answers[`p${index}`], push, askedAt))
  return { found, standings: [...found.flatMap((pulls) => pulls ?? []), ...urls.flatMap((_, index) => foundPullRequest(object(answers[`l${index}`]), askedAt))] }
}
