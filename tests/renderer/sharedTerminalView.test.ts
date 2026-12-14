// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// xterm draws on a canvas jsdom lacks: this one records what reaches each xterm and whether it was disposed.
const xterms: Array<{ written: string[]; disposed: boolean; input?: (data: string) => void }> = []
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24
    options = {}
    record = { written: [] as string[], disposed: false, input: undefined as ((data: string) => void) | undefined }
    constructor() { xterms.push(this.record) }
    loadAddon() {}
    open(parent: HTMLElement) { parent.appendChild(document.createElement('div')).className = 'xterm' }
    onData(cb: (data: string) => void) { this.record.input = cb; return { dispose() {} } }
    focus() {}
    refresh() {}
    reset() {}
    write(data: string) { this.record.written.push(data) }
    dispose() { this.record.disposed = true }
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 } } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} disconnect() {} }

const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotTerminals, attachBotTerminal } = await import('../../src/renderer/stores/botTerminalsStore')
const { PROJECT_SHELL_AGENT_ID } = await import('../../src/shared/types')
const { liveTerminalViews, ptyRoutes } = await import('../../src/renderer/lib/terminalView')

let host: HTMLDivElement
let root: Root
const initialStore = useAppStore.getState()
const dataListeners = new Set<(p: { ptyId: string; data: string }) => void>()
const exitListeners = new Set<(p: { ptyId: string; agentId: string }) => void>()
const emit = (ptyId: string, data: string) => act(() => { for (const cb of dataListeners) cb({ ptyId, data }) })
const exit = (ptyId: string, agentId: string) => act(() => { for (const cb of exitListeners) cb({ ptyId, agentId }) })
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
let botPty = 0
const bot = {
  create: vi.fn(async (ref: { botId: string; node?: string }) => ({ ptyId: `bot-pty-${++botPty}`, folder: `/bots/files/${ref.botId}` })),
  write: vi.fn(async () => {}),
  resize: vi.fn(async () => {}),
  kill: vi.fn(async () => {}),
  isAlive: vi.fn(async () => true)
}
const pty = {
  list: async () => [],
  isAlive: vi.fn(async () => true),
  kill: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  resize: vi.fn(async () => {}),
  onData: (cb: (p: { ptyId: string; data: string }) => void) => { dataListeners.add(cb); return () => dataListeners.delete(cb) },
  onExit: (cb: (p: { ptyId: string; agentId: string }) => void) => { exitListeners.add(cb); return () => exitListeners.delete(cb) },
  bot
}

beforeEach(() => {
  xterms.length = 0
  botPty = 0
  vi.clearAllMocks()
  ;(window as unknown as { mousse: unknown }).mousse = { app: { getFilesRoot: async () => '/work/app' }, pty }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  for (const id of Object.keys(useBotTerminals.getState().terminals)) useBotTerminals.getState().close(id)
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(initialStore, true)
  vi.useRealTimers()
})

function mountPanel(tabs: unknown[], active: string) {
  useAppStore.setState({
    activeThreadId: 't1', mainView: 'terminal', mainAreaOpen: true,
    threads: [{ id: 't1', projectId: 'p1' }] as never,
    projectTerminalTabs: tabs as never,
    activeProjectTerminalTabByThread: { t1: active }
  })
  return act(async () => root.render(createElement(ProjectTerminalPanel)))
}

