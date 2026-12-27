/**
 * The start of the ID of everyone here who shares a name with somebody else, to tell them apart. Names that read the same
 * count as one. The start is made longer until no two of them are alike.
 */
export function sameNames(everyone: readonly { id: string; name: string }[]): ReadonlyMap<string, string> {
  const named = new Map<string, string[]>()
  for (const { id, name } of everyone) {
    const key = name.normalize('NFKC').trim().toLowerCase()
    named.set(key, [...(named.get(key) ?? []), id])
  }
  const marks = new Map<string, string>()
  for (const ids of named.values()) {
    if (ids.length < 2) continue
    let length = 6
    while (length < 32 && new Set(ids.map((id) => id.slice(0, length))).size < ids.length) length += 2
    for (const id of ids) marks.set(id, id.slice(0, length))
  }
  return marks
}
