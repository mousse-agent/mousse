import { useMemo, useRef } from 'react'

type Sections<T> = Readonly<Record<string, readonly T[]>>

/** Each section's row ids, in order. */
export function sectionIds<T extends { id: string }>(sections: Sections<T>): Record<string, string[]> {
  const ids: Record<string, string[]> = {}
  for (const [key, rows] of Object.entries(sections)) ids[key] = rows.map((row) => row.id)
  return ids
}

/**
 * The sections in the order `held` kept, with the rows as they are now: a row stays in the section and place it had
 * (a row that is gone is left out), and a row `held` never had comes at the end of the section it is in now.
 */
export function holdSections<T extends { id: string }>(current: Sections<T>, held: Readonly<Record<string, readonly string[]>>): Record<string, T[]> {
  const byId = new Map<string, T>()
  for (const rows of Object.values(current)) for (const row of rows) byId.set(row.id, row)
  const kept = new Set<string>()
  const out: Record<string, T[]> = {}
  for (const key of Object.keys(current)) {
    out[key] = []
    for (const id of held[key] ?? []) {
      const row = byId.get(id)
      if (row && !kept.has(id)) {
        kept.add(id)
        out[key].push(row)
      }
    }
  }
  for (const [key, rows] of Object.entries(current)) for (const row of rows) if (!kept.has(row.id)) out[key]!.push(row)
  return out
}

/**
 * The sidebar's rows do not move while the pointer is over it (`holding`): the order from when it came in is kept,
 * with each row's current state, and the moves held meanwhile are made when it leaves. A new `epoch` (the person
 * clicked, dropped or typed there) lets their change through at once.
 */
export function useHeldSections<T extends { id: string }, S extends Sections<T>>(current: S, holding: boolean, epoch = 0): S {
  const snapshot = useRef<Record<string, string[]> | null>(null)
  const heldEpoch = useRef(epoch)
  // Something the person did (a click, a drop, a key): their own change shows at once, and the hold starts again.
  if (!holding || heldEpoch.current !== epoch) snapshot.current = null
  heldEpoch.current = epoch
  if (holding) snapshot.current ??= sectionIds(current)
  const held = snapshot.current
  return useMemo(() => (held ? (holdSections(current, held) as unknown as S) : current), [current, held])
}
