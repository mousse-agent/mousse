/**
 * Whether an agent works in a folder now, by the folder's real checkout, whichever thread or profile it is named
 * through. One daemon runs every profile, so each live one says here which folders its agents work in. Every Git
 * change asks before it runs, and `git.status` answers it for the buttons, here and on other computers.
 */
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createErrorProvider } from '../../shared/errors'
import { AGENT_WORKING_MESSAGE } from '../../shared/types'
import { waitForFolderAccess } from '../files/folderAccess'
import { canonicalPathAsync, comparablePath } from '../lifecycle/canonicalPath'

const agentErrors = createErrorProvider({
  thread_busy: { category: 'conflict', retryable: true, message: AGENT_WORKING_MESSAGE }
})

export interface AgentFolder {
  path: string
  /** Windows hear when this work ends, so its folder's Git buttons may turn off until then. */
  announced: boolean
}

const sources = new Set<() => readonly AgentFolder[]>()

/** Adds a profile's source of the folders its agents work in; the returned call takes it away again. */
export function addAgentFolders(source: () => readonly AgentFolder[]): () => void {
  sources.add(source)
  return () => { sources.delete(source) }
}

/** The real path of the checkout a folder is in (the nearest folder with a `.git`), else of the folder itself. */
async function checkoutOf(folder: string): Promise<string> {
  // A drive that does not answer fails here, so no read is left hanging on it: the path is then compared as written.
  if (await waitForFolderAccess([folder], { whenNotAnswering: 'fail' }).then(() => false, () => true)) return comparablePath(folder)
  const real = await canonicalPathAsync(folder)
  for (let at = real; ; at = dirname(at)) {
    if (await lstat(join(at, '.git')).then(() => true, () => false)) return comparablePath(at)
    if (dirname(at) === at) return comparablePath(real)
  }
}

async function worksIn(folder: string, among: (work: AgentFolder) => boolean): Promise<boolean> {
  const working = new Set([...sources].flatMap((source) => source()).filter(among).map((work) => work.path))
  if (working.size === 0) return false
  const [checkout, ...busy] = await Promise.all([folder, ...working].map(checkoutOf))
  return busy.includes(checkout)
}

/** What `git.status` answers for the buttons. */
export const agentWorksIn = (folder: string): Promise<boolean> => worksIn(folder, (work) => work.announced)

/**
 * Refuses a change of a folder's files, index, branches or history while an agent works there, also where no window
 * hears of the end: a saved agent's run, and a stopped turn whose provider has not let go yet.
 */
export async function assertNoAgentWorks(folder: string): Promise<void> {
  if (await worksIn(folder, () => true)) throw agentErrors.create('thread_busy')
}
