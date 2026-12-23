import type { DeviceView } from './deviceView'

/** What the page asks this owner about one device. A device can have more than one. */
export type DeviceIssue =
  /** Nothing connects until someone does the one thing `view.fix` says. */
  | { kind: 'fix' }
  /** Every way to it is off. */
  | { kind: 'no_way' }
  /** Its link is only half there, or its clock or SSH sign-in needs the owner; `view.line` says which. */
  | { kind: 'broken' }
  /** One way needs the owner while another carries the connection. */
  | { kind: 'way'; way: string; why: string }
  /** Paired again, it may do less here than before, and nobody was asked. */
  | { kind: 'less' }
  /** The Mousse ID linked it and this owner hasn't said it's theirs. */
  | { kind: 'new' }
  /** Another device here has its name and is newer: this one may be what is left of it from before. */
  | { kind: 'old_copy' }
  | { kind: 'stale' }

/** The lower, the higher up the list. What asks this owner to let something in (0) comes from elsewhere. */
export const ISSUE_ORDER: Readonly<Record<DeviceIssue['kind'], 1 | 2 | 3>> = Object.freeze({
  fix: 1,
  no_way: 1,
  broken: 1,
  way: 2,
  less: 2,
  new: 2,
  old_copy: 2,
  stale: 3
})

/**
 * What this owner should know or decide about one device. Only things a person can act on: a device that is merely
 * offline, or a way that didn't answer while another one works, is never listed.
 */
export function deviceIssues(
  view: DeviceView,
  { isNew, kept, oldCopy = false }: { isNew: boolean; kept: boolean; oldCopy?: boolean }
): DeviceIssue[] {
  if (view.state?.kind === 'removing') return []
  // What is left of a device from before is only in the way: nothing else about it matters.
  if (oldCopy && !kept) return [{ kind: 'old_copy' }]
  if (view.fix) return [{ kind: 'fix' }]
  const issues: DeviceIssue[] = []
  if (view.state?.kind === 'no_way') issues.push({ kind: 'no_way' })
  else if (view.line.tone === 'warn') issues.push({ kind: 'broken' })
  else if (view.stale && !kept) issues.push({ kind: 'stale' })
  // Only its owner can put an SSH sign-in right: every other way that fails is tried again by itself.
  if (view.online)
    for (const way of view.ways)
      if (way.way === 'ssh' && way.state === 'failed') issues.push({ kind: 'way', way: way.name, why: way.why ?? 'It couldn’t connect' })
  if (view.engine?.hadAccess) issues.push({ kind: 'less' })
  if (isNew) issues.push({ kind: 'new' })
  return issues
}

/** How long a device of the same name must be away before it counts as what is left of the newer one. */
const OLD_COPY_MS = 24 * 60 * 60 * 1000

/**
 * The devices that look like an earlier copy of another one here: the same name and kind, away for a day or more, while
 * the other was here since. A device that lost its keys comes back as a new one, and this is the old one.
 */
export function oldCopies(views: readonly DeviceView[], now: number): Set<string> {
  const seen = (view: DeviceView) => (view.online ? now : (view.lastSeenAt ?? 0))
  const same = (a: DeviceView, b: DeviceView) =>
    a.phone === b.phone && (a.realName ?? a.name).trim().toLowerCase() === (b.realName ?? b.name).trim().toLowerCase()
  return new Set(
    views
      .filter(
        (view) =>
          !view.online &&
          now - seen(view) > OLD_COPY_MS &&
          views.some((other) => other !== view && same(view, other) && now - seen(other) <= OLD_COPY_MS)
      )
      .map((view) => view.node)
  )
}
