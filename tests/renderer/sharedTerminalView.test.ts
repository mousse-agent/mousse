// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// xterm draws on a canvas jsdom lacks: this one records what reaches each xterm and whether it was disposed.
/** What FitAddon proposes; a view laid out at no size proposes nothing, or nonsense. */
const fitSize: { current: { cols: number; rows: number } | undefined } = { current: { cols: 80, rows: 24 } }
const xterms: Array<{ written: string[]; disposed: boolean; focused: number; input?: (data: string) => void }> = []
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24
    options = {}
    record = { written: [] as string[], disposed: false, focused: 0, input: undefined as ((data: string) => void) | undefined }
    constructor() { xterms.push(this.record) }
    addons: Array<{ activate?(t: unknown): void; dispose?(): void }> = []
    // As xterm does: an addon starts when loaded and ends with the terminal.
    loadAddon(addon: { activate?(t: unknown): void; dispose?(): void }) { this.addons.push(addon); addon.activate?.(this) }
    open(parent: HTMLElement) { parent.appendChild(document.createElement('div')).className = 'xterm' }
    onData(cb: (data: string) => void) { this.record.input = cb; return { dispose() {} } }
    focus() { this.record.focused++ }
    refresh() {}
    reset() {}
    write(data: string) { this.record.written.push(data) }
    dispose() { this.record.disposed = true; for (const addon of this.addons) addon.dispose?.() }
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return fitSize.current } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} disconnect() {} }

const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotTerminals, attachBotTerminal } = await import('../../src/renderer/stores/botTerminalsStore')
const { PROJECT_SHELL_AGENT_ID } = await import('../../src/shared/types')
const { KeepMounted } = await import('../../src/renderer/components/KeepMounted')
const { liveTerminalViews, ptyRoutes } = await import('../../src/renderer/lib/terminalView')

let host: HTMLDivElement
let root: Root
const initialStore = useAppStore.getState()
const dataListeners = new Set<(p: { ptyId: string; data: string }) => void>()
const exitListeners = new Set<(p: { ptyId: string; agentId: string }) => void>()
const emit = (ptyId: string, data: string) => act(() => { for (const cb of dataListeners) cb({ ptyId, data }) })
const exit = (ptyId: string, agentId: string) => act(() => { for (const cb of exitListeners) cb({ ptyId, agentId }) })
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
/** xterms made and not disposed, read from the mock rather than the module's own counter. */
const undisposed = () => xterms.filter((x) => !x.disposed).length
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
  detach: vi.fn(async () => {}),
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
  // Closing every tab ends the xterms the panel keeps between mounts, so no test sees another's.
  act(() => useAppStore.setState({ projectTerminalTabs: [] }))
  act(() => root.unmount())
  fitSize.current = { cols: 80, rows: 24 }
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
  /** The panel as the app keeps it: mounted inside a kept-mounted pane that goes inert while another target shows. */
  function keptPanel(active: boolean, open = true) {
    return act(async () => {
      useAppStore.setState({ mainAreaOpen: open })
      root.render(createElement(KeepMounted, { active, as: 'main', preserveLayout: true, children: createElement(ProjectTerminalPanel) }))
    })
  }
  const oneTab = () => useAppStore.setState({
    activeThreadId: 't1', mainView: 'terminal', mainAreaOpen: true,
    threads: [{ id: 't1', projectId: 'p1' }] as never,
    projectTerminalTabs: [{ id: 'a', ownerThreadId: 't1', ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false }] as never,
    activeProjectTerminalTabByThread: { t1: 'a' }
  })

  it('disposes every xterm and listener when the panel truly unmounts, and stops no shell', async () => {
    await mountPanel([
      { id: 'a', ownerThreadId: 't1', ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false },
      { id: 'b', ownerThreadId: 't1', ptyId: 'pty-b', cwd: '/work/app', title: 'Terminal', exited: false, attached: true }
    ], 'a')
    await flush()
    expect(undisposed()).toBe(2)
    act(() => root.unmount())
    expect(undisposed()).toBe(0)
    expect(dataListeners.size).toBe(0)
    expect(exitListeners.size).toBe(0)
    expect(pty.kill).not.toHaveBeenCalled()
    expect(pty.detach).not.toHaveBeenCalled()

    // A remount shows them again; closing a tab then stops its shell, and closing a found one only lets go of it.
    root = createRoot(host)
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(undisposed()).toBe(2)
    await act(async () => { useAppStore.setState({ projectTerminalTabs: [] }) })
    expect(pty.kill).toHaveBeenCalledTimes(1)
    expect(pty.kill).toHaveBeenCalledWith('pty-a', 't1')
    expect(undisposed()).toBe(0)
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
})
