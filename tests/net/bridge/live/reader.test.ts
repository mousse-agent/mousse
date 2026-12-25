/**
 * What is sent to somebody who may only read one of two projects (`docs/plans/access-by-person.md`, rule 5): everything is
 * recorded, from the first state to a move and a reconnect. Every field of the full records holds a secret word, also
 * the ones they don't have yet, so whatever is sent beyond the fields listed here is seen.
 *
 * The recording is `tests/fixtures/reader-view/recording.json`, which the phone app uses for its own tests. After a wanted
 * change of what a reader gets, run this file with `-u`.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReaderView } from '../../../../src/mms/access/readerView'
import { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
import { readerSources, type ReaderLiveServices } from '../../../../src/mms/bridge/live/reader'
import { personSees } from '../../../../src/mms/data/localOnlyThreads'
import type { Channel } from '../../../../src/mms/netEngine/session/transport'
import { forkedReviewPreamble } from '../../../../src/mms/run/delegation/guidance'
import { agentMessage } from '../../../../src/mms/run/mcp/appTools/agentMessage'
import { secretMasker } from '../../../../src/mms/secrets/secretMasking'
import type { Person, ProjectScope, ReaderLists } from '../../../../src/shared/accessByPerson'
import { formatAttachedFilesMarker } from '../../../../src/shared/attachedFilesMarker'
import type { LivePosition, LiveSubject } from '../../../../src/shared/bridge/live'
import { applyLists } from '../../../../src/shared/bridge/liveLists'
import { formatChatReferences } from '../../../../src/shared/chatReferences'
import type { NodeId } from '../../../../src/shared/net'
import type { ChatMessage, Project, Thread, ThreadActivityState } from '../../../../src/shared/types'

const NOW = Date.UTC(2026, 11, 25, 12)
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString()
const SECRET = 'SECRET'
/** The thread's own key, which its running turn may show the owner, and one saved for the whole computer. */
const KEY = `${SECRET} horse battery 4242`
const SAVED = `${SECRET}-saved-4242`
const DEVICE = 'phone' as NodeId
const LISTS: LiveSubject = { kind: 'lists' }

/** A full record: `fields`, and a secret in any other field, whether the record has it today or not. */
function full<T extends object>(fields: Record<string, unknown>, others: readonly string[]): T {
  const own = { ...Object.fromEntries(others.map((key) => [key, `${SECRET} ${key}`])), ...fields }
  return new Proxy(own, {
    get: (record, key) => (typeof key !== 'string' || key in record || key === 'toJSON' ? Reflect.get(record, key) : `${SECRET} ${key}`)
  }) as T
}

/** The fields a reader's view decides by, off unless a test sets them. */
const OFF = { lineage: undefined, localOnly: undefined, botOwned: undefined, archivedAt: undefined, automationManager: undefined }
const thread = (id: string, fields: Partial<Thread>): Thread =>
  full(
    { ...OFF, id, name: `Thread ${id}`, createdAt: at(-60), updatedAt: at(-30), startedAt: at(-60), ...fields },
    ['order', 'pinnedAt', 'permissionMode', 'modelOverride', 'goal', 'pullRequest', 'pullRequests', 'lastReply', 'startedByBot', 'answeredAs', 'startedFrom', 'sentFrom', 'worktreeBaseBranch', 'workspaceBinding', 'setupFailure', 'openSecretRequests', 'hidden', 'createdByThreadId']
  )
const project = (id: string, name: string, order: number): Project =>
  full({ id, name, order }, ['path', 'createdAt', 'pinnedAt', 'repositoryOrigin', 'repositories', 'threadDefaults', 'newThread', 'iconPath', 'checkoutOf'])
const NO_NOTICE = { kind: undefined, hidden: undefined, error: undefined, subagentNotice: undefined, backgroundNotice: undefined, settleNotice: undefined, launchedThread: undefined, secretShare: undefined, ownerRelay: undefined, questionAnswers: undefined }
const message = (id: string, minute: number, fields: Partial<ChatMessage>): ChatMessage =>
  full(
    { ...NO_NOTICE, origin: undefined, images: undefined, handedFiles: undefined, presentationParts: undefined, streaming: undefined, incomplete: undefined, id, role: 'user', timestamp: at(minute), ...fields },
    ['turnId', 'queueItemId', 'toolCall', 'activity', 'thinking', 'modelSelection', 'permissionMode', 'responseMetadata', 'inherited', 'contextHandoff']
  )

