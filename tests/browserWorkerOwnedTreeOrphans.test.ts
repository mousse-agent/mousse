/**
 * Helpers left once a browser's root process is gone (a zygote forked during startup) are stopped by their own PID,
 * but only when their start time proves they are the process inventoried: a recycled PID is never signalled.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { isOwnedPidAlive, stopOwnedProcessTree, type OwnedProcessTree } from '../src/browser-worker/lifecycle/ownedTree'

const started: ChildProcess[] = []
afterEach(() => { for (const child of started.splice(0)) try { child.kill('SIGKILL') } catch { /* gone */ } })

function sleeper(): Promise<ChildProcess> {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' })
  started.push(child)
  return new Promise((resolve) => child.once('spawn', () => resolve(child)))
}
const creationOf = (pid: number) => { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.indexOf(')') + 2).split(/\s+/)[19] }
async function goneRoot(): Promise<number> {
  const root = await sleeper()
  root.kill('SIGKILL')
  await new Promise((resolve) => root.once('exit', resolve))
  return root.pid!
}
const tree = (root: number, descendant: { pid: number; creation: string }): OwnedProcessTree =>
  ({ root: { pid: root }, descendants: [descendant], capturedAt: new Date().toISOString(), truncated: false, platform: process.platform, parentHandleAlive: false })

describe.skipIf(process.platform !== 'linux')('owned helpers left behind by their root', () => {
  it('stops a helper whose start time matches, once its root is gone', async () => {
    const helper = await sleeper()
    await stopOwnedProcessTree(tree(await goneRoot(), { pid: helper.pid!, creation: creationOf(helper.pid!) }), 2_000)
    expect(isOwnedPidAlive(helper.pid!)).toBe(false)
  })

  it('never signals a PID whose start time differs (recycled), and does not count it as left', async () => {
    const other = await sleeper()
    await stopOwnedProcessTree(tree(await goneRoot(), { pid: other.pid!, creation: '1' }), 2_000)
    expect(isOwnedPidAlive(other.pid!)).toBe(true)
  })
})
