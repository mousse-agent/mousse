/**
 * The explicit states of what Settings → Providers reads from the computer it shows: a Codex entry's model provider
 * rows (`routeRowsTransition`) and the config.toml each Codex setup would read (`setupFilesFrom`).
 */
import { describe, expect, it } from 'vitest'
import { routeRowsTransition, type RouteRowsState } from '../../src/renderer/components/providers/modelRouteState'
import { setupFilesFrom } from '../../src/renderer/components/providers/AddProviderDialog'
import type { ModelRouteView } from '../../src/shared/harness/modelRoute'
import { computerNeedsUpdate, computerOutdated } from '../../src/mms/bridge/routed/computerErrors'
import { serializeAppError } from '../../src/shared/errors'
import { ipcFailure, ipcResult } from '../../src/shared/ipcFailure'

const OFFER: ModelRouteView = { kind: 'chatgpt', offer: { table: 'mine', name: 'Mine', baseUrl: 'https://llm.example.com/v1', host: 'llm.example.com' } }
const LAPTOP = { node: 'node-laptop' as never, name: 'Laptop' }
/** A refusal of the router as the window gets it: main answers it as a failure, and the preload throws it again (`ipcResult`). */
function asWindowGetsIt(error: { code: string; message: string; details?: unknown }): unknown {
  try {
    ipcResult(ipcFailure(serializeAppError({ code: error.code, message: error.message, details: error.details as never })))
  } catch (thrown) {
    return thrown
  }
  throw new Error('ipcResult did not throw')
}
const OUTDATED = asWindowGetsIt(computerOutdated(LAPTOP, 'providers.instances.modelRoute'))
const shown = (view: ModelRouteView = OFFER): RouteRowsState => ({ kind: 'shown', view, agreement: { kind: 'none' } })

describe("a Codex entry's model provider rows", () => {
  it('name a computer too old to answer, apart from any other failed read', () => {
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'readFailed', error: OUTDATED })).toEqual({ kind: 'outdated', computer: 'Laptop' })
    expect(routeRowsTransition(shown(), { kind: 'readFailed', error: new Error('Laptop is offline.') })).toEqual({ kind: 'unreadable', message: 'Laptop is offline.' })
    // Cut off because this computer is the older one: it says to update here, not on Laptop.
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'readFailed', error: asWindowGetsIt(computerNeedsUpdate(LAPTOP, 'here')) })).toEqual({ kind: 'unreadable', message: 'Update Mousse here to use Laptop.' })
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'readFailed', error: asWindowGetsIt(computerNeedsUpdate(LAPTOP, 'there')) })).toEqual({ kind: 'outdated', computer: 'Laptop' })
  })

  it('agree to one choice at a time, and only from a shown row', () => {
    const agreeing = routeRowsTransition(shown(), { kind: 'agree', to: 'offer' })
    expect(agreeing).toEqual({ ...shown(), agreement: { kind: 'agreeing', to: 'offer' } })
    expect(routeRowsTransition(agreeing, { kind: 'agree', to: 'chatgpt' })).toBe(agreeing)
    const outdated: RouteRowsState = { kind: 'outdated', computer: 'Laptop' }
    expect(routeRowsTransition(outdated, { kind: 'agree', to: 'offer' })).toBe(outdated)
  })
})

describe('the config.toml each Codex setup would read', () => {
  const OWN = { path: '/home/me/.codex/config.toml', shared: true }
  const named = (setup: 'existing' | 'managed', file: typeof OWN | undefined, addedAs?: string) =>
    ({ status: 'fulfilled' as const, value: [setup, { ...(file ? { settingsFile: file } : {}), ...(addedAs ? { addedAs: { instanceId: 'codex', displayName: addedAs } } : {}) }] as const })

  it('names a computer too old to say, and names nothing after another failure', () => {
    expect(setupFilesFrom([{ status: 'rejected', reason: OUTDATED }, { status: 'rejected', reason: OUTDATED }])).toEqual({ kind: 'outdated', computer: 'Laptop' })
    expect(setupFilesFrom([{ status: 'rejected', reason: new Error('Laptop is offline.') }, named('managed', undefined)])).toEqual({ kind: 'unknown' })
  })
})
