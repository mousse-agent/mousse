import { describe, expect, it } from 'vitest'
import {
  BROWSER_TAB_UNLOAD_GRACE_MS,
  NO_LOADED_BROWSER_TABS,
  RECENT_BROWSER_TABS_KEPT,
  nextLoadedBrowserTabs,
  nextRenderedBrowserTabs,
  type LoadedBrowserTabs,
  type LoadedBrowserTabsInput,
  type RenderedBrowserTab
} from '../../src/renderer/lib/loadedBrowserTabs'

/** Sixteen tabs, more than the idle tabs kept loaded. */
const tabIds = Array.from({ length: 16 }, (_, index) => `t${index + 1}`)
const input = (patch: Partial<LoadedBrowserTabsInput> = {}): LoadedBrowserTabsInput =>
  ({ tabIds, shown: true, openedThisSession: new Set(), busy: new Set(), ...patch })
/** Shows each tab in turn, as a person clicking through the tab strip. */
const showInTurn = (ids: string[], start: LoadedBrowserTabs = NO_LOADED_BROWSER_TABS, patch: Partial<LoadedBrowserTabsInput> = {}) =>
  ids.reduce((state, activeTabId) => nextLoadedBrowserTabs(state, input({ ...patch, activeTabId })), start)
const loaded = (state: LoadedBrowserTabs) => [...state.loaded].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `t${from + index}`)

describe('which browser tabs keep their page', () => {
  it('keeps about a dozen idle tabs', () => expect(RECENT_BROWSER_TABS_KEPT).toBe(12))

  it.each([
    { case: 'the tab on screen and the twelve used before it', shown: range(1, 16), busy: [], keep: range(4, 16) },
    { case: 'going back to a tab makes it recent again', shown: [...range(1, 15), 't1', 't16'], busy: [], keep: ['t1', ...range(5, 16)] },
    { case: 'a busy tab (agent or media) however old, beside the twelve', shown: range(1, 16), busy: ['t1'], keep: ['t1', ...range(4, 16)] },
    { case: 'a closed tab is forgotten', shown: ['t1', 't2', 't99'], busy: ['t98'], keep: ['t1', 't2'] }
  ])('keeps $case', ({ shown, busy, keep }) => {
    expect(loaded(showInTurn(shown, NO_LOADED_BROWSER_TABS, { busy: new Set(busy) }))).toEqual(keep)
  })

  it("keeps every bot's tab loaded beside the twelve, even one never shown since the window reloaded", () => {
    const pinned = new Set(['t1', 't2'])
    // After a reload with the browser out of sight: the bots' tabs and the thread's tab load, nothing else does.
    const reloaded = nextLoadedBrowserTabs(NO_LOADED_BROWSER_TABS, input({ activeTabId: 't9', shown: false, pinned }))
    expect(loaded(reloaded)).toEqual(['t1', 't2', 't9'])
    // Showing every other tab in turn never unloads a bot's tab, and they take no place among the twelve.
    expect(loaded(showInTurn(range(3, 16), reloaded, { pinned }))).toEqual(['t1', 't2', ...range(4, 16)])
  })

  it("loads the thread's tab after the window reloads with the browser out of sight, and keeps it when the browser hides", () => {
    const hidden = nextLoadedBrowserTabs(NO_LOADED_BROWSER_TABS, input({ activeTabId: 't1', shown: false }))
    expect(loaded(hidden)).toEqual(['t1'])
    const seen = nextLoadedBrowserTabs(hidden, input({ activeTabId: 't1' }))
    expect(loaded(nextLoadedBrowserTabs(seen, input({ activeTabId: 't1', shown: false })))).toEqual(['t1'])
  })

  it('loads a restored idle tab only once it is shown', () => {
    const start = nextLoadedBrowserTabs(NO_LOADED_BROWSER_TABS, input({ activeTabId: 't1' }))
    expect(loaded(start)).toEqual(['t1'])
    expect(loaded(nextLoadedBrowserTabs(start, input({ activeTabId: 't2' })))).toEqual(['t1', 't2'])
  })

  it('loads a tab opened in this session at once, even out of sight, and counts it as used', () => {
    const start = showInTurn(range(1, 12))
    const opened = nextLoadedBrowserTabs(start, input({ activeTabId: 't12', shown: false, openedThisSession: new Set(['t16']) }))
    expect(loaded(opened)).toEqual([...range(1, 12), 't16'])
    // The newly opened tab pushed out the oldest one once another tab is shown.
    expect(loaded(nextLoadedBrowserTabs(opened, input({ activeTabId: 't13', openedThisSession: new Set(['t16']) })))).toEqual([...range(2, 13), 't16'])
  })

  it('reloads no hidden tab when closing others frees a place', () => {
    const state = showInTurn(range(1, 16))
    const closed = nextLoadedBrowserTabs(state, input({ tabIds: ['t1', 't2', ...range(5, 16)], activeTabId: 't16' }))
    expect(loaded(closed)).toEqual(range(5, 16))
  })

  it('gives the same answer when run again on the same input', () => {
    const state = showInTurn(range(1, 15))
    const again = nextLoadedBrowserTabs(state, input({ activeTabId: 't15', openedThisSession: new Set(['t16']), pinned: new Set(['t1']) }))
    expect(nextLoadedBrowserTabs(again, input({ activeTabId: 't15', openedThisSession: new Set(['t16']), pinned: new Set(['t1']) }))).toEqual(again)
  })
})

