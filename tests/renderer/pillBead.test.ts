// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { HOVER_CLOSE_DELAY, HOVER_OPEN_DELAY, resetPillStore, usePillStore, type PillSigns } from '../../src/renderer/pill/pillStore'
import { startPill } from '../../src/renderer/pill/startPill'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillContentBounds, PillShapeRect, PillSizeRequest } from '../../src/shared/pill'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { capsuleSpot, mainFrame, pillFrameApi } from './pillFrameMock'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const bot = (id: string, name: string, extra: Partial<BotSummary> = {}): BotSummary =>
  ({ id, name, look: { colour: 'teal', accessory: 'none' }, state: 'idle', stateText: '', description: '', unread: 0, createdAt: '2026-11-01T00:00:00.000Z', ...extra }) as BotSummary
const MOUSSE = bot('b-mousse', 'Mousse', { builtIn: 'mousse', look: { colour: 'coral', accessory: 'none', kind: 'mousse' } })
const INBOX = bot('b-inbox', 'Inbox helper')
const ELSEWHERE = bot('b-far', 'Office bot', { lives: { node: 'n2', name: 'Office PC' } })

type Daemon = ReturnType<typeof mockDaemon>
function mockDaemon(options: { botId?: string | null; bots?: BotSummary[]; menuSide?: 'above' | 'below'; platform?: string } = {}) {
  let bots = options.bots ?? [MOUSSE, INBOX, ELSEWHERE]
  let settings: MousseSettings = { ...getDefaultSettings(), pill: { enabled: true, botId: options.botId ?? null } }
  const settingsListeners: Array<(next: MousseSettings) => void> = []
  const botListeners: Array<() => void> = []
  // As main places it: a menu grows the window up or down from the bead and names that side; the rest centre on it.
  // Main's fixed frame: with the bead at a screen's bottom edge menus open above it, in the middle below it.
  const resize = vi.fn(async (size: PillSizeRequest): Promise<PillContentBounds> => mainFrame(size, options.menuSide ?? 'above'))
  const pill = {
    resize,
    ...pillFrameApi(),
    openMousse: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    focusForTyping: vi.fn(async () => true),
    dragStart: vi.fn(async () => undefined),
    dragMove: vi.fn(async () => undefined),
    // Main places the bead where the drag left it and returns the window.
    dragEnd: vi.fn(async (): Promise<PillContentBounds> => ({ width: 56, height: 56, beadX: 0, beadY: 0 })),
    onAction: () => () => undefined
  }
  // Quick chat's thread events (tests/renderer/pillQuickChat.test.ts drives them); none arrive here.
  const listen = () => () => undefined
  const set = vi.fn(async (partial: { pill?: { botId?: string | null } }) => {
    settings = { ...settings, pill: { ...settings.pill, ...partial.pill } }
    return settings
  })
  ;(window as { mousse?: unknown }).mousse = {
    platform: options.platform ?? 'win32',
    pill,
    settings: {
      get: vi.fn(async () => settings),
      set,
      onChanged: (cb: (next: MousseSettings) => void) => {
        settingsListeners.push(cb)
        return () => undefined
      }
    },
    personalBots: {
      onChanged: (cb: () => void) => {
        botListeners.push(cb)
        return () => undefined
      }
    },
    orchestrator: {
      onThreadMessages: listen,
      onThreadMessage: listen,
      onThreadMessageUpdated: listen,
      onTurnState: listen,
      onQuestionsPending: listen,
      onQuestionsCleared: listen
    }
  }
  return {
    pill,
    set,
    listBots: vi.fn(async () => bots),
    /** The daemon's bot list changes and says so. */
    changeBots: (next: BotSummary[]) => act(async () => {
      bots = next
      botListeners.forEach((cb) => cb())
    }),
    pushSettings: (pill: MousseSettings['pill']) => act(async () => {
      settings = { ...settings, pill }
      settingsListeners.forEach((cb) => cb(settings))
    })
  }
}

let host: HTMLDivElement
let root: Root
let stop: () => void
let daemon: Daemon

async function mount(options?: Parameters<typeof mockDaemon>[0]) {
  daemon = mockDaemon(options)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    stop = startPill(daemon.listBots)
    root.render(createElement(PillApp))
  })
  await settle()
}

