// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PtyOutput } from '../../src/shared/types'

// xterm draws on a canvas jsdom lacks.
vi.mock('@xterm/xterm', () => import('./xtermStub'))
vi.mock('@xterm/addon-fit', () => import('./xtermStub'))
vi.mock('@xterm/addon-unicode11', () => import('./xtermStub'))
vi.mock('@xterm/addon-web-links', () => import('./xtermStub'))
vi.mock('@xterm/addon-webgl', () => import('./xtermStub'))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} disconnect() {} }

const { xterms, fitSize } = await import('./xtermStub')
const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotTerminals, attachBotTerminal } = await import('../../src/renderer/stores/botTerminalsStore')
const { PROJECT_SHELL_AGENT_ID } = await import('../../src/shared/types')
const { KeepMounted } = await import('../../src/renderer/components/KeepMounted')
const { createTerminalView, liveTerminalViews, ptyRoutes } = await import('../../src/renderer/lib/terminalView')

let host: HTMLDivElement
let root: Root
const initialStore = useAppStore.getState()
interface Printed { ptyId: string; data: string; sequence: number; pieces?: number[]; replay?: boolean }
const dataListeners = new Set<(p: Printed) => void>()
const exitListeners = new Set<(p: { ptyId: string; agentId: string }) => void>()
type Used = { ptyId: string } & Pick<PtyOutput, 'here' | 'size'>
const usedListeners = new Set<(p: Used) => void>()
let sequence = 0
const emit = (ptyId: string, data: string, at = ++sequence) => act(() => { for (const cb of dataListeners) cb({ ptyId, data, sequence: at }) })
/** What a shell printed before a view asks. */
let past: PtyOutput = { sequence: 0, gap: false, chunks: [] }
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
  outputSince: vi.fn(async () => past)
}
const pty = {
  list: async () => [],
  create: vi.fn(async () => ({ ptyId: 'pty-new' })),
  isAlive: vi.fn(async () => true),
  kill: vi.fn(async () => {}),
  detach: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  resize: vi.fn(async () => {}),
  outputSince: vi.fn(async () => past),
  onData: (cb: (p: Printed) => void) => { dataListeners.add(cb); return () => dataListeners.delete(cb) },
  onExit: (cb: (p: { ptyId: string; agentId: string }) => void) => { exitListeners.add(cb); return () => exitListeners.delete(cb) },
  onUsed: (cb: (p: Used) => void) => { usedListeners.add(cb); return () => usedListeners.delete(cb) },
  bot
}

