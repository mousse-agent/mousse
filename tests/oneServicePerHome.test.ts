/**
 * One service runs per home folder, with real processes: two that start on it at the same moment never both serve, one
 * that still answers keeps the next one out whatever became of its lock, and one that was killed leaves nothing behind
 * that does.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { OWNER_BUSY_EXIT_CODE, SERVICE_START_TIMEOUT_MS } from '../src/cli/mmsRuntime'
import { OsLock } from '../src/mms/platform/osLock'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { resolveLocalEndpoint } from '../src/mms/protocol/endpoint'
import { getMmsOwnerPath, MMS_LOCK_FILENAME, OWNER_LOCK_WAIT_MS, readOwnerRecord, readyService, runningService } from '../src/mms/ownership/MmsOwnerLease'
import { productBuild } from './support/build'
import { runCli, startDaemon, until, type Daemon } from './support/daemon'
import { ownedTemp, type OwnedTemp } from './support/tmp'

const ROUNDS = 4

let entry = ''
beforeAll(async () => { entry = (await productBuild()).entry }, 120_000)

const temps: OwnedTemp[] = []
afterEach(async () => { for (const temp of temps.splice(0)) await temp.close() })
const newHome = (): { temp: OwnedTemp; home: string } => {
  const temp = ownedTemp('one-service-')
  temps.push(temp)
  return { temp, home: temp.child('home') }
}

interface Started { child: ChildProcess; output(): string; exited: Promise<number | null> }
function serve(temp: OwnedTemp, home: string): Started {
  const child = spawn(process.execPath, [entry, 'service', 'run', '--home', home], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOUSSE_HOME: home, NO_COLOR: '1' }
  })
  let output = ''
  child.stdout.on('data', (bytes) => { output += String(bytes) })
  child.stderr.on('data', (bytes) => { output += String(bytes) })
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)))
  temp.defer(async () => { child.kill('SIGKILL'); await exited })
  return { child, output: () => output, exited }
}

async function answers(home: string): Promise<boolean> {
  const { token, endpoint } = readOwnerRecord(home)!
  const client = new LocalMmsClient({ homeDir: home, ownerToken: token, endpoint: endpoint!, clientType: 'cli', requestedCapabilities: [] })
  try {
    return Boolean((await client.connect()).instanceId)
  } finally {
    await client.close()
  }
}

it('two services starting at once: one serves and the record names it, the other ends with the message', async () => {
  await Promise.all(Array.from({ length: ROUNDS }, async () => {
    const { temp, home } = newHome()
    const both = [serve(temp, home), serve(temp, home)]
    const code = await Promise.race(both.map(({ exited }) => exited))
    const ended = both.filter(({ child }) => child.exitCode !== null)
    const serving = both.filter(({ child }) => child.exitCode === null && child.signalCode === null)
    expect(ended).toHaveLength(1)
    expect(code).toBe(OWNER_BUSY_EXIT_CODE)
    expect(ended[0]!.output()).toContain(`Another Mousse service (pid ${serving[0]!.child.pid}`)
    expect((await readyService(home))?.pid).toBe(serving[0]!.child.pid)
    expect(await answers(home)).toBe(true)
  }))
}, 90_000)

// Off Windows only: there, closing another handle of the file leaves the lock alone.
it.runIf(process.platform !== 'win32')('a service whose lock is gone keeps the next one out while it answers', async () => {
  const { temp, home } = newHome()
  const loseLock = join(temp.path, 'loseLock.mjs')
  writeFileSync(loseLock, `import { closeSync, openSync } from 'node:fs'
process.on('SIGUSR2', () => closeSync(openSync(${JSON.stringify(join(home, MMS_LOCK_FILENAME))}, 'r')))`)
  const first = await startDaemon({ entry, home, nodeArgs: ['--import', loseLock] })
  temp.defer(() => first.kill())
  const free = (): boolean => {
    const lock = new OsLock(join(home, MMS_LOCK_FILENAME))
    try { return lock.tryLock() } finally { lock.release() }
  }
  expect(free()).toBe(false)
  first.child.kill('SIGUSR2')
  await until(free, Boolean)
  const record = readFileSync(getMmsOwnerPath(home), 'utf8')

  const second = serve(temp, home)
  expect(await second.exited).toBe(OWNER_BUSY_EXIT_CODE)
  expect(second.output()).toContain(`Another Mousse service (pid ${first.pid}`)
  expect(readFileSync(getMmsOwnerPath(home), 'utf8')).toBe(record)
  expect(await answers(home)).toBe(true)
}, 60_000)

it('somebody who answers on the home without a lock or a record keeps a service out', async () => {
  const { temp, home } = newHome()
  mkdirSync(home, { recursive: true })
  const { path } = resolveLocalEndpoint(home)
  const listener = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  temp.defer(async () => { listener.kill('SIGKILL') })
  await new Promise((up) => listener.stdout.once('data', up))

  const started = await runCli({ entry, home, args: ['service', 'start'] })
  expect(started.code).toBe(1)
  expect(started.stderr).toContain(`Another Mousse service (at ${path}, without a record) already runs this home folder`)
  expect(existsSync(getMmsOwnerPath(home))).toBe(false)
  await new Promise<void>((connected, refused) => { const socket = createConnection(path, () => { socket.destroy(); connected() }).once('error', refused) })
}, 60_000)

it('a killed service is replaced at once, over the record and the socket it left', async () => {
  const { temp, home } = newHome()
  const daemon = async (): Promise<Daemon> => {
    const started = await startDaemon({ entry, home })
    temp.defer(() => started.kill())
    return started
  }
  const first = await daemon()
  await first.kill('SIGKILL')
  expect(readOwnerRecord(home)?.pid).toBe(first.pid)
  if (process.platform !== 'win32') expect(existsSync(resolveLocalEndpoint(home).path)).toBe(true)
  expect(await readyService(home)).toBeNull()
  // As if another program had the killed service's process id by now.
  writeFileSync(getMmsOwnerPath(home), JSON.stringify({ ...JSON.parse(readFileSync(getMmsOwnerPath(home), 'utf8')), pid: process.pid }))
  expect(await readyService(home)).toBeNull()

  const from = Date.now()
  const second = await daemon()
  expect(Date.now() - from).toBeLessThan(OWNER_LOCK_WAIT_MS)
  expect(readOwnerRecord(home)?.pid).toBe(second.pid)
  expect(await answers(home)).toBe(true)
}, 60_000)

it('a service killed before it was ready, its process id another program\'s by now, holds up neither a start nor a command', async () => {
  await Promise.all([['service', 'start'], ['automation', 'list']].map(async (args) => {
    const { temp, home } = newHome()
    mkdirSync(home, { recursive: true })
    writeFileSync(getMmsOwnerPath(home), JSON.stringify({ pid: process.pid, token: 'old', home, acquiredAt: '', kind: 'daemon', protocolVersion: 2 }))
    const cli = (...words: string[]) => runCli({ entry, home, args: ['--json', ...words], cwd: temp.path, timeout: 40_000 })
    expect(JSON.parse((await cli('service', 'status')).stdout)).toMatchObject({ ready: false })
    const from = Date.now()
    expect(await cli(...args)).toMatchObject({ code: 0 })
    temp.defer(async () => { await cli('service', 'stop') })
    expect(Date.now() - from).toBeLessThan(SERVICE_START_TIMEOUT_MS)
    const { pid } = readOwnerRecord(home)!
    expect(pid).not.toBe(process.pid)
    expect(JSON.parse((await cli('service', 'status')).stdout)).toMatchObject({ ready: true, pid })
  }))
}, 90_000)

/** Holds the lock of the home and answers nobody, as a service does that shuts down, or one that still starts. */
function holdLock(temp: OwnedTemp, home: string): () => void {
  mkdirSync(home, { recursive: true })
  const lock = new OsLock(join(home, MMS_LOCK_FILENAME))
  expect(lock.tryLock()).toBe(true)
  temp.defer(async () => lock.release())
  return () => lock.release()
}

