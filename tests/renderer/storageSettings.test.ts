import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { STORAGE_POLICY_DEFAULTS, type StorageUsageSnapshot } from '../../src/shared/storage'
import { tileRects } from '../../src/renderer/components/storage/StorageTreemap'
import { StoragePolicyRows } from '../../src/renderer/components/storage/StoragePolicyRows'
import { StorageUsageView } from '../../src/renderer/components/storage/StorageUsageSection'
import { SELF_MACHINE, offlineUsage, type MachineUsage } from '../../src/renderer/lib/storageUsage'
import { totalLine } from '../../src/renderer/lib/storageWorktrees'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()
const noop = () => undefined
/** The opening tag that carries a test id or an id, so attribute order never matters. */
const tagOf = (html: string, testId: string) => html.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? ''

const rows = (patch: Partial<ComponentProps<typeof StoragePolicyRows>> = {}) => renderToStaticMarkup(createElement(StoragePolicyRows, {
  policy: STORAGE_POLICY_DEFAULTS, storagePaused: false, busy: false, onPolicy: noop, onResumeStorage: noop, ...patch
}))

const snapshot = (patch: Partial<StorageUsageSnapshot> = {}): StorageUsageSnapshot => ({
  measuredAt: new Date(Date.now() - 5 * 60_000).toISOString(), durationMs: 20, partial: false,
  entries: [
    { kind: 'worktrees', projectId: 'p1', threadId: 't1', bytes: 600 * 1024 ** 2, files: 10 },
    { kind: 'threads', projectId: 'p1', threadId: 't1', bytes: 100 * 1024 ** 2, files: 10 },
    { kind: 'browser', projectId: 'p2', bytes: 200 * 1024 ** 2, files: 10 },
    { kind: 'logs', bytes: 100 * 1024 ** 2, files: 10 }
  ],
  names: { projects: { p1: 'Mousse', p2: 'Website' }, threads: { t1: 'Fix storage' } }, ...patch
})
const usageView = (results: MachineUsage[] | undefined, patch: Partial<ComponentProps<typeof StorageUsageView>> = {}) => renderToStaticMarkup(createElement(StorageUsageView, {
  machines: [], machine: 'self', by: 'project', results, loading: false, sort: { key: 'size', direction: 'desc' }, now: Date.now(),
  canOpen: () => true, onMachine: noop, onBy: noop, onRefresh: noop, onSort: noop, onOpen: noop, ...patch
}))
const ready = (value: StorageUsageSnapshot): MachineUsage => ({ machine: SELF_MACHINE, status: 'ready', snapshot: value })

