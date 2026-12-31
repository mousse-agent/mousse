import type { CSSProperties } from 'react'
import type { UsageGroup } from '../../../shared/storage'
import { formatShare } from '../../lib/storageUsage'

export function sliceColor(group: UsageGroup, index: number): string {
  const other = group.kind === 'other' || (group.kind === undefined && !group.id)
  return other ? 'var(--text-secondary)' : `var(--hue-${(index % 6) + 1})`
}

interface Rect { left: number; top: number; width: number; height: number }

/** Split the longer side near half the bytes, keeping neighbouring groups together. Coordinates are percentages. */
export function tileRects(groups: readonly UsageGroup[]): Rect[] {
  const tiles: Rect[] = []
  function split(start: number, end: number, total: number, rect: Rect) {
    if (end - start <= 1) { tiles.push(rect); return }
    let mid = start + 1
    let bytes = groups[start]!.bytes
    while (mid < end - 1 && 2 * bytes + groups[mid]!.bytes < total) bytes += groups[mid++]!.bytes
    const fraction = bytes / total
    // The chart is roughly four times wider than it is tall.
    if (rect.width * 4 > rect.height) {
      const width = rect.width * fraction
      split(start, mid, bytes, { ...rect, width })
      split(mid, end, total - bytes, { ...rect, left: rect.left + width, width: rect.width - width })
    } else {
      const height = rect.height * fraction
      split(start, mid, bytes, { ...rect, height })
      split(mid, end, total - bytes, { ...rect, top: rect.top + height, height: rect.height - height })
    }
  }
  if (groups.length) split(0, groups.length, groups.reduce((sum, group) => sum + group.bytes, 0), { left: 0, top: 0, width: 100, height: 100 })
  return tiles
}

export function StorageTreemap({ groups }: { groups: readonly UsageGroup[] }) {
  const entries = groups.map((group, index) => ({ group, color: sliceColor(group, index) })).filter(({ group }) => group.bytes > 0)
  if (!entries.length) return null
  const rects = tileRects(entries.map(({ group }) => group))
  return <div className="storage-map" aria-hidden="true" data-testid="storage-map">
    {entries.map(({ group, color }, index) => {
      const { left, top, width, height } = rects[index]!
      const share = formatShare(group.share)
      return <div key={group.key} className="storage-tile" data-testid="storage-tile" data-key={group.key}
        title={`${group.label} · ${share}`}
        style={{ '--tile': color, left: left + '%', top: top + '%', width: width + '%', height: height + '%' } as CSSProperties}>
        <div><strong>{group.label}</strong><span>{share}</span></div>
      </div>
    })}
  </div>
}