const below = (parent: string, root = parent): Partial<Thread> => ({ lineage: { parentThreadId: parent, rootThreadId: root, relationship: 'subagent' } })

/** Ids and names of what isn't shared start with `other`; none may be sent. */
function computer() {
  const projects = [project('other-project', 'other project', 0), project('shared', 'Shared', 1), project('later', 'Later', 2)]
  const threads = [
    thread('fix', { name: 'Fix the login', projectId: 'shared' }),
    thread('helper', { name: `Look for the cause of ${SAVED}`, projectId: 'other-project', ...below('fix') }),
    thread('notes', { name: 'Release notes', projectId: 'shared' }),
    thread('put-away', { name: 'An old word', projectId: 'shared', archivedAt: at(-40) }),
    thread('other-thread', { name: 'other word', projectId: 'other-project' }),
    thread('other-helper', { name: 'other helper', projectId: 'shared', ...below('other-thread') }),
    thread('other-orphan', { name: 'other orphan', projectId: 'shared', ...below('other-gone') }),
    thread('other-loose', { name: 'other loose', projectId: undefined }),
    thread('other-private', { name: 'other private', projectId: 'shared', localOnly: true }),
    thread('other-bot', { name: 'other bot', projectId: 'shared', botOwned: true }),
    thread('other-manager', { name: 'other manager', projectId: 'shared', automationManager: true }),
    thread('other-remote', { name: 'other remote', projectId: 'shared', startedFrom: { node: 'laptop', agent: { thread: 'far', title: 'other far', mode: 'default', subagent: true } } as Thread['startedFrom'] }),
    thread('moves-in', { name: 'Moves in', projectId: 'other-project' })
  ]
  const guidance = `${forkedReviewPreamble('other word')}\n\n`
  const from = agentMessage('other-thread', 'other word', 'Please look at the word again.')
  const messages: Record<string, ChatMessage[]> = {
    fix: [
      message('m1', -20, {
        content: `The login fails, one word is wrong.\n\n${formatAttachedFilesMarker([{ name: 'trace.pdf', path: `/home/${SECRET}/trace.pdf` }])}\n${formatChatReferences([{ id: 'r', kind: 'thread', title: 'other word', threadId: 'other-thread' }])}`,
        images: [full({ name: 'login.png', mimeType: 'image/png', data: 'aGVsbG8=' }, ['path'])]
      }),
      message('m2', -19, { role: 'assistant', kind: 'tool_call', content: `${SECRET} command` }),
      message('m3', -18, {
        role: 'assistant',
        content: `The word was spelled wrong. The report is attached, the key is ${KEY}.`,
        handedFiles: [full({ id: 'hf_1', name: 'report.md', path: `/home/${SECRET}/report.md`, size: 12 }, ['realPath', 'kept', 'edited'])],
        presentationParts: [{ type: 'applet', reference: full({ appletId: 'chart', revisionId: 'rev_1', title: 'Logins per day' }, ['sourceHash', 'description']) }]
      }),
      // An agent's, from before who sent it was kept, and one that only that tells.
      message('m4', -17, { content: from.text }),
      message('m4a', -17, { content: 'Now look at the word in other word', origin: full({ kind: 'agent', body: { head: 0, tail: 0 } }, ['threadId', 'title', 'runId']) }),
      message('m5', -16, { role: 'system', content: `Changed by an agent in thread other-thread` }),
      message('m6', -15, { content: 'other word is done', settleNotice: [full({}, ['threadId', 'title'])] }),
      message('m7', -14, { content: `${SECRET} context word`, hidden: true }),
      message('m7a', -13, { content: `${guidance}Is the word right now?`, origin: full({ kind: 'agent', body: { head: guidance.length, tail: 0 } }, ['threadId', 'title', 'runId']) }),
      message('m7b', -12, {
        content: `It says:\n\n\`\`\`\nwrong word\n\n${formatAttachedFilesMarker([{ name: 'log.txt', path: `/home/${SECRET}/log.txt` }])}\n\n[Voice message (0:05)]\n\n${formatChatReferences([{ id: 'r', kind: 'file', title: 'other', path: `/home/${SECRET}/other` }])}`
      })
    ],
    'other-thread': [message('other-message', -10, { content: 'other word' })],
    helper: [message('h1', -12, { content: 'Find the cause.' })],
    notes: [],
    'moves-in': [message('i1', -5, { content: 'It has the word too.' })]
  }
  const activity: Record<string, ThreadActivityState> = { fix: 'processing', 'other-thread': 'processing' }
  const listed = (id: string) => threads.find((row) => row.id === id)
  const store = Object.assign(new EventEmitter(), {
    lifecycleStore: { get: (id: string) => (id === 'other-trashed' ? { location: trash } : undefined) },
    listAllThreads: () => threads.filter((row) => !row.botOwned),
    getThread: listed,
    listedThreadVersioned: (id: string) => ({ thread: listed(id) }),
    readMessage: async (id: string, messageId: string) => messages[id]?.find((row) => row.id === messageId),
    warmThread: async () => undefined,
    // The real one, but for how it finds them: it matches the whole records, other people's too.
    searchThreadsAsync: async (query: string, _limit: number, options: { allow(row: Thread): boolean }) =>
      threads.filter((row) => options.allow(row)).flatMap((row) => {
        const hit = (fields: object) => full<never>({ threadId: row.id, threadName: row.name, projectId: row.projectId, messageId: undefined, ...fields }, ['projectName', 'snippet', 'botId', 'node'])
        return [
          ...(JSON.stringify({ ...row }).includes(query) ? [hit({ matchType: 'thread' })] : []),
          ...(messages[row.id] ?? []).filter((each) => each.content.includes(query)).map((each) => hit({ matchType: 'message', messageId: each.id }))
        ]
      })
  })
  const orchestrator = Object.assign(new EventEmitter(), {
    getTurnState: () => ({}),
    hasSession: () => true,
    getMessages: (id: string) => (messages[id] ?? []).filter((row) => !row.hidden),
    maskThreadMessages: () => undefined,
    listQueue: () => [{ id: 'q', content: `${SECRET} queued` }],
    isTurnActive: () => true,
    isActiveTurnRunning: () => true
  })
  const runtimes = Object.assign(new EventEmitter(), {
    knownActivity: (id: string) => activity[id],
    listTasks: () => [full({ id: 'task-1', description: `Correct the word with ${SAVED}`, status: 'in_progress', createdAt: at(-11) }, ['agentId', 'summary', 'progressMessage'])]
  })
  const events = new EventEmitter()
  const services = {
    secretVault: {
      maskerFor: () => secretMasker([{ name: 'LOGIN_KEY', value: KEY }]),
      strictMasker: () => secretMasker([{ name: 'SAVED_KEY', value: SAVED }])
    },
    projects: { listProjects: () => projects },
    threads: store,
    orchestrator,
    threadRuntimes: runtimes,
    questions: { listPendingForThread: () => [{ requestId: `${SECRET} request`, questions: [] }] },
    events,
    applets: {
      load: () => full({ source: full({ title: 'Logins per day', description: 'A chart', html: '<p>3</p>', css: '', js: '', data: { logins: 3 } }, ['stateVersion', 'appletId']) }, ['sourceHash', 'threadId'])
    },
    runEngine: {
      getActiveRun: () => null,
      store: { getPausedRun: () => null },
      listRuns: (_id: string, { limit = 9 }: { limit?: number } = {}) => [full({ runId: 'other-queued', status: 'queued', requestedAt: at(-1), startedAt: null, completedAt: null }, ['source']), full({ runId: 'run-1', status: 'running', requestedAt: at(-20), startedAt: at(-20), completedAt: null }, ['source', 'outcome', 'clientRequestId', 'accessGrant', 'starter'])].slice(0, limit)
    }
  }
  return {
    services: services as unknown as ReaderLiveServices,
    store,
    messages,
    listeners: () => [store, orchestrator, runtimes, events].flatMap((each) => each.eventNames().map((name) => each.listenerCount(name))).reduce((sum, count) => sum + count, 0),
    projects,
    /** `told`: whether the store says so. Another process may have changed the thread. */
    change(id: string, fields: Partial<Thread>, told = true): void {
      const index = threads.findIndex((row) => row.id === id)
      threads[index] = thread(id, { ...(threads[index] as Thread), ...fields })
      if (told) store.emit('updated', threads[index])
    },
    add(row: Thread): void {
      threads.push(row)
      store.emit('created', row)
    },
    remove(id: string): void {
      threads.splice(threads.findIndex((row) => row.id === id), 1)
      store.emit('list-changed', { id })
    },
    works(id: string, state: ThreadActivityState): void {
      activity[id] = state
      runtimes.emit('activity', { threadId: id, state })
    },
    say(id: string, row: ChatMessage): void {
      const rows = (messages[id] ??= [])
      const known = rows.findIndex((each) => each.id === row.id)
      if (known < 0) rows.push(row)
      else rows[known] = row
      orchestrator.emit(known < 0 ? 'thread-message' : 'thread-message-updated', { threadId: id, message: row })
    },
    rename(index: number, name: string): void {
      projects[index] = project(projects[index]!.id, name, projects[index]!.order)
      events.emit('projects:updated')
    },
    tasks: (id: string) => runtimes.emit('tasks.updated', { threadId: id, tasks: `${SECRET} tasks` })
  }
}

