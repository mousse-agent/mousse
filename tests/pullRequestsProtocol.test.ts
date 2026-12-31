import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import type { GitPullRequestInfo, GitPullRequestLookup, Thread } from '../src/shared/types'
import { parsePullRequestDetail } from '../src/mms/git/GitHubCodeHost'
import { type PullRequestDetail } from '../src/shared/pullRequests'
import type { PullRequestGuide } from '../src/shared/pullRequestGuide'
import type { HarnessGateway } from '../src/mms/harness/gateway'
import type { OneShotRequest } from '../src/mms/harness/driver'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

const info = (patch: Partial<GitPullRequestInfo> = {}): GitPullRequestInfo => ({
  number: 12,
  title: 'Add thing',
  url: 'https://github.com/acme/app/pull/12',
  state: 'open',
  isDraft: false,
  headRefName: 'feature',
  baseRefName: 'main',
  checks: 'passing',
  checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 },
  ...patch
})

/** A pull request read in full, from the recorded `gh pr view` output. */
const detailOf = (patch: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  ...parsePullRequestDetail(
    { host: 'github.com', nameWithOwner: 'acme/app', number: 7 },
    readFileSync(new URL('./fixtures/github/pr-view.json', import.meta.url), 'utf8'),
    []
  )!,
  ...patch
})

