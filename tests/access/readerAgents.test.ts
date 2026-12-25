/**
 * What an agent on a Read-only person's computer reads here (`docs/plans/access-by-person.md`, rule 5): the real
 * `thread_read` between two services, over each network. It gets the messages a reader gets, page by page, and nothing
 * that tells of what was left out of them.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools'
import { linkedOverOldNet } from '../net/bridge/routed/oldNetFixture'
import { cleanupAll, cleanups, linked } from '../net/bridge/routed/routerFixture'
import { appToolRegistry, appTurn, refusalOf } from '../run/appToolsFixture'

type Loose = Record<string, any>
const SECRET = 'SECRET'
const KEY = `${SECRET}-key-4242`
const LONG = `A long one: ${'word '.repeat(2_000)}end`
const at = (n: number): string => new Date(Date.UTC(2026, 11, 26, 12, 0, n)).toISOString()

/** What is said, and between any two of it what a reader isn't given. */
const said = Array.from({ length: 130 }, (_, n) => ({
  id: `m${n}`,
  role: n % 2 ? 'assistant' : 'user',
  content: n === 7 ? LONG : n === 9 ? `The key is ${KEY}.` : `Message ${n}`,
  timestamp: at(n)
}))
const transcript = said.flatMap((message, n) => [
  message,
  { id: `call${n}`, role: 'assistant', kind: 'tool_call', content: `${SECRET} command`, timestamp: at(n) },
  ...(n % 10 ? [] : [
    { id: `asked${n}`, role: 'user', content: `Q: Allow Pi to run this command?\n${SECRET} rm\nA: Allow once`, questionAnswers: [{ prompt: `${SECRET} rm`, chosen: ['Allow once'] }], timestamp: at(n) },
    { id: `note${n}`, role: 'system', content: `${SECRET} note`, timestamp: at(n) }
  ])
])

