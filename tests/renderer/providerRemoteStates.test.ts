/**
 * The explicit states of what Settings → Providers reads from the computer it shows: a Codex entry's model provider
 * rows (`routeRowsTransition`) and the config.toml each Codex setup would read (`setupFilesFrom`).
 */
import { describe, expect, it } from 'vitest'
import { routeRowsTransition, type RouteRowsState } from '../../src/renderer/components/providers/modelRouteState'
import { setupFilesFrom } from '../../src/renderer/components/providers/AddProviderDialog'
import type { ModelRouteView } from '../../src/shared/harness/modelRoute'

const OFFER: ModelRouteView = { kind: 'chatgpt', offer: { table: 'mine', name: 'Mine', baseUrl: 'https://llm.example.com/v1', host: 'llm.example.com' } }
const RUNNING: ModelRouteView = { kind: 'custom', table: 'mine', name: 'Mine', host: 'llm.example.com' }
// The router's `computer_outdated`, as the window gets it: the preload throws it again with its code and details (`ipcResult`).
const OUTDATED = { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'node-laptop', name: 'Laptop' } }
const shown = (view: ModelRouteView = OFFER): RouteRowsState => ({ kind: 'shown', view, agreement: { kind: 'none' } })

describe("a Codex entry's model provider rows", () => {
  it('show what the computer answered, and a missing route as ChatGPT', () => {
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'read', view: OFFER })).toEqual(shown())
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'read', view: null })).toEqual(shown({ kind: 'chatgpt' }))
  })

  it('name a computer too old to answer, apart from any other failed read', () => {
    expect(routeRowsTransition({ kind: 'reading' }, { kind: 'readFailed', error: OUTDATED })).toEqual({ kind: 'outdated', computer: 'Laptop' })
    expect(routeRowsTransition(shown(), { kind: 'readFailed', error: new Error('Laptop is offline.') })).toEqual({ kind: 'unreadable', message: 'Laptop is offline.' })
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