interface Sent {
  step: string
  view: string
  header: Record<string, unknown>
  data?: unknown
}

function setup(projects: ProjectScope = ['shared']) {
  const there = computer()
  let person: Person = { id: 'sam', name: `${SECRET} Sam`, level: 'read', projects }
  const views = new LiveViews({
    source: () => {
      throw new Error('A reader was given the owner’s view.')
    },
    readers: readerSources(there.services, () => person)
  })
  const sent: Sent[] = []
  const runs = new Map<unknown, string>()
  let step = ''
  const settle = async (): Promise<void> => {
    vi.advanceTimersByTime(200)
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    ...there,
    view: new ReaderView(there.services, () => person),
    person: () => person,
    sent,
    settle,
    async step(name: string, act: () => unknown): Promise<Sent[]> {
      step = name
      const before = sent.length
      await act()
      await settle()
      return sent.slice(before)
    },
    /** The owner changes what the person may read, as a change of the pairing is told. */
    give(change: Partial<Person>): void {
      person = { ...person, ...change }
      views.recheck(true)
    },
    record: (view: string, data: unknown) => void sent.push({ step, view, header: { t: 'answer' }, data }),
    async open(subject: LiveSubject, after?: LivePosition) {
      const name = subject.threadId ? `${subject.kind} ${subject.threadId}` : subject.kind
      let open = true
      let ended: (() => void) | undefined
      const channel = {
        send: ({ run, ...header }: Record<string, unknown>, parts: Uint8Array[] = []) => {
          if (run && !runs.has(run)) runs.set(run, `run-${runs.size + 1}`)
          const text = Buffer.concat(parts).toString()
          sent.push({ step, view: name, header: { ...header, ...(run ? { run: runs.get(run) } : {}) }, ...(text ? { data: JSON.parse(text) } : {}) })
          if (run) position = { run: String(run), seq: Number(header.seq) }
        },
        drained: async () => undefined,
        isOpen: () => open,
        end: () => void (open = false),
        reset: () => void (open = false),
        onEnd: (listener: () => void) => void (ended = listener)
      } as unknown as Channel
      let position: LivePosition | undefined
      await views.open(subject, DEVICE, channel, after, () => undefined)
      return {
        isOpen: () => open,
        position: () => position,
        drop: () => {
          open = false
          ended?.()
        }
      }
    }
  }
}