describe.each([
  ['the engine', () => linked({ startDaemons: true })],
  ['the older networking', linkedOverOldNet]
] as const)('an agent of somebody who may only read, over %s', (_name, link) => {
  let t: Awaited<ReturnType<typeof linkedOverOldNet>>
  let read: (threadId: string, args?: Loose) => Promise<{ text: string; body: Loose; refusal?: Loose }>
  let shared: string, hidden: string, project: string, computer: string

  beforeAll(async () => {
    t = await link()
    const { owner, caller } = t
    const folder = (): string => {
      const path = realpathSync(mkdtempSync(join(tmpdir(), 'reader-agents-')))
      cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
      return path
    }
    const thread = (name: string): [string, string] => {
      const { id, path } = owner.projects.openProject(folder())
      const made = owner.threads.createThread(name, id, path, { started: true, worktreeEnabled: false })
      owner.threads.saveThreadData(made.id, { ...owner.threads.loadThreadData(made.id), messages: transcript as never })
      return [id, made.id]
    }
    owner.secretVault.setKey('LOGIN_KEY', KEY)
    ;[project, shared] = thread('Fix the login')
    ;[, hidden] = thread(`${SECRET} thread`)
    const run = await owner.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: shared, clientRequestId: 'theirs', source: 'gui' })
    if (run.status !== 'accepted') throw new Error('not accepted')
    owner.runEngine.markStarting(run.runId)
    owner.runEngine.markRunning(run.runId)

    const asking = caller.threads.createThread('Asking', undefined, undefined, { started: true })
    const turn = await caller.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: asking.id, clientRequestId: 'asking', source: 'gui' })
    if (turn.status !== 'accepted') throw new Error('not accepted')
    caller.runEngine.markStarting(turn.runId)
    caller.runEngine.markRunning(turn.runId)
    const { registry, turns, request } = appToolRegistry(caller.runEngine, (caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost())
    turns.register(appTurn({ threadId: asking.id, runId: turn.runId }))
    read = async (threadId, args = {}) => {
      const out = await registry.call('thread_read', { threadId: t.qualified(threadId), ...args }, request({ threadId: asking.id, runId: turn.runId }))
      const refusal = refusalOf(out)
      return { text: out.text, body: refusal ? {} : JSON.parse(out.text), ...(refusal ? { refusal } : {}) }
    }
    computer = (caller.orchestrator as unknown as { computerNames: { computers(): Array<{ node: string; name: string }> } }).computerNames.computers().find(({ node }) => node === t.node)!.name
    t.may('read', [project])
  }, 120_000)
  afterEach(() => {
    vi.restoreAllMocks()
    t.may('read', [project])
  })
  afterAll(cleanupAll, 60_000)

  it('pages through a long thread, from message to message and inside a long one, and sees nothing else', async () => {
    const rows: Loose[] = []
    const texts: string[] = []
    let pages = 0
    for (let args: Loose | undefined = { view: 'messages', limit: 40 }; args; pages++) {
      const page = await read(shared, args)
      expect(page.refusal, page.text).toBeUndefined()
      expect(page.body.total).toBe(said.length)
      rows.push(...page.body.messages)
      texts.push(page.text)
      args = page.body.readMore?.args
    }
    expect(pages).toBeGreaterThan(3)
    expect(rows.map(({ id }) => id)).toEqual(said.map(({ id }) => id))
    // Nothing is missing between two of them that could be counted.
    expect(rows.map(({ index }) => index)).toEqual(said.map((_, n) => n))
    expect(rows[9]!.text).toBe('The key is [secret LOGIN_KEY hidden].')

    let long = rows[7]!.text as string
    for (let row = rows[7]!; row.readMore;) {
      const page = await read(shared, row.readMore.args)
      expect(page.refusal, page.text).toBeUndefined()
      row = page.body.messages[0]
      long += row.text
    }
    expect(long).toBe(LONG)
    expect(texts.join('\n')).not.toMatch(/SECRET|call\d|asked\d|note\d/)
  }, 60_000)

  it('gets the summary and the last turns, made of the same messages', async () => {
    const summary = await read(shared, { view: 'summary' })
    expect(summary.body, summary.text).toMatchObject({ title: 'Fix the login', status: 'active', messages: said.length, model: null, pullRequest: null })
    const recent = await read(shared, { view: 'recent', turns: 2 })
    expect(recent.refusal, recent.text).toBeUndefined()
    expect(recent.body.total).toBe(said.length)
    for (const text of ['Message 126', 'Message 127', 'Message 128', 'Message 129']) expect(recent.text).toContain(text)
    expect(`${summary.text}${recent.text}`).not.toMatch(/SECRET|call\d|asked\d|note\d/)
  }, 60_000)

  it('gets all three views with every project shared, too', async () => {
    t.may('read', null)
    for (const view of ['messages', 'summary', 'recent']) {
      const out = await read(shared, { view })
      expect(out.refusal, `${view}: ${out.text}`).toBeUndefined()
      expect(out.text, view).not.toMatch(/SECRET|call\d|asked\d|note\d/)
    }
  }, 60_000)

  it('is told which views it can read when it asks for events, as it does when it names none', async () => {
    for (const args of [{}, { view: 'events' }])
      expect((await read(shared, args)).refusal).toMatchObject({ message: `You can only read messages on ${computer}: use view messages, recent or summary.`, refused: { code: 'scope_denied' } })
  }, 60_000)

  it('finds nothing of a project that isn’t shared, also when it stops being shared while the thread is read', async () => {
    for (const view of ['messages', 'recent', 'summary']) {
      const [out, unknown] = [await read(hidden, { view }), await read('no-such-thread', { view })]
      expect(out.refusal, view).toBeDefined()
      expect(out.text.replaceAll(hidden, 'x'), view).toBe(unknown.text.replaceAll('no-such-thread', 'x'))
      expect(out.text).not.toContain(SECRET)
    }
    expect((await read(shared, { view: 'messages' })).refusal).toBeUndefined()
    const { threads } = t.owner
    const warm = threads.warmThread.bind(threads)
    vi.spyOn(threads, 'warmThread').mockImplementation(async (id) => {
      await warm(id)
      t.may('read', [])
    })
    const late = await read(shared, { view: 'messages' })
    expect(late.refusal, late.text).toBeDefined()
    expect(late.text).not.toContain('Message')
  }, 60_000)
})
