/**
 * One service runs per home folder, with real processes: two that start on it at the same moment never both serve, and
 * one that was killed leaves nothing behind that keeps the next one out.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { getMmsOwnerPath, OWNER_LOCK_WAIT_MS, readOwnerRecord, readyService } from '../src/mms/ownership/MmsOwnerLease'
import { productBuild } from './support/build'
import { startDaemon, until, type Daemon } from './support/daemon'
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
    expect(code).toBe(1)
    expect(ended[0]!.output()).toContain(`Another Mousse service (pid ${serving[0]!.child.pid}`)
    expect((await readyService(home))?.pid).toBe(serving[0]!.child.pid)
    expect(await answers(home)).toBe(true)
  }))
}, 90_000)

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

it('a service that starts while the one before it shuts down waits for it, then serves', async () => {
  const { temp, home } = newHome()
  const first = serve(temp, home)
  await until(() => readyService(home), Boolean, 30_000)
  const second = serve(temp, home)
  // Let the second one reach the lock before the first is asked to leave.
  await new Promise((done) => setTimeout(done, 2_000))
  expect(readOwnerRecord(home)?.pid).toBe(first.child.pid)
  first.child.kill('SIGTERM')
  await first.exited
  const service = await until(() => readyService(home), (now) => now?.pid === second.child.pid, 30_000)
  expect(service?.pid).toBe(second.child.pid)
  expect(second.output()).not.toContain('Another Mousse service')
  expect(existsSync(getMmsOwnerPath(home))).toBe(true)
}, 60_000)
