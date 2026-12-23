import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { clearStopRequest, pollUntilServiceStopped, readStopRequest, writeStopRequest } from '../src/cli/mmsRuntime'
import { acquireMmsOwnerLease } from '../src/mms/ownership/MmsOwnerLease'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-runtime-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

it("a stop request is kept per daemon: one daemon's stop never replaces or removes another's", () => {
  // Daemon A is stopping while daemon B, started after it, is asked to stop too.
  writeStopRequest(home, 'token-a')
  writeStopRequest(home, 'token-b')
  expect(readStopRequest(home, 'token-a')?.token).toBe('token-a')
  expect(readStopRequest(home, 'token-b')?.token).toBe('token-b')
  // A's stopper (or A's own teardown) clears its request once A is gone.
  clearStopRequest(home, 'token-a')
  expect(readStopRequest(home, 'token-a')).toBeNull()
  expect(readStopRequest(home, 'token-b')?.token).toBe('token-b')
  expect(readStopRequest(home, 'token-c')).toBeNull()
})

it('waiting for a service to stop ends when it leaves the home, and says when another one has it', async () => {
  const first = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  expect(await pollUntilServiceStopped(home, first.owner.token, { timeoutMs: 30, intervalMs: 10 })).toEqual({ kind: 'timeout' })
  const waiting = pollUntilServiceStopped(home, first.owner.token, { timeoutMs: 5_000, intervalMs: 10 })
  first.release()
  expect(await waiting).toEqual({ kind: 'stopped' })
  const second = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  expect(await pollUntilServiceStopped(home, first.owner.token)).toMatchObject({ kind: 'replaced', record: { token: second.owner.token } })
  second.release()
})