describe('which pages stay drawn', () => {
  const tab = (id: string, url = `https://${id}.test/`) => ({ id, url })
  const ids = (rendered: readonly RenderedBrowserTab<{ id: string }>[]) => rendered.map((entry) => entry.tab.id)

  it('keeps a tab that stopped being loaded for the grace period, then lets it go', () => {
    const first = nextRenderedBrowserTabs([], [tab('a'), tab('b')], 1_000)
    expect(ids(first.rendered)).toEqual(['a', 'b'])
    expect(first.nextExpiry).toBeUndefined()
    // `b` unloads (or closes): it stays drawn with its last state until the grace ends.
    const left = nextRenderedBrowserTabs(first.rendered, [tab('a')], 1_100)
    expect(ids(left.rendered)).toEqual(['a', 'b'])
    expect(left.nextExpiry).toBe(1_100 + BROWSER_TAB_UNLOAD_GRACE_MS)
    expect(ids(nextRenderedBrowserTabs(left.rendered, [tab('a')], 1_100 + BROWSER_TAB_UNLOAD_GRACE_MS - 1).rendered)).toEqual(['a', 'b'])
    expect(ids(nextRenderedBrowserTabs(left.rendered, [tab('a')], 1_100 + BROWSER_TAB_UNLOAD_GRACE_MS).rendered)).toEqual(['a'])
  })

  it('keeps the same page for a tab that comes back within the grace, with its new state', () => {
    const first = nextRenderedBrowserTabs([], [tab('a'), tab('b')], 0)
    const left = nextRenderedBrowserTabs(first.rendered, [tab('a')], 10)
    const back = nextRenderedBrowserTabs(left.rendered, [tab('a'), tab('b', 'https://b.test/next')], 500)
    expect(back.rendered).toEqual([{ tab: tab('a') }, { tab: tab('b', 'https://b.test/next') }])
    expect(back.nextExpiry).toBeUndefined()
  })

  it('never moves a drawn page: a new tab comes last, whatever its place in the tab strip', () => {
    const first = nextRenderedBrowserTabs([], [tab('b'), tab('c')], 0)
    expect(ids(nextRenderedBrowserTabs(first.rendered, [tab('a'), tab('c'), tab('b')], 1).rendered)).toEqual(['b', 'c', 'a'])
  })

  // An incognito chat's closed tab: main is closing its page and clearing its session, so the window draws it no longer.
  it('lets a tab it is told goes at once go without the grace', () => {
    const first = nextRenderedBrowserTabs([], [tab('a'), tab('b')], 0)
    const left = nextRenderedBrowserTabs(first.rendered, [tab('a')], 10, BROWSER_TAB_UNLOAD_GRACE_MS, (gone) => gone.id === 'b')
    expect(ids(left.rendered)).toEqual(['a'])
    expect(left.nextExpiry).toBeUndefined()
  })
})