beforeEach(() => {
  xterms.length = 0
  botPty = 0
  sequence = 0
  past = { sequence: 0, gap: false, chunks: [] }
  vi.clearAllMocks()
  ;(window as unknown as { mousse: unknown }).mousse = { platform: 'linux', app: { getFilesRoot: async () => '/work/app' }, pty }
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

  it.each([false, true])('keeps what an ended shell printed, in its tab, until Restart starts another (found running elsewhere: %s)', async (attached) => {
    await mountPanel([{ id: 'a', ownerThreadId: null, ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: false, ...(attached ? { attached } : {}) }], 'a')
    await flush()
    await emit('pty-a', 'last words')
    pty.isAlive.mockResolvedValue(false)
    await exit('pty-a', PROJECT_SHELL_AGENT_ID)
    await flush()
    expect(xterms).toHaveLength(1)
    expect(xterms[0]).toMatchObject({ written: ['last words'], disposed: false })
    expect(xterms[0]!.wrapper!.style.display).toBe('block')
    // What is typed now goes nowhere, and no shell starts by itself.
    xterms[0]!.input!('x')
    expect(pty.write).not.toHaveBeenCalled()
    expect(pty.create).not.toHaveBeenCalled()

    pty.isAlive.mockResolvedValue(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('.terminal-ended button')!.click() })
    await flush()
    expect(pty.create).toHaveBeenCalledTimes(1)
    expect(xterms.map((x) => x.disposed)).toEqual([true, false])
    expect(host.querySelector('.terminal-ended')).toBeNull()
  })

  it('ends a shell whose tab closed while it started', async () => {
    let started: (value: { ptyId: string }) => void = () => undefined
    pty.create.mockImplementationOnce(() => new Promise((resolve) => { started = resolve }))
    await mountPanel([{ id: 'a', ownerThreadId: null, ptyId: 'pty-a', cwd: '/work/app', title: 'Terminal', exited: true }], 'a')
    await act(async () => { host.querySelector<HTMLButtonElement>('.terminal-ended button')!.click() })
    await flush()
    expect(pty.create).toHaveBeenCalledTimes(1)
    // The old shell had ended already: there was nothing to stop.
    expect(pty.kill).not.toHaveBeenCalled()
    await act(async () => { useAppStore.setState({ projectTerminalTabs: [] }) })
    await act(async () => started({ ptyId: 'pty-late' }))
    expect(pty.kill.mock.calls.map((call) => (call as unknown[])[0])).toEqual(['pty-late'])
    expect(undisposed()).toBe(0)
  })

  it('starts a bot\'s shell at the size its tab is shown at', async () => {
    fitSize.current = { cols: 91, rows: 17 }
    const id = useBotTerminals.getState().open('bot-1', null)
    attachBotTerminal(id, host)
    await flush()
    expect(bot.create.mock.calls[0]).toEqual([{ botId: 'bot-1' }, `${PROJECT_SHELL_AGENT_ID}:bot-bot-1`, { cols: 91, rows: 17 }])
    expect(bot.resize).not.toHaveBeenCalled()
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

describe('what a view shows of its shell', () => {
  const shellFor = (ptyId: string, size?: { cols: number; rows: number }) => ({
    ptyId, ...(size ? { size } : {}), write: vi.fn(async () => {}), resize: vi.fn(async () => {}), outputSince: vi.fn(async () => past), onExit: vi.fn()
  })
  const view = () => {
    const made = createTerminalView({ takesFiles: () => true })
    made.mount(host)
    return made
  }

  it('shows what was printed before it, then what comes, each once, whatever order they arrive in', async () => {
    const made = view()
    past = { sequence: 2, gap: false, chunks: [{ sequence: 1, data: 'one ' }, { sequence: 2, data: 'two ' }] }
    made.connect(shellFor('p'))
    // Printed while the earlier output is still being read: the second is in it already.
    await emit('p', 'two ', 2)
    await emit('p', 'three ', 3)
    await flush()
    // Another computer may send older ones again.
    await emit('p', 'four', 4)
    await emit('p', 'three ', 3)
    expect(xterms[0]!.written.join('')).toBe('one two three four')
    // Several at once, the first of which it has.
    act(() => { for (const cb of dataListeners) cb({ ptyId: 'p', data: 'three four five six', sequence: 6, pieces: [6, 5, 5, 3] }) })
    expect(xterms[0]!.written.join('')).toBe('one two three fourfive six')
    made.dispose()
  })

  it('answers and copies nothing for output it only shows again, and does for a shell it started', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    // A program asked where the cursor is, and put text on the clipboard.
    past = { sequence: 1, gap: false, chunks: [{ sequence: 1, data: '\u001b[6n\u001b]52;c;aGk=\u0007' }] }
    for (const size of [undefined, { cols: 80, rows: 24 }]) {
      const made = view(), shell = shellFor('p', size)
      made.wrapper.tabIndex = -1
      made.wrapper.focus()
      made.connect(shell)
      await flush()
      expect(shell.write.mock.calls).toEqual(size ? [['\u001b[1;1R']] : [])
      expect(writeText).toHaveBeenCalledTimes(size ? 1 : 0)
      made.dispose()
    }
  })

  it('shows another computer\'s recent output in place of what is on screen, and answers and copies nothing for it', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const made = view(), shell = shellFor('p', { cols: 80, rows: 24 })
    made.wrapper.tabIndex = -1
    made.wrapper.focus()
    made.connect(shell)
    await flush()
    act(() => { for (const cb of dataListeners) cb({ ptyId: 'p', data: 'recent\u001b[6n\u001b]52;c;aGk=\u0007', sequence: 900, replay: true }) })
    expect(xterms[0]!.written).toEqual(['\u001bcrecent\u001b[6n\u001b]52;c;aGk=\u0007'])
    expect(shell.write).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    // What it prints next is answered again.
    await emit('p', '\u001b[6n', 901)
    expect(shell.write.mock.calls).toEqual([['\u001b[1;1R']])
    made.dispose()
  })

  it('tells a shell its size only when it has another', async () => {
    const made = view()
    const found = shellFor('p'), started = shellFor('q', made.size())
    made.connect(started)
    expect(started.resize).not.toHaveBeenCalled()
    made.connect(found)
    made.fit()
    expect(found.resize.mock.calls).toEqual([[80, 24, true]])
    fitSize.current = { cols: 100, rows: 30 }
    made.fit()
    expect(found.resize).toHaveBeenLastCalledWith(100, 30, false)
    made.dispose()
  })

  /** Another screen of shell p is used now: this computer's, another device's, or none that is known. */
  const usedOn = (here?: boolean, cols?: number, rows = 40) => act(() => { for (const cb of usedListeners) cb({ ptyId: 'p', here, ...(cols ? { size: { cols, rows } } : {}) }) })
  const ASKS = '\u001b[6n', ANSWER = '\u001b[1;1R'

  it.each(['click', 'wheel', 'keydown', 'beforeinput', 'paste', 'drop'])('takes the shell back from another screen on %s, and else only tells its size', async (event) => {
    const made = view(), shell = shellFor('p')
    const use = () => made.wrapper.dispatchEvent(new Event(event))
    made.connect(shell)
    await flush()
    usedOn(true)
    use()
    // Opened by the person, and used here all along.
    expect(shell.resize.mock.calls.splice(0)).toEqual([[80, 24, true]])
    usedOn(false)
    fitSize.current = { cols: 100, rows: 30 }
    made.fit()
    expect(shell.resize.mock.calls.splice(0)).toEqual([[80, 24, false], [100, 30, false]])
    // Refused or lost: used again, it is asked for again.
    use()
    use()
    expect(shell.resize.mock.calls.splice(0)).toEqual([[100, 30, true], [100, 30, true]])
    usedOn(true)
    use()
    expect(shell.resize).not.toHaveBeenCalled()
    // The shell's computer lost this one, and knows of no screen now.
    usedOn(undefined)
    expect(shell.resize.mock.calls).toEqual([[100, 30, false]])
    made.dispose()
  })

  it('answers what a program asked while the shell was used here, and leaves the rest to the other screen', async () => {
    const made = view(), shell = shellFor('p')
    const sent = () => shell.write.mock.calls.splice(0).flat()
    made.connect(shell)
    // Before what the shell printed so far is read: in their place in the output all the same.
    await emit('p', ASKS)
    usedOn(false)
    await emit('p', ASKS)
    await flush()
    expect(sent()).toEqual([ANSWER])
    made.wrapper.dispatchEvent(new Event('keydown'))
    await emit('p', ASKS)
    const xterm = xterms.at(-1)!
    // What a terminal sends by itself, and what a person types.
    const answers = ['\u001b[?1;2c', '\u001b[0n', '\u001b[?2004;1$y', '\u001b]11;rgb:0000/0000/0000\u001b\\', '\u001bP1$r0m\u001b\\', '\u001b[I', '\u001b[<35;4;5M']
    const typed = ['c', '\u001b[A', '\u001b', '\u001bP', '\r']
    for (const data of [...answers, ...typed]) xterm.input!(data)
    expect(sent()).toEqual(typed)
    usedOn(true)
    await emit('p', ASKS)
    expect(sent()).toEqual([ANSWER])
    // Drawn only after another screen took the shell.
    xterm.waiting = []
    await emit('p', ASKS)
    usedOn(false)
    await emit('p', ASKS)
    for (const draw of xterm.waiting) draw()
    expect(sent()).toEqual([ANSWER])
    made.dispose()
  })

  it('shows all of the screen in use, at its size, in smaller text where it must, until it is used here', async () => {
    const made = view(), shell = shellFor('p'), usual = { cols: 80, rows: 24, font: 13 }
    const { shows, widths } = xterms.at(-1)!
    made.connect(shell)
    await flush()
    usedOn(true, 80, 24)
    expect(shows).toEqual(usual)
    // Its own size is not news: measured again after each answer, it could go back and forth between two.
    shell.resize.mockClear()
    fitSize.current = { cols: 79, rows: 24 }
    usedOn(true, 80, 24)
    expect(shows).toEqual(usual)
    fitSize.current = { cols: 80, rows: 24 }
    usedOn(false, 160, 30)
    expect(shows).toEqual({ cols: 160, rows: 30, font: 6.5 })
    // Taller than there is room here; then smaller, as with the phone's keyboard open.
    usedOn(false, 45, 40)
    expect(shows).toEqual({ cols: 45, rows: 40, font: 7.5 })
    usedOn(false, 45, 20)
    expect(shows).toEqual({ cols: 45, rows: 20, font: 13 })
    // The shell's computer is told what fits here as another screen takes over, and not with each size of that one.
    expect(shell.resize.mock.calls).toEqual([[80, 24, false]])
    // Its own room is still what it tells, and gets back.
    shell.resize.mockClear()
    fitSize.current = { cols: 100, rows: 30 }
    made.fit()
    expect(shell.resize.mock.calls).toContainEqual([100, 30, false])
    expect(shows).toEqual({ cols: 45, rows: 20, font: 13 })
    // What was printed before is drawn at the size it was printed for.
    const xterm = xterms.at(-1)!
    xterm.waiting = []
    await emit('p', 'narrow')
    usedOn(true, 100, 30)
    await emit('p', 'wide')
    for (const draw of xterm.waiting.splice(0)) draw()
    expect(widths.splice(0)).toEqual([45, 100])
    expect(shows).toEqual({ cols: 100, rows: 30, font: 13 })
    made.dispose()
  })

  it('draws what a found shell printed at the size it has, turns to its own at once, and back when it does not get the shell', async () => {
    past = { sequence: 1, gap: false, chunks: [{ sequence: 1, data: 'long line' }], here: false, size: { cols: 160, rows: 30 } }
    const made = view(), shell = shellFor('p')
    let refuse = () => {}
    shell.resize.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error('offline')) }))
    const { shows, widths } = xterms.at(-1)!
    made.connect(shell)
    await flush()
    expect(widths).toEqual([160])
    expect(shows).toEqual({ cols: 80, rows: 24, font: 13 })
    // Refused, or another screen took it since: it shows that one, though nothing more is told.
    vi.useFakeTimers()
    const settled = () => act(() => vi.advanceTimersByTimeAsync(500))
    refuse()
    await settled()
    expect(shows).toEqual({ cols: 160, rows: 30, font: 6.5 })
    // Got, lost and got again: each shows as it is told, and nothing follows from the click later.
    const use = () => made.wrapper.dispatchEvent(new Event('click'))
    use()
    await act(() => vi.advanceTimersByTimeAsync(300))
    usedOn(true, 80, 24)
    usedOn(false, 160, 30)
    expect(shows).toEqual({ cols: 160, rows: 30, font: 6.5 })
    usedOn(true, 80, 24)
    await settled()
    expect(shows).toEqual({ cols: 80, rows: 24, font: 13 })
    made.dispose()
  })

  it('keeps to the shell\'s size while it is out of sight', async () => {
    const made = view(), { shows } = xterms.at(-1)!
    made.connect(shellFor('p'))
    await flush()
    made.wrapper.style.display = 'none'
    usedOn(false, 45, 40)
    expect(shows).toMatchObject({ cols: 45, rows: 40 })
    usedOn(true, 80, 24)
    expect(shows).toEqual({ cols: 80, rows: 24, font: 13 })
    made.dispose()
  })

  it.each([
    ['of a button that went down while the shell was used here', true, false, ['down', 'up']],
    ['nothing of a click that takes the shell back', false, true, []]
  ] as const)('tells a program %s', async (_what, before, after, told) => {
    const made = view(), shell = shellFor('p')
    made.connect(shell)
    await flush()
    usedOn(before)
    const mouse = { down: '\u001b[<0;4;5M', up: '\u001b[<0;4;5m' }
    made.wrapper.dispatchEvent(new Event('mousedown'))
    xterms.at(-1)!.input!(mouse.down)
    usedOn(after)
    window.dispatchEvent(new Event('mouseup'))
    xterms.at(-1)!.input!(mouse.up)
    expect(shell.write.mock.calls.flat()).toEqual(told.map((half) => mouse[half]))
    await new Promise((resolve) => setTimeout(resolve))
    usedOn(true)
    made.wrapper.dispatchEvent(new Event('mousedown'))
    xterms.at(-1)!.input!(mouse.down)
    expect(shell.write).toHaveBeenLastCalledWith(mouse.down)
    made.dispose()
  })

  it.each([[false, 0], [true, 1], [undefined, 1]])('of a shell found before it is laid out, used here: %s, it answers programs %i times', async (here, answers) => {
    const made = view(), shell = shellFor('p')
    made.wrapper.style.display = 'none'
    past = { sequence: 0, gap: false, chunks: [], here } as typeof past
    made.connect(shell)
    await flush()
    await emit('p', ASKS)
    expect(shell.write).toHaveBeenCalledTimes(answers)
    // Shown later, it only tells its size.
    made.wrapper.style.display = ''
    made.fit()
    expect(shell.resize.mock.calls).toEqual([[80, 24, false]])
    made.dispose()
  })

  it('tells of an end that came while the earlier output was read, after showing it', async () => {
    const made = view(), shell = shellFor('p')
    past = { sequence: 1, gap: false, chunks: [{ sequence: 1, data: 'bye' }] }
    shell.onExit.mockImplementation(() => expect(xterms[0]!.written).toEqual(['bye']))
    made.connect(shell)
    await exit('p', 'x')
    expect(shell.onExit).toHaveBeenCalledTimes(1)
    made.dispose()
  })
})
