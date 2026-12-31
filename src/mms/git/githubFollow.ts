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

function foundPullRequest(node: Fields): FoundPullRequest[] {
  const state = upper(node.state).toLowerCase()
  const nameWithOwner = text(object(node.repository).nameWithOwner)
  if (!count(node.number) || !text(node.url) || !nameWithOwner || (state !== 'open' && state !== 'closed' && state !== 'merged')) return []
  return [{ number: count(node.number), nameWithOwner, url: text(node.url), title: text(node.title), state, isDraft: node.isDraft === true, checkCounts: checkCounts(node.statusCheckRollup) }]
}

/**
 * The pull requests from exactly the pushed branch (another fork can have one of that name) that hold the pushed commit.
 * One that was merged or closed before the push had it from an earlier one, before the branch was made anew. Null when
 * the host did not answer about the repository.
 */
function pullRequestsOf(answer: unknown, { commit, at }: PushedBranch): FoundPullRequest[] | null {
  const repository = object(answer)
  const pushedTo = text(repository.nameWithOwner).toLowerCase()
  if (!pushedTo) return null
  return [...nodes(repository.pullRequests), ...nodes(object(repository.parent).pullRequests)]
    .filter((node) => text(object(node.headRepository).nameWithOwner).toLowerCase() === pushedTo
      && !(Date.parse(text(node.closedAt)) < at - CLOCK_SKEW_MS)
      && nodes(node.commits).some((entry) => object(entry.commit).oid === commit))
    .flatMap(foundPullRequest)
}

interface Answer {
  data: Fields
  /** Where it failed, from the part of the request down: a repository GitHub does not have, checks it could not read. */
  failed: readonly unknown[][]
}

/** What GitHub answered, also when some of it failed; null when it answered nothing, or does not say what failed. */
function answered(stdout: unknown): Answer | null {
  try {
    const { data: said, errors } = object(JSON.parse(text(stdout)))
    const data = object(said)
    const failed = (Array.isArray(errors) ? errors : []).map((error) => object(error).path)
    return data.viewer && failed.every(Array.isArray) ? { data, failed } : null
  } catch {
    return null
  }
}

export async function followGitHubPullRequests(
  run: ExecutableRunner,
  host: string,
  pushes: readonly PushedBranch[],
  urls: readonly string[]
): Promise<{ found: Array<FoundPullRequest[] | null>; listed: FoundPullRequest[] }> {
  const values = [
    ...pushes.flatMap(({ nameWithOwner, branch }, index) => {
      const [owner, name] = nameWithOwner.split('/')
      return [`o${index}=${owner}`, `n${index}=${name}`, `b${index}=${branch}`]
    }),
    ...urls.map((url, index) => `u${index}=${url}`)
  ]
  let answer: Answer | null = null
  try {
    const { stdout } = await run('gh', ['api', 'graphql', '--hostname', host, '-f', `query=${followQuery(pushes.length, urls.length)}`, ...values.flatMap((value) => ['-f', value])], { maxOutput: 4 * 1024 * 1024 })
    answer = answered(stdout)
  } catch (error) {
    // gh fails when any part of the answer does (a repository that is gone); the rest of it still counts.
    answer = answered((error as { stdout?: unknown } | null)?.stdout)
    if (!answer) throw error
  }
  if (!answer) throw new Error('GitHub CLI returned an unexpected answer.')
  const { data, failed } = answer
  // An answer with a part missing is none: checks that could not be read are not a pull request without checks. Only the
  // repository a fork is of may be missing as a whole: GitHub does not show it to everyone.
  const found = pushes.map((push, index) => {
    const missing = failed.filter(([part]) => part === `p${index}`)
    const pulls = missing.every(([, ...at]) => at.join() === 'parent') ? pullRequestsOf(data[`p${index}`], push) : null
    return pulls?.length || !missing.length ? pulls : null
  })
  const listed = urls.flatMap((_, index) => failed.some(([part]) => part === `l${index}`) ? [] : foundPullRequest(object(data[`l${index}`])))
  return { found, listed }
}
