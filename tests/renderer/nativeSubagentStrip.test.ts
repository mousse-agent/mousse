// @vitest-environment jsdom
/**
 * Native subagents (Claude Code's own `Agent` calls) in the composer's background strip: each running one is listed by
 * name with its provider's circle, counts as a subagent rather than an anonymous command, and opens a live page of
 * its calls where a pill stands in for the composer.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundWorkRow, backgroundLines, stripCounts } from '../../src/renderer/components/BackgroundWorkRow'
import { NativeSubagentPage } from '../../src/renderer/components/NativeSubagentPage'
import { TitleBarNav } from '../../src/renderer/components/TitleBarNav'
import { setThreadPathInTitleBar } from '../../src/renderer/lib/threadPathSetting'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useNativeSubagentViewStore } from '../../src/renderer/stores/nativeSubagentViewStore'
import { PROVIDER_BACKGROUND_ID, backgroundHeadline, providerTaskStopId, type ProviderBackgroundTask, type ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import { islandNote, lineRing } from '../../src/renderer/components/BackgroundWorkIsland'
import type { SubagentCardModel } from '../../src/renderer/chat/adapters/subagentCards'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import type { ChatMessage, Project, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-11-26T09:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const RUN = 'run:thread:t1:ordinal:1'

const user = (id: string, seconds: number, content: string): ChatMessage =>
  ({ id, role: 'user', content, timestamp: at(seconds), turnId: RUN }) as ChatMessage
const row = (id: string, seconds: number, activity: Partial<AgentActivityItem> & { kind: AgentActivityItem['kind'] }): ChatMessage =>
  ({
    id,
    role: 'system',
    kind: 'mcp_tool_call',
    content: '',
    timestamp: at(seconds),
    turnId: RUN,
    toolCall: { title: activity.toolName ?? 'Agent', summary: activity.toolName ?? 'Agent', details: [], status: 'complete' },
    activity: { id, callId: `toolu_${id}`, toolName: 'Agent', status: 'done', startedAt: at(seconds), runId: RUN, ...activity }
  }) as ChatMessage

const explore = (id: string, description: string, status: 'running' | 'done' = 'running') =>
  row(id, 1, { kind: 'subagent', agentType: 'Explore', description, status, prompt: `Find **${description}**. Read [source thread](mousse://thread/source).`, ...(status === 'done' ? { summary: 'Found it', endedAt: at(9) } : {}) } as never)
const call = (id: string, seconds: number, parentId: string, status: 'running' | 'done' = 'done') =>
  row(id, seconds, { kind: 'command', toolName: 'Bash', command: `rg ${id}`, output: 'ok', parentId, status } as never)

const nativeCard = (toolCallId: string, state: 'working' | 'done'): SubagentCardModel => ({
  toolCallId, pending: false, childThreadId: null, delegationId: null, title: `Agent ${toolCallId}`, state, provider: null, model: null,
  continued: false, latest: true, waitingOn: [], exact: true, createdAt: T0, completedAt: state === 'done' ? T0 + 1000 : null,
  native: { agentType: 'Explore', model: null, taskId: null, result: null }
})
const providerWork = (on: boolean): ThreadBackgroundWork => ({ threadId: 't1', items: [], providerWork: on })
const actions = { stopSubagent: vi.fn(), stopItem: vi.fn(), openNative: vi.fn() }

describe('native subagents in the strip', () => {
  it.each([
    // [running native, provider work, headline, lines]
    [0, true, 'Waiting on 1 command', ['Agent background work']],
    [1, true, 'Waiting on 1 subagent', ['Agent n1']],
    [2, true, 'Waiting on 2 subagents', ['Agent n1', 'Agent n2']],
    // An agent of the turn running now: there is no provider background work, it still shows.
    [1, false, 'Waiting on 1 subagent', ['Agent n1']]
  ])('%i running, provider work %s → %s', (running, provider, headline, titles) => {
    const cards = [nativeCard('n1', 'working'), nativeCard('n2', 'working')].slice(0, running).concat(nativeCard('old', 'done'))
    expect(backgroundHeadline(stripCounts(providerWork(provider), 0, running))).toBe(headline)
    const lines = backgroundLines([], providerWork(provider), actions, { native: cards, inheritedProvider: 'claude' })
    expect(lines.map((line) => line.title)).toEqual(titles)
  })

  it('draws a native subagent with its provider circle, opens its page and has no Stop of its own', () => {
    const [line] = backgroundLines([], providerWork(true), actions, { native: [nativeCard('n1', 'working')], inheritedProvider: 'claude' })
    expect(line!.mark).toEqual({ kind: 'avatar', providerId: 'claude', tone: 'running' })
    expect(line!.stop).toBeUndefined()
    line!.open!()
    expect(actions.openNative).toHaveBeenCalledWith('n1')
  })
})

describe('the provider background tasks, by name', () => {
  const shell = (id: string, description = `run ${id}`): ProviderBackgroundTask => ({ id, kind: 'shell', description })
  const agent = (id: string): ProviderBackgroundTask => ({ id, kind: 'agent', description: `look into ${id}` })
  const named = (tasks: ProviderBackgroundTask[]): ThreadBackgroundWork => ({ threadId: 't1', items: [], providerWork: true, providerTasks: tasks })

  it.each([
    // [case, tasks, running native, headline, titles, kinds]
    ['one shell', [shell('b1', 'Run the tests')], 0, 'Waiting on 1 command', ['Run the tests'], ['Command']],
    ['two shells', [shell('b1'), shell('b2')], 0, 'Waiting on 2 commands', ['run b1', 'run b2'], ['Command', 'Command']],
    ['a shell with no description', [shell('b1', '  ')], 0, 'Waiting on 1 command', ['Background command'], ['Command']],
    ['a helper agent nothing else lists', [agent('a1')], 0, 'Waiting on 1 subagent', ['look into a1'], ['Agent']],
    // The agent is the native subagent already listed: counted and shown once, as it; the shell still shows.
    ['an agent listed as a native subagent, and a shell', [agent('a1'), shell('b1')], 1, 'Waiting on 1 subagent and 1 command', ['Agent n1', 'run b1'], ['Native subagent', 'Command']],
    ['a kind a newer version added', [{ id: 'w1', kind: 'workflow' as never, description: 'spec' }], 0, 'Waiting on 1 command', ['spec'], ['Task']],
    // An older daemon, or a provider that names none: one line for all of it.
    ['none named', [], 0, 'Waiting on 1 command', ['Agent background work'], ['Command']]
  ])('%s', (_case, tasks, running, headline, titles, kinds) => {
    const cards = running ? [nativeCard('n1', 'working')] : []
    expect(backgroundHeadline(stripCounts(named(tasks), 0, running))).toBe(headline)
    const lines = backgroundLines([], named(tasks), actions, { native: cards, inheritedProvider: 'claude' })
    expect(lines.map((line) => line.title)).toEqual(titles)
    expect(lines.map((line) => line.kind)).toEqual(kinds)
  })

  it('tasks the provider names do not show once its background work has ended', () => {
    const ended = { ...named([shell('b1')]), providerWork: false }
    expect(backgroundLines([], ended, actions)).toEqual([])
    expect(backgroundHeadline(stripCounts(ended, 0, 0))).toBe('')
  })

  it('a task has its own Stop only while it is the only one and no native subagent runs, since the provider work stops as a whole', () => {
    const stopItem = vi.fn()
    const [only] = backgroundLines([], named([shell('b1')]), { ...actions, stopItem })
    only!.stop!()
    expect(stopItem).toHaveBeenCalledWith(PROVIDER_BACKGROUND_ID)
    expect(backgroundLines([], named([shell('b1'), shell('b2')]), actions).map((line) => line.stop)).toEqual([undefined, undefined])
    // Stopping it would end the native subagent too.
    const withNative = backgroundLines([], named([shell('b1')]), actions, { native: [nativeCard('n1', 'working')], inheritedProvider: 'claude' })
    expect(withNative.find((line) => line.title === 'run b1')!.stop).toBeUndefined()
  })

  it('a task the provider can stop on its own has its own Stop, whatever else runs', () => {
    const stopItem = vi.fn()
    const stoppable = (id: string): ProviderBackgroundTask => ({ ...shell(id), stoppable: true })
    const lines = backgroundLines([], named([stoppable('b1'), stoppable('b2')]), { ...actions, stopItem }, { native: [nativeCard('n1', 'working')], inheritedProvider: 'claude' })
    lines.find((line) => line.title === 'run b2')!.stop!()
    expect(stopItem).toHaveBeenCalledExactlyOnceWith(providerTaskStopId('b2'))
    expect(lines.find((line) => line.title === 'run b1')!.stop).toBeDefined()
  })

  it('a native subagent whose task the provider can stop alone gets that Stop on its own line, shown once', () => {
    const stopItem = vi.fn()
    const card = { ...nativeCard('n1', 'working'), native: { ...nativeCard('n1', 'working').native!, taskId: 'a1' } }
    const lines = backgroundLines([], named([{ ...agent('a1'), stoppable: true }]), { ...actions, stopItem }, { native: [card], inheritedProvider: 'claude' })
    expect(lines.map((line) => line.title)).toEqual(['Agent n1'])
    lines[0]!.stop!()
    expect(stopItem).toHaveBeenCalledExactlyOnceWith(providerTaskStopId('a1'))
    // Once its stop is on its way, it says so and offers no second Stop.
    const [stopping] = backgroundLines([], named([{ ...agent('a1'), stopping: true }]), actions, { native: [card], inheritedProvider: 'claude' })
    expect(stopping!.note).toBe('Stopping')
    expect(stopping!.stop).toBeUndefined()
  })

  it('a native subagent whose task finished says so, and a finished agent no native line stands for keeps its own line', () => {
    const running = { ...nativeCard('n2', 'working'), native: { ...nativeCard('n2', 'working').native!, taskId: 'a2' } }
    const ended = { ...nativeCard('n1', 'working'), native: { ...nativeCard('n1', 'working').native!, taskId: 'a1' } }
    const work = named([{ ...agent('a1'), ended: true }, agent('a2')])
    // a1's tool call has not settled yet, but Claude says its task ended.
    const both = backgroundLines([], work, actions, { native: [ended, running], inheritedProvider: 'claude' })
    expect(both.map((line) => [line.title, line.note, line.finished])).toEqual([['Agent n1', 'Finished, not read yet', true], ['Agent n2', 'Working', undefined]])
    // Only a2's native line runs: a1 is kept on its own line, a2 is shown once.
    const lines = backgroundLines([], work, actions, { native: [running], inheritedProvider: 'claude' })
    expect(lines.map((line) => [line.title, line.note])).toEqual([['Agent n2', 'Working'], ['look into a1', 'Finished, not read yet']])
    expect(backgroundHeadline(stripCounts(work, 0, 1, ['a2']))).toBe('Waiting on 2 subagents')
    // A native line with no task id could be any agent task: they are all taken as listed.
    const unknown = backgroundLines([], work, actions, { native: [nativeCard('n3', 'working')], inheritedProvider: 'claude' })
    expect(unknown.map((line) => line.title)).toEqual(['Agent n3'])
    expect(backgroundHeadline(stripCounts(work, 0, 1))).toBe('Waiting on 1 subagent')
  })

  it('a task whose stop is on its way says so and has no Stop', () => {
    const [line] = backgroundLines([], named([{ ...shell('b1'), stopping: true }, shell('b2')]), actions)
    expect(line!.note).toBe('Stopping')
    expect(line!.stop).toBeUndefined()
  })

  it('a finished task says it waits to be read, stops spinning, and has no Stop', () => {
    const [line] = backgroundLines([], named([{ ...shell('b1'), ended: true }]), actions)
    expect(line!.note).toBe('Finished, not read yet')
    expect(islandNote(line!)).toBe('Finished, not read yet')
    expect(lineRing(line!, Date.now()).spin).toBe(false)
    expect(line!.stop).toBeUndefined()
    // Still owed: the thread waits for it, so it still counts.
    expect(backgroundHeadline(stripCounts(named([{ ...shell('b1'), ended: true }]), 0, 0))).toBe('Waiting on 1 command')
  })

  it('the island above the composer lists each task by its description', async () => {
    ;(window as unknown as { mousse: unknown }).mousse = { orchestrator: { abort: vi.fn() }, threads: { stopBackground: vi.fn() } }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: named([shell('b1', 'Run the tests'), shell('b2', 'Watch the build')]), onStopAll: () => undefined })))
      const bar = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!
      expect(bar.getAttribute('aria-label')).toContain('Waiting on 2 commands')
      act(() => bar.click())
      const list = host.querySelector('ul[aria-label="What runs in the background"]')!
      expect(list.textContent).toContain('Run the tests')
      expect(list.textContent).toContain('Watch the build')
      expect(list.textContent).not.toContain('Agent background work')
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })
})

describe('the native subagent page', () => {
  let host: HTMLDivElement
  let root: Root
  const getThread = vi.fn(async () => null)
  const messages = [
    user('u1', 0, 'Look into the picker'),
    explore('a1', 'picker code'),
    call('c1', 2, 'a1'),
    call('c2', 3, 'c1', 'running'),
    call('other', 4, 'zz')
  ]

  beforeEach(() => {
    getThread.mockClear()
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as { mousse: unknown }).mousse = {
      orchestrator: { abort: vi.fn(), getMessages: async () => [] },
      threads: { stopBackground: vi.fn(), get: getThread }
    }
    useAppStore.setState({
      activeThreadId: 't1',
      messages,
      turnStates: { t1: { phase: 'streaming', turnId: RUN } } as never,
      sidebarMode: 'projects',
      threads: [{ id: 't1', name: 'Fix the picker', projectId: 'p1', createdAt: at(0), updatedAt: at(0), order: 0, startedAt: at(0) } as Thread],
      projects: [{ id: 'p1', name: 'acme-web', path: '/work/acme-web', createdAt: at(0) } as Project]
    })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useAppStore.setState(useAppStore.getInitialState())
    useNativeSubagentViewStore.setState({ open: null })
    setThreadPathInTitleBar(true)
  })

  const click = (element: Element | null | undefined) => act(() => { (element as HTMLElement).click() })

  const pathNames = () => [...host.querySelectorAll('nav[aria-label="Thread path"] .titlebar-path-name')].map((name) => name.textContent)

  it('opens from the strip on its task and calls, streams new calls, and goes back to the chat from its path', async () => {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(TitleBarNav),
      createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: providerWork(true), onStopAll: () => undefined }),
      createElement(NativeSubagentPage, { threadId: 't1' }))))
    const island = () => host.querySelector('button.bgi-bar[aria-expanded="false"]')
    expect(island()!.getAttribute('aria-label')).toContain('Waiting on 1 subagent')
    expect(pathNames()).toEqual(['acme-web', 'Fix the picker'])
    // The closed island shows the subagent by name; its line is in the list it opens.
    expect(island()!.textContent).toContain('picker code')
    click(island())
    click([...host.querySelectorAll('ul[aria-label="What runs in the background"] button')].find((button) => button.textContent?.includes('picker code')))

    const page = () => host.querySelector('section[aria-label="picker code, native subagent"]')
    expect(page()).not.toBeNull()
    expect(page()!.textContent).toContain('Find picker code')
    expect(page()!.querySelector('strong')?.textContent).toBe('picker code')
    expect(page()!.querySelector('a[href="mousse://thread/source"]')?.textContent).toBe('source thread')
    await act(async () => {})
    expect(getThread).not.toHaveBeenCalled()
    // Its own calls at every depth, not another agent's.
    expect(page()!.textContent).toContain('rg c1')
    expect(page()!.textContent).toContain('rg c2')
    expect(page()!.textContent).not.toContain('rg other')
    expect(page()!.querySelector('[role="note"]')!.textContent).toContain('only its agent can direct it')
    // The title bar's path goes one step down to the subagent; the page has no back button or breadcrumb of its own.
    expect(pathNames()).toEqual(['acme-web', 'Fix the picker', 'picker code'])
    expect(host.querySelector('[data-segment="current"] [aria-current="page"]')!.textContent).toBe('picker code')
    expect(page()!.querySelector('.native-subagent-breadcrumb')).toBeNull()
    expect(page()!.querySelector('button[aria-label="Back to chat"]')).toBeNull()

    // A call the subagent makes next shows on the open page.
    act(() => useAppStore.setState({ messages: [...messages, call('c3', 5, 'a1')] }))
    expect(page()!.textContent).toContain('rg c3')

    // Its thread, one step up the path, is the way back to the chat.
    click([...host.querySelectorAll('nav[aria-label="Thread path"] button')].find((button) => button.textContent === 'Fix the picker'))
    expect(page()).toBeNull()
    expect(pathNames()).toEqual(['acme-web', 'Fix the picker'])
    expect(useAppStore.getState().activeThreadId).toBe('t1')
  })

  it('shows project / thread / subagent on the page when the title bar path is off, and Escape goes back', async () => {
    setThreadPathInTitleBar(false)
    useNativeSubagentViewStore.setState({ open: { threadId: 't1', toolCallId: 'a1' } })
    await act(async () => root.render(createElement(NativeSubagentPage, { threadId: 't1' })))
    const crumbs = host.querySelector('nav[aria-label="Subagent location"]')!
    expect(crumbs.textContent).toBe('acme-web/Fix the picker/picker code')
    expect(crumbs.querySelector('[aria-current="page"]')!.textContent).toBe('picker code')
    click(crumbs.querySelector('button[title="Open Fix the picker"]'))
    expect(host.querySelector('.native-subagent-page')).toBeNull()

    act(() => useNativeSubagentViewStore.setState({ open: { threadId: 't1', toolCallId: 'a1' } }))
    const page = host.querySelector<HTMLElement>('.native-subagent-page')!
    expect(document.activeElement).toBe(page)
    act(() => { page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('.native-subagent-page')).toBeNull()
  })

  it('keeps the launch provider on a native subagent after the parent model changes', async () => {
    useAppStore.setState((state) => ({
      threads: state.threads.map((thread) => ({ ...thread, modelOverride: { llmProvider: 'openai-codex', model: 'gpt' } })),
      messages: [{ ...messages[0]!, modelSelection: { provider: 'claude-subscription', model: 'sonnet' } }, ...messages.slice(1)]
    }))
    useNativeSubagentViewStore.setState({ open: { threadId: 't1', toolCallId: 'a1' } })
    await act(async () => root.render(createElement(NativeSubagentPage, { threadId: 't1' })))
    expect(host.querySelector('[data-provider-icon="claude"]')).not.toBeNull()
    expect(host.querySelector('[data-provider-icon="openai"]')).toBeNull()
  })

  it('closes when another thread is opened', async () => {
    useNativeSubagentViewStore.setState({ open: { threadId: 't1', toolCallId: 'a1' } })
    await act(async () => root.render(createElement(NativeSubagentPage, { threadId: 't1' })))
    expect(host.querySelector('.native-subagent-page')).not.toBeNull()
    await act(async () => root.render(createElement(NativeSubagentPage, { threadId: 't2' })))
    expect(host.querySelector('.native-subagent-page')).toBeNull()
    expect(useNativeSubagentViewStore.getState().open).toBeNull()
  })
})