let trash: string
beforeEach(() => {
  trash = mkdtempSync(join(tmpdir(), 'reader-'))
  writeFileSync(join(trash, 'meta.json'), JSON.stringify({ id: 'other-trashed', projectId: 'shared' }))
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
})
afterEach(() => {
  rmSync(trash, { recursive: true })
  vi.useRealTimers()
})

/** Every field a reader may be sent, by what it is in. Anything else fails. */
const FIELDS = new Set([
  // the lists, a thread's state, and the changes of both
  'kind', 'projects', 'threads', 'thread', 'messages', 'message', 'earlier', 'before', 'type', 'data', 'threadId',
  // a project, a thread, a message and what is attached to it
  'id', 'name', 'order', 'projectId', 'createdAt', 'updatedAt', 'working', 'role', 'content', 'timestamp', 'attachments', 'mime', 'size',
  // a search hit
  'threadName', 'matchType', 'messageId', 'snippet',
  // a run, a task, an applet
  'status', 'requestedAt', 'startedAt', 'completedAt', 'description', 'title', 'html', 'css', 'js', 'applet', 'logins'
])
function fieldsOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const each of value) fieldsOf(each, found)
  else if (value && typeof value === 'object')
    for (const [key, each] of Object.entries(value)) fieldsOf(each, found.add(key))
  return found
}

