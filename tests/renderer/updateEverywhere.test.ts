// @vitest-environment jsdom
/**
 * Update everywhere, as the person uses it: the update button's list shows the version once with what it brings, then
 * this computer and each other one with the version it runs and how it updates or why it can't, and one "Update
 * everywhere…"; the confirmation says what happens
 * on each computer, the skipped ones with their reason, and the turns that will stop; "Update N computers" confirms
 * with the turns it showed; the results stay in the list with a retry on a failed row until dismissed.
 * The window talks to its service only through the bridge, stubbed here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../../src/shared/updates'
import type { Rollout, RolloutRow } from '../../src/shared/updateRollout'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { DownloadsIndicator } = await import('../../src/renderer/components/downloads/DownloadsIndicator')
const { applyUpdateState, receiveComputers, resetDownloadsStore, useDownloadsStore } = await import('../../src/renderer/stores/downloadsStore')
const { useUpdateStore } = await import('../../src/renderer/stores/updateStore')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
const { resetRolloutStore, readRollout } = await import('../../src/renderer/lib/updateRollout')
type Device = import('../../src/renderer/lib/netDevices').Device

const appState: UpdateState = { phase: 'downloaded', currentVersion: '0.9.2', availableVersion: '0.9.4', channel: 'stable', releaseNotes: [], omittedReleaseCount: 0 }
const laptop: Device = {
  node: 'laptop' as Device['node'], name: 'Laptop', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false,
  state: 'open', version: '0.9.3', update: { channel: 'stable', self: true, requests: true }
}
const normalPlan: RolloutRow[] = [
  { node: 'self', name: 'Studio', via: 'self', from: '0.9.2', phase: 'ready' },
  { node: 'laptop', name: 'Laptop', via: 'request', from: '0.9.3', phase: 'ready' },
  { node: 'desk', name: 'Desk', via: 'manual', from: '0.9.1', phase: 'manual', error: "Mousse isn't open there" }
]

let planRows: RolloutRow[] = normalPlan
let current: Rollout | null = null
let changed: ((change: { profileId?: string }) => void) | undefined
const calls: Array<[string, any]> = []
const request = vi.fn(async (method: string, params: any) => {
  calls.push([method, params])
  switch (method) {
    case 'updates.rollout.get':
      return { rollout: current, ...(params?.version ? { plan: planRows } : {}) }
    case 'updates.rollout.start':
      current = {
        id: 'r1', version: params.version, startedAt: 1, step: 'preparing',
        rows: planRows.map((row) => {
          if (row.node === 'self') return { ...row, runningTurns: 1 }
          if (row.via === 'request' && row.phase === 'ready') return { ...row, phase: 'downloading', percent: 40, runningTurns: 2 }
          return row
        })
      }
      return { rollout: current }
    case 'updates.rollout.confirm':
      current = { ...current!, confirmedAt: 2, step: 'installing' }
      return { rollout: current }
    case 'updates.rollout.cancel':
      current = null
      return { rollout: null }
    case 'updates.rollout.retry':
      return { rollout: current }
    case 'updates.rollout.dismiss':
      current = null
      return { rollout: null }
    default:
      return {}
  }
})

let root: Root
let host: HTMLElement
beforeEach(() => {
  current = null
  planRows = normalPlan
  calls.length = 0
  window.localStorage.clear()
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    updates: {
      getState: async () => appState,
      onState: () => () => undefined,
      onRolloutChanged: (cb: typeof changed) => {
        changed = cb
        return () => undefined
      }
    }
  }
  resetDownloadsStore()
  resetRolloutStore()
  useUpdateStore.setState(appState, true)
  useDownloadsStore.setState({ entries: applyUpdateState([], appState) })
  useComputersStore.setState({ loaded: true, routed: true, byNode: {}, devices: [laptop] })
  receiveComputers()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  useComputersStore.setState(NO_COMPUTERS)
})

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
  )
const click = async (name: string) => {
  const target = button(name)
  if (!target) throw new Error(`No button "${name}" in: ${document.body.textContent}`)
  await act(async () => target.click())
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]:not(.downloads-popover)')

/** The update list's computers as the person reads them: each version line, then the computers under it. */
function versionGroups(): Array<{ version: string; computers: string[] }> {
  const list = document.querySelector('.downloads-popover [aria-label="Computers"]')
  return [...(list?.children ?? [])].map((group) => ({
    version: group.firstElementChild?.textContent ?? '',
    computers: [...group.querySelectorAll('li')].map((row) => row.textContent ?? '')
  }))
}

