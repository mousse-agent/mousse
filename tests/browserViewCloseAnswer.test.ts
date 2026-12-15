/**
 * A close that answers the page's leave question (`browser.view.tab` with `answer`): parsed for a thread's browser only,
 * forwarded only when it names the question this view was asked now for that tab, and never turned into an ordinary
 * close. A bot's route keeps its own request shape.
 */
import { describe, expect, it } from 'vitest'
import { registerBrowserViewMethods } from '../src/mms/browser/viewer/registerBrowserViewMethods'
import { tabRequest, threadTabRequest } from '../src/mms/browser/viewer/watchedParams'
import { RemoteThreadBrowsers, type RemoteThreadBrowsersPort } from '../src/mms/bridge/remote/RemoteThreadBrowsers'
import type { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import type { RpcCaller } from '../src/mms/net/contracts'
import { BROWSER_VIEW_CAPABILITY, type ThreadBrowserView } from '../src/shared/browser/threadView'

const profileId = '55555555-5555-4555-8555-555555555555'
const ANSWER = { op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: true } }

describe('the parser', () => {
  it('takes an answer on a thread browser\'s close only, exactly', () => {
    expect(threadTabRequest(ANSWER)).toEqual(ANSWER)
    expect(threadTabRequest({ op: 'close', tabId: 'tab_2' })).toEqual({ op: 'close', tabId: 'tab_2' })
    for (const bad of [
      { op: 'show', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: true } },
      { op: 'new', answer: { promptId: 'prompt_1', leave: true } },
      { op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1' } },
      { op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt 1', leave: true } },
      { op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: 'yes' } },
      { op: 'close', tabId: 'tab_2', answer: { promptId: 'prompt_1', leave: true, force: true } },
      { op: 'close', tabId: 'tab_2', answer: null },
      { op: 'close', answer: { promptId: 'prompt_1', leave: true } }
    ]) expect(() => threadTabRequest(bad), JSON.stringify(bad)).toThrow()
    // A bot's tab operation has no answer.
    expect(() => tabRequest(ANSWER)).toThrow()
  })
})

/** A thread view whose host asks (or not) and records the requests that reach it. */
function host(view: Partial<ThreadBrowserView>) {
  const reached: unknown[] = []
  const views = {
    view: async () => ({ open: true, control: 'bot', tabOperations: ['show', 'new', 'close'], ...view }),
    tab: async (_threadId: string, _viewId: string, request: unknown) => { reached.push(request); return { browser: { open: true, control: 'bot' } } }
  }
  return { views, reached }
}

const PROMPT = { tabId: 'tab_2', reason: 'beforeunload' as const, promptId: 'prompt_1' }
const MISMATCHES: Array<[string, Partial<ThreadBrowserView>]> = [
  ['no question asked (a host that does not ask yet)', {}],
  ['another prompt', { closePrompt: { ...PROMPT, promptId: 'prompt_2' } }],
  ['another tab', { closePrompt: { ...PROMPT, tabId: 'tab_1' } }],
  ['a question for another view (no id)', { closePrompt: { tabId: 'tab_2', reason: 'beforeunload' } }],
  ['a stalled close', { closePrompt: { tabId: 'tab_2', reason: 'stalled', promptId: 'prompt_1' } }]
]

describe('this computer\'s window', () => {
  const dispatch = async (view: Partial<ThreadBrowserView>, request: unknown) => {
    const { views, reached } = host(view)
    const domains = new DomainHandlerRegistry()
    registerBrowserViewMethods(domains, () => ({ views } as unknown as MmsBrowserService))
    domains.seal()
    const context = { connection: { id: 'conn-1', clientType: 'gui', binding: { profileId, epoch: 1 }, capabilities: new Set([BROWSER_VIEW_CAPABILITY]), emitConnectionEvent: async () => undefined } } as unknown as HandlerContext
    const call = domains.dispatch(context, 'browser.view.tab', { threadId: 'thread-1', viewId: 'view-1', request })
    return { call, reached }
  }

  it('forwards an answer that names the question asked now', async () => {
    const { call, reached } = await dispatch({ closePrompt: PROMPT }, ANSWER)
    await expect(call).resolves.toBeDefined()
    expect(reached).toEqual([ANSWER])
  })

  for (const [why, view] of MISMATCHES)
    it(`refuses an answer to ${why}, and closes nothing`, async () => {
      const { call, reached } = await dispatch(view, ANSWER)
      await expect(call).rejects.toMatchObject({ code: 'stale_prompt' })
      expect(reached).toEqual([])
    })

  it('refuses an answer when Close is not offered', async () => {
    const { call, reached } = await dispatch({ closePrompt: PROMPT, tabOperations: ['show'] }, ANSWER)
    await expect(call).rejects.toMatchObject({ code: 'unsupported' })
    expect(reached).toEqual([])
  })
})

describe('another computer\'s device', () => {
  const caller = { node: 'node_device' } as unknown as RpcCaller
  const remote = (view: Partial<ThreadBrowserView>) => {
    const { views, reached } = host(view)
    const routes = new RemoteThreadBrowsers({ browsers: () => views as unknown as RemoteThreadBrowsersPort, admit: () => undefined, mayUse: () => undefined })
    return { routes, reached }
  }

  it('forwards a matching answer, and refuses every mismatch before anything closes', async () => {
    const matching = remote({ closePrompt: PROMPT })
    await matching.routes.tab(caller, 'thread-1', 'view-1', ANSWER as never)
    expect(matching.reached).toEqual([ANSWER])
    for (const [why, view] of MISMATCHES) {
      const other = remote(view)
      await expect(other.routes.tab(caller, 'thread-1', 'view-1', ANSWER as never), why).rejects.toMatchObject({ code: 'stale_prompt' })
      expect(other.reached, why).toEqual([])
    }
  })
})
