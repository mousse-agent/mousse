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
const resizedPtys = () => pty.resize.mock.calls.map((call) => (call as unknown[])[0])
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
    expect(undisposed()).toBe(0)
    expect(ptyRoutes()).toEqual({ routes: 0, listening: false })
    expect(dataListeners.size).toBe(0)
    expect(exitListeners.size).toBe(0)
  })

  it('sizes only the shown terminal, never a hidden one even at mount, and sizes a hidden one once it is shown', async () => {
    await mountPanel([
      { id: 'a', ownerThreadId: 't1', ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false },
      { id: 'b', ownerThreadId: 't1', ptyId: 'pty-b', cwd: '/work/app', title: 'Terminal', exited: false }
    ], 'a')
    await flush()
    expect(undisposed()).toBe(2)
    expect(resizedPtys()).toContain('pty-a')
    expect(resizedPtys()).not.toContain('pty-b')

    // The shown terminal laid out at no size: nothing nonsensical reaches its shell.
    pty.resize.mockClear()
    for (const size of [undefined, { cols: 0, rows: 0 }, { cols: Number.NaN, rows: 24 }]) {
      fitSize.current = size
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      await flush()
    }
    expect(pty.resize).not.toHaveBeenCalled()

    fitSize.current = { cols: 100, rows: 30 }
    await act(async () => { useAppStore.getState().setActiveProjectTerminalTab('t1', 'b') })
    await flush()
    expect(host.querySelector<HTMLElement>('.xterm-wrapper[data-pty-id="pty-b"]')?.style.display).toBe('block')
    expect(pty.resize).toHaveBeenCalledWith('pty-b', 100, 30, 't1')
    expect(resizedPtys()).not.toContain('pty-a')
  })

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

  it('keeps the same thread xterm and its output while a kept-mounted panel shows a bot, and refits it on return', async () => {
    oneTab()
    await keptPanel(true)
    await flush()
    await emit('pty-a', 'before ')
    const threadXterm = xterms[0]!

    // The panel shows a bot: the thread's pane stays mounted but inert, and gets no size or focus meanwhile.
    pty.resize.mockClear()
    await keptPanel(false)
    const botId = useBotTerminals.getState().open('bot-1', null)
    await flush()
    const botHost = document.createElement('div')
    document.body.appendChild(botHost)
    const detach = attachBotTerminal(botId, botHost)
    fitSize.current = { cols: 2, rows: 1 }
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    await emit('pty-a', 'while away')
    await emit(useBotTerminals.getState().terminals[botId]!.ptyId!, 'bot only')
    await flush()
    expect(resizedPtys()).not.toContain('pty-a')
    detach()

    // Back to the thread, at a new size.
    fitSize.current = { cols: 100, rows: 32 }
    await keptPanel(true)
    await flush()
    expect(pty.resize).toHaveBeenCalledWith('pty-a', 100, 32, 't1')
    expect(threadXterm.disposed).toBe(false)
    expect(threadXterm.written.join('')).toBe('before while away')
    expect(xterms.filter((x) => x.written.includes('bot only'))).toEqual([expect.not.objectContaining({ written: threadXterm.written })])
    expect(pty.kill).not.toHaveBeenCalled()
    expect(dataListeners.size).toBe(1)
    expect(exitListeners.size).toBe(1)
    useBotTerminals.getState().close(botId)
  })

  it('sends no size while the panel is collapsed, keeps output arriving, and refits to the new size when reopened', async () => {
    oneTab()
    await keptPanel(true)
    await flush()
    expect(resizedPtys()).toContain('pty-a')
    pty.resize.mockClear()
    await keptPanel(false, false)
    fitSize.current = { cols: 2, rows: 1 }
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    await emit('pty-a', 'printed while collapsed')
    await flush()
    expect(pty.resize).not.toHaveBeenCalled()

    fitSize.current = { cols: 100, rows: 32 }
    await keptPanel(true, true)
    await flush()
    expect(pty.resize).toHaveBeenCalledWith('pty-a', 100, 32, 't1')
    expect(xterms[0]!.written).toEqual(['printed while collapsed'])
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

  it('does no visibility work for unrelated changes elsewhere in the page, and stops watching when it unmounts', async () => {
    // Every attribute change a panel's observer is told about, counted outside the module.
    let notified = 0
    const Real = globalThis.MutationObserver
    const live = new Set<MutationObserver>()
    globalThis.MutationObserver = class extends Real {
      constructor(cb: MutationCallback) { super((records, observer) => { notified += records.length; cb(records, observer) }); live.add(this) }
      disconnect() { live.delete(this); super.disconnect() }
    } as typeof MutationObserver
    try {
      const chat = document.createElement('div')
      document.body.appendChild(chat)
      oneTab()
      await keptPanel(true)
      await flush()
      const xterm = xterms[0]!
      pty.resize.mockClear()
      for (let i = 0; i < 100; i++) {
        chat.className = `message-${i}`
        chat.style.opacity = String(i / 100)
        host.firstElementChild!.querySelector('.xterm')!.setAttribute('style', `width:${i}px`)
      }
      await flush()
      expect(notified).toBe(0)
      expect(pty.resize).not.toHaveBeenCalled()
      expect(xterm.written).toEqual([])

      // Its own pane going inert and back is still seen, and refits once.
      fitSize.current = { cols: 90, rows: 20 }
      await keptPanel(false)
      await keptPanel(true)
      await flush()
      expect(notified).toBeGreaterThan(0)
      expect(pty.resize.mock.calls).toEqual([['pty-a', 90, 20, 't1']])

      act(() => root.unmount())
      root = createRoot(host)
      expect([...live].length).toBe(0)
    } finally {
      globalThis.MutationObserver = Real
    }
  })

  describe('a bot shell that takes a while to start', () => {
    /** The next `pty.bot.create` waits until the test answers it. */
    function deferCreate() {
      let answer!: (ok: boolean) => void
      bot.create.mockImplementationOnce((ref) => new Promise((resolve, reject) => {
        answer = (ok) => ok ? resolve({ ptyId: `bot-pty-${++botPty}`, folder: `/bots/files/${ref.botId}` }) : reject(new Error('refused'))
      }))
      return (ok = true) => act(async () => { answer(ok); await new Promise((r) => setTimeout(r, 30)) })
    }
    const shown = () => { const el = document.createElement('div'); document.body.appendChild(el); return el }
    const sizesFor = (ptyId: string) => bot.resize.mock.calls.filter((call) => (call as unknown[])[1] === ptyId).map((call) => (call as unknown[]).slice(2))

    it('sizes the first shell once it starts, after the view was fitted with none', async () => {
      fitSize.current = { cols: 124, rows: 37 }
      const finish = deferCreate()
      const id = useBotTerminals.getState().open('bot-1', null)
      attachBotTerminal(id, shown())
      await flush()
      expect(bot.resize).not.toHaveBeenCalled()
      await finish()
      expect(sizesFor('bot-pty-1')).toEqual([[124, 37]])
      // The same size again is not sent twice.
      attachBotTerminal(id, shown())
      await flush()
      expect(sizesFor('bot-pty-1')).toEqual([[124, 37]])
    })

    it('sizes a restarted shell and one moved to another computer, at the same size', async () => {
      fitSize.current = { cols: 124, rows: 37 }
      const id = useBotTerminals.getState().open('bot-1', null)
      attachBotTerminal(id, shown())
      await flush()
      expect(sizesFor('bot-pty-1')).toEqual([[124, 37]])

      await exit('bot-pty-1', 'x')
      const restarted = deferCreate()
      useBotTerminals.getState().restart(id)
      await flush()
      await restarted()
      expect(sizesFor('bot-pty-2')).toEqual([[124, 37]])

      await exit('bot-pty-2', 'x')
      const failed = deferCreate()
      useBotTerminals.getState().restart(id)
      await failed(false)
      const moved = deferCreate()
      useBotTerminals.getState().move(id, 'mac-mini')
      await flush()
      await moved()
      expect(useBotTerminals.getState().terminals[id]).toMatchObject({ state: 'live', node: 'mac-mini', ptyId: 'bot-pty-3' })
      expect(sizesFor('bot-pty-3')).toEqual([[124, 37]])
    })

    it('never sizes a shell whose start was given up', async () => {
      const late = deferCreate()
      const id = useBotTerminals.getState().open('bot-1', 'mac-mini')
      attachBotTerminal(id, shown())
      useBotTerminals.getState().close(id)
      await late()
      expect(sizesFor('bot-pty-1')).toEqual([])
      expect(bot.kill).toHaveBeenCalled()
    })

    it('sizes nothing while hidden at start, and sizes the shell once shown', async () => {
      const finish = deferCreate()
      const id = useBotTerminals.getState().open('bot-1', null)
      const pane = shown()
      pane.setAttribute('inert', '')
      attachBotTerminal(id, pane)()
      await finish()
      expect(bot.resize).not.toHaveBeenCalled()
      attachBotTerminal(id, shown())
      await flush()
      expect(sizesFor('bot-pty-1')).toEqual([[80, 24]])
    })
  })

  it('tells a shell its size once per change, and a restarted bot shell again; a picked tab gets focus', async () => {
    await mountPanel([
      { id: 'a', ownerThreadId: 't1', ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false },
      { id: 'b', ownerThreadId: 't1', ptyId: 'pty-b', cwd: '/work/app', title: 'Terminal', exited: false }
    ], 'a')
    await flush()
    pty.resize.mockClear()
    for (let i = 0; i < 5; i++) {
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      await flush()
    }
    expect(pty.resize).not.toHaveBeenCalled()
    fitSize.current = { cols: 81, rows: 24 }
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    await flush()
    expect(pty.resize.mock.calls).toEqual([['pty-a', 81, 24, 't1']])

    const before = xterms[1]!.focused
    await act(async () => { useAppStore.getState().setActiveProjectTerminalTab('t1', 'b') })
    await flush()
    expect(xterms[1]!.focused).toBeGreaterThan(before)
    expect(document.activeElement).not.toBeNull()

    const id = useBotTerminals.getState().open('bot-1', null)
    await flush()
    const botHost = document.createElement('div')
    document.body.appendChild(botHost)
    const detach = attachBotTerminal(id, botHost)
    await flush()
    expect(bot.resize).toHaveBeenCalledTimes(1)
    await exit(useBotTerminals.getState().terminals[id]!.ptyId!, 'x')
    useBotTerminals.getState().restart(id)
    await flush()
    expect(bot.resize).toHaveBeenCalledTimes(2)
    expect((bot.resize.mock.calls[1] as unknown[])[1]).toBe('bot-pty-2')
    detach()
  })

  it('never focuses or sizes a terminal under an inert or hidden ancestor', async () => {
    const { createTerminalView } = await import('../../src/renderer/lib/terminalView')
    const onResize = vi.fn()
    const view = createTerminalView({ onInput: () => {}, onResize })
    const outer = document.createElement('div')
    document.body.appendChild(outer)
    view.mount(outer)
    const focus = vi.spyOn(view.terminal, 'focus')
    for (const hide of [() => outer.setAttribute('inert', ''), () => { outer.hidden = true }, () => { outer.style.display = 'none' }]) {
      outer.removeAttribute('inert'); outer.hidden = false; outer.style.display = ''
      hide()
      view.fit()
      view.focus()
    }
    expect(onResize).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    outer.removeAttribute('inert'); outer.hidden = false; outer.style.display = ''
    view.fit()
    view.focus()
    expect(onResize).toHaveBeenCalledWith(80, 24)
    expect(focus).toHaveBeenCalledTimes(1)
    view.dispose()
    view.fit()
    view.focus()
    expect(focus).toHaveBeenCalledTimes(1)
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