it('sends somebody with one of two projects nothing of the other, and only the fields of a reader', async () => {
  const s = setup()
  let lists!: Awaited<ReturnType<typeof s.open>>
  const first = await s.step('first state', async () => {
    lists = await s.open(LISTS)
    await s.open({ kind: 'thread', threadId: 'fix' })
    await s.open({ kind: 'thread', threadId: 'helper' })
  })
  expect(first.map((each) => each.view)).toEqual(['lists', 'thread fix', 'thread helper'])
  let shown = first[0]!.data as ReaderLists
  expect(shown.projects).toEqual([{ id: 'shared', name: 'Shared', order: 0 }])
  expect(shown.threads.map((row) => row.id)).toEqual(['fix', 'notes'])
  const said = first[1]!.data as { messages: Array<{ id: string; attachments?: Array<{ id: string }> }> }
  expect(said.messages.map((row) => row.id)).toEqual(['m1', 'm3', 'm7a', 'm7b'])

  await s.step('reads', async () => {
    const { view } = s
    s.record('search', await view.search('word'))
    expect(await view.search('other')).toEqual([])
    expect(await view.search(KEY)).toEqual([])
    expect(await view.search('/home/')).toEqual([])
    s.record('runs', view.runs('fix', 1))
    s.record('subagents', view.subagents('fix'))
    s.record('tasks', view.tasks('fix'))
    s.record('applet', await view.attachment('fix', 'm3', 'applet:chart:rev_1'))
  })
  const hits = s.sent.find((each) => each.view === 'search')!.data as Array<{ threadId: string; messageId?: string }>
  expect(hits.map((hit) => hit.messageId ?? hit.threadId)).toEqual(['m1', 'm3', 'm7a', 'm7b', 'put-away'])

  // Everything that can happen in what isn't shared. The next change is numbered as if none of it had been.
  const quiet = await s.step('changes elsewhere', async () => {
    s.change('other-thread', { name: 'other name', updatedAt: at(1) })
    s.works('other-thread', 'completed')
    s.works('other-helper', 'processing')
    s.say('other-thread', message('other-message-2', 1, { content: 'other words' }))
    s.add(thread('other-new', { projectId: 'other-project' }))
    s.add(thread('other-new-helper', { projectId: 'shared', ...below('other-new') }))
    s.remove('other-loose')
    s.rename(0, 'other project renamed')
    s.projects.push(project('other-project-2', 'other', 3))
    s.tasks('other-thread')
    await s.settle()
    vi.advanceTimersByTime(20_000)
  })
  expect(quiet).toEqual([])

  // A reply being written, up to its last letter: nothing of it, also to somebody who comes in the middle.
  const writing = await s.step('a reply is being written', async () => {
    const text = `Now it works with ${KEY}`
    for (let end = 1; end <= text.length; end++) {
      s.say('fix', message('m8', 1, { role: 'assistant', content: text.slice(0, end), streaming: true }))
      if (end % 5 === 0) await s.settle()
    }
    expect(JSON.stringify([s.view.threadState('fix'), await s.view.search('works')])).not.toContain('m8')
  })
  expect(writing).toEqual([])

  const changes = await s.step('changes', async () => {
    s.change('notes', { name: 'Release notes 1.2', updatedAt: at(1) })
    s.works('fix', 'completed')
    s.say('fix', message('m9', 1, { role: 'assistant', kind: 'thinking', content: `${SECRET} thought` }))
    await s.settle()
    s.say('fix', message('m8', 1, { role: 'assistant', content: `Now it works with ${KEY}.` }))
    s.add(thread('new', { name: 'A new one', projectId: 'shared' }))
    s.rename(1, 'Shared by us')
    s.tasks('fix')
    s.works('helper', 'processing')
  })
  const next = changes.find((each) => each.view === 'lists')!
  expect(next.header.seq).toBeLessThanOrEqual(Number(first[0]!.header.seq) + 2)

  await s.step('removals', () => {
    s.remove('notes')
    s.remove('other-new')
    s.change('new', { archivedAt: at(2) })
  })
  expect(JSON.stringify(s.sent)).not.toContain('moves-in')
  await s.step('a thread moves in', () => s.change('moves-in', { projectId: 'shared' }))
  const out = await s.step('a thread moves out', () => s.change('fix', { projectId: 'other-project', name: 'other now' }))
  // Its view and that of its subagent end; the list is told once that it is gone.
  expect(out.map((each) => [each.view, each.header.t]).sort()).toEqual([['lists', 'batch'], ['thread fix', 'end'], ['thread helper', 'end']])
  expect(out.find((each) => each.view === 'lists')!.data).toEqual([{ type: 'lists.thread', data: { id: 'fix' } }])

  for (const { view, header, data } of s.sent.slice(1))
    if (view === 'lists' && header.t === 'batch') shown = applyLists(shown as never, data as never) as never
  expect(shown).toEqual({ kind: 'reader', projects: s.view.projects(), threads: s.view.threads() })
  expect(shown.threads.map((row) => row.id)).toEqual(['moves-in'])

  const back = await s.step('a reconnect', async () => {
    const after = lists.position()
    lists.drop()
    lists = await s.open(LISTS, after)
  })
  expect(back).toMatchObject([{ header: { t: 'batch', full: true }, data: { kind: 'reader' } }])

  s.add(thread('later-thread', { name: 'A later one', projectId: 'later' }))
  await s.settle()
  expect(JSON.stringify(s.sent)).not.toContain('later')
  // The view open is closed, and opened again from where it stopped it has the whole of what may be read now.
  await s.step('a project is ticked', async () => {
    s.give({ projects: ['shared', 'later'] })
    expect(lists.isOpen()).toBe(false)
    lists = await s.open(LISTS, lists.position())
  })
  expect((s.sent.at(-1)!.data as ReaderLists).threads.map((row) => row.id)).toEqual(['moves-in', 'later-thread'])
  await s.step('a project is unticked', async () => {
    s.give({ projects: ['later'] })
    expect(lists.isOpen()).toBe(false)
    lists = await s.open(LISTS, lists.position())
  })
  expect((s.sent.at(-1)!.data as ReaderLists).threads.map((row) => row.id)).toEqual(['later-thread'])
  s.give({ level: 'off' })
  expect(lists.isOpen()).toBe(false)
  await expect(s.open(LISTS)).rejects.toMatchObject({ code: 'forbidden' })

  const text = JSON.stringify(s.sent)
  expect(text).not.toMatch(/SECRET|horse|battery|other/)
  expect([...fieldsOf(s.sent.map((each) => each.data))].filter((field) => !FIELDS.has(field))).toEqual([])
  // The owner's own copy says what it said.
  expect(s.messages.fix!.find((row) => row.id === 'm3')!.content).toContain(KEY)
  await expect(`${JSON.stringify(s.sent, null, 2)}\n`).toMatchFileSnapshot('../../../fixtures/reader-view/recording.json')
})

