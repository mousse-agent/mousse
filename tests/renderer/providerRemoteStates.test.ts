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
const RUNNING: ModelRouteView = { kind: 'custom', table: 'mine', name: 'Mine', host: 'llm.example.com' }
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
  it('show what the computer answered, and a missing route as ChatGPT', () => {
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'read', view: OFFER })).toEqual(shown())
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'read', view: null })).toEqual(shown({ kind: 'chatgpt' }))
  })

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

  it('keep an agreement in flight through a read again, and show what the computer then runs on', () => {
    const agreeing = routeRowsTransition(shown(), { kind: 'agree', to: 'offer' })
    expect(routeRowsTransition(agreeing, { kind: 'read', view: OFFER })).toEqual(agreeing)
    expect(routeRowsTransition(agreeing, { kind: 'agreed', view: RUNNING })).toEqual(shown(RUNNING))
  })

  it('keep the view when the computer refuses, until the next agreement or read clears the refusal', () => {
    const agreeing = routeRowsTransition(shown(), { kind: 'agree', to: 'offer' })
    const refused = routeRowsTransition(agreeing, { kind: 'agreeFailed', error: new Error('Laptop refused this device.') })
    expect(refused).toEqual({ ...shown(), agreement: { kind: 'refused', message: 'Laptop refused this device.' } })
    expect(routeRowsTransition(refused, { kind: 'agree', to: 'offer' })).toEqual(agreeing)
    expect(routeRowsTransition(refused, { kind: 'read', view: OFFER })).toEqual(shown())
  })
})

describe('the config.toml each Codex setup would read', () => {
  const OWN = { path: '/home/me/.codex/config.toml', shared: true }
  const named = (setup: 'existing' | 'managed', file: typeof OWN | undefined, addedAs?: string) =>
    ({ status: 'fulfilled' as const, value: [setup, { ...(file ? { settingsFile: file } : {}), ...(addedAs ? { addedAs: { instanceId: 'codex', displayName: addedAs } } : {}) }] as const })

  it('names the file of each setup the computer named', () => {
    expect(setupFilesFrom([named('existing', OWN), named('managed', undefined)])).toEqual({
      kind: 'named',
      files: { existing: OWN }
    })
  })

  it('carries the entry that already reads a file, so the dialog offers that setup as added', () => {
    expect(setupFilesFrom([named('existing', OWN, 'Codex')])).toEqual({ kind: 'named', files: { existing: { ...OWN, addedAs: 'Codex' } } })
  })

  it('names a computer too old to say, and names nothing after another failure', () => {
    expect(setupFilesFrom([{ status: 'rejected', reason: OUTDATED }, { status: 'rejected', reason: OUTDATED }])).toEqual({ kind: 'outdated', computer: 'Laptop' })
    expect(setupFilesFrom([{ status: 'rejected', reason: new Error('Laptop is offline.') }, named('managed', undefined)])).toEqual({ kind: 'unknown' })
  })
})
