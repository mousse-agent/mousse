/** How many idle tabs (neither a bot's, nor on screen in its thread, nor busy) keep their page loaded, the most recently used first. */
export const RECENT_BROWSER_TABS_KEPT = 12

/**
 * How long a page stays after its tab stops being loaded or closes: a tab that comes back within it (the panel mounting
 * again, a thread switched away and back, the window's tabs read again) keeps its page instead of loading it anew.
 */
export const BROWSER_TAB_UNLOAD_GRACE_MS = 1_500

/** Which Browser tabs have a live page. A tab without one shows the same in the tab strip and loads when shown. */
export interface LoadedBrowserTabs {
  /** Tab ids, the most recently used first. */
  readonly recent: readonly string[]
  /** Tabs whose page is loaded. */
  readonly loaded: ReadonlySet<string>
}

export interface LoadedBrowserTabsInput {
  /** Every open tab, in every thread, in the order they were opened. */
  readonly tabIds: readonly string[]
  /** The current thread's tab: the one on screen while the browser shows. */
  readonly activeTabId?: string
  /** The browser is on screen. */
  readonly shown: boolean
  /** Tabs opened since the window started. One counts as used when it opens, so it loads even out of sight. */
  readonly openedThisSession: ReadonlySet<string>
  /** Tabs an agent drives or that play media: they stay loaded however long ago they were used. */
  readonly busy: ReadonlySet<string>
  /** Bots' tabs: always loaded, even after the window reloads with the browser out of sight, so a bot finds its page. */
  readonly pinned?: ReadonlySet<string>
}

export const NO_LOADED_BROWSER_TABS: LoadedBrowserTabs = { recent: [], loaded: new Set() }

/**
 * Keeps loaded every bot's tab, the current thread's tab (shown or not, and after the window reloads), busy tabs, and
 * the twelve idle tabs used most recently; every other tab unloads. Another idle tab restored from an earlier session
 * loads the first time it is shown, and an unloaded idle tab loads again only when shown, opened or busy. Applying it
 * twice to the same input changes nothing, so a render may run it again.
 */
export function nextLoadedBrowserTabs(previous: LoadedBrowserTabs, input: LoadedBrowserTabsInput): LoadedBrowserTabs {
  const open = new Set(input.tabIds)
  const known = previous.recent.filter((id) => open.has(id))
  const knownSet = new Set(known)
  const opened = input.tabIds.filter((id) => input.openedThisSession.has(id) && !knownSet.has(id)).reverse()
  let recent = [...opened, ...known]
  const active = input.activeTabId && open.has(input.activeTabId) ? input.activeTabId : undefined
  if (active && input.shown) recent = [active, ...recent.filter((id) => id !== active)]

  const loaded = new Set<string>()
  const exempt = new Set<string>()
  if (active) exempt.add(active)
  for (const id of input.pinned ?? []) if (open.has(id)) exempt.add(id)
  for (const id of input.busy) if (open.has(id)) exempt.add(id)
  for (const id of exempt) loaded.add(id)
  // A hidden tab that already unloaded stays so when closing other tabs frees a place: nothing reloads out of sight.
  const fresh = new Set(opened)
  for (const id of recent.filter((id) => !exempt.has(id)).slice(0, RECENT_BROWSER_TABS_KEPT)) {
    if (previous.loaded.has(id) || fresh.has(id)) loaded.add(id)
  }
  return { recent, loaded }
}

/** A tab whose page is drawn: `leftAt` is when it stopped being loaded (or closed), while its grace runs. */
export interface RenderedBrowserTab<T> {
  readonly tab: T
  readonly leftAt?: number
}

/**
 * The tabs whose pages are drawn, in a fixed order: the loaded tabs, and for `graceMs` each tab that stopped being
 * loaded or closed (with the last state it had). A tab drawn before keeps its place, and a new one comes last, so no
 * page moves in the document (moving a `<webview>` reloads it). `nextExpiry`: when the next grace ends, to draw again then.
 * A tab `goesAtOnce` names gets no grace: an incognito chat's closed tab, whose session main is clearing.
 */
export function nextRenderedBrowserTabs<T extends { readonly id: string }>(
  previous: readonly RenderedBrowserTab<T>[],
  loadedTabs: readonly T[],
  now: number,
  graceMs = BROWSER_TAB_UNLOAD_GRACE_MS,
  goesAtOnce?: (tab: T) => boolean
): { rendered: RenderedBrowserTab<T>[]; nextExpiry?: number } {
  const loadedById = new Map(loadedTabs.map((tab) => [tab.id, tab]))
  const rendered: RenderedBrowserTab<T>[] = []
  let nextExpiry: number | undefined
  for (const entry of previous) {
    const tab = loadedById.get(entry.tab.id)
    if (tab) {
      rendered.push({ tab })
      loadedById.delete(tab.id)
      continue
    }
    if (goesAtOnce?.(entry.tab)) continue
    const leftAt = entry.leftAt ?? now
    const expiry = leftAt + graceMs
    if (expiry <= now) continue
    rendered.push({ tab: entry.tab, leftAt })
    nextExpiry = nextExpiry === undefined ? expiry : Math.min(nextExpiry, expiry)
  }
  for (const tab of loadedById.values()) rendered.push({ tab })
  return { rendered, ...(nextExpiry !== undefined ? { nextExpiry } : {}) }
}
