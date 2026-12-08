import { describe, expect, it } from 'vitest'
import { EMPTY_NEW_THREAD_PICKS, newThreadPickFor, readNewThreadPicks, withNewThreadPick } from '../../src/renderer/lib/newThreadPicks'

const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
const sonnet = { ...opus, model: 'sonnet' }

describe('what a new chat starts with from the last picks', () => {
  const here = withNewThreadPick(EMPTY_NEW_THREAD_PICKS, undefined, { permissionMode: 'full', model: opus })
  const both = withNewThreadPick(here, 'mac', { model: sonnet })

  it.each([
    ['this computer: its own picks', both, undefined, { permissionMode: 'full', model: opus }],
    ['another computer: its own model, and the latest mode picked anywhere', both, 'mac', { permissionMode: 'full', model: sonnet }],
    ['a computer nothing was picked for: the latest picks anywhere', both, 'studio', { permissionMode: 'full', model: sonnet }],
    ['nothing picked yet: nothing', EMPTY_NEW_THREAD_PICKS, 'mac', {}]
  ] as const)('%s', (_label, saved, node, expected) => {
    expect(newThreadPickFor(saved, node)).toEqual(expected)
  })

  it('a later pick of one field keeps the other', () => {
    const next = withNewThreadPick(both, undefined, { permissionMode: 'ask' })
    expect(newThreadPickFor(next, undefined)).toEqual({ permissionMode: 'ask', model: opus })
  })

  it('reads saved picks back, dropping anything malformed', () => {
    expect(readNewThreadPicks(JSON.parse(JSON.stringify(both)))).toEqual(both)
    expect(readNewThreadPicks(null)).toEqual(EMPTY_NEW_THREAD_PICKS)
    expect(readNewThreadPicks({ byComputer: { mac: { permissionMode: 'everything', model: { model: 7 } } }, latest: 'x' }))
      .toEqual({ byComputer: { mac: {} }, latest: {} })
  })
})