const settle = () => act(async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
})
const bead = () => host.querySelector('.pill-bead')!
const capsule = () => host.querySelector('.pill-capsule')!
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const menuItem = (name: string) => [...host.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((item) => item.textContent === name)
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => { (element as HTMLElement).click() })
  await settle()
}
/** Waits out the hover's open or close delay. */
const rest = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms + 10)))
const hover = async () => {
  await act(async () => { capsule().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
  await rest(HOVER_OPEN_DELAY)
  await settle()
}
const leave = async () => {
  await act(async () => { host.querySelector('.pill-stage')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: null })) })
  await rest(HOVER_CLOSE_DELAY)
  await settle()
}

/** The stage's parts where the page lays them out; jsdom has no layout of its own. */
const layOut = () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const stage = this.closest<HTMLElement>('.pill-stage')
    const at = (element: HTMLElement | null) => element ? { x: parseFloat(element.style.left) || 0, y: parseFloat(element.style.top) || 0 } : { x: 0, y: 0 }
    const origin = this === stage ? { x: 0, y: 0 } : at(stage)
    const own = at(this)
    // The capsule: the 40 px bead, 200 px wide hovered. More: 236 by 165 px.
    const capsule = this.classList.contains('pill-capsule')
    const menu = this.getAttribute('role') === 'menu'
    const width = parseFloat(this.style.width) || (capsule ? (this.dataset.expanded ? 200 : 40) : menu ? 236 : 0)
    const height = parseFloat(this.style.height) || (capsule ? 40 : menu ? 165 : 0)
    return new DOMRect(origin.x + own.x, origin.y + own.y, width, height)
  })
}

beforeEach(() => {
  resetPillStore()
  // No WebGL here: faces draw flat, as they do before the shader is ready.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  act(() => root.unmount())
  stop()
  resetQuickChat()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('the bead at rest', () => {
  it('shows the bead alone, at the configured size, until hovered', async () => {
    await mount()
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
    expect(button('More')).toBeNull()
    expect(daemon.pill.resize).toHaveBeenCalledTimes(1)
    expect(daemon.pill.resize).toHaveBeenLastCalledWith({ layout: 'bead', width: 56, height: 56, beadSize: 56 })

    await daemon.pushSettings({ enabled: true, size: 'large' })
    expect(daemon.pill.resize).toHaveBeenLastCalledWith({ layout: 'bead', width: 64, height: 64, beadSize: 64 })
  })

  // The window moving and resizing at once for the capsule or a menu drew the bead a frame out of place: it shook.
  it('grows into the capsule on hover and back on leave, the window and the bead staying where they are', async () => {
    await mount()
    const spot = capsuleSpot()
    expect(spot).toEqual({ x: 336 + 8, y: 880 + 8 })
    daemon.pill.resize.mockClear()
    await hover()
    expect(button('More')).not.toBeNull()
    expect(button("Choose the pill's bot")).not.toBeNull()
    expect(capsuleSpot()).toEqual(spot)

    for (const menu of ["Choose the pill's bot", 'More', 'More']) {
      await click(button(menu))
      expect(capsuleSpot()).toEqual(spot)
    }
    await leave()
    expect(button('More')).toBeNull()
    expect(capsuleSpot()).toEqual(spot)
    expect(daemon.pill.resize).not.toHaveBeenCalled()
  })

  it('takes clicks only on what it draws, as each part opens and closes', async () => {
    layOut()
    await mount()
    expect(daemon.pill.setShape).toHaveBeenLastCalledWith([{ x: 336, y: 880, width: 56, height: 56 }])
    // What does not change what it draws sends nothing.
    await act(async () => usePillStore.getState().setSigns({ working: true }))
    expect(daemon.pill.setShape).toHaveBeenCalledTimes(1)
    await hover()
    // The capsule, with the bead's 8 px inset around it, kept inside what the page laid out.
    const [capsuleShape] = daemon.pill.setShape.mock.lastCall![0] as PillShapeRect[]
    expect(capsuleShape).toMatchObject({ x: 336, y: 880, height: 56 })
    expect(capsuleShape.width).toBeGreaterThan(56)
    await click(button('More'))
    const [, menuShape] = daemon.pill.setShape.mock.lastCall![0] as PillShapeRect[]
    // More opens above the bead: (165 + 2 × 8) px tall, ending within the bead's inset.
    expect(menuShape).toMatchObject({ x: 336, height: 165 + 16 })
    expect(menuShape.y + menuShape.height).toBeLessThanOrEqual(880 + 8)
    await leave()
    expect(daemon.pill.setShape).toHaveBeenLastCalledWith([{ x: 336, y: 880, width: 56, height: 56 }])
    expect(daemon.pill.resize).toHaveBeenCalledTimes(1)
  })

  it('on macOS takes clicks while the pointer is on what it draws, and lets them through elsewhere', async () => {
    layOut()
    await mount({ platform: 'darwin' })
    const move = (x: number, y: number, buttons = 0) =>
      act(async () => { document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, buttons })) })
    await move(100, 100)
    expect(daemon.pill.setPointerThrough).not.toHaveBeenCalled()
    await move(360, 900)
    expect(daemon.pill.setPointerThrough).toHaveBeenLastCalledWith(false)
    // A held button (a drag of the face) keeps the clicks, even off the pill.
    await move(100, 100, 1)
    expect(daemon.pill.setPointerThrough).toHaveBeenCalledTimes(1)
    await move(100, 100)
    expect(daemon.pill.setPointerThrough).toHaveBeenLastCalledWith(true)
    expect(daemon.pill.setShape).not.toHaveBeenCalled()
  })

  it('asks for no new size when the pointer only passes across the bead', async () => {
    await mount()
    daemon.pill.resize.mockClear()
    await act(async () => { capsule().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    await rest(40)
    await leave()
    expect(daemon.pill.resize).not.toHaveBeenCalled()
    expect(button('More')).toBeNull()
  })

  it('keeps the buttons while the pointer slips off the pill and back', async () => {
    await mount()
    await hover()
    daemon.pill.resize.mockClear()
    await act(async () => { host.querySelector('.pill-stage')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: null })) })
    await rest(HOVER_CLOSE_DELAY / 2)
    await hover()
    await rest(HOVER_CLOSE_DELAY)
    expect(daemon.pill.resize).not.toHaveBeenCalled()
    expect(button('More')).not.toBeNull()
  })

  it('keeps the buttons for the keyboard when the pointer leaves', async () => {
    await mount()
    await hover()
    // Tabbing onto a button: focus that shows its ring.
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const more = button('More')!
    vi.spyOn(more, 'matches').mockImplementation((selector) => selector === ':focus-visible')
    await act(async () => more.focus())
    await leave()
    expect(button('More')).not.toBeNull()
  })

  it('requests no animation frame and no timer under a second at rest (rule 11)', async () => {
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    const timeouts = vi.spyOn(window, 'setTimeout')
    const intervals = vi.spyOn(window, 'setInterval')
    await mount({ botId: 'b-inbox' })
    await daemon.pushSettings({ enabled: true, botId: 'b-inbox', size: 'small' })
    await daemon.changeBots([MOUSSE, INBOX])
    await settle()
    expect(bead().getAttribute('aria-label')).toBe('Inbox helper')
    expect(frames).not.toHaveBeenCalled()
    const short = (calls: unknown[][]) => calls.filter(([, ms]) => typeof ms !== 'number' || ms < 1000)
    expect(short(timeouts.mock.calls)).toEqual([])
    expect(short(intervals.mock.calls)).toEqual([])
  })
})