describe('disk usage view', () => {
  it('lists the browser\'s cache and Other\'s parts under their kind, the parts adding up to it, with logs among Other\'s parts', () => {
    const MB = 1024 ** 2
    const parts = snapshot({ entries: [
      { kind: 'threads', threadId: 't1', bytes: 100 * MB, files: 1 },
      { kind: 'browser', part: 'cache', bytes: 30 * MB, files: 1 },
      { kind: 'browser', part: 'site-data', bytes: 50 * MB, files: 1 },
      { kind: 'other', part: 'tools', bytes: 400 * MB, files: 1 },
      { kind: 'other', part: 'bot-files', bytes: 200 * MB, files: 1 },
      { kind: 'other', part: 'run-database', bytes: 60 * MB, files: 1 },
      { kind: 'other', part: 'search-index', bytes: 30 * MB, files: 1 },
      { kind: 'logs', bytes: 10 * MB, files: 1 },
      { kind: 'other', bytes: 20 * MB, files: 1 }
    ] })
    const html = usageView([ready(parts)], { by: 'kind', onClearBrowserCache: noop })
    const kinds = [...html.matchAll(/data-testid="storage-usage-row" data-key="([^"]+)" data-bytes="(\d+)"/g)].map((match) => [match[1], Number(match[2])])
    // Four kinds in the chart and the table: logs are part of Other.
    expect(kinds).toEqual([['threads', 100 * MB], ['browser', 80 * MB], ['other', 720 * MB]])
    expect([...html.matchAll(/data-testid="storage-tile"/g)]).toHaveLength(3)
    const rows = [...html.matchAll(/data-testid="storage-usage-part" data-key="([^"]+)" data-bytes="(\d+)"[\s\S]*?<\/tr>/g)].map(([row, key, bytes]) => ({ key, bytes: Number(bytes), label: text(row).split(' ')[0] }))
    expect(rows.map((row) => row.key)).toEqual(['browser:site-data', 'browser:cache', 'other:tools', 'other:bot-files', 'other:run-database', 'other:search-index', 'other:logs', 'other:rest'])
    expect(rows.filter((row) => row.key.startsWith('browser:')).reduce((sum, row) => sum + row.bytes, 0)).toBe(80 * MB)
    expect(rows.filter((row) => row.key.startsWith('other:')).reduce((sum, row) => sum + row.bytes, 0)).toBe(720 * MB)
    expect(text(html)).toContain("Agent tools' data")
    expect(text(html)).toContain('Everything else')
    // The clear is on the cache's row, and only where this computer's browser can be cleared.
    expect(tagOf(html, 'storage-clear-browser-cache')).toContain('aria-label="Clear browser cache"')
    expect(usageView([ready(parts)], { by: 'kind' })).not.toContain('storage-clear-browser-cache')
    expect(usageView([ready(parts)], { by: 'project', onClearBrowserCache: noop })).not.toContain('storage-usage-part')
  })

  it('lists the files in threads under Threads, with the removal and its size only where something can be removed', () => {
    const MB = 1024 ** 2
    const files = snapshot({ entries: [{ kind: 'threads', bytes: 60 * MB, files: 1 }, { kind: 'threads', part: 'thread-files', bytes: 40 * MB, files: 1 }] })
    const html = usageView([ready(files)], { by: 'kind', archivedFileBytes: 18 * MB, onRemoveArchivedFiles: noop })
    const parts = [...html.matchAll(/<tr[^>]*data-testid="storage-usage-part"[\s\S]*?<\/tr>/g)].map(([row]) => text(row))
    expect(parts).toEqual(['Files in threads Remove from archived threads… 18.0 MB 40.0 MB 40%'])
    expect(usageView([ready(files)], { by: 'kind', archivedFileBytes: 0, onRemoveArchivedFiles: noop })).not.toContain('storage-remove-archived-files')
    expect(usageView([ready(files)], { by: 'kind' })).not.toContain('storage-remove-archived-files')
  })

  it('draws one tile and one table row per group, shows the total once, and has no separate legend', () => {
    const html = usageView([ready(snapshot())])
    const tiles = [...html.matchAll(/data-testid="storage-tile"[^>]*data-key="([^"]+)"/g)].map((match) => match[1])
    const bodies = [...html.matchAll(/data-testid="storage-usage-row" data-key="([^"]+)" data-bytes="(\d+)"/g)].map((match) => [match[1], Number(match[2])] as const)
    expect(tiles).toEqual(['self:p1', 'self:p2', 'self:\u0000other'])
    expect(bodies.map(([key]) => key).sort()).toEqual([...tiles].sort())
    expect(Object.fromEntries(bodies)).toEqual({ 'self:p1': 700 * 1024 ** 2, 'self:p2': 200 * 1024 ** 2, 'self:\u0000other': 100 * 1024 ** 2 })
    expect(html).not.toMatch(/storage-legend/)
    expect(html.match(/data-testid="storage-usage-total"/g)).toHaveLength(1)
    const page = text(html)
    expect(page).toContain('Mousse')
    expect(page).toContain('700.0 MB')
    expect(page).toContain('70%')
    expect(page).toContain('1000.0 MB in total')
    expect(page).toContain('Measured 5m ago')
  })

  it('keeps the numbers in a sortable table with a caption', () => {
    const html = usageView([ready(snapshot())])
    expect(html).toContain('<caption class="sr-only">Disk usage by project</caption>')
    expect(html).toContain('aria-sort="descending"')
    for (const key of ['name', 'size', 'share']) expect(html).toContain(`data-testid="storage-sort-${key}"`)
    expect(usageView([ready(snapshot())], { by: 'thread' })).toContain('Disk usage by thread')
  })

  it('puts the map below the total and the grouping, above the table', () => {
    const html = usageView([ready(snapshot())])
    const toolbar = html.slice(html.indexOf('class="storage-usage-toolbar"'), html.indexOf('data-testid="storage-usage-table"'))
    expect(toolbar.indexOf('data-testid="storage-map"')).toBeGreaterThan(-1)
    expect(toolbar.indexOf('data-testid="storage-map"')).toBeGreaterThan(toolbar.indexOf('data-testid="storage-usage-total"'))
    expect(toolbar).toContain('data-testid="storage-groupby-select"')
    expect(tagOf(html, 'storage-groupby-select')).toContain('aria-label="Group by"')
  })

  it('gives each row a swatch in its slice colour, whatever the sort', () => {
    for (const sort of [{ key: 'size', direction: 'desc' }, { key: 'name', direction: 'asc' }, { key: 'size', direction: 'asc' }] as const) {
      const html = usageView([ready(snapshot())], { sort })
      const slices = new Map([...html.matchAll(/<div[^>]*data-testid="storage-tile"[^>]*>/g)].map(([tag]) => [tag.match(/data-key="([^"]+)"/)![1], tag.match(/--tile:([^;]+);/)![1]]))
      const rows = [...html.matchAll(/data-testid="storage-usage-row" data-key="([^"]+)"[\s\S]*?<\/tr>/g)].map(([row, key]) => {
        const swatch = row.match(/<span[^>]*data-testid="storage-usage-swatch"[^>]*>/)?.[0] ?? ''
        return [key, swatch.match(/background:([^;"]+)/)?.[1]] as const
      })
      expect(rows).toHaveLength(3)
      for (const [key, color] of rows) expect(color).toBe(slices.get(key!))
      expect(new Set(slices.values())).toEqual(new Set(['var(--hue-1)', 'var(--hue-2)', 'var(--text-secondary)']))
    }
  })

  it('divides the map by bytes, including groups stacked in a narrow column', () => {
    const tiles = tileRects([75, 15, 10].map((bytes) => ({ key: String(bytes), label: '', bytes, share: bytes / 100 })))
    expect(tiles.map(({ width, height }) => width * height)).toEqual([7500, 1500, 1000])
    expect(tiles[1]!.left).toBe(75)
    expect(tiles[2]!.left).toBe(75)
    expect(tiles[2]!.top).toBe(60)
  })

  it('hides the chart from assistive tech; the table carries the numbers', () => {
    expect(usageView([ready(snapshot())])).toMatch(/<div[^>]*aria-hidden="true"[^>]*data-testid="storage-map"/)
    expect(usageView([ready(snapshot())])).toMatch(/<span[^>]*class="storage-swatch"[^>]*aria-hidden="true"/)
  })

  it('says partial, estimated, condensed and old, each in words', () => {
    const notesOf = (value: StorageUsageSnapshot, now = Date.now()) => [...usageView([ready(value)], { now }).matchAll(/data-note="(\w+)"/g)].map((match) => match[1])
    expect(notesOf(snapshot())).toEqual([])
    expect(notesOf(snapshot({ partial: true }))).toEqual(['partial'])
    expect(notesOf(snapshot({ condensed: true }))).toEqual(['condensed'])
    expect(notesOf(snapshot({ entries: [{ kind: 'logs', bytes: 5, files: 1, estimated: true }] }))).toEqual(['estimated'])
    expect(notesOf(snapshot({ measuredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }))).toEqual(['stale'])
    const partial = text(usageView([ready(snapshot({ partial: true }))]))
    expect(partial).toContain('Partial: some folders are not measured yet')
    expect(partial).toContain('At least 1000.0 MB in total')
    expect(text(usageView([ready(snapshot({ measuredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }))]))).toContain('Old numbers: measured 3d ago. Refresh to measure again.')
  })

  it('says it is measuring before the first answer, and nothing to show when none answered', () => {
    expect(usageView(undefined)).toContain('data-testid="storage-usage-loading"')
    expect(text(usageView(undefined))).not.toContain('Measuring')
    expect(usageView(undefined)).not.toContain('data-testid="storage-usage-table"')
    expect(usageView(undefined)).not.toContain('data-testid="storage-map"')
    const none = usageView([offlineUsage({ node: 'nod_a', name: 'Laptop' })])
    expect(none).not.toContain('data-testid="storage-usage-table"')
    expect(none).not.toContain('data-testid="storage-map"')
    expect(none).toContain('data-testid="storage-usage-none"')
  })

  it('says one line and nothing else when nothing was measured yet, with refresh ready, and names such a computer beside measured ones', () => {
    const empty: StorageUsageSnapshot = { durationMs: 0, partial: true, entries: [], names: { projects: {}, threads: {} } }
    const html = usageView([ready(empty)])
    expect(text(tagOf(html, 'storage-usage-none') + html.split('data-testid="storage-usage-none">')[1]!.split('</span>')[0])).toBe('Not measured yet')
    for (const shown of ['storage-usage-loading', 'storage-usage-total', 'storage-usage-table', 'storage-map', 'storage-usage-notes', 'storage-measured-at']) expect(html).not.toContain(`data-testid="${shown}"`)
    expect(tagOf(html, 'storage-usage-refresh')).not.toContain('disabled')
    const both = usageView([ready(snapshot()), { machine: { node: 'nod_a', name: 'Laptop' }, status: 'ready', snapshot: empty }], { machine: 'all' })
    expect(text(both)).toContain('Laptop : Not measured yet')
    expect(both).not.toContain('data-testid="storage-usage-none"')
    // The measured computer's own figures and time stand.
    expect(text(both)).toContain('1000.0 MB in total')
    expect(text(both)).toContain('Measured 5m ago')
  })

  it('shows a machine that did not answer as Unavailable with the reason, never as 0', () => {
    const html = usageView([ready(snapshot()), offlineUsage({ node: 'nod_a', name: 'Laptop' }), { machine: { node: 'nod_b', name: 'Server' }, status: 'unavailable', reason: 'Older version or no permission' }], { machine: 'all' })
    const unavailable = text(html.slice(html.indexOf('data-testid="storage-usage-unavailable"')))
    expect(unavailable).toContain('Laptop : Unavailable · Offline')
    expect(unavailable).toContain('Server : Unavailable · Older version or no permission')
    expect(html).not.toMatch(/Laptop[^<]*<\/(td|th)>\s*<td[^>]*>\s*0 B/)
    // The total counts only the machine that answered.
    expect(text(html)).toContain('1000.0 MB in total')
  })

  it('lists one row per machine in the project view and names the machine', () => {
    const laptop: MachineUsage = { machine: { node: 'nod_a', name: 'Laptop' }, status: 'ready', snapshot: snapshot({ entries: [{ kind: 'worktrees', projectId: 'p1', bytes: 50 * 1024 ** 2, files: 1 }], names: { projects: { p1: 'Mousse' }, threads: {} } }) }
    const html = usageView([ready(snapshot()), laptop], { machine: 'all', machines: [{ node: 'nod_a' as never, name: 'Laptop', online: true }] })
    const keys = [...html.matchAll(/data-testid="storage-usage-row" data-key="([^"]+)"/g)].map((match) => match[1])
    expect(keys).toContain('self:p1')
    expect(keys).toContain('nod_a:p1')
    expect(text(html)).toContain('Computer')
    expect(text(html)).toContain('Laptop')
    // The kind view sums across machines and has no machine column.
    const kinds = usageView([ready(snapshot()), laptop], { machine: 'all', by: 'kind', machines: [{ node: 'nod_a' as never, name: 'Laptop', online: true }] })
    expect([...kinds.matchAll(/data-testid="storage-usage-row" data-key="([^"]+)" data-bytes="(\d+)"/g)].find((match) => match[1] === 'worktrees')![2]).toBe(String(650 * 1024 ** 2))
    expect(kinds).not.toContain('data-testid="storage-sort-machine"')
  })

  it('offers the machine dropdown only when there is another machine', () => {
    expect(usageView([ready(snapshot())])).not.toContain('data-testid="storage-machine-select"')
    const html = usageView([ready(snapshot())], { machines: [{ node: 'nod_a' as never, name: 'Laptop', online: true }] })
    expect(html).toContain('data-testid="storage-machine-select"')
    expect(html).toContain('data-testid="storage-groupby-select"')
  })

  it('is an icon button that says, in its label, that it is measuring', () => {
    expect(tagOf(usageView([ready(snapshot())]), 'storage-usage-refresh')).toContain('aria-label="Measure disk usage again"')
    const busy = usageView([ready(snapshot())], { loading: true })
    expect(tagOf(busy, 'storage-usage-refresh')).toContain('disabled')
    expect(tagOf(busy, 'storage-usage-refresh')).toContain('aria-label="Measuring disk usage"')
  })

  it('draws a link only where a row has somewhere to go', () => {
    const html = usageView([ready(snapshot())], { canOpen: (group) => group.id === 'p1' })
    expect(html.match(/class="storage-row-link"/g)).toHaveLength(1)
  })
})

describe('The size of the worktree folders', () => {
  const row = (id: string, bytes?: number, group: 'live' | 'saved' = 'live') => ({ id, label: id, group, reason: '', actions: [], ...(bytes === undefined ? {} : { bytes }) })
  const MB = 1024 ** 2

  it('gives no size before anything is measured, and says "At least" while part of it is not', () => {
    expect(totalLine({ rows: [row('a'), row('b')], totalBytes: 0, cacheBytes: 0 })).toBe('2 folders, not measured yet.')
    expect(totalLine({ rows: [row('a', 3 * MB), row('b')], totalBytes: 3 * MB, cacheBytes: MB })).toBe('At least 3.0 MB in 2 folders, 1.0 MB of it dependencies and builds.')
    expect(totalLine({ rows: [row('a', 3 * MB), row('b', undefined, 'saved')], totalBytes: 3 * MB, cacheBytes: MB })).toBe('3.0 MB in 1 folder, 1.0 MB of it dependencies and builds.')
  })
})
