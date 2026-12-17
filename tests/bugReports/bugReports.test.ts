// Bug reports: what a draft leaves out, how one bug is found again, filing and revoking, and which reports a release fixes.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BugReportService } from '../../src/mms/bugReports/BugReportService'
import { bugSignature, buildBugReportDraft, cleanReportText, closesIssue, finalDraft, prefilledIssueUrl, reportsFixedBy, type FiledBugReportView } from '../../src/shared/bugReports'

describe('a bug report draft', () => {
  it('takes out secrets, the home folder, the account name, emails and addresses', () => {
    const text = cleanReportText(
      'Failed at C:\\Users\\ana\\proj\\a.ts for ana@example.com from 10.0.0.4 with Bearer abcdefghijkl123 and ghp_abcdefghijklmnop1234',
      { home: 'C:\\Users\\ana', username: 'ana' }
    )
    expect(text).not.toMatch(/ana|example\.com|10\.0\.0\.4|abcdefghijkl123|ghp_/)
    expect(text).toContain('~')
  })

  it('carries no diagnostics unless they are added, and keeps its signature last', () => {
    const draft = buildBugReportDraft({ kind: 'button', title: 'Save failed', message: 'disk full Reference: 1ecec6b5-aaaa' })
    expect(draft.body).not.toContain('Diagnostics')
    expect(draft.body).toContain('Reference: `1ecec6b5-aaaa`')
    const sent = finalDraft(draft, { title: ' Save failed ', body: draft.body }, { app: 'Mousse 1.2.3', os: 'Windows', logs: ['level=error boom'] })
    expect(sent.title).toBe('Save failed')
    expect(sent.body).toContain('- App: Mousse 1.2.3')
    expect(sent.body.trimEnd().endsWith(`<!-- ${draft.signature} -->`)).toBe(true)
    expect(sent.body.split(draft.signature)).toHaveLength(2)
  })

  it('gives one bug the same signature whatever its numbers, ids and paths', () => {
    const a = bugSignature({ kind: 'button', title: 'x', message: 'Thread 12 failed in /home/ana/p after 300 ms' })
    const b = bugSignature({ kind: 'button', title: 'x', message: 'Thread 98 failed in /home/bo/q after 7 ms' })
    expect(a).toBe(b)
    expect(a).toMatch(/^mousse-sig-[0-9a-f]{12}$/)
  })
})

describe('the prefilled issue page', () => {
  it('cuts a long body by whole characters, so an emoji at the cut never breaks the link', () => {
    // Each 😀 is two UTF-16 units and twelve encoded characters; an odd-length prefix of plain text puts a pair at every cut.
    for (const lead of ['', 'x', 'xyz']) {
      const body = `${lead}${'😀'.repeat(2_000)}`
      const url = prefilledIssueUrl({ title: 'Emoji', body })
      expect(url.length).toBeLessThanOrEqual(7_500)
      const sent = new URL(url).searchParams.get('body') ?? ''
      expect(sent.endsWith('(cut to fit)')).toBe(true)
      expect(sent).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    }
  })

  it('never ends a sent draft inside an emoji when the body is cut to its limit', () => {
    const draft = buildBugReportDraft({ kind: 'button', title: 'Long', message: 'x' })
    const sent = finalDraft(draft, { title: 'Long', body: 'x' + '😀'.repeat(20_000) })
    expect(sent.body).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(() => prefilledIssueUrl(sent)).not.toThrow()
  })

  it('keeps a body that fits whole, with no cut note', () => {
    const url = prefilledIssueUrl({ title: 'Short', body: 'Saving failed 😀' })
    expect(new URL(url).searchParams.get('body')).toBe('Saving failed 😀')
  })
})

describe('the reports a release fixes', () => {
  const report = (patch: Partial<FiledBugReportView>): FiledBugReportView => ({
    number: 10, url: 'u', title: 't', signature: 's', filedAt: '2026-11-01T00:00:00Z', anonymous: true, state: 'closed', stateReason: 'completed', ...patch
  })
  it('are the fixed, unrevoked reports a pull request in the update closes', () => {
    const reports = [
      report({ number: 10, closedBy: [40] }),
      report({ number: 11, closedBy: [41, 52] }),
      report({ number: 12, closedBy: [40], stateReason: 'not_planned' }),
      report({ number: 13, closedBy: [40], revokedAt: '2026-11-02T00:00:00Z' }),
      report({ number: 14, closedBy: [40], state: 'open' }),
      report({ number: 15, closedBy: [99] }),
      // Closed, but by nothing the update brings: never matched on its own number.
      report({ number: 40 })
    ]
    expect(reportsFixedBy(reports, [40, 52]).map((entry) => entry.number)).toEqual([10, 11])
    expect(reportsFixedBy(reports, [])).toEqual([])
  })

  it.each([
    ['Closes #10', true],
    ['fixes: #10.', true],
    ['Resolved mousse-agent/mousse#10', true],
    ['Fix https://github.com/mousse-agent/mousse/issues/10', true],
    ['Refs #10', false],
    ['Closes #100', false],
    ['Closes other/repo#10', false],
    ['discloses #10', false],
    ['See #10; closes #11', false]
  ])('%s closes #10: %s', (body, closes) => {
    expect(closesIssue(body, 10)).toBe(closes)
  })
})

