import { gitErrorMessage } from './sideCard/gitSectionLogic'
import { withSuggestedLines, type SuggestedLines } from './pullRequestActivityLogic'
import { showToast } from './ui/Toast'

/** The checkout a page's suggested changes can be written into. */
export interface SuggestionCheckout {
  threadId: string
  /** Where the thread's folder sits in the repository, as `GitStatusSnapshot.folder`: '' at its top. */
  folder: string
}

/** The path a file of the repository has in the checkout; null for one outside the thread's folder. */
export function pathInCheckout(path: string, { folder }: SuggestionCheckout): string | null {
  if (!folder) return path || null
  return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) || null : null
}

const NOTHING = 'Nothing was changed.'

function whyNot(error: unknown): string {
  const words = gitErrorMessage(error)
  if (words.includes('ENOENT')) return `This file is not in the thread’s folder. ${NOTHING}`
  switch ((error as { code?: unknown } | null)?.code) {
    case 'path_outside_folder': return `This file leads outside the thread’s folder. ${NOTHING}`
    case 'path_protected': return `Mousse doesn’t change this file for a pull request. ${NOTHING}`
    case 'file_changed': return `This file changed just now. ${NOTHING}`
    default: return words
  }
}

/**
 * Writes a suggested change into the thread's checkout, as a person's edit of the file: nothing is staged, committed or
 * pushed. It is written only while the file has exactly the lines the suggestion takes out, where it takes them out.
 * Answers why not, or null once it is written; the toast's Undo puts the file back as it was, unless it changed since.
 */
export async function applySuggestion(threadId: string, path: string, lines: SuggestedLines, onUndone: () => void): Promise<string | null> {
  const { fs } = window.mousse
  try {
    const { content, folder, revision, notUtf8 } = await fs.readContained(path, threadId)
    if (notUtf8) return `This file is not plain text. ${NOTHING}`
    const next = withSuggestedLines(content, lines)
    if (next === null) return `These lines are different in the thread’s folder. ${NOTHING}`
    if (next === content) return 'The thread’s folder has this change already.'
    const saved = await fs.saveContained(path, next, { folder, revision }, threadId)
    const undo = async () => {
      try {
        await fs.saveContained(path, content, { folder, revision: saved.revision }, threadId)
        onUndone()
      } catch (error) {
        showToast({ message: (error as { code?: unknown } | null)?.code === 'file_changed' ? 'Not undone. This file changed since.' : whyNot(error) })
      }
    }
    showToast({ message: `Applied to ${path.slice(path.lastIndexOf('/') + 1)}`, action: { label: 'Undo', run: () => void undo() }, key: `suggestion:${threadId}:${path}:${lines.first}` })
    return null
  } catch (error) {
    return whyNot(error)
  }
}
