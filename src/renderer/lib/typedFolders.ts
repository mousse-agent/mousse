import { useEffect, useMemo, useRef, useState } from 'react'
import { expandHome, typedFolder } from '../components/newProjectLogic'
import { remoteReason } from './remoteComputers'
import { sourceControlClient, type BrowsedFolders } from './sourceControl'

/** How long typing pauses before a computer is asked about the path typed. */
export const TYPING_PAUSE_MS = 300

/** The home folder of each computer asked for it, by node. */
const homes = new Map<string, string>()

/** A typed path as `computer` takes it: with "~" as its home folder, which it is asked for once. */
export async function fullPathOn(computer: string, path: string): Promise<string> {
  if (!path.startsWith('~')) return path
  if (!homes.has(computer)) {
    const home = (await sourceControlClient.browse(computer)).folders.find((place) => place.name === 'Home')
    if (home) homes.set(computer, home.path)
  }
  return expandHome(path, homes.get(computer) ?? '~')
}

/** What a computer says of the path typed for it. */
export interface TypedFolders {
  /** The folder the path is in, as typed, with the name typed after it; the last one listed while the next is read. */
  listed: { folder: string; name: string; view: BrowsedFolders } | null
  /** It is being asked, and has not said anything of this folder yet. */
  loading: boolean
  /** It said that the folder typed is not there. */
  missing: boolean
  /** One line on why its folders do not show, or not all of them. */
  note?: string
}

const codeOf = (error: unknown) => (error as { code?: unknown } | undefined)?.code

function problemOf(error: unknown, computer: string, name: string): string {
  if (codeOf(error) === 'invalid_params') return `Not a full folder path on ${name}`
  // This computer's refusals are worded for another one, and a folder that cannot be read has no words of its own.
  return !computer || codeOf(error) === 'internal' ? 'That folder can’t be listed' : remoteReason(error, name)
}

/**
 * The folders of `computer` (this one as `''`) for the path typed. Each folder is read once, and what is typed after it
 * is matched here. A name that is not in the list once typing pauses is asked about itself: links and the folders a
 * computer keeps to itself are left out of the list, so it alone never says that a folder is not there. `filled` marks a
 * path that was filled in rather than typed, which is asked about at once.
 */
export function useTypedFolders(computer: string, computerName: string, text: string, filled: boolean): TypedFolders {
  const asked = useRef(new Map<string, Promise<BrowsedFolders>>())
  const [answers, setAnswers] = useState<Record<string, { view?: BrowsedFolders; error?: unknown }>>({})
  const typed = useMemo(() => typedFolder(text), [text])
  // A folder is one entry with or without its last separator; the root and a drive keep theirs.
  const keyOf = (path: string) => `${computer}\n${path.replace(/([^\\/:])[\\/]+$/, '$1')}`

  useEffect(() => {
    if (!typed) return
    let live = true
    const ask = (path: string): Promise<BrowsedFolders> => {
      const key = keyOf(path)
      const known = asked.current.get(key)
      if (known) return known
      const answer = fullPathOn(computer, path).then((full) => sourceControlClient.browse(computer, full))
      asked.current.set(key, answer)
      answer.then(
        (view) => setAnswers((current) => ({ ...current, [key]: { view } })),
        (error: unknown) => {
          // What failed is asked again the next time it is typed.
          asked.current.delete(key)
          setAnswers((current) => ({ ...current, [key]: { error } }))
        }
      )
      return answer
    }
    const timer = setTimeout(() => {
      ask(typed.folder).then((view) => {
        if (live && typed.name && !view.folders.some((folder) => folder.name === typed.name)) return ask(typed.folder + typed.name)
        return view
      }).catch(() => undefined) // Kept in `answers`.
    }, filled ? 0 : TYPING_PAUSE_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `keyOf` follows `computer`; `filled` only times `text`.
  }, [typed, computer])

  const folder = typed ? answers[keyOf(typed.folder)] : undefined
  const view = folder?.view
  const current = useMemo(() => (typed && view ? { ...typed, view } : null), [typed, view])
  const [last, setLast] = useState(current)
  // The last list stays while the next one loads, and goes once nothing is asked or the answer is a refusal.
  if (current ? current !== last : last && (!typed || folder?.error)) setLast(current)

  const isListed = Boolean(typed?.name && view?.folders.some((entry) => entry.name === typed.name))
  const error = folder?.error ?? (typed?.name && !isListed ? answers[keyOf(typed.folder + typed.name)]?.error : undefined)
  const missing = codeOf(error) === 'not_found'
  const note = error && !missing ? problemOf(error, computer, computerName)
    : view?.truncated ? `Only the first ${view.folders.length} folders are listed`
    : view && view.folders.length === 0 && !typed?.name ? 'No folders here'
    : undefined
  return { listed: current ?? last, loading: Boolean(typed) && !folder, missing, ...(note ? { note } : {}) }
}