describe('pull request methods through the daemon protocol', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  let events: Array<{ type: string }>

  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    events = []
    client.onEvent((event) => events.push(event))
    await client.connect()
    await client.subscribe()
  }, 30_000)

  afterEach(async () => {
    vi.restoreAllMocks()
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  const lookupSpy = (lookup: GitPullRequestLookup = { state: 'found', pullRequest: info() }) =>
    vi.spyOn(mms.gitService.codeHost, 'lookupPullRequest').mockResolvedValue(lookup)
  /** The folder a call ran in, with Windows and macOS path spellings made comparable. */
  const normalized = (path: unknown) => String(path).replace(/\\/g, '/').toLowerCase()

  it('keeps a watch when refreshing its link and ends it when the link changes to another PR', async () => {
    vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetail').mockImplementation(async (_folder, number) => detailOf({
      identity: { host: 'github.com', nameWithOwner: 'acme/app', number }, number,
      url: `https://github.com/acme/app/pull/${number}`
    }))
    vi.spyOn(mms.gitService.codeHost, 'viewerLogin').mockResolvedValue(null)
    const project = mms.projects.openProject(f.repo)
    const threadId = mms.threads.createThread('Watch PR', project.id).id
    const link = (number: number) => client.request<{ thread: Thread }>('pullRequests.link', { threadId, number })
    const status = () => client.request('pullRequests.watchStatus', { threadId })

    await link(7)
    await expect(client.request('pullRequests.watch', { threadId, watch: 'notify' }))
      .resolves.toMatchObject({ status: { mode: 'notify', state: 'watching' } })
    expect((await link(7)).thread.pullRequest).not.toHaveProperty('watch')
    await expect(status()).resolves.toMatchObject({ status: { mode: 'notify', state: 'watching' } })

    await link(8)
    await expect(status()).resolves.toMatchObject({ status: { mode: 'off', state: 'off' } })
    await link(7)
    await expect(status()).resolves.toMatchObject({ status: { mode: 'off', state: 'ended', ended: { reason: 'unlinked' } } })
  })

  describe('merging and closing a pull request', () => {
    it('merges with the method the host offers, in the thread\'s own worktree, passing the shown head', async () => {
      const method = vi.spyOn(mms.gitService.codeHost, 'defaultMergeMethod').mockResolvedValue('merge')
      const merge = vi.spyOn(mms.gitService.codeHost, 'mergePullRequest').mockResolvedValue(info({ state: 'merged' }))
      const project = mms.projects.openProject(f.repo)
      const thread = mms.threads.createThread('Task A', project.id)
      const workspace = await new WorkspaceResolver(mms.threads.getThreadDir(thread.id), thread.id, f.repo).resolve('agent')
      expect(await client.request('pullRequests.merge', { threadId: thread.id, number: 12, headSha: 'abc1234' })).toEqual({
        pullRequest: info({ state: 'merged' }),
        method: 'merge'
      })
      expect(normalized(method.mock.calls[0][0])).toBe(normalized(workspace.workspacePath))
      expect(normalized(merge.mock.calls[0][0])).toBe(normalized(workspace.workspacePath))
      expect(merge.mock.calls[0].slice(1)).toEqual([12, { method: 'merge', headSha: 'abc1234' }, { via: 'button', label: 'Merge pull request' }])
    })
  })

  describe('drafting and creating for the branch a form opened on', () => {
    /** A project whose primary checkout is on `feature-a`, one commit ahead of its base. */
    function openOnFeature(options: { push?: boolean } = {}) {
      const base = git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD')
      git(f.repo, 'checkout', '-q', '-b', 'feature-a')
      f.commit(f.repo, 'changed\n')
      if (options.push !== false) {
        // A pull request is made from a pushed branch.
        git(f.root, 'init', '-q', '--bare', join(f.root, 'remote.git'))
        git(f.repo, 'remote', 'add', 'origin', join(f.root, 'remote.git'))
        git(f.repo, 'push', '-q', '-u', 'origin', 'feature-a')
      }
      const project = mms.projects.openProject(f.repo)
      const thread = mms.threads.createThread('Task A', project.id)
      return { base, project, thread }
    }
    const stubHost = (base: string) => {
      const codeHost = mms.gitService.codeHost
      vi.spyOn(codeHost, 'repositoryIdentity').mockResolvedValue({ host: 'github.com', nameWithOwner: 'acme/app' })
      vi.spyOn(codeHost, 'listBaseBranches').mockResolvedValue({ defaultBranch: base, branches: [base, 'release'] })
      vi.spyOn(codeHost, 'remoteForRepository').mockResolvedValue(null)
      return {
        lookup: vi.spyOn(codeHost, 'lookupPullRequest').mockResolvedValue({ state: 'none', isDefaultBranch: false }),
        create: vi.spyOn(codeHost, 'createPullRequest').mockResolvedValue(info({ number: 30, headRefName: 'feature-a' })),
        branches: codeHost.listBaseBranches as ReturnType<typeof vi.fn>
      }
    }
    const threadUpdates = () => events.filter((event) => event.type === 'threads.updated').length

    it('refuses a draft and a create when the folder moved to another branch, and does nothing', async () => {
      const { base, project, thread } = openOnFeature()
      const host = stubHost(base)
      git(f.repo, 'checkout', '-q', '-b', 'other')
      const draft = client.request('pullRequests.draft', { projectId: project.id, originThreadId: thread.id, expectedBranch: 'feature-a' })
      await expect(draft).rejects.toThrow(/branch changed/)
      await expect(client.request('pullRequests.draft', { projectId: project.id, expectedBranch: 'feature-a' })).rejects.toMatchObject({ code: 'git_branch_changed' })
      const create = client.request('pullRequests.create', { projectId: project.id, originThreadId: thread.id, expectedBranch: 'feature-a', title: 'T', base })
      await expect(create).rejects.toThrow(/branch changed/)
      await expect(client.request('pullRequests.create', { projectId: project.id, expectedBranch: 'feature-a', title: 'T', base })).rejects.toMatchObject({ code: 'git_branch_changed' })
      expect(host.lookup).not.toHaveBeenCalled()
      expect(host.create).not.toHaveBeenCalled()
      expect(host.branches).not.toHaveBeenCalled()
      expect(mms.threads.getThread(thread.id)?.pullRequest).toBeUndefined()
      // The branch it was opened on is still accepted once the folder is back on it.
      git(f.repo, 'checkout', '-q', 'feature-a')
      await expect(client.request('pullRequests.draft', { projectId: project.id, expectedBranch: 'feature-a' })).resolves.toMatchObject({ source: 'heuristic' })
    })
  })

  describe('writing a guide to a pull request', () => {
    const HEAD = 'a'.repeat(40)
    const asked = { host: 'github.com', nameWithOwner: 'acme/app', number: 7, headSha: HEAD, id: 'one' }
    const setUp = (answer: (request: OneShotRequest) => Promise<{ text: string }>) => {
      vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetailByIdentity').mockResolvedValue(detailOf({ title: 'Add a thing' }))
      const read = vi.spyOn(mms.gitService.codeHost, 'readPullRequestDiff')
        .mockResolvedValue([{ path: 'a.ts', status: 'modified', additions: 1, deletions: 1, version: 'v1', patch: '@@ -1 +1 @@\n-a\n+b' }])
      const model = vi.spyOn((mms.orchestrator as unknown as { harness: Pick<HarnessGateway, 'oneShot'> }).harness, 'oneShot').mockImplementation((request) => answer(request))
      return { read, model }
    }
    const choose = () => mms.settings.set({ title: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-big' } })
    const guide = (params: object = {}) => client.request<{ guide: PullRequestGuide }>('pullRequests.guide', { ...asked, ...params })

    it('sends the diff to the chosen title model once, and gives back what holds against it', async () => {
      const { read, model } = setUp(async () => ({ text: JSON.stringify({ steps: [{ title: 'The change', text: 'It does.', files: ['a.ts', 'made-up.ts'], lines: [{ file: 'a.ts', from: 1, to: 1 }] }] }) }))
      choose()
      await expect(guide()).resolves.toEqual({ guide: { headSha: HEAD, steps: [{ title: 'The change', text: 'It does.', look: null, files: ['a.ts'], code: [{ path: 'a.ts', oldStart: 1, newStart: 1, lines: ['+b'] }] }], others: [], notRead: [] } })
      expect(read.mock.calls).toEqual([[expect.objectContaining({ nameWithOwner: 'acme/app', number: 7 }), HEAD, expect.any(Number)]])
      expect(model).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(model.mock.calls[0][0])).toContain('Add a thing')
    })

    // The diff goes only to a model the person chose: the title model, else the one their thread runs.
    it.each<[string, { title?: true; thread?: true; single?: boolean }, string | null]>([
      ['a title model', { title: true }, 'gpt-big'],
      ['a title model, in a thread on another model', { title: true, thread: true, single: true }, 'gpt-big'],
      ['only the thread’s model', { thread: true, single: true }, 'gpt-of-the-thread'],
      ['only a thread whose model can’t take a single request', { thread: true, single: false }, null],
      ['neither', { single: true }, null]
    ])('is written with %s', async (_name, { title, thread, single = false }, expected) => {
      const { read, model } = setUp(async () => ({ text: JSON.stringify({ steps: [{ title: 'The change', files: ['a.ts'] }] }) }))
      const harness = (mms.orchestrator as unknown as { harness: Required<Pick<HarnessGateway, 'admitsOneShot'>> }).harness
      vi.spyOn(harness, 'admitsOneShot').mockImplementation((_instance, id) => single && id === 'gpt-of-the-thread')
      if (title) choose()
      const { id: threadId } = mms.threads.createThread('Task A')
      await client.request('threads.setModel', { threadId, model: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-of-the-thread' } })
      const asking = guide(thread ? { threadId } : {})
      if (expected) await expect(asking).resolves.toMatchObject({ guide: { steps: [{ title: 'The change' }] } })
      else await expect(asking).rejects.toMatchObject({ code: 'pull_request_guide_no_model' })
      expect(model.mock.calls.map(([request]) => request.selection.model)).toEqual(expected ? [expected] : [])
      expect(read).toHaveBeenCalledTimes(expected ? 1 : 0)
    })

    it.each<[string, () => Promise<{ text: string }>, string]>([
      ['a model that fails', async () => { throw new Error('spawn ENOENT /secret/path') }, 'pull_request_guide_failed'],
      ['an answer that is no guide', async () => ({ text: 'Sorry, no.' }), 'pull_request_guide_unusable']
    ])('says what went wrong with %s, in its own words', async (_name, answer, code) => {
      setUp(answer)
      choose()
      const failure = await guide().then(() => null, (error: Error & { code: string }) => error)
      expect(failure).toMatchObject({ code })
      expect(failure!.message).not.toMatch(/ENOENT|Sorry/)
    })

    it('stops the model when it is cancelled, by the id of that one guide', async () => {
      let stopped = false
      const { model } = setUp((request) => new Promise((_resolve, reject) => request.signal!.addEventListener('abort', () => { stopped = true; reject(new Error('stopped')) })))
      choose()
      const writing = guide().then(() => 'written', () => 'stopped')
      await vi.waitFor(() => expect(model).toHaveBeenCalled())
      await expect(client.request('pullRequests.cancelGuide', { id: 'another' })).resolves.toEqual({ cancelled: false })
      expect(stopped).toBe(false)
      await expect(client.request('pullRequests.cancelGuide', { id: 'one' })).resolves.toEqual({ cancelled: true })
      await expect(writing).resolves.toBe('stopped')
      expect(stopped).toBe(true)
    })
  })

  const detailSpy = (detail: PullRequestDetail = detailOf()) =>
    vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetail').mockResolvedValue(detail)

  describe('reading a pull request in full', () => {
    // With a thread (a link a window of another computer shows, routed here) only a pull request that thread's messages
    // link is read with this computer's GitHub login.
    it.each([
      ['the plain link', 'See https://github.com/acme/private/pull/7.', true],
      ['a page of it', 'Files: https://github.com/acme/private/pull/7/files', true],
      ['a comment of it', '[Comment](https://github.com/acme/private/pull/7#discussion_r1)', true],
      ['other case', 'HTTPS://GitHub.com/Acme/Private/pull/7', true],
      ['a path that normalizes to it', '(https://github.com/acme/private/pull/8/../7)', true],
      ['a path that normalizes to another one', 'https://github.com/acme/private/pull/7/../../pull/8', false],
      ['a host that only starts the same', 'https://github.com.example.net/acme/private/pull/7', false],
      ['its www address, which a window opens as a web page', 'https://www.github.com/acme/private/pull/7', false],
      ['a link in a person\'s message', { role: 'user', text: 'Look at https://github.com/acme/private/pull/7' }, true],
      ['another number that starts the same', 'https://github.com/acme/private/pull/70', false],
      ['another repository', 'https://github.com/acme/private-fork/pull/7', false],
      ['the issue address of its number, which the host sends on to it', 'https://github.com/acme/private/issues/7', true],
      ['only the number', 'PR #7 in acme/private', false]
    ] as const)('with a thread, a message with %s lets it be read: %s', async (_name, said, reads) => {
      const view = vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetailByIdentity')
        .mockResolvedValue(detailOf({ identity: { host: 'github.com', nameWithOwner: 'acme/private', number: 7 }, number: 7 }))
      const thread = mms.threads.createThread('Task A')
      const { role, text } = typeof said === 'string' ? { role: 'assistant' as const, text: said } : said
      mms.orchestrator.replaceConversationState(thread.id, [
        { id: 'm1', role, content: text, timestamp: '2026-12-05T00:00:00.000Z' }
      ], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
      const ask = client.request<{ detail: PullRequestDetail }>('pullRequests.view', { threadId: thread.id, host: 'github.com', nameWithOwner: 'acme/private', number: 7 })
      if (reads) {
        await expect(ask).resolves.toMatchObject({ detail: { number: 7 } })
        expect(view).toHaveBeenCalledTimes(1)
      } else {
        await expect(ask).rejects.toMatchObject({ code: 'pull_request_not_linked' })
        expect(view).not.toHaveBeenCalled()
      }
    })

    it('reads an issue for a thread only when its messages link it, and answers with the pull request when the number is one', async () => {
      const readIssue = vi.spyOn(mms.gitService.codeHost, 'getIssueByIdentity')
        .mockImplementation(async (identity) => (identity.number === 7 ? null : { number: identity.number } as never))
      vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetailByIdentity').mockResolvedValue(detailOf({ number: 7 }))
      const thread = mms.threads.createThread('Task A')
      mms.orchestrator.replaceConversationState(thread.id, [
        { id: 'm1', role: 'assistant', content: 'See https://github.com/acme/private/issues/7 and https://github.com/acme/private/issues/8#issuecomment-1.', timestamp: '2026-12-05T00:00:00.000Z' }
      ], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
      const ask = (number: number) => client.request('issues.view', { threadId: thread.id, host: 'github.com', nameWithOwner: 'acme/private', number })
      await expect(ask(8)).resolves.toEqual({ issue: { number: 8 } })
      await expect(ask(7)).resolves.toMatchObject({ pullRequest: { number: 7 } })
      await expect(ask(9)).rejects.toMatchObject({ code: 'pull_request_not_linked' })
      expect(readIssue.mock.calls.map(([identity]) => identity.number)).toEqual([8, 7])
    })

    it.each([
      ['the one it is linked to', { host: 'GitHub.com', nameWithOwner: 'Acme/Private', number: 7 }, true],
      ['another number of that repository', { host: 'github.com', nameWithOwner: 'acme/private', number: 8 }, false],
      ['the same number of another repository', { host: 'github.com', nameWithOwner: 'acme/other', number: 7 }, false],
      ['the same one on another host', { host: 'git.example.net', nameWithOwner: 'acme/private', number: 7 }, false]
    ] as const)('with a thread no message of which links any, %s is read: %s', async (_name, identity, reads) => {
      const view = vi.spyOn(mms.gitService.codeHost, 'getPullRequestDetailByIdentity').mockResolvedValue(detailOf({ number: 7 }))
      const thread = mms.threads.createThread('Task A')
      mms.threads.updateThreadMeta(thread.id, { pullRequest: {
        number: 7, url: 'https://github.com/acme/private/pull/7', host: 'github.com', nameWithOwner: 'acme/private', headRefName: 'a', baseRefName: 'main',
        headRepository: 'acme/private', isCrossRepository: false, linkedAt: '2026-12-05T00:00:00.000Z'
      } })
      const ask = client.request('pullRequests.view', { threadId: thread.id, ...identity })
      if (reads) await expect(ask).resolves.toMatchObject({ detail: { number: 7 } })
      else await expect(ask).rejects.toMatchObject({ code: 'pull_request_not_linked' })
      expect(view).toHaveBeenCalledTimes(reads ? 1 : 0)
    })
  })

  // Every change below would be written with this computer's GitHub login, and its files and commits read with it.
  describe('changing the page of a pull request or issue, and reading what it changes', () => {
    const change = { type: 'labels', add: ['ready'], remove: [] }
    const headSha = 'a'.repeat(40)
    const where = (number: number, nameWithOwner = 'acme/private') => ({ host: 'github.com', nameWithOwner, number })

    it.each([
      ['one its messages link', where(7), true],
      ['the issue they link', { ...where(8), kind: 'issue' }, true],
      ['one of its folder\'s own repository', where(99, 'Acme/App'), true],
      ['another number of a linked repository', where(9), false],
      ['the same number of another repository', where(7, 'acme/other'), false],
      ['the same one on another host', { ...where(7), host: 'git.example.net' }, false]
    ] as const)('for a thread, %s: %s', async (_name, target, may) => {
      const codeHost = mms.gitService.codeHost
      const written = vi.spyOn(codeHost, 'changeByIdentity').mockResolvedValue({ labels: [] })
      const read = vi.spyOn(codeHost, 'listChoices').mockResolvedValue({ labels: [], people: [], truncated: false, canChange: true })
      const files = [
        vi.spyOn(codeHost, 'listPullRequestFiles').mockResolvedValue({ headSha, files: [], truncated: false }),
        vi.spyOn(codeHost, 'readPullRequestFile').mockResolvedValue({ original: null, modified: null }),
        vi.spyOn(codeHost, 'listPullRequestCommits').mockResolvedValue({ commits: [], total: 0, before: null })
      ]
      vi.spyOn(codeHost, 'repositoryIdentity').mockResolvedValue({ host: 'github.com', nameWithOwner: 'acme/app' })
      const thread = mms.threads.createThread('Task A', mms.projects.openProject(f.repo).id)
      mms.orchestrator.replaceConversationState(thread.id, [
        { id: 'm1', role: 'assistant', content: 'https://github.com/acme/private/pull/7 closes https://github.com/acme/private/issues/8', timestamp: '2026-12-05T00:00:00.000Z' }
      ], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
      const log = vi.spyOn(codeHost, 'checkLog').mockResolvedValue({ step: null, lines: ['x'], truncated: false, none: null })
      vi.spyOn(codeHost, 'getPullRequestDetailByIdentity').mockResolvedValue(detailOf({}))
      vi.spyOn(codeHost, 'ranForCommit').mockResolvedValue(true)
      const page = { threadId: thread.id, ...where(target.number, target.nameWithOwner), host: target.host }
      // Looked at once all have answered: a refusal nothing waits for yet fails the whole run as an unhandled error.
      const answers = await Promise.allSettled([
        client.request('pullRequests.change', { threadId: thread.id, ...target, change }),
        client.request('pullRequests.choices', { ...page, what: 'labels' }),
        client.request('pullRequests.checkLog', { ...page, job: '42' }),
        client.request('pullRequests.files', page),
        client.request('pullRequests.file', { ...page, headSha, file: 'a.ts' }),
        client.request('pullRequests.commits', page)
      ])
      for (const answer of answers) {
        expect(answer).toMatchObject(may ? { status: 'fulfilled', value: expect.anything() } : { status: 'rejected', reason: { code: 'pull_request_not_linked' } })
      }
      for (const spy of [read, log, ...files]) expect(spy).toHaveBeenCalledTimes(may ? 1 : 0)
      expect(written.mock.calls).toEqual(may
        ? [[expect.objectContaining({ number: target.number }), 'kind' in target ? 'issue' : 'pull', change, { via: 'button', label: 'Change labels' }]]
        : [])
    })
  })

  // The host finds a job or a run by its repository alone, so an id could name any workflow of it.
  it('reads and runs, for a thread, only the checks of the pull request it links', async () => {
    const codeHost = mms.gitService.codeHost
    const log = vi.spyOn(codeHost, 'checkLog').mockResolvedValue({ step: null, lines: ['x'], truncated: false, none: null })
    const written = vi.spyOn(codeHost, 'changeByIdentity').mockResolvedValue({})
    // Any tool may put a link of its choice on a commit: the page then lists job 43, which ran for something else.
    vi.spyOn(codeHost, 'getPullRequestDetailByIdentity').mockImplementation(async (_identity, { force } = {}) => detailOf({
      headSha: force ? 'b'.repeat(40) : 'a'.repeat(40),
      checkRuns: [{ name: 'Test', state: 'failing', url: null, job: '43', run: '8' }]
    }))
    const ran: Record<string, string> = { 'job 42': 'b', 'run 9': 'a', 'run 10': 'b', 'job 43': 'c', 'run 8': 'c' }
    vi.spyOn(codeHost, 'ranForCommit').mockImplementation(async (_identity, commit, of, ids) => ids.every((id) => ran[`${of} ${id}`]?.repeat(40) === commit))
    const thread = mms.threads.createThread('Task A')
    mms.threads.updateThreadMeta(thread.id, { pullRequest: {
      number: 7, url: 'https://github.com/acme/private/pull/7', host: 'github.com', nameWithOwner: 'acme/private', headRefName: 'a', baseRefName: 'main',
      headRepository: 'acme/private', isCrossRepository: false, linkedAt: '2026-12-05T00:00:00.000Z'
    } })
    const page = { threadId: thread.id, host: 'github.com', nameWithOwner: 'acme/private', number: 7 }
    const change = (asked: object) => client.request('pullRequests.change', { ...page, change: asked })
    const asks = (job: string, run: string, waits: string) => [
      () => client.request('pullRequests.checkLog', { ...page, job }),
      () => change({ type: 'rerun', what: 'job', ids: [job] }),
      () => change({ type: 'rerun', what: 'failed-jobs', ids: [run] }),
      () => change({ type: 'approve-runs', ids: [waits] })
    ]
    for (const ask of asks('43', '8', '11')) await expect(ask()).rejects.toMatchObject({ code: 'pull_request_not_linked' })
    expect([log.mock.calls.length, written.mock.calls.length]).toEqual([0, 0])
    for (const ask of asks('42', '9', '10')) await expect(ask()).resolves.toBeTruthy()
    expect([log.mock.calls.length, written.mock.calls.length]).toEqual([1, 3])
  })

  describe('starting a thread from a pull request, and pushing to its branch', () => {
    const identity = { host: 'github.com', nameWithOwner: 'acme/app' }
    const link = (patch: Partial<NonNullable<Thread['pullRequest']>> = {}): NonNullable<Thread['pullRequest']> => ({
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      host: 'github.com',
      nameWithOwner: 'acme/app',
      headRefName: 'fix-thing',
      baseRefName: 'main',
      headRepository: 'acme/app',
      isCrossRepository: false,
      linkedAt: '2026-10-20T10:00:00Z',
      startedFromPullRequest: true,
      ...patch
    })

    beforeEach(() => {
      vi.spyOn(mms.gitService.codeHost, 'repositoryIdentity').mockResolvedValue(identity)
      vi.spyOn(mms.gitService.codeHost, 'listBaseBranches').mockResolvedValue({ defaultBranch: 'main', branches: ['main'] })
    })

    describe('Push', () => {
      /** A thread with its own worktree, linked to a pull request. */
      async function linkedWorktreeThread(patch: Partial<NonNullable<Thread['pullRequest']>> = {}) {
        const project = mms.projects.openProject(f.repo)
        const thread = mms.threads.createThread('Linked', project.id)
        await new WorkspaceResolver(mms.threads.getThreadDir(thread.id), thread.id, f.repo).resolve('agent')
        mms.threads.updateThreadMeta(thread.id, { pullRequest: link(patch) })
        return { project, thread, branch: `mousse/thread/${thread.id}/main` }
      }
      const addRemote = (name: string, url: string) => git(f.repo, 'remote', 'add', name, url)

      it('keeps the usual push, and says why, when the head is on a fork or no remote is that repository', async () => {
        addRemote('origin', 'git@github.com:me/app.git')
        const push = vi.spyOn(mms.gitService, 'push').mockResolvedValue()
        const noRemote = await linkedWorktreeThread()
        await client.request('git.push', { threadId: noRemote.thread.id, expectedBranch: noRemote.branch })
        expect(push.mock.calls[0][2]).not.toHaveProperty('toRemote')
        expect(push.mock.calls[0][2]).not.toHaveProperty('toBranch')
        expect(await client.request('pullRequests.pushTarget', { threadId: noRemote.thread.id })).toEqual({
          target: { remote: null, branch: null, reason: 'No remote of this checkout fetches from and pushes to acme/app; push by hand' }
        })

        addRemote('upstream', 'https://github.com/acme/app.git')
        const fork = await linkedWorktreeThread({ headRepository: 'bob/app', isCrossRepository: true })
        await client.request('git.push', { threadId: fork.thread.id, expectedBranch: fork.branch })
        expect(push.mock.calls[1][1]).not.toHaveProperty('toRemote')
        expect(await client.request('pullRequests.pushTarget', { threadId: fork.thread.id })).toEqual({
          target: { remote: null, branch: null, reason: "The pull request's branch is on a fork (bob/app); push by hand" }
        })
        // A head whose repository was deleted is not provably this one either.
        const gone = await linkedWorktreeThread({ headRepository: null, isCrossRepository: true })
        expect((await client.request<{ target: { reason: string } }>('pullRequests.pushTarget', { threadId: gone.thread.id })).target.reason).toMatch(/fork \(deleted\)/)
      })

      it('never pushes to the repository\'s default branch, nor when it cannot tell which that is', async () => {
        addRemote('upstream', 'https://github.com/acme/app.git')
        const push = vi.spyOn(mms.gitService, 'push').mockResolvedValue()
        const release = await linkedWorktreeThread({ headRefName: 'main', baseRefName: 'release' })
        await client.request('git.push', { threadId: release.thread.id, expectedBranch: release.branch })
        expect(push.mock.calls[0][2]).not.toHaveProperty('toRemote')
        expect((await client.request<{ target: { reason: string } }>('pullRequests.pushTarget', { threadId: release.thread.id })).target.reason).toMatch(/default branch, which Push never updates/)

        vi.mocked(mms.gitService.codeHost.listBaseBranches).mockResolvedValue({ defaultBranch: null, branches: [] })
        const unknown = await linkedWorktreeThread()
        expect((await client.request<{ target: { reason: string } }>('pullRequests.pushTarget', { threadId: unknown.thread.id })).target.reason).toMatch(/could not be read/)
      })
    })
  })
})
