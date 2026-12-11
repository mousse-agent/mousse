// @vitest-environment jsdom
/**
 * The bots engaging with a thread, as small faces on its sidebar row right after the computer: who counts (the bot that
 * started it, the bot it is answered as, a bot whose launched threads name it), which of them works there now, and
 * where the faces sit on the row's line.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { threadBots } = await import('../../src/renderer/lib/threadBots')
const { ThreadBranchLine } = await import('../../src/renderer/components/ThreadRowDetails')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')

const look = { colour: 'blue', accessory: 'none' } as BotSummary['look']
const bot = (id: string, name: string, threads: BotSummary['threads'] = []) => ({ id, name, look, threads }) as BotSummary
const launched = (threadId: string, status: NonNullable<BotSummary['threads']>[number]['status']) =>
  ({ threadId, title: '', status, startedAt: '', updatedAt: '' })

describe('which bots engage with a thread', () => {
  it('counts the bot that started it, faded once its run ended, and full strength while it runs', () => {
    const alpha = bot('a', 'alpha', [launched('t1', 'done')])
    expect(threadBots({ id: 't1', startedByBot: { botId: 'a', name: 'alpha' } }, [alpha], undefined)).toEqual([{ key: 'a', name: 'alpha', look, working: false }])
    const running = bot('a', 'alpha', [launched('t1', 'running')])
    expect(threadBots({ id: 't1' }, [running], undefined)).toEqual([{ key: 'a', name: 'alpha', look, working: true }])
  })

  it('does not count a run that waits on the owner as working now', () => {
    expect(threadBots({ id: 't1' }, [bot('a', 'alpha', [launched('t1', 'needs_input')])], undefined)[0]?.working).toBe(false)
  })

  it('lists each bot once, working ones first, and keeps a bot this window does not list by name only', () => {
    const bots = [bot('a', 'alpha', [launched('t1', 'done')]), bot('b', 'beta', [launched('t1', 'queued')])]
    const shown = threadBots({ id: 't1', startedByBot: { botId: 'a', name: 'alpha' }, answeredAs: { botId: 'gone', name: 'Old', kind: 'quick_chat' } }, bots, undefined)
    expect(shown.map((entry) => [entry.name, entry.working, Boolean(entry.look)])).toEqual([['beta', true, true], ['alpha', false, true], ['Old', false, false]])
  })

  it("matches another computer's bot to that computer's thread as this window names it", () => {
    const remote = { ...bot('mac:a', 'mac alpha', [launched('t1', 'running')]), lives: { node: 'mac', name: 'Mac' } } as BotSummary
    expect(threadBots({ id: 'mac:t1', node: 'mac' }, [remote], 'pc')).toEqual([{ key: 'mac:a', name: 'mac alpha', look, working: true }])
    expect(threadBots({ id: 't1' }, [remote], 'pc')).toEqual([])
  })

  it('shows nothing for a thread no bot touched', () => {
    expect(threadBots({ id: 't9' }, [bot('a', 'alpha', [launched('t1', 'running')])], undefined)).toEqual([])
  })
})

describe('the faces on a row', () => {
  let root: Root
  let host: HTMLElement
  const original = useBotsStore.getInitialState()

  beforeEach(() => {
    const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
    const group = () => new Proxy({}, { get: (_target, key: string) => call(key) })
    ;(window as unknown as { mousse: unknown }).mousse = new Proxy({} as Record<string, unknown>, { get: () => group() })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useBotsStore.setState(original)
  })

  const line = (thread: Partial<Thread> & { id: string }, shows: 'branch' | 'device' = 'branch') =>
    act(() => root.render(createElement(ThreadBranchLine, { thread, threadId: thread.id, pullRequests: [], model: false, shows, className: 'line' })))

  it('come right after the computer, after a " · ", named in the tooltip; the working bot is marked', () => {
    useBotsStore.setState({ loaded: true, bots: [bot('a', 'alpha', [launched('t1', 'running')]), bot('b', 'beta', [launched('t1', 'done')])] })
    line({ id: 't1' }, 'device')
    const branch = host.querySelector('.threads-sidebar-branch')!
    const [computer, sep, facesEl] = [...branch.children]
    expect(computer!.classList.contains('threads-sidebar-card-device')).toBe(true)
    expect(sep!.className).toBe('thread-bot-faces-sep')
    expect(sep!.textContent).toBe('·')
    expect(facesEl!.className).toBe('thread-bot-faces')
    const faces = branch.querySelector('.thread-bot-faces')!
    expect(faces.getAttribute('aria-label')).toBe('Bots: alpha (working), beta')
    expect([...faces.children].map((face) => face.hasAttribute('data-working'))).toEqual([true, false])
  })

  it('start the line when no computer is shown, and keep it a line of its own', () => {
    useBotsStore.setState({ loaded: true, bots: [bot('a', 'alpha', [launched('t1', 'done')])] })
    line({ id: 't1' })
    const sub = host.querySelector('.line')!
    expect(sub.hasAttribute('data-single')).toBe(false)
    expect(sub.querySelector('.threads-sidebar-branch')!.firstElementChild!.className).toBe('thread-bot-faces')
    expect(sub.querySelector('.thread-bot-faces-sep')).toBeNull()
  })

  it('show three faces, then "+N" for the rest', () => {
    const bots = ['a', 'b', 'c', 'd', 'e'].map((id) => bot(id, id, [launched('t1', 'done')]))
    useBotsStore.setState({ loaded: true, bots })
    line({ id: 't1' })
    const faces = [...host.querySelectorAll('.thread-bot-face')]
    expect(faces).toHaveLength(4)
    expect(faces[3]!.textContent).toBe('+2')
  })
})

describe('thread row bot face style', () => {
  it('shows the whole head with its ears: no circle crop, no backdrop, no coloured ring', async () => {
    const { readFileSync } = await import('node:fs')
    const css = readFileSync('src/renderer/styles/threads-sidebar.css', 'utf8')
    const rules = [...css.matchAll(/\.thread-bot-face[^{]*\{[^}]*\}/g)].map((m) => m[0]).filter((r) => !r.startsWith('.thread-bot-faces'))
    expect(rules.length).toBeGreaterThan(0)
    for (const rule of rules) expect(rule).not.toMatch(/border-radius|overflow:\s*hidden|mask|box-shadow|--success|background/)
  })
})
