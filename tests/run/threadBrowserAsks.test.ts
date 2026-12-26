/**
 * A step an ordinary thread's agent asks a person to do in its browser (`browser_request_human`), end to end: a real
 * `OrchestratorService`, Run Engine and effect worker with a scripted provider, the real browser transport, tab control
 * and thread activity, and a stand-in for the desktop app that holds the tabs. In every row but the first the turn that
 * asked has ended before anything happens. The states and what each side sees are the table in `threadBrowserAsks.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentBrowser } from '../../src/mms/browser/AgentBrowser'
import { BrowserHostTransport } from '../../src/mms/browser/BrowserHostTransport'
import { threadBrowserAsks } from '../../src/mms/browser/threadBrowserAsks'
import type { DelegationToolHost } from '../../src/mms/harness/adapter'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { TERMINAL_RUN_STATUSES, type RunRecord, type ThreadEvent } from '../../src/mms/run/types'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import type { BrowserHostLiveTab } from '../../src/shared/browserHostTransport'
import { CLAUDE, phase6Daemon, ScriptedAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const REASON = 'Sign in to the example portal'
const never = new AbortController().signal

describe('a step a thread asks a person to do in its browser', () => {
  let home: string | undefined
  const previousHome = process.env.MOUSSE_HOME
  const daemons: Phase6Daemon[] = []

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** The desktop app as the transport sees it: its tabs, opened and listed. Answers its host session. */
  const desktop = (transport: BrowserHostTransport, tabs: BrowserHostLiveTab[]) => {
    const { hostSessionId } = transport.attach({
      connectionId: 'main', profileId: 'p1', profileEpoch: 1, lifetime: never,
      emit: async (message) => {
        if (!('requestId' in message) || message.kind === 'cancel') return
        const ok = (result: unknown) => transport.respond('main', 'p1', 1, { hostSessionId, requestId: message.requestId, ok: true, result } as never)
        await Promise.resolve()
        if (message.op === 'listTabs') ok({ tabs: tabs.map((tab) => ({ ...tab })) })
        if (message.op === 'closeTab') {
          // As the desktop does: a tab's sign-in windows close with it.
          const { tabId } = message.params
          tabs.splice(0, tabs.length, ...tabs.filter((tab) => tab.id !== tabId && !(tab.tied && tab.openerId === tabId)))
          ok({ closed: { tabId } })
        }
        if (message.op === 'openTab') {
          const tab: BrowserHostLiveTab = { id: `tab-${tabs.length + 1}`, threadId: message.params.threadId, url: message.params.url ?? '', title: 'Private title', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1 }
          tabs.push(tab)
          ok({ tab: { ...tab } })
        }
        if (message.op === 'captureFrame') ok({ frame: { tabId: message.params.tabId, threadId: message.params.threadId, documentVersion: 1, mimeType: 'image/png', data: 'iVBORw0KGgo=', width: 200, height: 100, url: '', title: '', loading: false, text: 'Private text' } })
      }
    })
    return hostSessionId
  }

  /** One service process over `home`. The agent browses and asks in a turn whose prompt says "sign in". */
  const boot = (pid: number, onDelegate?: (host: DelegationToolHost) => Promise<void>) => {
    const tabs: BrowserHostLiveTab[] = []
    const results: Array<{ status: string; askId?: string; tabId: string }> = []
    const held: { turn?: Promise<void> } = {}
    let d!: Phase6Daemon
    let browser!: AgentBrowser
    const adapter = new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, async (input, host) => {
      const caller = { threadId: input.threadId, runId: d.engine.getActiveRun(input.threadId)!.runId }
      if (input.prompt === 'delegate it') await onDelegate?.(host.tools.delegation!)
      else if (input.prompt.includes('sign in')) {
        const opened = await browser.open(caller, 'https://portal.example/login?token=private', { signal: never })
        results.push(await browser.requestHuman(caller, opened.tab.id, REASON, never) as never)
      }
      await held.turn
      return 'Turn over.'
    })
    d = phase6Daemon(home!, [adapter], { pid })
    daemons.push(d)
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => ({ id }) })
    // Wired as the profile does (`MmsProfileServices.agentBrowser`).
    const asks = threadBrowserAsks({ questions: d.questions, browser: () => browser, hostAttached: () => transport.attached, answer: (record) => d.orch.answerBrowserStep(record), close: (threadId, reason, only) => d.orch.closeOpenQuestions(threadId, reason, only) })
    browser = new AgentBrowser({
      host: transport, parkHumanAsk: asks.park, onParkedAskEnded: asks.ended,
      onPersonClosed: ({ threadId, runId }) => { d.engine.inbox.append({ starter: 'local', threadId, runId, kind: 'reconcile_notice', payload: { text: 'A person closed the browser tab you were using.' } }) }
    })
    d.orch.on('run-event', (event: ThreadEvent) => {
      const run = event.payload as RunRecord
      if (event.type === 'run.status' && TERMINAL_RUN_STATUSES.has(run.status)) browser.runEnded(run.runId)
    })
    const hostSessionId = desktop(transport, tabs)
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: d.store, orchestrator: d.orch, ptyManager: new PtyManager(), questions: d.questions })
    // In the app an inbox write runs this pass at once; here each test runs it where the app would.
    const reconciler = new Reconciler({ store: d.engine.store, outbox: d.engine.outbox, tools: d.engine.tools, capabilitiesFor: (id) => d.orch.capabilitiesForThread(id) })
    return { d, adapter, browser, transport, hostSessionId, tabs, results, runtimes, held, deliver: () => reconciler.runOnce().wakes }
  }

  const world = (onDelegate?: (host: DelegationToolHost) => Promise<void>) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-browser-ask-'))
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const w = boot(1, onDelegate)
    const project = w.d.projects.openProject(join(home, 'project'))
    const thread = w.d.store.createThread('Portal', project.id)
    w.d.orch.setThreadModelOverride(thread.id, CLAUDE)
    let sends = 0
    const send = (text: string, threadId = thread.id) => w.d.orch.send(text, false, { threadId, clientRequestId: `send-${++sends}`, awaitMode: 'ack' })
    const idle = (daemon = w.d, threadId = thread.id) => waitFor(() => !daemon.orch.isActiveTurnRunning(threadId) && daemon.engine.getActiveRun(threadId) === null, 'the thread to be idle')
    const control = () => w.transport.controls.get('tab-1')!
    /** The agent asked and its turn ended; the person has done nothing yet. */
    const asked = async () => {
      await send('please sign in')
      await waitFor(() => w.results.length === 1, 'the request')
      await idle()
      return w.results[0]!.askId!
    }
    const cards = (daemon = w.d) => daemon.questions.listShownForThread(thread.id)
    const notes = (daemon = w.d) => daemon.orch.getOrCreateSession(thread.id).messages.filter((message) => message.role === 'system').map(({ kind, content }) => ({ kind, content }))
    /** Delivers what waits for the agent; the prompt of the one turn that started, or undefined when none did. */
    const next = async () => {
      const before = w.adapter.turns.length
      if (w.deliver().wakes.length === 0) return undefined
      await waitFor(() => w.adapter.turns.length > before, 'the next turn')
      await idle()
      expect(w.deliver().wakes).toEqual([])
      expect(w.adapter.turns).toHaveLength(before + 1)
      return w.adapter.turns.at(-1)!.prompt
    }
    /** The person takes the tab, on any device. */
    const hold = () => {
      const person = new AbortController()
      control().takeOver(person.signal, control().current.epoch)
      return person.signal
    }
    const answer = (id: string, value: string) => dispatchMethod({ mms: { questions: w.d.questions, orchestrator: w.d.orch, threads: w.d.store } } as unknown as HandlerContext, 'orchestrator.answerQuestions', { requestId: id, answers: { step: value } })
    return { ...w, thread, send, idle, control, asked, cards, notes, next, hold, answer }
  }

  it('open: the call answers at once, the card names only what was asked, and the thread waits on the person', async () => {
    const w = world()
    let endTurn!: () => void
    w.held.turn = new Promise((resolve) => { endTurn = resolve })
    await w.send('please sign in')
    await waitFor(() => w.results.length === 1, 'the request')
    // Before its turn ends and after: one wait, so one notification.
    expect(w.runtimes.get(w.thread.id)!.activity).toBe('awaiting_input')
    const seen: string[] = []
    w.runtimes.on('activity', (event: { state: string }) => seen.push(event.state))
    endTurn()
    await w.idle()
    expect(new Set(seen)).toEqual(new Set(['awaiting_input']))

    const id = w.results[0]!.askId!
    expect(w.results[0]).toMatchObject({ status: 'waiting_for_human', tabId: 'tab-1' })
    expect(w.cards()).toEqual([{ requestId: id, threadId: w.thread.id, wait: false, questions: [{ id: 'step', prompt: REASON, options: [{ id: 'done', label: 'Done' }], browser: { tabId: 'tab-1' } }] }])
    // The tab outlives the turn that asked.
    expect(w.control().current.kind).toBe('asked')
    expect(w.d.questions.waitsForPerson(w.thread.id)).toBe(true)
  })

  it.each([
    ['Done on the card', false],
    ['Done on the card while they still hold the tab', true]
  ])('answered: %s frees the tab and starts one turn, whoever else answers', async (_how, holding) => {
    const w = world()
    const id = await w.asked()
    if (holding) w.hold()
    // Two devices at once: one wins, the other learns it was answered.
    const both = await Promise.all([w.answer(id, 'done'), w.answer(id, 'done')])
    expect(both.filter((result) => (result as { ok: boolean }).ok)).toHaveLength(1)
    expect(both).toContainEqual(expect.objectContaining({ ok: false, reason: 'already_answered' }))
    expect(w.cards()).toEqual([])
    expect(w.control().current.kind).toBe('idle')
    const prompt = await w.next()
    expect(prompt).toContain(id)
    expect(prompt).toContain('tab-1')
    expect(prompt).toContain('browser_observe')
    expect(prompt).toContain('Chose "Done".')
    // The next turn goes on in that tab, only after it looked.
    const later = { threadId: w.thread.id, runId: 'later' }
    await expect(w.browser.act(later, 'tab-1', { kind: 'key', key: 'Enter' }, never)).rejects.toMatchObject({ code: 'observe_first' })
    expect(await w.browser.observe(later, 'tab-1', { mayAct: true, signal: never })).toMatchObject({ actionable: true })
  })

  it.each([
    ['Hand back on the desktop tab', (w: ReturnType<typeof world>) => w.control().resume(w.control().current.epoch)],
    ['Resume on a phone that holds the tab', (w: ReturnType<typeof world>) => {
      const person = w.hold()
      w.control().answer(person, w.control().current.epoch, w.control().openAsk!.askId)
      expect(w.cards()).toHaveLength(1)
      w.control().handBack(person, w.control().current.epoch)
    }]
  ])('answered: %s answers the card too, once', async (_how, finish) => {
    const w = world()
    const id = await w.asked()
    finish(w)
    expect(w.cards()).toEqual([])
    expect(w.d.engine.openQuestions.get(id)).toMatchObject({ status: 'answered', answers: { step: 'done' }, answeredBy: { kind: 'user' } })
    expect(w.control().current.kind).toBe('idle')
    expect(w.d.orch.getOrCreateSession(w.thread.id).messages.flatMap((message) => message.questionAnswers ?? [])).toEqual([{ prompt: REASON, chosen: ['Done'] }])
    await expect(w.answer(id, 'done')).resolves.toMatchObject({ ok: false, reason: 'already_answered' })
    expect(await w.next()).toContain('tab-1')
  })

  it('answered: own words reach the agent as the person\'s, and end the request', async () => {
    const w = world()
    const id = await w.asked()
    await w.answer(id, 'Use the other account')
    expect(w.control().current.kind).toBe('idle')
    expect(await w.next()).toContain('<mousse_message from="user">\nUse the other account\n</mousse_message>')
  })

  it('dismissed: the agent hears it was not done, and the person keeps a tab they hold', async () => {
    const w = world()
    const id = await w.asked()
    w.hold()
    expect(w.d.questions.dismiss(id, { kind: 'user' })).toBe(true)
    expect(w.control().current).toMatchObject({ kind: 'human', interrupted: null })
    expect(w.control().openAsk).toBeUndefined()
    expect(await w.next()).toContain('without saying the step is done')
  })

  it('an ordinary message runs while the request stays open, and the agent can take the request back', async () => {
    const w = world()
    const id = await w.asked()
    await w.send('I am signed in, go on')
    await waitFor(() => w.adapter.turns.length === 2, 'the message to run')
    await w.idle()
    expect(w.cards()).toHaveLength(1)
    expect(w.runtimes.get(w.thread.id)!.activity).toBe('awaiting_input')
    // The tab is not the agent's yet, and says how to change that.
    const later = { threadId: w.thread.id, runId: 'later' }
    expect(await w.browser.observe(later, 'tab-1', { mayAct: true, signal: never })).toMatchObject({ actionable: false, note: expect.stringContaining(`take the request back (questionId ${id})`) })
    await expect(w.browser.close(later, 'tab-1', never)).rejects.toMatchObject({ code: 'refused' })
    expect(w.d.orch.mcpToolHost().withdrawQuestion!(w.thread.id, id)).toBe(true)
    expect(w.control().current.kind).toBe('idle')
    expect(w.runtimes.get(w.thread.id)!.activity).not.toBe('awaiting_input')
    await expect(w.answer(id, 'done')).resolves.toMatchObject({ ok: false, reason: 'cancelled' })
    expect(await w.next()).toBeUndefined()
  })

  it.each([
    ['by itself', (w: ReturnType<typeof world>) => w.transport.desktopControl('main', 'p1', 1, { hostSessionId: w.hostSessionId, op: 'gone' })],
    ['with the tab that opened it, by a person', (w: ReturnType<typeof world>) => w.transport.notifyPersonClosed(w.thread.id, 'tab-0')],
    ['by a person', (w: ReturnType<typeof world>) => w.transport.notifyPersonClosed(w.thread.id, 'tab-1')]
  ])('its tab closed %s: the card goes without a word to the person, and the agent is told once to look and go on', async (_how, close) => {
    const w = world()
    const id = await w.asked()
    w.tabs.splice(0)
    await close(w)
    await waitFor(() => w.cards().length === 0, 'the card to go')
    expect(w.d.engine.openQuestions.get(id)).toMatchObject({ status: 'closed', closeReason: 'tab_closed' })
    expect(w.notes().filter((note) => note.kind === 'warning')).toEqual([])
    const told = await w.next()
    expect(told).toContain('The step may be done')
    expect(told).toContain('browser_tabs')
    expect(told).not.toContain('A person closed the browser tab')
    await expect(w.answer(id, 'done')).resolves.toMatchObject({ ok: false, reason: 'cancelled' })
  })

  it('a person closing the tab while the turn that asked still runs is told to the agent once', async () => {
    const w = world()
    let endTurn!: () => void
    w.held.turn = new Promise((resolve) => { endTurn = resolve })
    await w.send('please sign in')
    await waitFor(() => w.results.length === 1, 'the request')
    w.transport.notifyPersonClosed(w.thread.id, 'tab-1')
    expect(w.d.engine.inbox.listForThread(w.thread.id)).toMatchObject([{ payload: { kind: 'question_answer', tabClosed: true } }])
    endTurn()
    await w.idle()
  })

  it('agents leave the page alone whose sign-in window waits for the person', async () => {
    const w = world()
    const id = await w.asked()
    w.tabs[0] = { ...w.tabs[0]!, openerId: 'opener', tied: true }
    w.tabs.unshift({ ...w.tabs[0]!, id: 'opener', openerId: undefined, tied: undefined })
    const later = { threadId: w.thread.id, runId: 'later' }
    await w.browser.observe(later, 'tab-1', { mayAct: true, signal: never })
    await expect(w.browser.close(later, 'opener', never)).rejects.toMatchObject({ code: 'refused' })
    w.browser.runEnded('later')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await w.transport.listTabs()
    expect(w.tabs.map((tab) => tab.id)).toEqual(['opener', 'tab-1'])
    expect(w.d.engine.openQuestions.get(id)).toMatchObject({ status: 'open' })
    await w.answer(id, 'done')
    await w.browser.close({ ...later, runId: 'last' }, 'opener', never)
  })

  it.each([
    ['stopped', (w: ReturnType<typeof world>) => w.d.orch.stopThread(w.thread.id, 'user', { clientRequestId: 'stop' })],
    ['archived', (w: ReturnType<typeof world>) => w.d.orch.archiveThread(w.thread.id, true, { waitForStop: true })]
  ])('closed when the thread is %s: the tab is free and no turn starts', async (reason, end) => {
    const w = world()
    const id = await w.asked()
    await end(w)
    expect(w.d.engine.openQuestions.get(id)).toMatchObject({ status: 'closed', closeReason: reason })
    expect(w.control().current.kind).toBe('idle')
    expect(await w.next()).toBeUndefined()
  })

  it('closed when the app that shows the tabs goes: the thread says Mousse closed, not that someone closed the tab', async () => {
    const w = world()
    const id = await w.asked()
    w.transport.shutdown()
    expect(w.cards()).toEqual([])
    expect(w.d.engine.openQuestions.get(id)).toMatchObject({ status: 'closed', closeReason: 'restarted' })
    expect(w.notes()).toContainEqual({ kind: 'warning', content: `The request "${REASON}" was closed because Mousse closed or restarted. Send a message to go on.` })
    expect(await w.next()).toBeUndefined()
  })

  it('closed by a restart, which loses the tab: the thread says so and waits for a message', async () => {
    const w = world()
    const id = await w.asked()
    await daemons.splice(0)[0]!.shutdown()
    const again = boot(2)
    await waitFor(() => again.d.engine.openQuestions.get(id)!.status === 'closed', 'the request to close')
    expect(again.d.engine.openQuestions.get(id)).toMatchObject({ closeReason: 'restarted' })
    expect(w.cards(again.d)).toEqual([])
    expect(w.notes(again.d)).toContainEqual({ kind: 'warning', content: `The request "${REASON}" was closed because Mousse closed or restarted. Send a message to go on.` })
    expect(again.deliver().wakes).toEqual([])
  })

  it('no agent can say it was done', async () => {
    const w = world()
    const id = await w.asked()
    const agent = { kind: 'agent' as const, threadId: 'another', runId: 'run-x', permissionMode: 'full' as const }
    expect(w.d.questions.settle(id, { step: 'done' }, agent)).toEqual({ ok: false, reason: 'person_only' })
    expect(w.d.questions.dismiss(id, agent)).toBe(false)
    expect(w.cards()).toHaveLength(1)
    expect(w.control().current.kind).toBe('asked')
  })

  it('a subagent\'s request is the person\'s: its parent is not asked, and its task stays open until it went on', async () => {
    let task!: { delegationId: string; childThreadId: string }
    const w = world(async (host) => { task = await host.delegateTask({ prompt: 'please sign in', title: 'portal', instanceId: 'claude', workspace: 'shared', role: 'research' }, { toolCallId: 'c1' }) as never })
    await w.send('delegate it')
    await waitFor(() => w.results.length === 1, 'the subagent\'s request')
    await w.idle(w.d, task.childThreadId)
    await w.idle()
    expect(w.d.engine.inbox.listForThread(w.thread.id)).toEqual([])
    expect(w.d.engine.delegations.get(task.delegationId)!.status).toBe('running')
    expect(w.d.questions.listAllPending().map((entry) => entry.threadId)).toEqual([task.childThreadId])

    await w.answer(w.results[0]!.askId!, 'done')
    expect(w.d.engine.delegations.get(task.delegationId)!.status).toBe('running')
    w.deliver()
    await waitFor(() => w.d.engine.delegations.get(task.delegationId)!.status !== 'running', 'the task to end')
    expect(w.adapter.turns.filter((turn) => turn.threadId === task.childThreadId)).toHaveLength(2)
  })
})
