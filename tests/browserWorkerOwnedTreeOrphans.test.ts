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
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(child))
    child.once('error', reject)
  })
}
const creationOf = (pid: number) => { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19] }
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

  it('reads the start time of a process whose name has parentheses and spaces', async () => {
    // A real child names itself (its /proc/self/comm), says it is ready, and runs until signalled.
    const helper = spawn(process.execPath, ['-e', `require('node:fs').writeFileSync('/proc/self/comm', 'a) b (c'); process.stdout.write('ready'); setTimeout(() => process.exit(1), 30000)`], { stdio: ['ignore', 'pipe', 'ignore'] })
    started.push(helper)
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => helper.once('exit', (code, signal) => resolve({ code, signal })))
    const ready = new Promise<string>((resolve, reject) => {
      helper.once('error', reject)
      helper.stdout!.once('data', (chunk: Buffer) => resolve(chunk.toString()))
    })
    expect(await Promise.race([ready, ended])).toBe('ready')
    expect(readFileSync(`/proc/${helper.pid}/stat`, 'utf8')).toContain('(a) b (c)')
    const creation = creationOf(helper.pid!)
    const root = await goneRoot()
    expect(isOwnedPidAlive(helper.pid!)).toBe(true)
    await stopOwnedProcessTree(tree(root, { pid: helper.pid!, creation }), 2_000)
    // Stopped by the signal sent to it by identity, not ended by itself.
    expect(await ended).toEqual({ code: null, signal: 'SIGTERM' })
  })

  it('never signals a PID whose start time differs (recycled), and does not count it as left', async () => {
    const other = await sleeper()
    await stopOwnedProcessTree(tree(await goneRoot(), { pid: other.pid!, creation: '1' }), 2_000)
    expect(isOwnedPidAlive(other.pid!)).toBe(true)
  })
})