describe('Update everywhere', () => {
  it('lists every computer, confirms what happens on each with the turns it showed, and keeps the results until dismissed', async () => {
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
    await click('Restart to update · 1 computer behind')
    // The list asked which computers it would reach.
    expect(calls).toContainEqual(['updates.rollout.get', { version: '0.9.4' }])
    // The version they update to shows once, above them; the computers sit under the version each runs, newest first,
    // with this computer's own status and a reason one can't update on lines of their own.
    expect(document.querySelector('.downloads-popover [aria-label="Update"]')?.textContent).toBe('Mousse v0.9.4')
    expect(versionGroups()).toEqual([
      { version: 'v0.9.3', computers: ['Laptop'] },
      { version: 'v0.9.2', computers: ['This computerReady to installRestart to update'] },
      { version: 'v0.9.1', computers: ["DeskMousse isn't open there"] }
    ])
    // One action for every computer; this computer keeps its own restart on its row.
    expect(button('Update everywhere…')).toBeDefined()
    expect(button('Restart to update')).toBeDefined()

    await click('Update everywhere…')
    // Opening the confirmation starts the downloads; nothing installs yet.
    expect(calls.map(([method]) => method)).toContain('updates.rollout.start')
    expect(calls.map(([method]) => method)).not.toContain('updates.rollout.confirm')
    const confirm = dialog()!
    expect(confirm.querySelector('h3')?.textContent).toBe('Update 2 computers?')
    expect(confirm.textContent?.match(/v0\.9\.4/g)).toHaveLength(1)
    const rows = [...confirm.querySelectorAll('li')].map((row) => row.textContent)
    expect(rows).toEqual([
      'This computerRestarts last',
      'Laptop10-second countdown there',
      "DeskSkipped · Mousse isn't open there"
    ])
    expect(confirm.textContent).toContain('Updating will interrupt 3 running agent turns.')

    await click('Update 2 computers')
    expect(calls.find(([method]) => method === 'updates.rollout.confirm')?.[1]).toEqual({ turns: { self: 1, laptop: 2 } })
    expect(dialog()).toBeNull()

    // The results: the laptop failed; a retry, then Dismiss once everything settled.
    current = {
      ...current!, step: 'done',
      rows: [
        { ...current!.rows[0], phase: 'updated' },
        { ...current!.rows[1], phase: 'failed', error: 'Needs Full control there' },
        current!.rows[2]
      ]
    }
    await act(async () => {
      changed?.({})
      await readRollout()
    })
    expect(document.body.textContent).toContain("1 computer didn't update")
    await click('Restart to update · 1 computer didn\'t update')
    const results = [...document.querySelectorAll('.downloads-rollout li')].map((row) => row.textContent)
    // A failed computer shows why under its name, not only in a tooltip.
    expect(results).toEqual(['This computerUpdated', 'LaptopFailedNeeds Full control there', 'DeskUpdate by hand'])
    await click('Try Laptop again')
    expect(calls).toContainEqual(['updates.rollout.retry', { node: 'laptop' }])
    await click('Dismiss')
    expect(calls.map(([method]) => method)).toContain('updates.rollout.dismiss')
  })

  it('shows what the update brings once, above the computers: the first four changes, the rest on request', async () => {
    const releaseNotes = [
      { version: 'v0.9.4', items: ['a1', 'a2', 'a3', 'a4', 'a5'], totalItems: 5, url: 'https://example.test/0.9.4' },
      { version: 'v0.9.3', items: ['b1', 'b2', 'b3'], totalItems: 3, url: 'https://example.test/0.9.3' }
    ]
    useUpdateStore.setState({ releaseNotes })
    ;(window as unknown as { mousse: { updates: { getState: () => Promise<UpdateState> } } }).mousse.updates.getState = async () => ({ ...appState, releaseNotes })
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
    await click('Restart to update · 1 computer behind')
    const notes = () => document.querySelector(`.downloads-popover [aria-label="Update"] [aria-label="What's changed"]`)!
    const items = () => [...notes().querySelectorAll('li')].map((item) => item.textContent)
    expect(items()).toEqual(['a1', 'a2', 'a3', 'a4'])
    // No row has its own notes.
    expect(button("What's changed")).toBeUndefined()

    await click('Show 4 more')
    expect(items()).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'b3'])
    // The version on top names the newest release; only the older one is headed.
    expect([...notes().querySelectorAll('h4')].map((heading) => heading.textContent)).toEqual(['v0.9.3'])
    await click('Show fewer')
    expect(items()).toHaveLength(4)
  })

  it('offers Update everywhere when only this computer needs an update and the laptop is offline', async () => {
    planRows = [
      normalPlan[0],
      { ...normalPlan[1], from: '0.9.1', phase: 'offline', error: 'Offline' }
    ]
    useComputersStore.setState({
      devices: [
        { ...laptop, version: '0.9.1', state: 'closed', update: { channel: 'stable', self: false, reason: "Can't update itself" } },
        { ...laptop, node: 'mac' as Device['node'], name: 'Mac', version: '0.9.4' }
      ]
    })
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
    await click('Restart to update')
    await click('Update everywhere…')
    expect(dialog()?.querySelector('h3')?.textContent).toBe('Update 1 computer?')
    expect(dialog()?.textContent).toContain('Skipped · offline')
    expect(button('Update 1 computer')?.disabled).toBe(false)
    await click('Update 1 computer')
    expect(calls.find(([method]) => method === 'updates.rollout.confirm')?.[1]).toMatchObject({ turns: { self: 1 } })
  })

  it('cancelling the confirmation drops the downloads it started', async () => {
    await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
    await click('Restart to update · 1 computer behind')
    await click('Update everywhere…')
    await click('Close')
    expect(calls.map(([method]) => method)).toContain('updates.rollout.cancel')
    expect(calls.map(([method]) => method)).not.toContain('updates.rollout.confirm')
  })

  it('shows remaining manual rows honestly, lingers and dismisses once all are updated, and never lets an older rollout hide a new release', async () => {
    vi.useFakeTimers()
    try {
      const { DOWNLOAD_LINGER_MS } = await import('../../src/renderer/stores/downloadsStore')
      current = {
        id: 'r2', version: '0.9.4', startedAt: 1, confirmedAt: 2, step: 'done',
        rows: [
          { node: 'self', name: 'Studio', via: 'self', from: '0.9.2', phase: 'updated' },
          { node: 'laptop', name: 'Laptop', via: 'request', from: '0.9.3', phase: 'updated' },
          { node: 'desk', name: 'Desk', via: 'manual', from: '0.9.1', phase: 'manual', error: "Mousse isn't open there" }
        ]
      }
      await act(async () => root.render(createElement(DownloadsIndicator, { variant: 'nav' })))
      await act(async () => { await readRollout() })
      // Not a misleading green "2 computers updated" while Desk still needs a manual update.
      expect(document.body.textContent).toContain('2 updated · 1 by hand')
      await vi.advanceTimersByTimeAsync(DOWNLOAD_LINGER_MS * 2)
      expect(calls.map(([method]) => method)).not.toContain('updates.rollout.dismiss')

      // Desk updates by hand: all rows are updated, so it lingers and then dismisses permanently.
      current = {
        ...current,
        rows: [...current.rows.slice(0, 2), { ...current.rows[2], phase: 'updated', error: undefined }]
      }
      await act(async () => { await readRollout() })
      expect(document.body.textContent).toContain('3 computers updated')
      await vi.advanceTimersByTimeAsync(DOWNLOAD_LINGER_MS)
      expect(calls.map(([method]) => method)).toContain('updates.rollout.dismiss')

      // A stale done rollout for an older version does not hide computers behind for a newer release.
      current = {
        id: 'r-old', version: '0.9.3', startedAt: 1, confirmedAt: 2, step: 'done',
        rows: [
          { node: 'self', name: 'Studio', via: 'self', from: '0.9.2', phase: 'updated' },
          { node: 'desk', name: 'Desk', via: 'manual', from: '0.9.1', phase: 'manual' }
        ]
      }
      await act(async () => { await readRollout() })
      expect(document.body.textContent).toContain('1 computer behind')
    } finally {
      vi.useRealTimers()
    }
  })
})
