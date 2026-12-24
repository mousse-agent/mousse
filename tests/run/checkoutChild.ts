import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { withCheckoutSlot } from '../../src/mms/worktree/worktreeCheckout'

/** A test run that was killed cannot let this process go. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function main(): Promise<void> {
  const [operation, one, two, three, stopFile] = process.argv.slice(2)
  if (operation === 'provision') {
    const stop = new AbortController()
    if (stopFile) setInterval(() => { if (existsSync(stopFile)) stop.abort() }, 20).unref()
    await new ThreadWorkspaceManager(two!).provision(one!, 'main', three!, stop.signal, undefined, undefined, { prepared: {} })
  } else if (operation === 'slot') {
    const test = process.ppid
    await withCheckoutSlot(one!, async () => {
      writeFileSync(two!, '')
      while (!existsSync(three!) && running(test)) await delay(20)
    })
  } else {
    throw new Error('Unknown checkout fixture operation')
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1 })