describe('changing mode', () => {
  // Main once resized the window for each mode, a frame or more after the mode changed, and the pill shook. The window
  // is now a fixed frame: a new mode draws at once around the bead's spot.
  it('draws the new mode at once around the bead, asking main for nothing', async () => {
    await mount()
    await hover()
    daemon.pill.resize.mockClear()
    await click(button('Quick chat'))
    const stage = host.querySelector<HTMLElement>('.pill-stage')!
    const composer = host.querySelector<HTMLElement>('.pill-composer')!
    expect(composer).not.toBeNull()
    expect(host.querySelector('.pill-capsule')).toBeNull()
    // The composer's face sits where the bead was: 6 px in from the bead's box, its bottom edge on the bead's.
    expect(parseFloat(stage.style.left) + parseFloat(composer.style.left)).toBe(336 + 6)
    expect(parseFloat(stage.style.top) + parseFloat(composer.style.top) + parseFloat(composer.style.height)).toBe(880 + 56 - 6)
    expect(daemon.pill.resize).not.toHaveBeenCalled()
  })
})

describe('the bead\'s signs', () => {
  const cases: Array<[Partial<PillSigns>, string, string | null, boolean]> = [
    [{}, 'Mousse', null, false],
    [{ working: true }, 'Mousse, working', null, true],
    [{ waiting: true }, 'Mousse, waiting for you', 'waiting', false],
    [{ replyReady: true }, 'Mousse, reply ready', 'replyReady', false],
    [{ recording: true }, 'Mousse, recording', 'recording', false],
    [{ working: true, waiting: true }, 'Mousse, waiting for you, working', 'waiting', true],
    [{ recording: true, replyReady: true }, 'Mousse, recording, reply ready', 'recording', false]
  ]
  it.each(cases)('%o draws as "%s"', async (signs, label, dot, sticker) => {
    await mount()
    await act(async () => usePillStore.getState().setSigns(signs))
    expect(bead().getAttribute('aria-label')).toBe(label)
    expect(bead().querySelector('.pill-bead-dot')?.getAttribute('data-sign') ?? null).toBe(dot)
    expect(bead().querySelector('[data-sign="working"]') !== null).toBe(sticker)
  })

  it('stays solid while it waits for you or records, and fades otherwise', async () => {
    await mount()
    const root = () => host.querySelector('.pill-root')!
    expect(root().getAttribute('data-faded')).toBe('true')
    await act(async () => usePillStore.getState().setSigns({ waiting: true }))
    expect(root().getAttribute('data-faded')).toBeNull()
    await act(async () => usePillStore.getState().setSigns({ waiting: false, recording: true }))
    expect(root().getAttribute('data-faded')).toBeNull()
    await act(async () => usePillStore.getState().setSigns({ recording: false, working: true }))
    expect(root().getAttribute('data-faded')).toBe('true')
  })
})

