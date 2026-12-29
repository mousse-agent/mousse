import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { assertGitAllowed, GitPolicyError, type UserAction } from '../src/mms/git/gitPolicy'
import { GitHubCodeHost } from '../src/mms/git/GitHubCodeHost'
import { parsePullRequestChange, type PullRequestChange } from '../src/shared/pullRequestChanges'

/**
 * What Mousse asks `gh` for when a person changes a pull request or issue. The answers are written by hand from GitHub's
 * REST documentation; the arguments are the ones the app sends.
 */
const pull = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const button: UserAction = { via: 'button', label: 'Change labels' }
const failure = (stderr: string) => Object.assign(new Error('exit 1'), { stderr })

/** Runs a change against `answers`, matched by the arguments' text, and returns what was asked. The central Git check applies as in the app. */
function host(answers: ReadonlyArray<[match: string, answer: unknown]>) {
  const asked: string[][] = []
  const inputs: unknown[] = []
  const run: ExecutableRunner = async (executable, args, options) => {
    assertGitAllowed({ executable: executable as 'gh', args, cwd: '/', userRequested: options?.userRequested })
    if (args[0] === '--version') return { stdout: '', stderr: '' }
    if (args.includes('user')) return { stdout: 'octocat\n', stderr: '' }
    asked.push([...args])
    const input = args.indexOf('--input')
    if (input > 0) inputs.push(JSON.parse(readFileSync(args[input + 1], 'utf8')))
    const answer = answers.find(([match]) => args.join(' ').includes(match))?.[1]
    if (answer === undefined) throw new Error(`unexpected ${args.join(' ')}`)
    if (answer instanceof Error) throw answer
    return { stdout: JSON.stringify(answer), stderr: '' }
  }
  return { codeHost: new GitHubCodeHost(run), asked, inputs }
}

/** The arguments without the projection of the answer. */
const plain = (args: readonly string[]) => args.slice(0, args.includes('--jq') ? args.indexOf('--jq') : undefined).join(' ')

