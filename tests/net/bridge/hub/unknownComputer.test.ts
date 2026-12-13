/**
 * `mousse-cli bridge <command> <id>` with an id this computer has never heard of says the computer is unknown here,
 * not that a delegation is invalid or expired. Pairing ids are each computer's own, so an id copied from another
 * computer's `bridge nodes` is the usual way to get one. A real delegation problem keeps `bad_delegation`.
 */
import { afterEach, expect, it } from 'vitest'
import { newId } from '../../../../src/shared/net'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { bridgeCliFailure } from '../../../../src/cli/commands/bridge'
import { fixture, cleanup } from './fixture'
afterEach(cleanup)

const YEAR = 365 * 24 * 60 * 60_000

it.each([
  // Input: whose id, and when.
  ['an id this computer never heard of', 'unknown', 0, 'unknown_computer'],
  ['a computer on the roster whose delegation has expired', 'target', 20 * YEAR, 'bad_delegation']
] as const)('%s answers %s', async (_label, who, skew, code) => {
  const f = await fixture(undefined, undefined, { clock: { now: () => Date.now() + skew } })
  await f.connect()
  const target = who === 'unknown' ? newId('node') : f.targetNode
  const error = await executeBridgeHubLocal(f.hub(), 'bridge.hub.projects', { target }).then(
    () => undefined,
    (cause: unknown) => cause
  )
  expect(error).toMatchObject({ code })
  // What the command line prints.
  const printed = bridgeCliFailure(error)
  expect(printed.code).toBe(code)
  if (code === 'unknown_computer') expect(printed.error).toContain('mousse-cli bridge nodes')
  else expect(printed.error).not.toContain('bridge nodes')
})