describe('the bug report service', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  /** A GitHub that holds issues in memory. */
  type Issue = { number: number; state: string; body: string; author?: string; createdAt?: string; title?: string }
  function github(existing: Issue[] = [], timelines: Record<number, unknown[]> = {}) {
    const issues = [...existing]
    const calls: string[] = []
    /** The calls made with someone's GitHub sign-in. */
    const signedIn: string[] = []
    const searches: string[] = []
    let down = false
    const fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url).replace('https://api.github.com', '')
      const method = init?.method ?? 'GET'
      calls.push(`${method} ${path.split('?')[0]}`)
      if (new Headers(init?.headers).has('authorization')) signedIn.push(`${method} ${path.split('?')[0]}`)
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (path.startsWith('/search/issues')) {
        if (down) return json({}, 403)
        const q = decodeURIComponent(path)
        searches.push(q)
        const token = new Headers(init?.headers).get('authorization')
        const hits = q.includes('author:@me')
          ? issues.filter((issue) => token === 'Bearer gh-token' && issue.author === 'me' && issue.body.includes('mousse-sig-'))
          : issues.filter((issue) => q.includes(issue.body.match(/mousse-sig-[0-9a-f]+/)?.[0] ?? '\0'))
        return json({ items: hits.map((issue) => ({ number: issue.number, html_url: `https://gh/${issue.number}`, state: issue.state, title: issue.title ?? 'An issue', body: issue.body, created_at: issue.createdAt ?? '2026-11-01T00:00:00Z' })) })
      }
      if (method === 'POST' && path === '/repos/mousse-agent/mousse/issues') {
        const body = JSON.parse(String(init?.body)) as { body: string }
        const number = 100 + issues.length
        issues.push({ number, state: 'open', body: body.body.match(/mousse-sig-[0-9a-f]+/)![0] })
        return json({ number, html_url: `https://gh/${number}` }, 201)
      }
      const timeline = /\/issues\/(\d+)\/timeline/.exec(path)
      if (timeline) return json(timelines[Number(timeline[1])] ?? [])
      const issue = /\/issues\/(\d+)$/.exec(path)
      if (issue && method === 'PATCH') { issues.find((entry) => entry.number === Number(issue[1]))!.state = 'closed'; return json({}) }
      if (issue) { const found = issues.find((entry) => entry.number === Number(issue[1])); return found ? json({ state: found.state }) : json({}, 404) }
      return json({})
    }) as typeof globalThis.fetch
    return { fetch, calls, signedIn, searches, issues, setDown: (value: boolean) => { down = value } }
  }

  /** Files with the person's own gh sign-in (File with gh on). */
  const service = (fetch: typeof globalThis.fetch, settings = { enabled: true, anonymous: false }) => {
    const home = mkdtempSync(join(tmpdir(), 'bug-reports-'))
    dirs.push(home)
    return new BugReportService({ installationHome: home, profileHome: home, settings: () => settings, fetch, env: {}, ghToken: async () => 'gh-token' })
  }

  it('files a report, then +1s the open issue instead of filing the same bug twice, and lists what it filed', async () => {
    const gh = github()
    const first = service(gh.fetch)
    const draft = first.draft({ kind: 'button', title: 'Save failed', message: 'disk full' })
    expect(await first.file(draft)).toMatchObject({ status: 'filed', number: 100 })
    // Another computer (no memory of the first) files the same bug.
    const second = service(gh.fetch)
    expect(await second.file(draft)).toMatchObject({ status: 'existing', number: 100 })
    expect(gh.calls).toContain('POST /repos/mousse-agent/mousse/issues/100/reactions')
    expect(gh.issues).toHaveLength(1)
    expect((await first.list()).map((report) => [report.number, report.state])).toEqual([[100, 'open']])
  })

  it('revokes a report it filed by closing the issue, and keeps it listed as revoked', async () => {
    const gh = github()
    const reports = service(gh.fetch)
    await reports.file(reports.draft({ kind: 'button', title: 'Save failed', message: 'disk full' }))
    const revoked = await reports.revoke(100)
    expect(revoked.revokedAt).toBeTruthy()
    expect(gh.calls).toContain('PATCH /repos/mousse-agent/mousse/issues/100')
    expect(gh.issues[0]!.state).toBe('closed')
  })

  it('lists as closing a fixed issue only the merged pull requests of this repository that close it', async () => {
    const reference = (number: number, body: string, merged: boolean, repository = 'mousse-agent/mousse', pr = true) => ({
      event: 'cross-referenced',
      source: { issue: { number, body, repository: { full_name: repository }, ...(pr ? { pull_request: { merged_at: merged ? '2026-11-18T10:00:00Z' : null } } : {}) } }
    })
    const gh = github([], {
      100: [
        reference(40, 'Fixes the save.\n\nCloses #100', true),
        reference(41, 'Refs #100', true),
        reference(42, 'Closes #100', false),
        reference(43, 'Closes mousse-agent/mousse#100', true, 'someone/fork-tools'),
        reference(44, 'Closes #100', true, 'mousse-agent/mousse', false),
        { event: 'closed' }
      ]
    })
    const reports = service(gh.fetch)
    await reports.file(reports.draft({ kind: 'button', title: 'Save failed', message: 'disk full' }))
    expect((await reports.list())[0]!.closedBy).toBeUndefined()
    gh.issues[0]!.state = 'closed'
    expect((await reports.list())[0]).toMatchObject({ state: 'closed', closedBy: [40] })
  })

  it('opens a prefilled page instead when File with gh is on and gh is not signed in', async () => {
    const home = mkdtempSync(join(tmpdir(), 'bug-reports-'))
    dirs.push(home)
    const reports = new BugReportService({ installationHome: home, profileHome: home, settings: () => ({ enabled: true, anonymous: false }), fetch: github().fetch, env: {}, ghToken: async () => undefined })
    const outcome = await reports.file(reports.draft({ kind: 'button', title: 'Save failed', message: 'disk full' }))
    expect(outcome).toMatchObject({ status: 'browser' })
    expect(outcome.status === 'browser' && outcome.url).toContain('/issues/new?title=Save%20failed')
  })

  describe('reports sent through the prefilled page', () => {
    // Mousse's report service is down: filing gives the prefilled page, and the person submits it on GitHub.
    const browserService = (fetch: typeof globalThis.fetch, clock: { now: number }, ghToken?: string, home = mkdtempSync(join(tmpdir(), 'bug-reports-'))) => {
      dirs.push(home)
      const relayDown = (async (url: string, init?: RequestInit) => String(url).startsWith('https://api.mousse.work/')
        ? new Response(JSON.stringify({ status: 'unavailable', message: 'Down for maintenance.' }), { status: 503 })
        : fetch(url, init)) as typeof globalThis.fetch
      return {
        home,
        reports: new BugReportService({ installationHome: home, profileHome: home, settings: () => ({ enabled: true, anonymous: true }), fetch: relayDown, env: {}, now: () => clock.now, ghToken: async () => ghToken })
      }
    }
    const sent = Date.parse('2026-11-20T10:00:00Z')
    const after = (minutes: number) => new Date(sent + minutes * 60_000).toISOString()

    it('are listed as not on GitHub yet, then found by one search for all their signatures and kept with their number', async () => {
      const gh = github()
      const clock = { now: sent }
      const { home, reports } = browserService(gh.fetch, clock)
      const save = reports.draft({ kind: 'button', title: 'Save failed', message: 'disk full' })
      const open = reports.draft({ kind: 'button', title: 'Open failed', message: 'no such file' })
      expect(await reports.file(save)).toMatchObject({ status: 'browser' })
      expect(await reports.file(open)).toMatchObject({ status: 'browser' })
      expect((await reports.list()).map((report) => [report.title, report.number, report.state])).toEqual([['Save failed', undefined, 'pending'], ['Open failed', undefined, 'pending']])
      expect(gh.searches).toHaveLength(1)
      expect(gh.searches[0]).toContain(save.signature)
      expect(gh.searches[0]).toContain(open.signature)

      // Someone else's older issue with the same bug is not this report; the one submitted after it was sent is.
      gh.issues.push({ number: 1500, state: 'open', body: `x <!-- ${save.signature} -->`, createdAt: after(-60 * 24) })
      gh.issues.push({ number: 1901, state: 'open', body: `y <!-- ${save.signature} -->`, createdAt: after(2) })
      gh.setDown(true)
      expect((await reports.list()).every((report) => report.state === 'pending')).toBe(true)
      gh.setDown(false)
      const listed = await reports.list()
      expect(listed.find((report) => report.title === 'Save failed')).toMatchObject({ number: 1901, url: 'https://gh/1901', state: 'open' })
      expect(listed.find((report) => report.title === 'Open failed')).toMatchObject({ state: 'pending' })

      // Stored: another start reads the number without searching for it, and revoking needs the person's gh sign-in.
      const later = browserService(gh.fetch, clock, 'gh-token', home).reports
      const searchesBefore = gh.searches.length
      await later.revoke(1901)
      expect(gh.issues.find((issue) => issue.number === 1901)!.state).toBe('closed')
      expect(gh.searches.length).toBe(searchesBefore)

      // One never found is dropped after a few days.
      clock.now = sent + 4 * 24 * 60 * 60_000
      expect((await reports.list()).map((report) => report.number)).toEqual([1901])
    })

    it('from before this computer remembered them are added from the person’s own issues when signed in with gh, and stay', async () => {
      const gh = github([
        { number: 1901, state: 'open', body: 'Mousse froze\n\n<!-- mousse-sig-0123456789ab -->', author: 'me', title: 'Mousse froze', createdAt: '2026-11-10T09:00:00Z' },
        { number: 1999, state: 'closed', body: 'Pane blank\n\n<!-- mousse-sig-ba9876543210 -->', author: 'me', title: 'Pane blank', createdAt: '2026-11-15T09:00:00Z' },
        { number: 2001, state: 'open', body: 'Not mine <!-- mousse-sig-ffffffffffff -->', author: 'someone', createdAt: '2026-11-16T09:00:00Z' },
        { number: 2002, state: 'open', body: 'Mine, but no signature', author: 'me', createdAt: '2026-11-17T09:00:00Z' }
      ])
      const clock = { now: sent }
      const signedIn = browserService(gh.fetch, clock, 'gh-token')
      expect((await signedIn.reports.list()).map((report) => [report.number, report.title, report.signature, report.state])).toEqual([
        [1999, 'Pane blank', 'mousse-sig-ba9876543210', 'closed'],
        [1901, 'Mousse froze', 'mousse-sig-0123456789ab', 'open']
      ])
      const signedOut = browserService(gh.fetch, clock, undefined, signedIn.home).reports
      expect((await signedOut.list()).map((report) => report.number)).toEqual([1999, 1901])
    })

    it('without gh, nothing searches for the person’s own issues', async () => {
      const gh = github([{ number: 1901, state: 'open', body: '<!-- mousse-sig-0123456789ab -->', author: 'me' }])
      const { reports } = browserService(gh.fetch, { now: sent })
      expect(await reports.list()).toEqual([])
      expect(gh.searches).toEqual([])
    })
  })

  it('holds an agent’s draft until the person answers, and refuses one while reports are off', async () => {
    const gh = github()
    const settings = { enabled: true, anonymous: true }
    const reports = service(gh.fetch, settings)
    const proposal = reports.propose({ kind: 'agent', title: 'Pane blank', message: 'The changes pane went blank' }, { kind: 'thread', id: 't1' })
    const [pending] = reports.pendingReports()
    expect(gh.calls).toEqual([])
    await reports.answer(pending!.id, { file: false })
    expect(await proposal.settled).toBeNull()
    expect(gh.calls).toEqual([])
    settings.enabled = false
    expect(() => reports.propose({ kind: 'agent', title: 'x', message: 'y' }, { kind: 'thread', id: 't1' })).toThrow(/off/)
  })

  describe('anonymous reports, sent through Mousse', () => {
    type Reply = { status: number; body?: unknown } | 'offline'
    /**
     * Mousse Plus's report service (POST https://api.mousse.work/v1/reports) in memory, over the fake GitHub.
     * Hand-authored from its contract while the server is not deployed, so it proves Mousse's side only. It files as
     * the bot, +1s an open issue with the same signature, and closes an issue for the key it gave when filing it.
     */
    function mousse(gh = github()) {
      const requests: Array<Record<string, unknown>> = []
      const urls: string[] = []
      const keys = new Map<string, number>()
      const replies: Reply[] = []
      const serve = (request: Record<string, unknown>): Reply => {
        if (request.action === 'file') {
          const open = gh.issues.find((issue) => issue.state === 'open' && issue.body.includes(String(request.signature)))
          const number = open?.number ?? 3300 + gh.issues.length
          if (!open) gh.issues.push({ number, state: 'open', body: String(request.body), author: 'mousse-reports[bot]' })
          const revokeToken = `rk-${number}-${keys.size}`
          keys.set(revokeToken, number)
          return { status: 200, body: { status: open ? 'existing' : 'filed', number, url: `https://github.com/mousse-agent/mousse/issues/${number}`, revokeToken } }
        }
        const issue = gh.issues.find((entry) => entry.number === request.number)
        if (!issue) return { status: 404, body: { status: 'not_found' } }
        if (keys.get(String(request.revokeToken)) !== issue.number) return { status: 403, body: { status: 'forbidden' } }
        issue.state = 'closed'
        return { status: 200, body: { status: 'revoked' } }
      }
      const fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).startsWith('https://api.mousse.work/')) return gh.fetch(url, init)
        urls.push(String(url))
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>
        requests.push(request)
        const reply = replies.shift() ?? serve(request)
        if (reply === 'offline') throw new TypeError('fetch failed')
        return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status })
      }) as typeof globalThis.fetch
      /** The next answers, before the service's own. */
      const answer = (...next: Reply[]) => { replies.push(...next) }
      return { fetch, requests, urls, gh, answer }
    }

    const anonymous = (fetch: typeof globalThis.fetch, home = mkdtempSync(join(tmpdir(), 'bug-reports-'))) => {
      dirs.push(home)
      const ghToken = vi.fn(async (): Promise<string | undefined> => undefined)
      return { home, ghToken, reports: new BugReportService({ installationHome: home, profileHome: home, settings: () => ({ enabled: true, anonymous: true }), fetch, env: {}, ghToken }) }
    }
    const stored = (home: string) => (JSON.parse(readFileSync(join(home, 'bug-reports.json'), 'utf8')) as { reports: Array<Record<string, unknown>> }).reports
    const saveFailed = { kind: 'button', title: 'Save failed', message: 'disk full' } as const

    it('are filed by Mousse with only the draft, the app version and the system, and the revoke key stays out of what a window sees', async () => {
      const server = mousse()
      const { home, ghToken, reports } = anonymous(server.fetch)
      const draft = reports.draft(saveFailed)
      expect(await reports.file(draft)).toEqual({ status: 'filed', number: 3300, url: 'https://github.com/mousse-agent/mousse/issues/3300' })
      expect(server.urls).toEqual(['https://api.mousse.work/v1/reports'])
      expect(Object.keys(server.requests[0]!).sort()).toEqual(['action', 'appVersion', 'body', 'platform', 'repository', 'signature', 'title'])
      expect(server.requests[0]).toMatchObject({ repository: 'mousse-agent/mousse', action: 'file', title: 'Save failed', signature: draft.signature, platform: process.platform })
      // No gh and no GitHub sign-in: the issue's state is read from GitHub without one.
      expect(ghToken).not.toHaveBeenCalled()
      expect(stored(home)).toEqual([expect.objectContaining({ number: 3300, anonymous: true, revokeToken: 'rk-3300-0' })])
      const listed = await reports.list()
      expect(listed).toEqual([expect.objectContaining({ number: 3300, state: 'open' })])
      expect(JSON.stringify(listed)).not.toContain('rk-')
      expect(server.gh.signedIn).toEqual([])
    })

    it('add to an open issue of the same bug, kept with their own key, and a +1 on an issue this computer filed keeps its key', async () => {
      const server = mousse()
      const first = anonymous(server.fetch)
      const draft = first.reports.draft(saveFailed)
      await first.reports.file(draft)
      // Another computer sends the same bug.
      const second = anonymous(server.fetch)
      expect(await second.reports.file(draft)).toEqual({ status: 'existing', number: 3300, url: 'https://github.com/mousse-agent/mousse/issues/3300' })
      expect(stored(second.home)).toEqual([expect.objectContaining({ number: 3300, existing: true, revokeToken: 'rk-3300-1' })])
      expect(server.gh.issues).toHaveLength(1)
      // The first computer sends it again a day later: its own entry, which can close the issue, stays.
      const later = new BugReportService({ installationHome: first.home, profileHome: first.home, settings: () => ({ enabled: true, anonymous: true }), fetch: server.fetch, env: {}, now: () => Date.now() + 25 * 60 * 60_000 })
      expect(await later.file(draft)).toMatchObject({ status: 'existing', number: 3300 })
      expect(stored(first.home)).toEqual([expect.not.objectContaining({ existing: true })])
      expect(stored(first.home)[0]).toMatchObject({ revokeToken: 'rk-3300-0' })
    })

    it('turned away by Mousse show its message, send nothing else, and can be sent again', async () => {
      const server = mousse()
      const { reports } = anonymous(server.fetch)
      server.answer({ status: 429, body: { status: 'limited', message: 'Mousse took a lot of reports in the last hour. Try again in 10 minutes.', retryAfter: 600 } })
      const draft = reports.draft(saveFailed)
      expect(await reports.file(draft)).toEqual({ status: 'limited', message: 'Mousse took a lot of reports in the last hour. Try again in 10 minutes.' })
      expect(server.gh.calls).toEqual([])
      expect(await reports.list()).toEqual([])
      expect(await reports.file(draft)).toMatchObject({ status: 'filed' })
      expect(server.requests).toHaveLength(2)
    })

    it.each<[string, Reply]>([
      ['Mousse is unavailable (503)', { status: 503, body: { status: 'unavailable', message: 'Down for maintenance.' } }],
      ['Mousse cannot be reached', 'offline'],
      ['Mousse fails without JSON (502)', { status: 502, body: 'Bad gateway' }],
      ['Mousse answers 200 without an issue', { status: 200, body: { status: 'filed' } }]
    ])('open on GitHub for the person to submit when %s', async (_case, reply) => {
      const server = mousse()
      const { home, reports } = anonymous(server.fetch)
      server.answer(reply)
      const outcome = await reports.file(reports.draft(saveFailed))
      expect(outcome).toMatchObject({ status: 'browser' })
      expect(outcome.status === 'browser' && outcome.url).toContain('https://github.com/mousse-agent/mousse/issues/new?title=Save%20failed')
      expect(stored(home)).toEqual([expect.objectContaining({ browser: true, anonymous: true })])
      expect(server.gh.issues).toEqual([])
    })

    it('are revoked through Mousse with their key, which is then dropped; a refused key leaves the report open', async () => {
      const server = mousse()
      const { home, ghToken, reports } = anonymous(server.fetch)
      await reports.file(reports.draft(saveFailed))
      server.answer({ status: 403, body: { status: 'forbidden' } })
      await expect(reports.revoke(3300)).rejects.toThrow(/did not accept/)
      expect(stored(home)[0]).toMatchObject({ revokeToken: 'rk-3300-0' })
      expect(stored(home)[0]!.revokedAt).toBeUndefined()

      const revoked = await reports.revoke(3300)
      expect(server.requests.at(-1)).toEqual({ repository: 'mousse-agent/mousse', action: 'revoke', number: 3300, revokeToken: 'rk-3300-0' })
      expect(server.gh.issues[0]!.state).toBe('closed')
      expect(revoked.revokedAt).toBeTruthy()
      expect(JSON.stringify(revoked)).not.toContain('rk-')
      expect(stored(home)[0]).toMatchObject({ number: 3300, revokedAt: revoked.revokedAt })
      expect(stored(home)[0]).not.toHaveProperty('revokeToken')
      expect(ghToken).not.toHaveBeenCalled()
    })

    it('sent before Mousse kept a revoke key say they can’t be revoked from here, and ask no one', async () => {
      const server = mousse()
      server.gh.issues.push({ number: 2400, state: 'open', body: '<!-- mousse-sig-0123456789ab -->' })
      const home = mkdtempSync(join(tmpdir(), 'bug-reports-'))
      writeFileSync(join(home, 'bug-reports.json'), JSON.stringify({ version: 1, reports: [
        { number: 2400, url: 'https://github.com/mousse-agent/mousse/issues/2400', title: 'Pane blank', signature: 'mousse-sig-0123456789ab', filedAt: '2026-11-01T00:00:00Z', anonymous: true }
      ] }))
      const { reports } = anonymous(server.fetch, home)
      expect(await reports.list()).toEqual([expect.objectContaining({ number: 2400, revocable: false, state: 'open' })])
      await expect(reports.revoke(2400)).rejects.toThrow(/can’t be revoked from here/)
      expect(server.requests).toEqual([])
      expect(server.gh.issues[0]!.state).toBe('open')
      expect(stored(home)[0]!.revokedAt).toBeUndefined()
    })
  })
})
