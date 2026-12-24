import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { execFileSync, spawn, spawnSync } from 'child_process'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { grepWorkspace } from '../src/mms/files/WorkspaceGrep'
import { listChangedFiles } from '../src/mms/git/reviewDiff'
import { acquireMmsOwnerLease, getMmsOwnerPath, MMS_LOCK_FILENAME, MmsOwnerBusyError, readOwnerRecord, readyService, runningService } from '../src/mms/ownership/MmsOwnerLease'
import { systemdRunId } from '../src/mms/ownership/leftBehind'
import { programEnvironment } from '../src/mms/terminals/programEnvironment'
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

it('a home whose path is too long for a socket is taken like any other', async () => {
  const deep = join(home, 'd'.repeat(120), 'e'.repeat(120))
  const lease = await acquireMmsOwnerLease(deep, { kind: 'daemon', waitMs: 0 })
  expect(readOwnerRecord(deep)?.token).toBe(lease.owner.token)
  lease.release()
})

it('reading a whole folder with the home in it does not drop the lock', async () => {
  const lease = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  const elsewhere = () => spawnSync(process.execPath, ['-e', "new (require('node:sqlite').DatabaseSync)(process.argv[1], { timeout: 0 }).exec('BEGIN EXCLUSIVE')", join(home, MMS_LOCK_FILENAME)]).status
  writeFileSync(join(home, 'note.txt'), 'needle\n')
  const found = await grepWorkspace(home, 'needle', { timeoutMs: 10_000, deps: { detectGit: async () => ({ ok: false, reason: 'not-a-repo' }) } })
  expect(found.matches.map(({ path }) => path)).toEqual(['note.txt'])
  expect(elsewhere()).toBe(1)

  execFileSync('git', ['init', '-q'], { cwd: home })
  const { files } = await listChangedFiles(home, { from: null, to: { kind: 'worktree' } })
  expect(files.find(({ path }) => path === MMS_LOCK_FILENAME)).toMatchObject({ additions: 0, countsExact: true })
  expect(elsewhere()).toBe(1)
  lease.release()
  expect(elsewhere()).toBe(0)
})

it.runIf(process.platform !== 'win32')('only this user may read the record, which holds the token', async () => {
  const lease = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  lease.setEndpoint('somewhere')
  expect(statSync(getMmsOwnerPath(home)).mode & 0o777).toBe(0o600)
  lease.release()
})

const RUN = 'a'.repeat(32)

it.runIf(process.platform === 'linux')('what a dead service left is ended before the next one holds the home, and nothing else is', async () => {
  const start = (env: Record<string, string>, script = 'sleep 60') => spawn('/bin/sh', ['-c', `${script}; :`], { env: { PATH: process.env.PATH, ...env }, stdio: 'ignore', detached: true })
  const left = { agent: start({ INVOCATION_ID: RUN }), stubborn: start({ INVOCATION_ID: RUN }, "trap '' TERM; sleep 60") }
  const others = {
    'another service': start({ INVOCATION_ID: 'b'.repeat(32) }),
    'started by the person': start(programEnvironment({ INVOCATION_ID: RUN, SYSTEMD_EXEC_PID: '1' })),
    'serves a mount': start({ INVOCATION_ID: RUN }, 'exec 3<>/dev/fuse; exec sleep 60')
  }
  try {
    await new Promise((resolve) => setTimeout(resolve, 200))
    writeFileSync(getMmsOwnerPath(home), JSON.stringify({ pid: DEAD_PID, token: 'old', home, acquiredAt: '', kind: 'daemon', protocolVersion: 2, systemdRun: RUN }))
    const lease = await acquireMmsOwnerLease(home, { kind: 'daemon' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const ended = (all: Record<string, ReturnType<typeof start>>) => Object.keys(all).filter((name) => all[name]!.exitCode !== null || all[name]!.signalCode !== null)
    expect(ended(left)).toEqual(['agent', 'stubborn'])
    expect(ended(others)).toEqual([])
    lease.release()
  } finally {
    for (const child of [...Object.values(left), ...Object.values(others)]) try { process.kill(-child.pid!, 'SIGKILL') } catch { /* it ended */ }
  }
})

it('only the process a unit started has the id of its run; one further down forgets it', () => {
  const env = (pid: string) => ({ INVOCATION_ID: RUN, SYSTEMD_EXEC_PID: pid })
  expect(systemdRunId(env('42'), 42)).toBe(RUN)
  expect(systemdRunId({}, 42)).toBeUndefined()
  const inherited: NodeJS.ProcessEnv = env('7')
  expect(systemdRunId(inherited, 42)).toBeUndefined()
  expect(inherited).toEqual({})
})