describe('the shared terminal view', () => {
  it('gives a thread terminal one xterm and one output route, and frees both when its shell ends', async () => {
    await mountPanel([{ id: 'tab-1', ownerThreadId: 't1', ptyId: 'pty-1', cwd: '/work/app', title: 'Terminal', exited: false }], 'tab-1')
    await flush()
    expect(liveTerminalViews()).toBe(1)
    expect(ptyRoutes()).toEqual({ routes: 1, listening: true })
    expect(dataListeners.size).toBe(1)

    await emit('pty-1', 'hello')
    expect(xterms[0]!.written).toEqual(['hello'])
    xterms[0]!.input!('ls')
    expect(pty.write).toHaveBeenCalledWith('pty-1', 'ls', 't1')

    await exit('pty-1', `${PROJECT_SHELL_AGENT_ID}:tab-1`)
    expect(useAppStore.getState().projectTerminalTabs[0]).toMatchObject({ ptyId: null, exited: true })
    expect(xterms[0]!.disposed).toBe(true)
    expect(liveTerminalViews()).toBe(0)
    expect(ptyRoutes()).toEqual({ routes: 0, listening: false })
    expect(dataListeners.size).toBe(0)
  })

  it('disposes every xterm when the panel goes away, without stopping the shells, and shows them again on remount', async () => {
    await mountPanel([
      { id: 'a', ownerThreadId: 't1', ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false },
      { id: 'b', ownerThreadId: 't1', ptyId: 'pty-b', cwd: '/work/app', title: 'Terminal', exited: false }
    ], 'a')
    await flush()
    expect(liveTerminalViews()).toBe(2)
    act(() => root.unmount())
    expect(liveTerminalViews()).toBe(0)
    expect(ptyRoutes().listening).toBe(false)
    expect(pty.kill).not.toHaveBeenCalled()

    root = createRoot(host)
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(liveTerminalViews()).toBe(2)
    expect(host.querySelector<HTMLElement>('.xterm-wrapper[data-pty-id="pty-a"]')?.style.display).toBe('block')
  })

  it('keeps a bot terminal and its shell across tab switches and a closed panel, types its command once without Enter, and ends on exit', async () => {
    const id = useBotTerminals.getState().open('bot-1', null, { type: 'npm i -g tool' })
    await flush()
    expect(useBotTerminals.getState().terminals[id]).toMatchObject({ state: 'live', ptyId: 'bot-pty-1', folder: '/bots/files/bot-1' })

    const first = document.createElement('div')
    const second = document.createElement('div')
    document.body.append(first, second)
    attachBotTerminal(id, first)()
    attachBotTerminal(id, second)()
    expect(liveTerminalViews()).toBe(1)
    expect(xterms).toHaveLength(1)

    await emit('bot-pty-1', '$ ')
    await emit('bot-pty-1', 'more')
    expect(bot.write.mock.calls.filter((call) => (call as unknown[])[2] === 'npm i -g tool')).toHaveLength(1)
    expect(xterms[0]!.written).toEqual(['$ ', 'more'])

    // What a sandbox install waits for: the shell ended.
    const ended = vi.fn()
    const stop = useBotTerminals.subscribe((state) => { if (state.terminals[id]?.state === 'ended') ended() })
    await exit('bot-pty-1', `${PROJECT_SHELL_AGENT_ID}:bot-bot-1`)
    stop()
    expect(ended).toHaveBeenCalled()
    expect(ptyRoutes()).toEqual({ routes: 0, listening: false })

    useBotTerminals.getState().close(id)
    expect(liveTerminalViews()).toBe(0)
  })

  it('never shows one target’s output in another’s terminal, and shares one listener between thread and bot terminals', async () => {
    await mountPanel([{ id: 'tab-1', ownerThreadId: 't1', ptyId: 'pty-1', cwd: '/work/app', title: 'Terminal', exited: false }], 'tab-1')
    await flush()
    const a = useBotTerminals.getState().open('bot-a', null)
    const b = useBotTerminals.getState().open('bot-b', 'mac-mini')
    await flush()
    expect(bot.create).toHaveBeenCalledWith({ botId: 'bot-b', node: 'mac-mini' }, `${PROJECT_SHELL_AGENT_ID}:bot-bot-b`)
    for (const id of [a, b]) attachBotTerminal(id, document.body)
    expect(liveTerminalViews()).toBe(3)
    expect(ptyRoutes()).toEqual({ routes: 3, listening: true })
    expect(dataListeners.size).toBe(1)

    const ptyA = useBotTerminals.getState().terminals[a]!.ptyId!
    await emit(ptyA, 'only a')
    const written = xterms.map((x) => x.written.join(''))
    expect(written.filter((text) => text === 'only a')).toHaveLength(1)
    expect(written.filter((text) => text === '')).toHaveLength(2)

    useBotTerminals.getState().close(a)
    useBotTerminals.getState().close(b)
    expect(bot.kill).toHaveBeenCalledTimes(2)
    expect(ptyRoutes()).toEqual({ routes: 1, listening: true })
  })
})
