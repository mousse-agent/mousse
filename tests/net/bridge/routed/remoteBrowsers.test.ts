/**
 * A window's view of a browser on another computer (`RemoteBrowsers`), against the side that answers it
 * (`BrowserViews`): what stays while the window looks elsewhere, how input is numbered, and which tab it follows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../../src/shared/net'
import type { BrowserTarget, RemoteBrowserNews } from '../../../../src/shared/browserView'
import { RemoteBrowsers } from '../../../../src/mms/bridge/routed/remoteBrowsers'
import { BOT, THREAD, computer } from '../remote/browserViewFakes'

const THERE = 'there' as NodeId
const targets: BrowserTarget[] = [{ threadId: THREAD }, { botId: BOT }]

function setup(on: BrowserTarget) {
  const there = computer()
  // The thread's browser is the same tab as the bot's here.
  if (on.threadId) there.host.pages[0]!.threadId = on.threadId
  there.host.pages.push({ ...there.host.pages[0]!, id: 'tab-b', title: 'B', openedBy: 'person' })
  const device = there.device()
  const calls: string[] = []
  const lose = { reply: false }
  const here = new RemoteBrowsers({
    open: (_node, whose) => device.link.outbound.open(whose === 'bot' ? 'mousse.botview' : 'mousse.rpc'),
    call: async (_node, method, params) => {
      const op = (params.request as { op?: string } | undefined)?.op
      calls.push(op ? `${method} ${op}` : method)
      const answer = await there.call(method, params, device)
      if (lose.reply) throw new Error('offline')
      return answer
    }
  })
  const until = async (wanted: (news: RemoteBrowserNews) => unknown): Promise<RemoteBrowserNews> => {
    for (let since = 0, tries = 0; tries < 40; tries++) {
      const news = await here.view(THERE, on, since)
      if (wanted(news)) return news
      since = news.at
    }
    throw new Error('No such news')
  }
  const act = (action: Parameters<RemoteBrowsers['control']>[2]) => here.control(THERE, on, action)
  const typed = () => there.host.typed.map((entry) => (entry.input as { text?: string }).text)
  return { there, here, calls, lose, until, act, typed, control: (tab = 'tab-a') => there.host.controls.get(tab)?.current.kind }
}

describe.each(targets)('a window on another computer’s browser %o', (on) => {
  let s: ReturnType<typeof setup>
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    s = setup(on)
  })
  afterEach(() => {
    s.here.close()
    s.there.views.close()
    vi.useRealTimers()
  })

  it('keeps control while the window shows something else for a moment, and the page while it is away longer', async () => {
    await s.until((news) => news.browser?.open)
    await s.act({ op: 'show', tabId: 'tab-a' })
    await s.act({ op: 'take' })
    // Another chat for a minute: the stream ends, the hold does not, and coming back finds it.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.there.views.viewCount).toBe(0)
    expect(s.control()).toBe('human')
    await s.until((news) => news.browser?.holder === 'this-view')
    await s.until((news) => news.picture)
    await s.act({ op: 'input', picture: 0, input: { kind: 'type', text: 'still mine' } })
    expect(s.typed()).toEqual(['still mine'])
    // While it watches, the hold never runs out.
    for (let minute = 0; minute < 5; minute++) {
      for (let part = 0; part < 6; part++) {
        void s.here.view(THERE, on, Number.MAX_SAFE_INTEGER)
        await vi.advanceTimersByTimeAsync(10_000)
      }
    }
    expect(s.control()).toBe('human')
    // Away for good: the tab goes back, and what the person used stays theirs.
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(s.control()).not.toBe('human')
    expect(s.there.host.controls.get('tab-a')!.page.touched).toBe(true)
    expect((await s.until((news) => news.browser)).browser!.holder).toBe('bot')
  }, 20_000)

  it('numbers each input once: one whose reply was lost is not sent again, and the next still lands', async () => {
    await s.until((news) => news.picture)
    await expect(s.act({ op: 'input', picture: 0, input: { kind: 'type', text: 'early' } })).rejects.toMatchObject({ code: 'conflict' })
    await s.act({ op: 'show', tabId: 'tab-a' })
    await s.act({ op: 'take' })
    const { picture } = await s.until((news) => news.browser?.holder === 'this-view' && news.picture?.tabId === 'tab-a')
    s.lose.reply = true
    await expect(s.act({ op: 'input', picture: picture!.n, input: { kind: 'type', text: 'one' } })).rejects.toThrow()
    s.lose.reply = false
    await s.act({ op: 'input', picture: picture!.n, input: { kind: 'type', text: 'two' } })
    expect(s.typed()).toEqual(['one', 'two'])
    expect(s.calls.filter((call) => call === 'browser.send')).toHaveLength(2)
  }, 20_000)

  it('follows the tab it chose, the agent again on request, and again once the chosen tab closed', async () => {
    await s.until((news) => news.browser?.open)
    await s.act({ op: 'show', tabId: 'tab-a' })
    expect(await s.until((news) => news.browser?.tabId === 'tab-a')).toMatchObject({ chosen: 'tab-a' })
    await s.act({ op: 'show' })
    expect((await s.until((news) => news.browser?.tabId === 'tab-b')).chosen).toBeUndefined()
    await s.act({ op: 'show', tabId: 'tab-a' })
    await s.act({ op: 'close', tabId: 'tab-a' })
    expect((await s.until((news) => news.browser?.tabId === 'tab-b')).chosen).toBeUndefined()
    expect(s.there.host.done).toEqual(['close tab-a'])
  }, 20_000)

  it('answers an agent’s question without keeping control, and never takes it from someone else for that', async () => {
    const control = s.there.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Tick the box')
    await s.until((news) => news.browser?.open)
    await s.act({ op: 'show', tabId: 'tab-a' })
    const { browser } = await s.until((news) => news.browser?.ask)
    await s.act({ op: 'resume', requestId: browser!.ask!.requestId })
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
    expect(s.calls.slice(-3)).toEqual(['browser.hold take', 'browser.resume', 'browser.hold release'])
    control.ask('run-1', 'Again')
    const other = s.there.device()
    await s.there.call('browser.tab', { ...on, viewId: 'other', request: { op: 'show', tabId: 'tab-a' } }, other)
    await s.there.call('browser.hold', { ...on, viewId: 'other', request: { op: 'take' } }, other)
    await expect(s.act({ op: 'resume', requestId: 'ask_x' })).rejects.toMatchObject({ details: { reason: 'held_elsewhere' } })
    expect(control.current.kind).toBe('human')
  }, 20_000)
})
