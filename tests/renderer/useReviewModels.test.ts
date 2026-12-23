// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markReviewLimited, resetReviewTargetsForTest, useReviewModels } from '../../src/renderer/lib/modelReviewTargets'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { model, snapshot } from '../providerSnapshotFixture'

/**
 * The model list a mounted picker reads (issue #3456) changes by itself when it should: an account at a usage limit
 * comes back when the limit ends, with nothing else happening, and a thread moving to a model ranks it as recent.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SNAPSHOTS = [
  snapshot({ instanceId: 'claude', models: { entries: [model('claude-opus-5-5', { label: 'Claude Opus 5.5' }), model('claude-sonnet-5-5', { label: 'Claude Sonnet 5.5' })], source: 'live' } })
]
vi.mock('../../src/renderer/lib/providerSnapshots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/lib/providerSnapshots')>()),
  useProviderSnapshots: () => ({ snapshots: SNAPSHOTS })
}))

let host: HTMLDivElement
let root: Root
let shown: string[] = []
function Probe() {
  shown = useReviewModels().map((entry) => `${entry.label}:${entry.rank}:${entry.defaultAccount.status}`)
  return null
}

const NOW = Date.parse('2026-12-19T10:00:00Z')
const thread = (id: string, modelId: string, updatedAt: string) => ({ id, modelOverride: { instanceId: 'claude', model: modelId }, updatedAt }) as never

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  resetReviewTargetsForTest()
  useAppStore.setState({ threads: [thread('t1', 'claude-opus-5-5', '2026-12-19T09:00:00Z')] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(Probe)))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState({ threads: [] })
  vi.useRealTimers()
})

describe('useReviewModels', () => {
  it('brings a limited account back when its limit ends, with no other event', () => {
    act(() => markReviewLimited('claude', 'claude-opus-5-5', NOW + 60_000, 'At its usage limit'))
    expect(shown[0]).toBe('Claude Opus 5.5:recent:limited')
    act(() => vi.advanceTimersByTime(61_000))
    expect(shown[0]).toBe('Claude Opus 5.5:recent:ready')
  })

  it('ranks a model as recent once an existing thread moves to it', () => {
    expect(shown).toEqual(['Claude Opus 5.5:recent:ready', 'Claude Sonnet 5.5:catalog:ready'])
    act(() => useAppStore.setState({ threads: [thread('t1', 'claude-sonnet-5-5', '2026-12-19T09:30:00Z')] }))
    expect(shown[0]).toBe('Claude Sonnet 5.5:recent:ready')
  })
})