describe('the bot list', () => {
  const openList = async () => {
    await hover()
    await click(button("Choose the pill's bot"))
  }

  it('lists this computer\'s bots with a check on the pill\'s bot, without taking focus', async () => {
    await mount()
    await openList()
    const items = [...host.querySelectorAll('[role="menuitemradio"]')]
    expect(items.map((item) => item.textContent)).toEqual(['Inbox helper', 'Mousse'])
    expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    expect(document.activeElement).toBe(document.body)
  })

  it('writes the chosen bot as settings.pill.botId, and Mousse as the default', async () => {
    await mount()
    await openList()
    await click(menuItem('Inbox helper'))
    expect(daemon.set).toHaveBeenLastCalledWith({ pill: { botId: 'b-inbox' } })
    expect(bead().getAttribute('aria-label')).toBe('Inbox helper')
    expect(host.querySelector('[role="menu"]')).toBeNull()

    await openList()
    await click(menuItem('Mousse'))
    expect(daemon.set).toHaveBeenLastCalledWith({ pill: { botId: null } })
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
  })

  it('puts the earlier bot back when the daemon refuses the choice', async () => {
    await mount({ botId: 'b-inbox' })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    daemon.set.mockRejectedValueOnce(new Error('offline'))
    await openList()
    await click(menuItem('Mousse'))
    expect(bead().getAttribute('aria-label')).toBe('Inbox helper')
  })

  it('shows Mousse when the pill\'s bot is deleted (rule 2)', async () => {
    await mount({ botId: 'b-inbox' })
    expect(bead().getAttribute('aria-label')).toBe('Inbox helper')
    await daemon.changeBots([MOUSSE])
    await settle()
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
    await openList()
    expect([...host.querySelectorAll('[role="menuitemradio"]')].map((item) => [item.textContent, item.getAttribute('aria-checked')]))
      .toEqual([['Mousse', 'true']])
  })

  it('shows Mousse for a bot id that was never listed', async () => {
    await mount({ botId: 'b-gone' })
    expect(bead().getAttribute('aria-label')).toBe('Mousse')
  })
})

