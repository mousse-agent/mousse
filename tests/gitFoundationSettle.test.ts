/**
 * After a test times out, Vitest stops waiting for it, not its work: that work still holds the repository's lease and
 * the test's folder when `afterEach` cleans up. Here the work is a lease released 300 ms later, as a test's `finally`
 * would. Windows refuses to remove a folder while a file in it is open; POSIX does not, so there the row only shows that
 * `settle` cleans up.
 */
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireRepositoryLease } from '../src/mms/git/RepositoryLease'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { gitFoundationFixture, SETTLE_MS } from './fixtures/gitFoundation'

let fixtures: ReturnType<typeof gitFoundationFixture>[] = []
afterEach(async () => {
  for (const f of fixtures) if (existsSync(f.root)) await f.settle()
  fixtures = []
}, SETTLE_MS)

/** A fixture whose repository lease is held, as by a test that timed out, and released `ms` later. */
async function leftOver(ms: number) {
  const f = gitFoundationFixture()
  fixtures.push(f)
  const lease = await acquireRepositoryLease(resolveRepositoryIdentity(f.repo))
  let released = false
  setTimeout(() => { lease.release(); released = true }, ms)
  return { f, released: () => released }
}

describe('cleaning up after a test whose work still runs', () => {
  it('waits for that work to let go of the folder, then removes it', async () => {
    const { f, released } = await leftOver(300)
    const home = process.env.MOUSSE_HOME
    await f.settle()
    // POSIX removes the folder with the lease's file still open, so there `settle` need not wait.
    if (process.platform === 'win32') expect(released()).toBe(true)
    expect(existsSync(f.root)).toBe(false)
    expect(process.env.MOUSSE_HOME).not.toBe(home)
  })

  it.runIf(process.platform === 'win32')('the control: removing it at once fails while that work holds it', async () => {
    const { f, released } = await leftOver(300)
    expect(() => f.dispose()).toThrow(/EPERM|EBUSY|ENOTEMPTY/)
    expect(released()).toBe(false)
  })
})
