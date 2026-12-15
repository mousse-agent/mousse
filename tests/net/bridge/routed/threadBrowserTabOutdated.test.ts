/**
 * A tab operation on the browser of a thread on a computer whose Mousse predates `browser.view.tab`: the window here is
 * told to update it, and nothing is sent there. Two real daemons over a real Net session; the owner's advertised rows
 * leave the tab row out, as an older computer's do.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RoutedClient, type RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { NodeId } from '../../../../src/shared/net'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

let t: Awaited<ReturnType<typeof linked>>

beforeAll(async () => {
  t = await linked()
}, 60_000)

describe('a tab operation on an older computer\'s thread browser', () => {
  it('says to update Mousse there, and sends nothing', async () => {
    const thread = t.thread('Older computer')
    const sent: string[] = []
    const older = new RoutedClient({
      session: (node: NodeId) => {
        const real = t.caller.net.session(node)
        return new Proxy(real, {
          get: (target, key, receiver) => {
            if (key !== 'rpc') {
              const value = Reflect.get(target, key, receiver)
              return typeof value === 'function' ? value.bind(target) : value
            }
            return async (method: string, params: unknown, options: unknown) => {
              sent.push(method)
              const answer = await target.rpc(method, params, options as never)
              if (method !== 'net.info') return answer
              const info = answer as { routed: Record<string, number> }
              const { 'browser.view.tab': _tab, ...routed } = info.routed
              return { ...info, routed }
            }
          }
        }) as never
      },
      computer: (node) => t.router.computer(node),
      signal: new AbortController().signal,
      changed: (t.router.client as unknown as { deps: Pick<RoutedClientDeps, 'changed'> }).deps.changed
    })
    const router = t.router as unknown as { client: RoutedClient }
    const current = router.client
    router.client = older
    try {
      const refusal = await t.refused(t.dispatch('browser.view.tab', { threadId: t.qualified(thread.id), viewId: 'view-1', request: { op: 'close', tabId: 'tab_1' } }))
      expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'browser.view.tab' } })
      expect(sent.filter((method) => method.includes('browser.view'))).toEqual([])
    } finally {
      router.client = current
    }
  }, 30_000)
})
