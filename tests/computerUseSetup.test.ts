/**
 * The setup card `computer_use_request` opens: the tool answers at once with an outcome line (ready, setup needed, or
 * declined), the card shows in the asking thread (a bot's chat for any of its turns), and nothing a Stop, a Not now or a
 * newer request overtook while the driver was being looked at ever shows a card. The card's methods stay on this computer
 * and only a window answers it.
 */
import { describe, expect, it, vi } from 'vitest'
import { ComputerUseSetupRequests, type ComputerUseSetupHost } from '../src/mms/computerUse/ComputerUseSetupRequests'
import { registerComputerUseMethods } from '../src/mms/computerUse/registerMethods'
import type { ComputerUseDriver } from '../src/mms/computerUse/ComputerUseDriver'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import { type ComputerUseStatus } from '../src/shared/computerUse'

const missing: ComputerUseStatus = { state: 'missing', enabled: true, installable: true }

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>((done) => { resolve = done }), resolve }
}

function setup(opts: { status?: ComputerUseStatus | (() => Promise<ComputerUseStatus>); enabled?: boolean; homes?: Record<string, string>; hostName?: string } = {}) {
  const state = { enabled: opts.enabled ?? true, status: opts.status ?? missing }
  const host: ComputerUseSetupHost = {
    status: vi.fn(async () => (typeof state.status === 'function' ? await state.status() : state.status)),
    enabled: () => state.enabled,
    hostName: () => opts.hostName ?? 'Ada',
    targetOf: (threadId) => opts.homes?.[threadId] ?? threadId,
    now: () => new Date('2026-11-25T10:00:00Z')
  }
  const store = new ComputerUseSetupRequests(host)
  const changes: string[] = []
  store.on('changed', ({ threadId }: { threadId: string }) => changes.push(threadId))
  return { store, state, host, changes }
}

describe('the setup card methods', () => {
  function methods() {
    const s = setup()
    const install = deferred<ComputerUseStatus>()
    let installing = false
    const driver = {
      status: vi.fn(async () => missing),
      isInstalling: () => installing,
      install: vi.fn(() => { installing = true; return install.promise.finally(() => { installing = false }) })
    } as unknown as ComputerUseDriver
    const domains = new DomainHandlerRegistry()
    registerComputerUseMethods(domains, async () => ({ driver, setup: s.store }))
    const call = (clientType: string, method: string, params: Record<string, unknown>) => domains.dispatch({
      connection: { id: 'conn-1', binding: { profileId: 'prf_1', epoch: 1 }, capabilities: new Set(), clientType, emitConnectionEvent: async () => undefined }
    } as unknown as HandlerContext, method, params)
    return { ...s, driver, install, call }
  }

  it("reads a thread's card, and only a window answers Not now", async () => {
    const m = methods()
    expect(await m.call('gui', 'computerUse.setupRequest.get', { threadId: 't1' })).toEqual({ request: null })
    await m.store.request({ threadId: 't1', reason: 'Open Figma' })
    const { request } = await m.call('cli', 'computerUse.setupRequest.get', { threadId: 't1' }) as { request: { requestId: string; reason: string } }
    expect(request.reason).toBe('Open Figma')
    await expect(m.call('cli', 'computerUse.setupRequest.dismiss', { threadId: 't1', requestId: request.requestId })).rejects.toMatchObject({ code: 'forbidden' })
    expect(m.store.peek('t1')).toBeDefined()
    expect(await m.call('gui', 'computerUse.setupRequest.dismiss', { threadId: 't1', requestId: request.requestId })).toEqual({ dismissed: true })
    expect(m.store.isDeclined('t1')).toBe(true)
    await expect(m.call('gui', 'computerUse.setupRequest.get', {})).rejects.toMatchObject({ code: 'invalid_params' })
  })
})
