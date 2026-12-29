import { createContext, useContext, useState } from 'react'

/**
 * What the panel remembers of one pull request while something else shows: the panel is only mounted while its tab is, and
 * coming back must find the same place, the same open sections and the same number of remarks. Kept for this window only.
 */
export interface PanelMemory {
  scrollTop: number
  /** What `useKept` holds, by name. */
  values: Map<string, unknown>
}

const MAX_REMEMBERED = 50
const memories = new Map<string, PanelMemory>()

/** The memory of the page at `url`; the pages shown longest ago are forgotten first. */
export function panelMemory(url: string): PanelMemory {
  const memory = memories.get(url) ?? { scrollTop: 0, values: new Map<string, unknown>() }
  memories.delete(url)
  memories.set(url, memory)
  while (memories.size > MAX_REMEMBERED) memories.delete(memories.keys().next().value!)
  return memory
}

/** The remark a link leads to; each click is a new object, so the same one is shown again. */
export const JumpContext = createContext<{ id: string } | null>(null)

export const PanelMemoryContext = createContext<PanelMemory | null>(null)

/** `useState` whose value is still there when the panel shows this pull request again. `name` is unique in the panel. */
export function useKept<T>(name: string, initial: T): [T, (next: T) => void] {
  const memory = useContext(PanelMemoryContext)
  const [value, setValue] = useState<T>(() => (memory?.values.has(name) ? memory.values.get(name) as T : initial))
  return [value, (next) => {
    memory?.values.set(name, next)
    setValue(next)
  }]
}