describe('More', () => {
  const openMore = async () => {
    await hover()
    await click(button('More'))
  }

  it.each([
    ['Open Mousse', 'openMousse'],
    ['Hide the pill', 'hide'],
    ['Quit Mousse', 'quit']
  ] as const)('%s calls window.mousse.pill.%s and closes the menu', async (label, call) => {
    await mount()
    await openMore()
    expect(document.activeElement).toBe(document.body)
    await click(menuItem(label))
    expect(daemon.pill[call]).toHaveBeenCalledTimes(1)
    for (const other of ['openMousse', 'hide', 'quit'] as const) if (other !== call) expect(daemon.pill[other]).not.toHaveBeenCalled()
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })

  it.each(['above', 'below'] as const)('lays out the bead and the menu alone, and draws the menu %s the bead, on the side with room', async (menuSide) => {
    await mount({ menuSide })
    await openMore()
    const stage = host.querySelector<HTMLElement>('.pill-stage')!
    // The bead's box, the 6 px gap, More's 165 px, and 8 px for its shadow: nothing of the app behind is covered for nothing.
    expect(parseFloat(stage.style.height)).toBe(56 + 6 + 165 + 8)
    const top = parseFloat(stage.style.top) + parseFloat((host.querySelector('[role="menu"]') as HTMLElement).style.top)
    const beadTop = menuSide === 'above' ? 880 : 440
    if (menuSide === 'above') expect(top + 165).toBeLessThanOrEqual(beadTop)
    else expect(top).toBeGreaterThanOrEqual(beadTop + 56)
  })

  it('opens from a right-click on the bead, names the bot, and closes when the pointer leaves the pill', async () => {
    await mount()
    await act(async () => { bead().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    await settle()
    const menu = host.querySelector('[role="menu"]')
    expect(menu?.getAttribute('aria-label')).toBe('More')
    expect(menu?.textContent).toContain('Mousse')

    await leave()
    expect(host.querySelector('[role="menu"]')).toBeNull()
    expect(daemon.pill.resize).toHaveBeenCalledTimes(1)
  })
})

describe('dragging the bot\'s face', () => {
  const face = () => host.querySelector('.pill-face-hit')!
  /**
   * The person presses the face at screen point (500, 300), moves the pointer by each step in turn (page pixels from
   * the press), and lets go. The window does not move here, so the page's own coordinates move with the pointer.
   * `renumberAt` is the step from which Chromium gives the held mouse a new pointer id, as it does under Xwayland.
   */
  const press = async (steps: Array<[number, number]>, renumberAt = Infinity) => {
    const at = (type: string, x: number, y: number, pointerId = 1) =>
      face().dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerId, isPrimary: true, button: 0, clientX: 20 + x, clientY: 20 + y, screenX: 500 + x, screenY: 300 + y
      }))
    await act(async () => {
      at('pointerdown', 0, 0)
      steps.forEach(([x, y], step) => at('pointermove', x, y, step >= renumberAt ? 2 : 1))
      at('pointerup', ...(steps.at(-1) ?? [0, 0]))
      // The browser clicks the face after a release on it.
      ;(face() as HTMLElement).click()
    })
    await settle()
  }

  it('moves the pill once the pointer goes past the threshold, and does not open Quick chat', async () => {
    await mount()
    await hover()
    await press([[1, 1], [2, 2], [6, 3], [40, 30], [80, 60]])

    // Main holds the bead where it was pressed, and follows the pointer's screen point from each move past the threshold.
    expect(daemon.pill.dragStart).toHaveBeenCalledOnce()
    expect(daemon.pill.dragStart).toHaveBeenCalledWith({ x: 500, y: 300 })
    expect(daemon.pill.dragMove.mock.calls).toEqual([[{ x: 506, y: 303 }], [{ x: 540, y: 330 }], [{ x: 580, y: 360 }]])
    expect(daemon.pill.dragEnd).toHaveBeenCalledOnce()
    expect(usePillStore.getState().mode).toBe('rest')
    expect(daemon.pill.focusForTyping).not.toHaveBeenCalled()
  })

  it('keeps following the held mouse when Chromium gives it a new pointer id', async () => {
    await mount()
    await press([[10, 0], [40, 20], [90, 50]], 1)

    expect(daemon.pill.dragMove).toHaveBeenLastCalledWith({ x: 590, y: 350 })
    expect(daemon.pill.dragEnd).toHaveBeenCalledOnce()
    expect(usePillStore.getState().mode).toBe('rest')
  })

  it('keeps a press that barely moves as a click on the face', async () => {
    await mount()
    await press([[1, 2], [2, -1]])

    expect(daemon.pill.dragStart).not.toHaveBeenCalled()
    expect(daemon.pill.dragEnd).not.toHaveBeenCalled()
    expect(usePillStore.getState().mode).toBe('quickChat')
  })

  it('clicks again after a drag', async () => {
    await mount()
    await press([[30, 0]])
    expect(usePillStore.getState().mode).toBe('rest')
    await press([])
    expect(usePillStore.getState().mode).toBe('quickChat')
  })

  it('only closes an open menu, as the ring goes while one is open', async () => {
    await mount()
    await hover()
    await click(button("Choose the pill's bot"))
    expect(menuItem('Mousse')).toBeTruthy()

    await press([[30, 20]])
    expect(daemon.pill.dragStart).not.toHaveBeenCalled()
    expect(usePillStore.getState().menu).toBeNull()
  })
})
