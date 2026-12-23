import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { spareDrive } from '../../src/mms/worktree/spareLimits'
import { setSpareWorktrees, spareProbe, SPARE_TIMING } from '../../src/mms/worktree/spareWorktree'

/**
 * Makes the thread's worktree with spares on, and dies at the given step, as when Mousse is stopped by force there. The
 * project moves once the next spare is `ready`, so that one is refreshed.
 */
async function main(): Promise<void> {
  const [step, threadId, directory, repo, ready] = process.argv.slice(2)
  Object.assign(SPARE_TIMING, { afterThreadMs: 0, afterMoveMs: 0 })
  spareDrive.free = async () => Infinity
  spareProbe.step = (reached) => {
    if (reached === step) process.kill(process.pid, 'SIGKILL')
    // One of these folders has not moved yet and then cannot, so it is copied.
    if (step === 'claim-copied' && reached === 'claim-moving') {
      const worktree = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo!, encoding: 'utf8' }).match(/^worktree .*/gm)!.at(-1)!.slice(9)
      for (const folder of ['app', 'other']) { mkdirSync(join(worktree, folder), { recursive: true }); writeFileSync(join(worktree, folder, 'mine.txt'), 'mine\n') }
    }
  }
  await setSpareWorktrees(true)
  await new ThreadWorkspaceManager(directory!).provision(threadId!, 'main', repo!)
  // The steps of the next spare come after the thread is ready.
  if (step!.startsWith('refresh')) {
    while (!existsSync(ready!)) await delay(20)
    writeFileSync(join(repo!, 'root.txt'), 'moved\n')
    execFileSync('git', ['commit', '-qam', 'moved'], { cwd: repo! })
  }
  await delay(30_000)
  throw new Error(`The step ${step} was never reached`)
}
void main().catch((error) => { console.error(error); process.exitCode = 1 })