describe('changing a pull request or issue on GitHub', () => {
  it('adds the new labels before it takes the old ones off, each name as one argument whatever is in it', async () => {
    const { codeHost, asked } = host([['POST', [{ name: 'x' }]], ['DELETE', [{ name: 'ready', color: '22a778', description: '' }]]])
    const changed = await codeHost.changeByIdentity(pull, 'issue', { type: 'labels', add: ['ready', '--delete', '@/etc/passwd', 'a, b'], remove: ['needs work/now?'] }, button)
    expect(asked.map((args) => args.slice(0, args.indexOf('--jq')))).toEqual([
      ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=ready', '-f', 'labels[]=--delete', '-f', 'labels[]=@/etc/passwd', '-f', 'labels[]=a, b'],
      ['api', '--hostname', 'github.com', '--method', 'DELETE', 'repos/acme/app/issues/7/labels/needs%20work%2Fnow%3F']
    ])
    expect(changed).toEqual({ labels: [{ name: 'ready', color: '22a778', description: '' }] })
  })

  it.each<[string, 'pull' | 'issue', PullRequestChange, unknown, string[], unknown]>([
    ['asks people and a team for a review', 'pull', { type: 'reviewers', add: ['mona', 'acme/core'], remove: [] }, { reviewers: ['mona'], teams: ['core'] },
      ['api --hostname github.com --method POST repos/acme/app/pulls/7/requested_reviewers -f reviewers[]=mona -f team_reviewers[]=core'], { reviewRequests: ['mona', 'acme/core'] }],
    ['closes an issue as not planned', 'issue', { type: 'state', open: false, reason: 'not_planned' }, 7,
      ['api --hostname github.com --method PATCH repos/acme/app/issues/7 -f state=closed -f state_reason=not_planned'], { state: 'closed', stateReason: 'not_planned' }],
    ['reopens a pull request', 'pull', { type: 'state', open: true }, 7,
      ['api --hostname github.com --method PATCH repos/acme/app/pulls/7 -f state=open'], { state: 'open' }],
    ['marks a pull request ready', 'pull', { type: 'draft', draft: false }, '', ['pr ready 7 --repo=github.com/acme/app'], { isDraft: false }],
    ['makes a pull request a draft', 'pull', { type: 'draft', draft: true }, '', ['pr ready 7 --repo=github.com/acme/app --undo'], { isDraft: true }],
    ['rebases the branch', 'pull', { type: 'update-branch', method: 'rebase' }, '', ['pr update-branch 7 --repo=github.com/acme/app --rebase'], {}]
  ])('%s', async (_name, kind, change, answer, commands, changed) => {
    const { codeHost, asked } = host([['', answer]])
    expect(await codeHost.changeByIdentity(pull, kind, change, button)).toEqual(changed)
    expect(asked.map(plain)).toEqual(commands)
  })

  it('refuses to write over a description that changed meanwhile, and writes nothing', async () => {
    const { codeHost, asked, inputs } = host([['{title, body}', { title: 'Old', body: 'Someone else wrote this.' }]])
    await expect(codeHost.changeByIdentity(pull, 'pull', { type: 'text', body: { from: 'As I saw it', to: 'Mine' } }, button)).rejects.toMatchObject({ kind: 'text-changed' })
    expect(asked).toHaveLength(1)
    expect(inputs).toEqual([])
  })

  it('writes only the text that was edited, whole, when it is still as it was apart from line ends', async () => {
    const { codeHost, inputs } = host([['{title, body}', { title: 'Someone renamed it', body: 'one\r\ntwo' }], ['PATCH', 7]])
    const to = `-f @x "quoted" $(rm) \`y\`\n${'long '.repeat(12_000)}`
    await expect(codeHost.changeByIdentity(pull, 'pull', { type: 'text', body: { from: 'one\ntwo', to } }, button)).resolves.toEqual({ body: to })
    expect(inputs).toEqual([{ body: to }])
  })

  it.each([
    ['gh: Must have admin rights to Repository. (HTTP 403)', 'access', /triage access to acme\/app.*signed in as octocat/],
    ['gh: Not Found (HTTP 404)', 'access', /triage access to acme\/app/],
    ['gh: API rate limit exceeded for user ID 1. (HTTP 403)', 'failed', /^API rate limit exceeded for user ID 1\.$/]
  ])('says why a label was refused: %s', async (stderr, kind, message) => {
    const { codeHost } = host([['', failure(stderr)]])
    await expect(codeHost.changeByIdentity(pull, 'pull', { type: 'labels', add: ['ready'], remove: [] }, button)).rejects.toMatchObject({ kind, message: expect.stringMatching(message) })
  })

  it('takes a label off that someone else took off first', async () => {
    const { codeHost } = host([['DELETE', failure('gh: Label does not exist (HTTP 404)')], ['labels?per_page', [{ name: 'bug', color: '', description: '' }]]])
    await expect(codeHost.changeByIdentity(pull, 'pull', { type: 'labels', add: [], remove: ['ready'] }, button)).resolves.toMatchObject({ labels: [{ name: 'bug' }] })
  })

  it('says so when GitHub leaves out someone it was asked to assign', async () => {
    const { codeHost } = host([['POST', ['mona']]])
    await expect(codeHost.changeByIdentity(pull, 'issue', { type: 'assignees', add: ['Mona', 'stranger'], remove: [] }, button)).rejects.toThrow('GitHub didn’t assign stranger')
  })

  it('changes nothing without a person having asked', async () => {
    const { codeHost, asked } = host([['', []]])
    for (const change of [{ type: 'labels', add: ['ready'], remove: ['bug'] }, { type: 'state', open: false }, { type: 'draft', draft: true }, { type: 'update-branch', method: 'merge' }] as PullRequestChange[]) {
      await expect(codeHost.changeByIdentity(pull, 'pull', change, undefined as never)).rejects.toBeInstanceOf(GitPolicyError)
    }
    expect(asked).toEqual([])
  })

  it('reads the labels a page at a time, with whether the account may change them', async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ name: `label ${from + index}`, color: 'ededed', description: '' }))
    const { codeHost } = host([['&page=1', page(0, 100)], ['&page=2', page(100, 20)], ['.permissions', false]])
    const choices = await codeHost.listChoices(pull, 'labels')
    expect(choices).toMatchObject({ truncated: false, canChange: false, people: [] })
    expect(choices.labels).toHaveLength(120)
  })
})

describe('a change that is not one', () => {
  it.each<[string, 'pull' | 'issue', unknown]>([
    ['a login that is an option', 'pull', { type: 'reviewers', add: ['--repo=x/y'], remove: [] }],
    ['a login with a path', 'pull', { type: 'assignees', add: ['a/b'], remove: [] }],
    ['a team that climbs out', 'pull', { type: 'reviewers', add: ['acme/../x'], remove: [] }],
    ['a label with a line end', 'pull', { type: 'labels', add: ['a\nb'], remove: [] }],
    ['an empty label', 'pull', { type: 'labels', add: [' '], remove: [] }],
    ['nothing to change', 'pull', { type: 'labels', add: [], remove: [] }],
    ['a field nobody asked for', 'pull', { type: 'draft', draft: true, force: true }],
    ['an empty title', 'pull', { type: 'text', title: { from: 'a', to: '  ' } }],
    ['a description without what it was', 'pull', { type: 'text', body: { to: 'x' } }],
    ['a reason to close a pull request', 'pull', { type: 'state', open: false, reason: 'completed' }],
    ['a reason that is none', 'issue', { type: 'state', open: false, reason: 'because' }],
    ['a review of an issue', 'issue', { type: 'reviewers', add: ['mona'], remove: [] }],
    ['a draft issue', 'issue', { type: 'draft', draft: true }],
    ['another way to update', 'pull', { type: 'update-branch', method: 'force' }],
    ['an unknown change', 'pull', { type: 'delete' }],
    ['no change', 'pull', null]
  ])('refuses %s', (_name, kind, change) => {
    expect(() => parsePullRequestChange(change, kind)).toThrow()
  })
})
