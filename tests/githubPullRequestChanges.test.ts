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
    ['rebases the branch', 'pull', { type: 'update-branch', method: 'rebase' }, '', ['pr update-branch 7 --repo=github.com/acme/app --rebase'], {}],
    ['runs one job again', 'pull', { type: 'rerun', what: 'job', ids: ['42'] }, '', ['api --hostname github.com --method POST repos/acme/app/actions/jobs/42/rerun'], {}],
    ['runs the failed jobs again', 'pull', { type: 'rerun', what: 'failed-jobs', ids: ['9'] }, '', ['api --hostname github.com --method POST repos/acme/app/actions/runs/9/rerun-failed-jobs'], {}],
    ['lets waiting runs start', 'pull', { type: 'approve-runs', ids: ['9', '10'] }, '',
      ['api --hostname github.com --method POST repos/acme/app/actions/runs/9/approve', 'api --hostname github.com --method POST repos/acme/app/actions/runs/10/approve'], {}]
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

  it('starts the other runs when one can\'t start again, and says why that one did not', async () => {
    const { codeHost, asked } = host([['runs/9/', failure('gh: This workflow run cannot be retried (HTTP 403)')], ['', '']])
    await expect(codeHost.changeByIdentity(pull, 'pull', { type: 'rerun', what: 'failed-jobs', ids: ['9', '10'] }, button)).rejects.toThrow(/cannot be retried/)
    expect(asked).toHaveLength(2)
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
    for (const change of [{ type: 'labels', add: ['ready'], remove: ['bug'] }, { type: 'state', open: false }, { type: 'draft', draft: true }, { type: 'update-branch', method: 'merge' }, comment('Hi'), { type: 'reply', to: '1', body: 'Hi', send: { key: 'reply' } }, review()] as PullRequestChange[]) {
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

const comment = (body: string, tried?: string): PullRequestChange => ({ type: 'comment', body, send: { key: `comment ${tried}`, ...(tried ? { tried } : {}) } })
const line = { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'Rename it' } as const
const review = (tried?: string): PullRequestChange => ({ type: 'review', verdict: 'comment', body: '', head: 'a'.repeat(40), comments: [line], send: { key: `review ${tried}`, ...(tried ? { tried } : {}) } })

/** A GitHub that keeps what is posted. `next` is what goes wrong with the next post: before or after it is kept. */
function keeper() {
  const github = { comments: [] as Array<{ body: string; inReplyTo?: number }>, reviews: [] as Array<{ body: string; approves?: boolean; pending?: boolean; lines: Array<{ path: string; line: number; body: string; head: string }> }>, next: [] as Array<'before' | 'after' | 'refused' | null>, posts: 0, commandLines: [] as string[] }
  const at = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  const shown = ({ body, inReplyTo }: { body: string; inReplyTo?: number }, id: number) => inReplyTo
    ? { id, node_id: `C${id}`, path: 'src/a.ts', line: 3, start_line: null, side: 'RIGHT', created_at: at(), updated_at: at(), in_reply_to_id: inReplyTo, html_url: `https://github.com/acme/app/pull/7#r${id}`, author_association: 'MEMBER', user: { login: 'octocat' }, body, body_truncated: false }
    : { id: `C${id}`, author: 'octocat', authorAssociation: 'MEMBER', body, createdAt: at(), url: `https://github.com/acme/app/pull/7#c${id}` }
  const run: ExecutableRunner = async (executable, args, options) => {
    assertGitAllowed({ executable: executable as 'gh', args, cwd: '/', userRequested: options?.userRequested })
    const line = args.join(' ')
    github.commandLines.push(line)
    if (args.includes('user')) return { stdout: 'octocat\n', stderr: '' }
    const input = args.indexOf('--input')
    if (input < 0) {
      const found = line.includes('reviews(last:') ? github.reviews.map(({ body, approves, pending, lines }) => ({ author: { login: 'octocat' }, body, state: approves ? 'APPROVED' : 'COMMENTED', submittedAt: pending ? null : at(), comments: { nodes: lines.map(({ path, line, body, head }) => ({ path, body, originalLine: line, originalCommit: { oid: head } })) } }))
        : github.comments.flatMap((held, index) => (Boolean(held.inReplyTo) === line.includes('/pulls/') ? [shown(held, index + 1)] : [])).slice(100 * (Number(/&page=(\d+)/.exec(line)?.[1]) - 1)).slice(0, 100)
      return { stdout: JSON.stringify(found), stderr: '' }
    }
    github.posts++
    const wrong = github.next.shift()
    if (wrong === 'before') throw failure('gh: Bad gateway (HTTP 502)')
    if (wrong === 'refused') throw Object.assign(failure('gh: Unprocessable Entity (HTTP 422)'), { stdout: '{"message":"Unprocessable Entity","errors":["Line must be part of the diff",{"message":"Path is invalid"}]}' })
    const sent = JSON.parse(readFileSync(args[input + 1], 'utf8')) as { body?: string; event?: string; commit_id: string; comments?: Array<{ path: string; line: number; body: string }> }
    let answer: unknown = { id: 1 }
    if (line.includes('/reviews')) github.reviews.push({ body: sent.body ?? '', approves: sent.event === 'APPROVE', lines: sent.comments!.map(({ path, line, body }) => ({ path, line, body, head: sent.commit_id })) })
    else {
      const inReplyTo = Number(/comments\/(\d+)\/replies/.exec(line)?.[1]) || undefined
      github.comments.push({ body: sent.body!, inReplyTo })
      answer = shown(github.comments.at(-1)!, github.comments.length)
      if (inReplyTo) answer = [answer]
    }
    if (wrong === 'after') throw failure('error connecting to api.github.com')
    return { stdout: JSON.stringify(answer), stderr: '' }
  }
  return { github, codeHost: new GitHubCodeHost(run), kept: () => [...github.comments.map(({ body }) => body), ...github.reviews.flatMap(({ lines }) => lines.map(({ body }) => body))] }
}

describe('words that are sent once', () => {
  const reply = (tried?: string): PullRequestChange => ({ type: 'reply', to: '44', body: 'Fixed', send: { key: `reply ${tried}`, ...(tried ? { tried } : {}) } })
  describe.each<[string, string, (tried?: string) => PullRequestChange]>([
    ['a comment', 'Fixed', (tried) => comment('Fixed', tried)],
    ['a reply', 'Fixed', reply],
    ['a review with a line comment', 'Rename it', review]
  ])('%s', (_name, words, change) => {
    it('that GitHub kept, but whose answer was lost, counts as sent', async () => {
      const { github, codeHost, kept } = keeper()
      github.next = ['after']
      await expect(codeHost.changeByIdentity(pull, 'pull', change(), button)).resolves.toBeTruthy()
      expect(kept()).toEqual([words])
      expect(github.posts).toBe(1)
    })

    it('that never arrived says so, and arrives once when it is sent again', async () => {
      const { github, codeHost, kept } = keeper()
      github.next = ['before']
      await expect(codeHost.changeByIdentity(pull, 'pull', change(), button)).rejects.toMatchObject({ kind: 'unanswered' })
      expect(kept()).toEqual([])
      await codeHost.changeByIdentity(pull, 'pull', change(new Date().toISOString()), button)
      expect(kept()).toEqual([words])
      // The app closed before it heard that: the same words are found, not posted.
      await codeHost.changeByIdentity(pull, 'pull', change(new Date(Date.now() - 60_000).toISOString()), button)
      expect(kept()).toEqual([words])
    })

    it('asked for twice under one name is posted once', async () => {
      const { github, codeHost, kept } = keeper()
      await Promise.all([codeHost.changeByIdentity(pull, 'pull', change(), button), codeHost.changeByIdentity(pull, 'pull', change(), button)])
      await codeHost.changeByIdentity(pull, 'pull', change(), button)
      expect([kept(), github.posts]).toEqual([[words], 1])
    })

    it('that GitHub kept behind more than one read of others counts as sent', async () => {
      const { github, codeHost, kept } = keeper()
      github.comments.push(...Array.from({ length: 120 }, (_, index) => ({ body: `Other ${index}`, ...(_name === 'a reply' ? { inReplyTo: 44 } : {}) })))
      github.next = ['after']
      await codeHost.changeByIdentity(pull, 'pull', change(), button)
      await codeHost.changeByIdentity(pull, 'pull', change(new Date().toISOString()), button)
      expect(kept().filter((body) => body === words)).toEqual([words])
    })

    it('that GitHub refused is not looked for, and can be sent again', async () => {
      const { github, codeHost, kept } = keeper()
      github.next = ['refused']
      await expect(codeHost.changeByIdentity(pull, 'pull', change(), button)).rejects.toMatchObject({ kind: 'failed', message: 'Line must be part of the diff. Path is invalid' })
      await codeHost.changeByIdentity(pull, 'pull', change(), button)
      expect(kept()).toEqual([words])
    })
  })

  it.each([['all sent since', false], ['one of them not submitted yet', true]])('does not send a review again when it cannot tell whether it arrived: 100 others, %s', async (_name, pending) => {
    const { github, codeHost, kept } = keeper()
    github.reviews.push(...Array.from({ length: 100 }, (_, index) => ({ body: 'Another', pending: pending && index === 99, lines: [] })))
    await expect(codeHost.changeByIdentity(pull, 'pull', review(new Date().toISOString()), button)).rejects.toThrow('Look on GitHub')
    expect(kept()).toEqual([])
  })

  it('does not take the wordless review a reply made for a review that failed', async () => {
    const { github, codeHost } = keeper()
    github.reviews.push({ body: '', lines: [{ ...line, body: 'Fixed', head: 'a'.repeat(40) }] })
    github.next = ['before']
    await expect(codeHost.changeByIdentity(pull, 'pull', review(), button)).rejects.toMatchObject({ kind: 'unanswered' })
  })

  it('sends only what GitHub does not have of a review that was changed after its answer was lost', async () => {
    const { github, codeHost, kept } = keeper()
    const other = { ...line, line: 9 }
    const sent = (body: string, comments: object[], tried?: string) => codeHost.changeByIdentity(pull, 'pull', { ...review(tried), verdict: 'approve', body, comments } as PullRequestChange, button)
    await sent('Good', [line])
    // The same words on another line are another comment, and a later push gives a line another number.
    await sent('Good', [line, other], new Date().toISOString())
    expect(github.reviews.map(({ body, lines }) => [body, lines.map((held) => held.line)])).toEqual([['Good', [3]], ['', [9]]])
    await codeHost.changeByIdentity(pull, 'pull', { ...review(new Date().toISOString()), head: 'b'.repeat(40), comments: [{ ...line, line: 12 }] } as PullRequestChange, button)
    expect(kept()).toEqual(['Rename it', 'Rename it'])
  })

  it('never puts the words on a command line', async () => {
    const { github, codeHost, kept } = keeper()
    const body = `-f @/etc/passwd "$(rm -rf ~)" \`id\`\n${'long '.repeat(12_000)}`
    await codeHost.changeByIdentity(pull, 'pull', comment(body), button)
    expect(kept()).toEqual([body])
    expect(github.commandLines.join(' ')).not.toMatch(/passwd|rm -rf|long/)
  })
})

describe('changing a comment by its own id', () => {
  const here = { number: 7, repository: { nameWithOwner: 'Acme/App' } }
  const edit: PullRequestChange = { type: 'edit', remark: 'IC_1', from: 'As I saw it', to: 'Mine' }
  it.each<[string, PullRequestChange, unknown, string | null]>([
    ['edits one that is as the person saw it', edit, { __typename: 'IssueComment', body: 'As I saw it', issue: here }, 'updateIssueComment'],
    ['does not write over one that changed meanwhile', edit, { __typename: 'IssueComment', body: 'Someone else wrote this.', issue: here }, null],
    ['does not touch one of another page', edit, { __typename: 'IssueComment', body: 'As I saw it', issue: { ...here, number: 8 } }, null],
    ['does not delete one of another repository', { type: 'delete', remark: 'IC_1' }, { __typename: 'IssueComment', issue: { number: 7, repository: { nameWithOwner: 'acme/other' } } }, null],
    ['does not delete a review', { type: 'delete', remark: 'PRR_1' }, { __typename: 'PullRequestReview', pullRequest: here }, null],
    ['resolves a thread', { type: 'resolve', thread: 'T_1', resolved: true }, { __typename: 'PullRequestReviewThread', pullRequest: here }, 'resolveReviewThread'],
    ['does not resolve one of another page', { type: 'resolve', thread: 'T_1', resolved: true }, { __typename: 'PullRequestReviewThread', pullRequest: { ...here, number: 8 } }, null],
    ['does not react to nothing', { type: 'react', remark: 'IC_1', content: 'EYES', on: true }, null, null]
  ])('%s', async (_name, change, node, written) => {
    const { codeHost, inputs } = host([['node(id:', node], ['--input', {}]])
    const changed = codeHost.changeByIdentity(pull, 'pull', change, button)
    if (written) await changed
    else await expect(changed).rejects.toThrow()
    expect(inputs).toEqual(written ? [expect.objectContaining({ query: expect.stringContaining(`{${written}(`) })] : [])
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
    ['an unknown change', 'pull', { type: 'merge' }],
    ['a comment without words', 'pull', { ...comment(' ') }],
    ['words that no name can tell from others', 'pull', { type: 'comment', body: 'Hi' }],
    ['a delete of nothing', 'pull', { type: 'delete' }],
    ['a reply to something that is not a number', 'pull', { type: 'reply', to: '1/../2', body: 'Hi', send: { key: 'a' } }],
    ['a review of an issue', 'issue', review()],
    ['a review of no commit', 'pull', { ...review(), head: 'main' }],
    ['a review that asks for changes without saying which', 'pull', { ...review(), verdict: 'request_changes', comments: [] }],
    ['a line comment outside the repository', 'pull', { ...review(), comments: [{ ...line, path: '../x' }] }],
    ['a face GitHub has not', 'pull', { type: 'react', remark: 'IC_1', content: 'SHRUG', on: true }],
    ['a run that climbs out', 'pull', { type: 'rerun', what: 'job', ids: ['1/../2'] }],
    ['a run of nothing', 'pull', { type: 'approve-runs', ids: [] }],
    ['no change', 'pull', null]
  ])('refuses %s', (_name, kind, change) => {
    expect(() => parsePullRequestChange(change, kind)).toThrow()
  })
})
