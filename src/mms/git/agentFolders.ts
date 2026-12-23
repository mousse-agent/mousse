/**
 * Who is in a folder now: the agents that work there, and the changes of its files, index, branches or history that
 * run there. Held in memory by the real checkout, whichever thread or profile named it: one daemon runs every profile.
 * Not covered: a checkout made or removed inside the agent's folder while it works, which changes what its real checkout is.
 *
 * An agent enters before it works and leaves once its turn or run has settled. A change is refused while an agent is
 * there; an agent that comes during a change is counted at once and waits for the change to end.
 *
 * The order that keeps anyone from waiting in a circle is thread lock, then folder, then repository lock. A change that
 * needs the thread's lock looks at the folder first (`refuseWhileAgentWorks`), takes that lock, counts itself in
 * (`changeFolder`, which refuses and never waits), and only then waits for the repository. An agent waits for a folder
 * with at most its own thread's lock, which no change waits for once it is counted in.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createErrorProvider } from '../../shared/errors'
import { AGENT_WORKING_MESSAGE } from '../../shared/types'
import { waitForFolderAccess } from '../files/folderAccess'
import { canonicalPathAsync, comparablePath } from '../lifecycle/canonicalPath'
import { untilAborted } from './gitPolicy'

const folderErrors = createErrorProvider({
  thread_busy: { category: 'conflict', retryable: true, message: AGENT_WORKING_MESSAGE }
})

/** By checkout: how many agents are in it, and a promise for each change that settles when the change ends. */
const occupied = new Map<string, { agents: number; changes: Set<Promise<void>> }>()
const listeners = new Set<() => void>()
/** The change the current call is part of: a step of it is not refused or counted again. */
const ownChange = new AsyncLocalStorage<Promise<void>>()

/** Hears when the first agent enters a folder and when the last one leaves it; the returned call ends it. */
export function onAgentFolders(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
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

async function occupantsOf(folder: string) {
  const checkout = await checkoutOf(folder)
  const here = occupied.get(checkout) ?? { agents: 0, changes: new Set() }
  occupied.set(checkout, here)
  return here
}

const tell = (): void => { for (const listener of listeners) try { listener() } catch (error) { console.warn('Could not tell that an agent entered or left a folder', error) } }

/** Counts an agent into the folder, then waits for a change running there. Call what it returns when the agent leaves. */
export async function enterFolder(folder: string, signal: AbortSignal): Promise<() => void> {
  const here = await occupantsOf(folder)
  let inside = true
  const leave = (): void => { if (inside && --here.agents === 0) tell(); inside = false }
  try {
    if (++here.agents === 1) tell()
    // No other change joins these while the agent is counted.
    await untilAborted(Promise.all(here.changes), signal)
    return leave
  } catch (error) {
    leave()
    throw error
  }
}

/** Whether an agent is in the folder or entering it: what `git.status` tells the buttons. */
export async function agentWorksIn(folder: string): Promise<boolean> {
  return Boolean(occupied.get(await checkoutOf(folder))?.agents)
}

export async function refuseWhileAgentWorks(folder: string): Promise<void> {
  if (await agentWorksIn(folder)) throw folderErrors.create('thread_busy')
}

/** Runs a change of the folder's files, index, branches or history, or refuses it at once while an agent is there. */
export async function changeFolder<T>(folder: string, change: () => Promise<T>): Promise<T> {
  const here = await occupantsOf(folder)
  const part = ownChange.getStore()
  if (part && here.changes.has(part)) return change()
  if (here.agents) throw folderErrors.create('thread_busy')
  let end!: () => void
  const running = new Promise<void>((resolve) => { end = resolve })
  here.changes.add(running)
  try {
    return await ownChange.run(running, change)
  } finally {
    here.changes.delete(running)
    end()
  }
}
