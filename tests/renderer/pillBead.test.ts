// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PillApp } from '../../src/renderer/pill/PillApp'
import { resetPillStore } from '../../src/renderer/pill/pillStore'
import { startPill } from '../../src/renderer/pill/startPill'
import { resetQuickChat } from '../../src/renderer/pill/quickChatStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { PillContentBounds, PillSizeRequest } from '../../src/shared/pill'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { mainFrame, pillFrameApi } from './pillFrameMock'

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
      onQuestionsCleared: listen,
      onOpenQuestionsChanged: listen
    }
  }
  return {
    pill,
    set,
    // As the service: this computer's list, and the other computers' bots apart.
    listBots: vi.fn(async () => bots.filter((entry) => !entry.lives)),
    remoteList: vi.fn(async () => ({ bots: bots.filter((entry) => entry.lives) })),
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
    stop = startPill({ list: daemon.listBots, remoteList: daemon.remoteList })
    root.render(createElement(PillApp))
  })
  await settle()
}

const settle = () => act(async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
})
const capsule = () => host.querySelector('.pill-capsule')!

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
})
