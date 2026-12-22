import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireMmsOwnerLease, getMmsOwnerPath, MmsOwnerBusyError, readOwnerRecord, readyService, runningService } from '../src/mms/ownership/MmsOwnerLease'
import { resolveLocalEndpoint } from '../src/mms/protocol/endpoint'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-owner-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const DEAD_PID = 2_147_000_111

it('one holder at a time: a second one is told who holds the home, and gets it after the release', async () => {
  const first = await acquireMmsOwnerLease(home, { kind: 'daemon', version: '9.9.9' })
  const refused = await acquireMmsOwnerLease(home, { kind: 'daemon', waitMs: 0 }).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(MmsOwnerBusyError)
  expect((refused as Error).message).toContain(`pid ${process.pid}, version 9.9.9`)
  expect(readOwnerRecord(home)?.token).toBe(first.owner.token)

  const waiting = acquireMmsOwnerLease(home, { kind: 'daemon' })
  first.release()
  const second = await waiting
  expect(readOwnerRecord(home)?.token).toBe(second.owner.token)
  // The first one's handle no longer says anything about the home.
  first.release()
  expect(() => first.setEndpoint('late')).toThrow()
  expect(readOwnerRecord(home)?.token).toBe(second.owner.token)
  second.release()
  expect(existsSync(getMmsOwnerPath(home))).toBe(false)
})

it.each([
  ['half written', '{"pid":'],
  ['of a process that is gone', JSON.stringify({ pid: DEAD_PID, token: 'old', home: '/', acquiredAt: '', kind: 'daemon', protocolVersion: 2 })],
  ['naming a process that runs', JSON.stringify({ pid: process.pid, token: 'old', home: '/', acquiredAt: '', kind: 'daemon', protocolVersion: 2 })]
])('a record %s keeps nobody out, and looking never removes it', async (_name, contents) => {
  writeFileSync(getMmsOwnerPath(home), contents)
  runningService(home)
  await readyService(home)
  expect(existsSync(getMmsOwnerPath(home))).toBe(true)
  const lease = await acquireMmsOwnerLease(home, { kind: 'daemon', waitMs: 0 })
  expect(readOwnerRecord(home)?.token).toBe(lease.owner.token)
  lease.release()
})

it('a service is found while it starts, and is ready once something listens where its record says', async () => {
  const lease = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  expect(runningService(home)?.token).toBe(lease.owner.token)
  expect(await readyService(home)).toBeNull()
  const { path } = resolveLocalEndpoint(home)
  lease.setEndpoint(path)
  expect(await readyService(home)).toBeNull()
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(path, resolve))
  expect((await readyService(home))?.token).toBe(lease.owner.token)
  await new Promise((resolve) => server.close(resolve))
  lease.release()
})

it.runIf(process.platform !== 'win32')('only this user may read the record, which holds the token', async () => {
  const lease = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  lease.setEndpoint('somewhere')
  expect(statSync(getMmsOwnerPath(home)).mode & 0o777).toBe(0o600)
  lease.release()
})