it('ends every view with the next thing that is sent, when nobody said that the person may read less', async () => {
  const s = setup()
  const view = await s.open(LISTS)
  await s.settle()
  const before = s.sent.length
  Object.assign(s.person(), { projects: ['later'] })
  s.change('notes', { name: 'other name' })
  await s.settle()
  expect(s.sent.slice(before).map((each) => each.header)).toEqual([{ t: 'end', error: expect.objectContaining({ code: 'cancelled' }) }])
  expect(view.isOpen()).toBe(false)
})

it('gives a view opened again the whole state, also while another device of the same person keeps it open', async () => {
  const s = setup()
  await s.open(LISTS)
  const second = await s.open(LISTS)
  await s.settle()
  second.drop()
  const sent = await s.step('back', () => s.open(LISTS, second.position()))
  expect(sent).toMatchObject([{ header: { t: 'batch', full: true }, data: { kind: 'reader' } }])
})

it('says nothing more of a thread that moved out before anything told of it', async () => {
  const s = setup()
  await s.open({ kind: 'thread', threadId: 'fix' })
  await s.settle()
  const sent = await s.step('said after', () => {
    s.change('fix', { projectId: 'other-project' }, false)
    s.say('fix', message('m8', 1, { content: 'other words' }))
  })
  expect(sent).toMatchObject([{ header: { t: 'end', error: { code: 'stream_unknown' } } }])
})

