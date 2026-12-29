import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IssueLabel } from '../../shared/issues'
import type { PullRequestChange, PullRequestChanged, PullRequestChoiceKind, PullRequestChoices, TextEdit } from '../../shared/pullRequestChanges'
import type { PullRequestIdentity } from '../../shared/pullRequests'
import { ghFailureText, isMissingExecutable, removeTempFolder, type ExecutableRunner } from './ghRunner'
import { applyRemarkChange, RemarkRefusal, type RemarkWriter } from './githubRemarks'
import { rethrowGitPolicyError, type UserAction } from './gitPolicy'

/**
 * Changes to a pull request or issue on GitHub, and what its pickers offer. Labels, people, text and state go through
 * the REST API: one request each, the same for a pull request and an issue, and answered with what is there now. gh's
 * own `pr edit` reads the pull request and the repository's labels and projects first, and needs a token that may read
 * the organization.
 */

/**
 * Why GitHub refused a change, in words for a person. `access`: the account may not; `text-changed`: someone else edited
 * the text first; `unanswered`: GitHub never said what became of a comment or review.
 */
export class PullRequestChangeError extends Error {
  constructor(message: string, readonly kind: 'access' | 'text-changed' | 'unanswered' | 'failed' = 'failed') {
    super(message)
    this.name = 'PullRequestChangeError'
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** GitHub's labels, whether from gh's JSON or the REST API; one without a name is left out. */
export function gitHubLabels(value: unknown): IssueLabel[] {
  return list(value).flatMap((entry) => {
    const label = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const name = text(label.name)
    return name ? [{ name, color: /^[0-9a-f]{6}$/i.test(text(label.color)) ? text(label.color) : '', description: text(label.description) }] : []
  })
}

/** Who is asked to review, from `{reviewers, teams}`: logins, then teams as `owner/team`. */
export function gitHubReviewRequests(value: Record<string, unknown>, nameWithOwner: string): string[] {
  const owner = nameWithOwner.split('/')[0]
  return [...list(value.reviewers).map(text), ...list(value.teams).map(text).map((team) => team && `${owner}/${team}`)].filter(Boolean)
}

const LABELS_JQ = '[.[] | {name, color, description}]'
const ASSIGNEES_JQ = '[.assignees[].login]'
const REVIEWERS_JQ = '{reviewers: [.requested_reviewers[]?.login], teams: [.requested_teams[]?.slug]}'
const PAGE_SIZE = 100
/** Pages of labels or people read for a picker. */
const MAX_PAGES = 5

function repositoryPath(identity: PullRequestIdentity): string {
  return `repos/${identity.nameWithOwner.split('/').map(encodeURIComponent).join('/')}`
}

/** Runs `gh api` and parses what its projection printed. */
async function api(run: ExecutableRunner, identity: PullRequestIdentity, args: readonly string[], userRequested?: UserAction): Promise<unknown> {
  const { stdout } = await run('gh', ['api', '--hostname', identity.host, ...args], userRequested ? { userRequested } : {})
  return stdout.trim() ? JSON.parse(stdout) : null
}

export async function readGitHubChoices(run: ExecutableRunner, identity: PullRequestIdentity, what: PullRequestChoiceKind): Promise<PullRequestChoices> {
  const repository = repositoryPath(identity)
  const [endpoint, projection] = what === 'labels' ? ['labels', LABELS_JQ] : ['assignees', '[.[] | {login, photo: .avatar_url}]']
  const pages = async (): Promise<{ entries: unknown[]; truncated: boolean }> => {
    const entries: unknown[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const read = list(await api(run, identity, [`${repository}/${endpoint}?per_page=${PAGE_SIZE}&page=${page}`, '--jq', projection]))
      entries.push(...read)
      if (read.length < PAGE_SIZE) return { entries, truncated: false }
    }
    return { entries, truncated: true }
  }
  const permission = api(run, identity, [repository, '--jq', '.permissions // {} | if has("triage") then .triage else null end']).catch((error: unknown) => {
    rethrowGitPolicyError(error)
    return null
  })
  const [{ entries, truncated }, canChange] = await Promise.all([pages(), permission])
  const people = what === 'people' ? (entries as Array<{ login?: unknown; photo?: unknown }>).map(({ login, photo }) => [text(login), text(photo)] as const).filter(([login]) => login) : []
  return {
    labels: what === 'labels' ? gitHubLabels(entries) : [],
    people: people.map(([login]) => login),
    photos: Object.fromEntries(people.filter(([, photo]) => photo)),
    truncated,
    canChange: typeof canChange === 'boolean' ? canChange : null
  }
}

/** The role a change needs in the repository, where one is enough; triage covers labels, people and state. */
const ACCESS: Record<PullRequestChange['type'], { doing: string; role?: 'triage' | 'write' }> = {
  labels: { doing: 'Changing labels', role: 'triage' },
  assignees: { doing: 'Assigning people', role: 'triage' },
  reviewers: { doing: 'Asking for a review', role: 'triage' },
  state: { doing: 'Closing or reopening this', role: 'triage' },
  text: { doing: 'Editing this', role: 'write' },
  draft: { doing: 'Changing the draft state', role: 'write' },
  'update-branch': { doing: 'Updating the branch', role: 'write' },
  rerun: { doing: 'Running checks again', role: 'write' },
  'approve-runs': { doing: 'Approving a workflow run', role: 'write' },
  comment: { doing: 'Commenting' },
  reply: { doing: 'Replying' },
  review: { doing: 'Reviewing' },
  edit: { doing: 'Editing this' },
  delete: { doing: 'Deleting this' },
  react: { doing: 'Reacting' },
  resolve: { doing: 'Resolving threads', role: 'write' }
}

function accessRefusal(type: PullRequestChange['type'], identity: PullRequestIdentity): PullRequestChangeError {
  const { doing, role } = ACCESS[type]
  return new PullRequestChangeError(role
    ? `${doing} needs ${role} access to ${identity.nameWithOwner}, which your GitHub account doesn’t have.`
    : `${doing} isn’t open to your GitHub account in ${identity.nameWithOwner}.`, 'access')
}

/** What GitHub says when the account may not: its own words, or that nothing is there, for a repository it can only read. */
const NO_ACCESS = /must have [\w ]*(?:rights|access|permission)|not accessible by|does not have the correct permissions|\bnot found \(http 404\)/i

/** What GitHub says is wrong, from its own answer: gh prints that, and names only the kind of failure ("Unprocessable Entity"). */
function reasonsIn(answer: unknown): string {
  try {
    const { errors } = JSON.parse(String(answer)) as { errors?: unknown }
    const reasons = (Array.isArray(errors) ? errors : []).map((item: unknown) => (typeof item === 'string' ? item : (item as { message?: unknown } | null)?.message))
    return reasons.filter((reason): reason is string => typeof reason === 'string' && reason.trim() !== '').join('. ').replace(/\s+/g, ' ').slice(0, 300)
  } catch {
    return ''
  }
}

function refusal(error: unknown, type: PullRequestChange['type'], identity: PullRequestIdentity): Error {
  rethrowGitPolicyError(error)
  if (error instanceof PullRequestChangeError) return error
  if (error instanceof RemarkRefusal) return new PullRequestChangeError(error.message, error.kind)
  if (isMissingExecutable(error)) return new PullRequestChangeError('GitHub CLI (gh) was not found. Install it and try again.')
  const said = ghFailureText(error)
  if (NO_ACCESS.test(said)) return accessRefusal(type, identity)
  return new PullRequestChangeError(reasonsIn((error as { stdout?: unknown } | null)?.stdout) || said.replace(/^gh: /, '').replace(/ \(HTTP \d+\)$/, ''))
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** What the host has is not what the person started from: whatever changed it meanwhile must not be overwritten. */
function changedMeanwhile(edit: TextEdit | undefined, now: unknown): boolean {
  // A text box writes line ends its own way.
  const lines = (value: string) => value.replace(/\r\n?/g, '\n')
  return edit !== undefined && lines(edit.from) !== lines(text(now))
}

export async function applyGitHubChange(
  run: ExecutableRunner,
  identity: PullRequestIdentity,
  kind: 'pull' | 'issue',
  change: PullRequestChange,
  userRequested: UserAction,
  remarks: Pick<RemarkWriter, 'viewer' | 'lineComment'>
): Promise<PullRequestChanged> {
  const issue = `${repositoryPath(identity)}/issues/${identity.number}`
  const pull = `${repositoryPath(identity)}/pulls/${identity.number}`
  // `-f` sends its value as it is written, so a name that starts with a dash or an @ is only a name.
  const send = (method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', endpoint: string, values: ReadonlyArray<readonly [string, string]>, projection: string) =>
    api(run, identity, ['--method', method, endpoint, ...values.flatMap(([key, value]) => ['-f', `${key}=${value}`]), '--jq', projection], userRequested)
  const pr = (...args: string[]) =>
    run('gh', ['pr', args[0], String(identity.number), `--repo=${identity.host}/${identity.nameWithOwner}`, ...args.slice(1)], { userRequested })

  try {
    switch (change.type) {
      case 'labels': {
        let labels: unknown
        if (change.add.length > 0) labels = await send('POST', `${issue}/labels`, change.add.map((name) => ['labels[]', name] as const), LABELS_JQ)
        for (const name of change.remove) {
          try {
            labels = await send('DELETE', `${issue}/labels/${encodeURIComponent(name)}`, [], LABELS_JQ)
          } catch (error) {
            // Someone removed it first, which is what was asked.
            if (!/label does not exist/i.test(ghFailureText(error))) throw error
            labels = await api(run, identity, [`${issue}/labels?per_page=${PAGE_SIZE}`, '--jq', LABELS_JQ])
          }
        }
        return { labels: gitHubLabels(labels) }
      }
      case 'assignees': {
        let assignees: string[] = []
        const people = (names: readonly string[]) => names.map((name) => ['assignees[]', name] as const)
        const answer = (value: unknown) => list(value).map(text).filter(Boolean)
        if (change.add.length > 0) assignees = answer(await send('POST', `${issue}/assignees`, people(change.add), ASSIGNEES_JQ))
        // GitHub leaves out who it won't assign, without saying so.
        const missing = change.add.filter((name) => !assignees.some((login) => sameName(login, name)))
        if (missing.length > 0) throw new PullRequestChangeError(`GitHub didn’t assign ${missing.join(', ')}. Assigning needs triage access, and only people of ${identity.nameWithOwner} can be assigned.`)
        if (change.remove.length > 0) assignees = answer(await send('DELETE', `${issue}/assignees`, people(change.remove), ASSIGNEES_JQ))
        return { assignees }
      }
      case 'reviewers': {
        let answer: unknown
        const people = (names: readonly string[]) => names.map((name) => (name.includes('/') ? ['team_reviewers[]', name.split('/')[1]] : ['reviewers[]', name]) as [string, string])
        if (change.add.length > 0) answer = await send('POST', `${pull}/requested_reviewers`, people(change.add), REVIEWERS_JQ)
        if (change.remove.length > 0) answer = await send('DELETE', `${pull}/requested_reviewers`, people(change.remove), REVIEWERS_JQ)
        return { reviewRequests: gitHubReviewRequests((answer ?? {}) as Record<string, unknown>, identity.nameWithOwner) }
      }
      case 'state': {
        const values: Array<[string, string]> = [['state', change.open ? 'open' : 'closed'], ...(change.reason ? [['state_reason', change.reason] as [string, string]] : [])]
        await send('PATCH', kind === 'issue' ? issue : pull, values, '.number')
        return { state: change.open ? 'open' : 'closed', ...(kind === 'issue' ? { stateReason: change.open ? 'reopened' : change.reason ?? 'completed' } : {}) }
      }
      case 'text': {
        // GitHub has no "only if unchanged" for this, so the check is a read right before the write.
        const now = await api(run, identity, [issue, '--jq', '{title, body}']) as { title?: unknown; body?: unknown } | null
        if (changedMeanwhile(change.body, now?.body)) throw new PullRequestChangeError('The description changed on GitHub since you started to edit it, so it was not saved. Copy your text, refresh and edit it again.', 'text-changed')
        if (changedMeanwhile(change.title, now?.title)) throw new PullRequestChangeError('The title changed on GitHub since you started to edit it, so it was not saved. Refresh and edit it again.', 'text-changed')
        const changed = { ...(change.title ? { title: change.title.to.trim() } : {}), ...(change.body ? { body: change.body.to } : {}) }
        // A description can be longer than a command line may be.
        const directory = await mkdtemp(join(tmpdir(), 'mousse-pr-'))
        try {
          const input = join(directory, 'text.json')
          await writeFile(input, JSON.stringify(changed), 'utf8')
          await api(run, identity, ['--method', 'PATCH', issue, '--input', input, '--jq', '.number'], userRequested)
        } finally {
          await removeTempFolder(directory)
        }
        return changed
      }
      case 'draft':
        // Only gh's own command: the REST API can't change it.
        await pr('ready', ...(change.draft ? ['--undo'] : []))
        return { isDraft: change.draft }
      case 'update-branch':
        await pr('update-branch', ...(change.method === 'rebase' ? ['--rebase'] : []))
        return {}
      case 'rerun':
      case 'approve-runs': {
        const [of, action] = change.type === 'approve-runs' ? ['runs', 'approve'] : change.what === 'job' ? ['jobs', 'rerun'] : ['runs', 'rerun-failed-jobs']
        let refused: unknown
        // One run that can't start again (too old, already running) must not hold back the others.
        for (const id of change.ids) {
          await api(run, identity, ['--method', 'POST', `${repositoryPath(identity)}/actions/${of}/${id}/${action}`], userRequested).catch((error: unknown) => {
            rethrowGitPolicyError(error)
            refused ??= error
          })
        }
        if (refused) throw refused
        return {}
      }
      default:
        return await applyRemarkChange({ run, page: identity, userRequested, ...remarks }, change)
    }
  } catch (error) {
    throw refusal(error, change.type, identity)
  }
}