it('a service that starts while the one before it shuts down waits for it, then serves', async () => {
  const { temp, home } = newHome()
  const letGo = holdLock(temp, home)
  const next = serve(temp, home)
  // Said after its first failed try for the home.
  await until(next.output, (said) => said.includes('waiting for it'), 30_000)
  // Several more tries fail before the home is free.
  await new Promise((done) => setTimeout(done, 500))
  expect(readOwnerRecord(home)).toBeNull()
  letGo()
  expect((await until(() => readyService(home), Boolean, 30_000))?.pid).toBe(next.child.pid)
  expect(next.output()).not.toContain('Another Mousse service')
}, 60_000)

it('a waiting service leaves once the other one is ready, and a stop after that stays a stop', async () => {
  const { temp, home } = newHome()
  const letGo = holdLock(temp, home)
  const both = [serve(temp, home), serve(temp, home)]
  await Promise.all(both.map(({ output }) => until(output, (said) => said.includes('waiting for it'), 30_000)))
  letGo()
  const ready = await until(() => readyService(home), Boolean, 30_000)
  const second = both.find(({ child }) => child.pid !== ready!.pid)!
  const from = Date.now()
  expect(await second.exited).toBe(OWNER_BUSY_EXIT_CODE)
  expect(Date.now() - from).toBeLessThan(OWNER_LOCK_WAIT_MS / 2)
  expect(await runCli({ entry, home, args: ['service', 'stop'] })).toMatchObject({ code: 0 })
  expect(await both.find((one) => one !== second)!.exited).toBe(0)
  expect(runningService(home)).toBeNull()
}, 60_000)