it('says a thread works only while a turn runs, not while it waits after one', async () => {
  const s = setup()
  await s.open({ kind: 'thread', threadId: 'fix' })
  const said: boolean[] = []
  for (const state of ['idle', 'processing', 'waiting'] as const) {
    s.works('fix', state)
    await s.settle()
    said.push(s.view.threadState('fix').thread.working)
  }
  expect(said).toEqual([false, true, false])
  const sent = s.sent.filter((each) => JSON.stringify(each.data).includes('"working"'))
  expect(JSON.stringify(sent.at(-1)!.data)).toContain('"working":false')
})

it('takes back a message that is hidden later, with the whole state', async () => {
  const s = setup()
  await s.open({ kind: 'thread', threadId: 'fix' })
  await s.settle()
  const sent = await s.step('hidden', () => s.say('fix', message('m1', -20, { content: 'The login fails', hidden: true })))
  expect(sent).toMatchObject([{ header: { full: true } }])
  expect(JSON.stringify(sent)).not.toContain('The login fails')
})

it('reads no attachment a message was not shown with', async () => {
  const s = setup()
  const read = (threadId: string, messageId: string, id: string) => s.view.attachment(threadId, messageId, id)
  expect(await read('fix', 'm1', 'image:0')).toEqual({ method: 'thread.messageImage', params: { threadId: 'fix', messageId: 'm1', index: 0 } })
  expect(await read('fix', 'm1', 'file:0')).toMatchObject({ method: 'thread.attachedFile' })
  expect(await read('fix', 'm3', 'hf_1')).toEqual({ method: 'thread.handedFile', params: { threadId: 'fix', messageId: 'm3', fileId: 'hf_1' } })
  for (const [threadId, messageId, id] of [
    ['fix', 'm1', 'image:1'],
    ['fix', 'm7', 'image:0'],
    ['fix', 'm3', 'applet:chart:rev_2'],
    ['other-thread', 'other-message', 'image:0']
  ] as const)
    await expect(read(threadId, messageId, id)).rejects.toMatchObject({ code: 'stream_unknown' })
})

it('gives nothing to somebody who may no longer read it once it was fetched', async () => {
  const s = setup()
  const { view } = s
  const asked = [
    view.messages('fix', 'm3'),
    view.attachment('fix', 'm1', 'image:0'),
    view.search('word')
  ]
  s.give({ projects: ['later'] })
  expect(await Promise.allSettled(asked)).toMatchObject([
    { status: 'rejected', reason: { code: 'stream_unknown' } },
    { status: 'rejected', reason: { code: 'stream_unknown' } },
    { status: 'fulfilled', value: [] }
  ])
})

it('looks at a thread again only when it or the top of its family changed', async () => {
  const s = setup()
  await s.open({ kind: 'thread', threadId: 'helper' })
  await s.settle()
  const looks = vi.spyOn(s.store, 'getThread')
  s.change('notes', { name: 'other name' })
  s.store.emit('list-changed', { id: 'notes' })
  expect(looks.mock.calls.filter(([id]) => id !== 'notes')).toEqual([])
  s.change('fix', { name: 'Fix it' })
  expect(looks).toHaveBeenCalledWith('helper')
})

it.each([
  ['a thread is unknown', 'nowhere'],
  ['it is in the trash', 'other-trashed'],
  ['it is the automation manager', 'other-manager'],
  ['it is a subagent of another computer', 'other-remote'],
  ['its project is not ticked', 'other-thread'],
  ['the top of its family is in a project not ticked', 'other-helper'],
  ['the top of its family is gone', 'other-orphan'],
  ['it is private', 'other-private'],
  ['it is a bot’s', 'other-bot']
])('refuses every read of a thread the same way when %s', async (_why, threadId) => {
  const { view, open, listeners } = setup()
  const reads: Array<() => unknown> = [
    () => view.thread(threadId),
    () => view.threadState(threadId),
    () => view.warm(threadId),
    () => view.messages(threadId, 'm1'),
    () => view.attachment(threadId, 'm1', 'image:0'),
    () => view.runs(threadId),
    () => view.subagents(threadId),
    () => view.tasks(threadId),
    () => open({ kind: 'thread', threadId })
  ]
  for (const read of reads) await expect((async () => read())()).rejects.toMatchObject({ code: 'stream_unknown', message: 'Thread not found.' })
  expect(listeners()).toBe(0)
})

it('opens nothing but the lists and a thread', async () => {
  const s = setup(null)
  for (const subject of [{ kind: 'bots' }, { kind: 'bot', botId: 'b' }, { kind: 'terminal', threadId: 'fix', ptyId: 'p' }] as LiveSubject[])
    await expect(s.open(subject)).rejects.toMatchObject({ code: 'forbidden' })
})

it.each<[string, Partial<Person>, string[]]>([
  ['Full', { level: 'full' }, ['fix', 'helper', 'loose', 'orphan', 'elsewhere', 'manager', 'below-manager', 'remote']],
  ['Off', { level: 'off' }, []],
  ['Read-only, all projects', { projects: null }, ['fix', 'helper', 'loose', 'elsewhere']],
  ['Read-only, one project', { projects: ['shared'] }, ['fix', 'helper']],
  ['Read-only, no project', { projects: [null] }, ['loose']],
  ['Read-only, nothing ticked', { projects: [] }, []]
])('shows somebody with %s the threads they may see', (_name, given, expected) => {
  const rows = [
    { id: 'fix', projectId: 'shared' },
    { id: 'helper', projectId: 'elsewhere', ...below('fix') },
    { id: 'loose' },
    { id: 'orphan', projectId: 'shared', ...below('gone') },
    { id: 'elsewhere', projectId: 'elsewhere' },
    { id: 'round', projectId: 'shared', ...below('trip'), localOnly: true },
    { id: 'private', projectId: 'shared', localOnly: true },
    { id: 'below-private', projectId: 'shared', ...below('private') },
    { id: 'of-a-bot', botOwned: true },
    { id: 'manager', automationManager: true },
    { id: 'below-manager', projectId: 'shared', ...below('manager') },
    { id: 'remote', projectId: 'shared', startedFrom: { node: 'laptop', agent: { thread: 'far', title: 'Far', mode: 'default', subagent: true } } }
  ] as Thread[]
  const { sees } = personSees({ getThread: (id) => rows.find((row) => row.id === id) })
  const person: Person = { id: 'p', name: 'Sam', level: 'read', projects: null, ...given }
  expect(rows.filter((row) => sees(person, row.id)).map((row) => row.id)).toEqual(expected)
})
