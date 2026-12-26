/**
 * A handover whose computer stopped between saving the new person and ending the work of the one before: the next start
 * ends it. On a real profile, stopped and started again on the same files; the stop is a cleanup that never runs.
 *
 * Inputs: who has the device then (another guest, the same one again, nobody); a schedule already due at that start,
 * networking off; a step that fails, now and at the next start, an editor program that ends late and a new name meanwhile,
 * which leave the mark; a storage that opens late, isn't one or can't be read; and
 * what must not be ended: work made after a handover that did finish, and what a new name or a first answer leaves going.
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { HANDOVER_RETRIES_MS } from '../../src/mms/bridge/BridgeProfileService'
import { handoversCutShort } from '../../src/mms/net/store/people'
import { ME } from '../../src/shared/accessByPerson'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId } from '../../src/shared/net'
import type { Whose } from '../../src/shared/people'
import { peopleOf } from './people'

const KIM: Whose = { name: 'Kim', level: 'full' }, SAM: Whose = { name: 'Sam', level: 'full' }
let home: string
let mms: MousseMainService
let node: NodeId
const start = async () => {
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  // Networking is on, with no helper to start.
  vi.spyOn(mms.netEngine, 'on').mockReturnValue(true)
  vi.spyOn(mms.bridge, 'bridgeOn').mockReturnValue(true)
}
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'handover-cut-')))
  vi.stubEnv('MOUSSE_HOME', home)
  // A start asks the web for a few things: a test doesn't.
  vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed') })
  node = newId('node')
  await start()
  peopleOf(mms).place([node], KIM)
})
afterEach(async () => {
  await mms.stop()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  } catch {
    // The editor helper Windows still holds is left to the temp folder.
  }
})

const job = (starter: string) =>
  mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: mms.threads.createThread('Work').id, starter } as never).id
const enabled = (id: string) => mms.scheduled.getJob(id)?.enabled
const marks = () => peopleOf(mms).unfinished([node]).length
/** The computer stops before anything the change ends has ended. */
/** Editor programs are looked for among all of the computer's, which takes a while on a busy one. */
const soon = <T>(check: () => T | Promise<T>, { timeout } = { timeout: 15_000 }) => vi.waitFor(check, { timeout })
/** Time for something late to happen that must not. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 100))
/** Resolves once every cleanup that runs now has come to an end, whichever. */
async function settled(): Promise<void> {
  const { held, editorsLeft } = peopleOf(mms) as unknown as Record<'held' | 'editorsLeft', Map<string, boolean>>
  await soon(() => expect([...held.values(), ...editorsLeft.values()]).not.toContain(true), { timeout: 15_000 })
  await pause()
}
/** A timer that tries a cleanup again; others may wait as long. */
const isRetry = ([work]: readonly unknown[]): boolean => String(work).includes('resumeHandovers')
/** A job that was to run long ago. */
function overdue(id: string): string {
  const { store } = mms.scheduled as unknown as { store: { updateJob(id: string, change: object): unknown } }
  store.updateJob(id, { nextRunAt: '2000-01-01T00:00:00.000Z', state: 'scheduled' })
  return id
}
/** The jobs the scheduler starts from now on. */
function runs(): string[] {
  const ran: string[] = []
  const { runner } = mms.scheduled as unknown as { runner: { runIsolated(prompt: string, options: { jobId: string }): Promise<unknown> } }
  vi.spyOn(runner, 'runIsolated').mockImplementation(async (_prompt, { jobId }) => { ran.push(jobId); return { ok: true, text: '' } })
  return ran
}
const cutShort = () => vi.spyOn(mms.net.runtime().access, 'revokePerson').mockResolvedValue()
/** Stops and starts on the same files. `resumeHandovers` is what the start calls before anything can begin. */
async function restart(): Promise<void> {
  await mms.stop()
  vi.restoreAllMocks()
  await start()
}

it.each<[string, () => void]>([
  ['another guest has it', () => void peopleOf(mms).place([node], SAM)],
  ['it went there and back', () => {
    const kim = peopleOf(mms).personOf(node).id
    peopleOf(mms).place([newId('node')], kim)
    peopleOf(mms).place([node], SAM)
    peopleOf(mms).place([node], kim)
  }],
  ['nobody has it', () => peopleOf(mms).forget([node])]
])('ends at the next start what was going when %s, once, and not the owner’s', async (_how, change) => {
  const [theirs, mine] = [job(node), job('local')]
  cutShort()
  change()
  await restart()
  expect([enabled(theirs), enabled(mine), marks()]).toEqual([true, true, 1])

  mms.net.resumeHandovers()
  expect([enabled(theirs), enabled(mine)]).toEqual([false, true])
  await soon(() => expect(marks()).toBe(0))
  // What is made from now on is the next person's, at another start too.
  const next = job(node)
  await restart()
  mms.net.resumeHandovers()
  expect(enabled(next)).toBe(true)
}, 90_000)

it('ends it before anything of theirs that is due can start, with networking off', async () => {
  const [theirs, mine] = [job(node), job('local')]
  cutShort()
  peopleOf(mms).place([node], SAM)
  await mms.stop()
  vi.restoreAllMocks()
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  for (const id of [theirs, mine]) overdue(id)
  const ran = runs()
  // Asked in between, by the bots' own start for one.
  mms.net.holdHandovers()
  expect([mms.net.access.mayStart(node), mms.net.access.mayStart('local')]).toEqual([false, true])
  await mms.start()
  await soon(() => expect(ran.length).toBeGreaterThan(0), { timeout: 15_000 })
  expect(ran).toEqual([mine])
  expect(mms.scheduled.getJob(theirs)).toMatchObject({ enabled: false, pausedReason: 'The device it was made on is somebody else’s now' })
  expect(mms.net.access.mayStart(node)).toBe(true)
  await soon(() => expect(marks()).toBe(0))
}, 90_000)

it('stays to be done while a step failed, an editor program still ends or only a name changed', async () => {
  const theirs = job(node)
  vi.spyOn(mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  peopleOf(mms).place([node], SAM)
  await settled()
  peopleOf(mms).change(peopleOf(mms).personOf(node).id, { name: 'Samantha' })
  await settled()
  expect([enabled(theirs), marks()]).toEqual([true, 1])

  await restart()
  let ended = (): void => {}
  vi.spyOn(mms.net, 'editorsHandedOver').mockReturnValue(new Promise<boolean>((resolve) => (ended = () => resolve(true))))
  mms.net.resumeHandovers()
  await pause()
  // Only an editor connection waits for that: the device is let go.
  expect([enabled(theirs), marks(), mms.net.access.waits(node)]).toEqual([false, 1, false])
  ended()
  await soon(() => expect(marks()).toBe(0))
}, 90_000)

it('while the cleanup keeps failing, only that device’s work waits, over a start too, until a later try works', async () => {
  const other = newId('node')
  peopleOf(mms).place([other], { name: 'Lee', level: 'full' })
  const [theirs, lees] = [overdue(job(node)), overdue(job(other))]
  const failing = () => vi.spyOn(mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  failing()
  peopleOf(mms).place([node], SAM)
  await soon(() => expect(mms.net.access.waits(node)).toBe(true))
  const { access } = mms.net.runtime()
  // Sam may read meanwhile, and start or change nothing the next try would take for Kim's.
  expect(() => access.check(node, routedNetMethod('threads.rename'), 'engine')).toThrow()
  expect(() => access.check(other, routedNetMethod('threads.rename'), 'engine')).not.toThrow()
  expect(() => access.check(node, routedNetMethod('threads.list'), 'engine')).not.toThrow()

  await mms.stop()
  vi.restoreAllMocks()
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const pausing = failing()
  const ran = runs()
  const timers = vi.spyOn(globalThis, 'setTimeout')
  await mms.start()
  await soon(() => expect(ran).toEqual([lees]), { timeout: 15_000 })
  await settled()
  expect([ran, enabled(theirs), marks()]).toEqual([[lees], true, 1])
  expect([node, other].map((each) => [mms.net.access.waits(each), mms.net.access.mayStart(each)])).toEqual([[true, false], [false, true]])

  pausing.mockRestore()
  const retry = timers.mock.calls.find(isRetry)![0] as () => void
  timers.mockRestore()
  retry()
  await soon(() => expect(marks()).toBe(0))
  expect([ran, enabled(theirs), mms.net.access.mayStart(node)]).toEqual([[lees], false, true])
}, 90_000)

it('nothing new begins from the device while its handover is still being ended, and any failure is tried again, each device in its own time', async () => {
  const other = newId('node')
  peopleOf(mms).place([other], { name: 'Lee', level: 'full' })
  let ended = (): void => {}
  const stopping = vi.spyOn(mms.orchestrator, 'stopRunsOf').mockReturnValue(new Promise<void>((resolve) => (ended = resolve)))
  peopleOf(mms).place([node], SAM)
  await pause()
  expect([node, other].map((each) => mms.net.access.mayStart(each))).toEqual([false, true])
  ended()
  await soon(() => expect(mms.net.access.mayStart(node)).toBe(true))
  stopping.mockRestore()

  // The runs can't be read: outside every step of the cleanup.
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const list = vi.spyOn(mms.runEngine.store, 'listNonTerminalRuns').mockImplementation(() => { throw new Error('busy') })
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const waits = () => timers.mock.calls.filter(isRetry)
  peopleOf(mms).place([node], ME)
  await soon(() => expect(waits()).toHaveLength(1))
  ;(waits()[0]![0] as () => void)()
  await soon(() => expect(waits()).toHaveLength(2))
  peopleOf(mms).place([other], SAM)
  await soon(() => expect(waits()).toHaveLength(3))
  expect(waits().map(([, delay]) => delay)).toEqual([HANDOVER_RETRIES_MS[0], HANDOVER_RETRIES_MS[1], HANDOVER_RETRIES_MS[0]])
  const [, again, others] = waits().map(([work]) => work as () => void)
  timers.mockRestore()
  list.mockRestore()
  again!()
  await soon(() => expect([node, other].map((each) => mms.net.access.waits(each))).toEqual([false, true]))
  others!()
  await soon(() => expect(mms.net.access.waits(other)).toBe(false))
}, 90_000)

it('ends it as well when Bridge was turned off before the device was given away, and the next person’s work stays', async () => {
  const theirs = job(node)
  await mms.bridge.close()
  peopleOf(mms).place([node], SAM)
  expect(mms.net.access.waits(node)).toBe(true)
  await soon(() => expect([marks(), mms.net.access.waits(node)]).toEqual([0, false]))
  const next = job(node)
  await settled()
  expect([enabled(theirs), enabled(next)]).toEqual([false, true])
}, 90_000)

it('a mark that can’t be read is tried again like any failure, without ending anything of the next person', async () => {
  const theirs = job(node)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const read = vi.spyOn(peopleOf(mms), 'unfinished').mockImplementation(() => { throw new Error('busy') })
  const timers = vi.spyOn(globalThis, 'setTimeout')
  peopleOf(mms).place([node], SAM)
  await soon(() => expect(timers.mock.calls.filter(isRetry)).toHaveLength(1))
  // What was going has ended already: only the end of the wait needs the mark.
  expect([mms.net.access.waits(node), enabled(theirs)]).toEqual([true, false])
  read.mockRestore()
  const [again] = timers.mock.calls.find(isRetry)!
  timers.mockRestore()
  ;(again as () => void)()
  await soon(() => expect(mms.net.access.waits(node)).toBe(false))
  // Made the moment it is let go.
  const next = job(node)
  await settled()
  expect([marks(), enabled(theirs), enabled(next)]).toEqual([0, false, true])
}, 90_000)

it('a change takes effect as it was read before it was saved, and one that can’t be read is not saved', async () => {
  const people = peopleOf(mms) as unknown as { read(): Map<string, unknown>; db: { inTransaction: boolean; transaction(work: () => void): void } }
  const other = newId('node')
  peopleOf(mms).place([other], { name: 'Lee', level: 'full' })
  const [theirs, lees] = [job(node), job(other)]
  const read = people.read.bind(people)
  let broken = false
  const reads = vi.spyOn(people, 'read').mockImplementation(() => {
    if (broken || !people.db.inTransaction) throw new Error('busy')
    return read()
  })
  // Nothing is read once it is on disk.
  peopleOf(mms).place([node], SAM)
  expect([peopleOf(mms).personOf(node).name, mms.net.access.mayStart(node)]).toEqual(['Sam', false])
  await soon(() => expect([enabled(theirs), mms.net.access.waits(node)]).toEqual([false, false]))
  // Another store's write, which only says so, and one that fails.
  const { database } = mms.net.runtime().db
  const rename = (name: string) => people.db.transaction(() => {
    database.prepare("UPDATE net_person SET name=? WHERE name LIKE 'Sam%'").run(name)
    peopleOf(mms).written()
  })
  rename('Samantha')
  expect(peopleOf(mms).personOf(node).name).toBe('Samantha')
  broken = true
  expect(() => rename('Samuel')).toThrow('busy')
  expect([peopleOf(mms).personOf(node).name, database.prepare("SELECT name FROM net_person WHERE name LIKE 'Sam%'").get()!.name]).toEqual(['Samantha', 'Samantha'])
  // Nobody else's work waits for any of it.
  expect([mms.net.access.mayStart(other), enabled(lees)]).toEqual([true, true])
  reads.mockRestore()
}, 90_000)

it('given away and back in one write, what was going still ends', async () => {
  const theirs = job(node)
  const kim = peopleOf(mms).personOf(node).id
  peopleOf(mms).place([newId('node')], kim)
  const { db } = mms.net.runtime()
  db.transaction(() => { peopleOf(mms).place([node], SAM); peopleOf(mms).place([node], kim) })
  expect([peopleOf(mms).personOf(node).id, mms.net.access.waits(node)]).toEqual([kim, true])
  await soon(() => expect([marks(), mms.net.access.waits(node), enabled(theirs)]).toEqual([0, false, false]))
}, 90_000)

it('a cleanup tried again looks at no other device, and its end is told, so what was refused is asked for again', async () => {
  const { tunnels } = mms.net as unknown as { tunnels: { reconcile(): number } }
  const reconciled = vi.spyOn(tunnels, 'reconcile')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const pausing = vi.spyOn(mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
  job(node)
  peopleOf(mms).place([node], SAM)
  await settled()
  expect(reconciled).toHaveBeenCalledTimes(1)
  const told: unknown[] = []
  peopleOf(mms).onChange(({ before, after, again }) => told.push([before.id === after?.id, again, mms.net.access.waits(node)]))
  mms.net.resumeHandovers()
  await settled()
  pausing.mockRestore()
  mms.net.resumeHandovers()
  await soon(() => expect(told).toEqual([[false, true, true], [false, true, true], [true, true, false]]))
  expect(reconciled).toHaveBeenCalledTimes(1)
}, 90_000)

it('given away again while editor programs of the first handover are left: the second one’s end is its own', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const editors = vi.spyOn(mms.net, 'editorsHandedOver').mockResolvedValue(false)
  peopleOf(mms).place([node], SAM)
  await settled()
  expect([marks(), mms.net.access.waits(node)]).toEqual([1, false])
  const sams = job(node)
  const failing = vi.spyOn(mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
  peopleOf(mms).place([node], { name: 'Lee', level: 'full' })
  await settled()
  editors.mockRestore()
  mms.net.resumeHandovers()
  await settled()
  expect([marks(), mms.net.access.waits(node), enabled(sams)]).toEqual([1, true, true])
  failing.mockRestore()
  mms.net.resumeHandovers()
  await soon(() => expect([marks(), mms.net.access.waits(node), enabled(sams)]).toEqual([0, false, false]))
}, 90_000)

it('an SSH list that could not be saved is saved later without ending the next person’s editor programs', async () => {
  const net = mms.net as unknown as { config: { editorSystemSshNodes?: NodeId[] }; saveConfig(): void; tunnels: { options: { endpoint: { killDevice(node: NodeId): Promise<void> } } } }
  net.config = { ...net.config, editorSystemSshNodes: [node] }
  net.saveConfig()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const killed = vi.spyOn(net.tunnels.options.endpoint, 'killDevice').mockResolvedValue()
  const save = vi.spyOn(net, 'saveConfig').mockImplementation(() => { throw new Error('disk full') })
  peopleOf(mms).place([node], SAM)
  await settled()
  expect([marks(), mms.net.access.waits(node), killed.mock.calls.length]).toEqual([1, false, 1])
  save.mockRestore()
  mms.net.resumeHandovers()
  await soon(() => expect(marks()).toBe(0))
  expect(killed).toHaveBeenCalledTimes(1)
}, 90_000)

it('once everything has ended, only the note of that is tried again, and no program is looked for', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { tunnels } = mms.net as unknown as { tunnels: { handOver(node: NodeId): void } }
  const killed = vi.spyOn(tunnels, 'handOver')
  const noted = vi.spyOn(peopleOf(mms), 'finished').mockImplementation(() => { throw new Error('disk full') })
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const again = () => timers.mock.calls.find(([work]) => String(work).includes('allEnded'))?.[0] as (() => void) | undefined
  peopleOf(mms).place([node], SAM)
  await soon(() => expect(again()).toBeDefined())
  expect([marks(), mms.net.access.waits(node), killed.mock.calls.length]).toEqual([1, false, 1])
  // What runs by now is Sam's, so losing the right ends it as ever, note or not.
  const net = mms.net as unknown as { programsHandedOver(): NodeId[]; allowedEditorDevices(): NodeId[] }
  expect([net.programsHandedOver(), net.allowedEditorDevices()]).toEqual([[], []])
  noted.mockRestore()
  mms.net.resumeHandovers()
  again()!()
  timers.mockRestore()
  expect([marks(), killed.mock.calls.length]).toEqual([0, 1])
}, 90_000)

it('no sweep of editor programs counts a device that waits as one without the right', async () => {
  const sweeps = () => (mms.net as unknown as { allowedEditorDevices(): NodeId[] | undefined }).allowedEditorDevices()
  let ended = (): void => {}
  const { tunnels } = mms.net as unknown as { tunnels: { options: { endpoint: { killDevice(node: NodeId): Promise<void> } } } }
  vi.spyOn(tunnels.options.endpoint, 'killDevice').mockReturnValue(new Promise<void>((resolve) => (ended = resolve)))
  peopleOf(mms).place([node], SAM)
  expect(sweeps()).toEqual([node])
  await soon(() => expect(mms.net.access.waits(node)).toBe(false))
  // Let go, and its editor programs still being ended.
  expect([sweeps(), marks()]).toEqual([[node], 1])
  ended()
  await soon(() => expect([sweeps(), marks()]).toEqual([[], 0]))
}, 90_000)

it('a storage nobody can read says of no device that it waits, and stops no work', async () => {
  cutShort()
  peopleOf(mms).place([node], SAM)
  const file = mms.net.runtime().db.path
  await mms.stop()
  vi.restoreAllMocks()
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  renameSync(file, `${file}-away`)
  mkdirSync(file)
  mms.net.holdHandovers()
  expect([node, newId('node'), 'local' as const].map((each) => mms.net.access.mayStart(each))).toEqual([true, true, true])
  rmSync(file, { recursive: true })
  renameSync(`${file}-away`, file)
}, 90_000)

it('a storage that opens only later holds the device from the start, and ends its work once it opens', async () => {
  const [theirs, mine] = [overdue(job(node)), overdue(job('local'))]
  cutShort()
  peopleOf(mms).place([node], SAM)
  await mms.stop()
  vi.restoreAllMocks()
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  const ran = runs()
  vi.spyOn(mms.net, 'runtime').mockImplementationOnce(() => { throw new Error('busy') })
  mms.net.holdHandovers()
  expect(mms.net.openedRuntime()).toBeUndefined()
  expect([node, 'local'].map((each) => mms.net.access.mayStart(each as NodeId))).toEqual([false, true])
  vi.spyOn(mms.net, 'holdHandovers').mockImplementation(() => {})
  await mms.start()
  await soon(() => expect(marks()).toBe(0))
  await soon(() => expect(ran).toEqual([mine]), { timeout: 15_000 })
  expect([enabled(theirs), mms.net.access.mayStart(node)]).toEqual([false, true])
}, 90_000)

it('an editor program that could not be ended, or an SSH list that could not be saved, is no finished handover', async () => {
  const net = mms.net as unknown as { config: { editorSystemSshNodes?: NodeId[] }; saveConfig(): void }
  net.config = { ...net.config, editorSystemSshNodes: [node] }
  net.saveConfig()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const save = vi.spyOn(net, 'saveConfig').mockImplementation(() => { throw new Error('disk full') })
  const theirs = job(node)
  peopleOf(mms).place([node], SAM)
  await settled()
  // Their work has ended, so the device is let go, and only that is tried again: never on the next person's work.
  expect([marks(), mms.net.access.waits(node), enabled(theirs)]).toEqual([1, false, false])
  const next = job(node)
  save.mockRestore()
  const editors = vi.spyOn(mms.net, 'editorsHandedOver').mockResolvedValueOnce(false)
  mms.net.resumeHandovers()
  await settled()
  expect([marks(), enabled(next)]).toEqual([1, true])
  editors.mockRestore()
  // Over a start too.
  await restart()
  mms.net.runtime()
  expect([marks(), mms.net.access.waits(node)]).toEqual([1, false])
  mms.net.resumeHandovers()
  await soon(() => expect([marks(), mms.net.access.waits(node)]).toEqual([0, false]))
  expect(enabled(next)).toBe(true)
  await restart()
  mms.net.runtime()
  expect((mms.net as unknown as typeof net).config.editorSystemSshNodes).toEqual([])
}, 90_000)

it('looks for a handover only in a folder and a file of its own', async () => {
  cutShort()
  peopleOf(mms).place([node], SAM)
  const file = mms.net.runtime().db.path
  const [folder, profile] = [dirname(file), dirname(dirname(file))]
  await mms.stop()
  expect(handoversCutShort(profile)).toEqual([node])
  renameSync(folder, `${folder}-away`)
  expect(handoversCutShort(profile)).toEqual([])
  symlinkSync(`${folder}-away`, folder, 'junction')
  expect(() => handoversCutShort(profile)).toThrow(/symlink/)
  rmSync(folder)
  mkdirSync(join(folder, 'net.db'), { recursive: true })
  expect(() => handoversCutShort(profile)).toThrow(/regular file/)
}, 90_000)

it('leaves nothing to do after a handover that finished, a new name or a first answer', async () => {
  peopleOf(mms).place([node], SAM)
  await soon(() => expect(marks()).toBe(0))
  const sams = job(node)
  cutShort()
  peopleOf(mms).change(peopleOf(mms).personOf(node).id, { name: 'Samantha' })
  const { db } = mms.net.runtime()
  const asked = newId('node')
  db.database.prepare("INSERT INTO net_person(id,name,level) VALUES(?,'','full')").run(asked)
  db.database.prepare('INSERT INTO net_node_person(node,person) VALUES(?,?)').run(asked, asked)
  peopleOf(mms).reread()
  const waiting = job(asked)
  peopleOf(mms).place([asked], ME)
  expect(peopleOf(mms).unfinished([node, asked])).toEqual([])
  await restart()
  mms.net.resumeHandovers()
  expect([enabled(sams), enabled(waiting)]).toEqual([true, true])
}, 90_000)

it('a cleanup that ends late clears its own handover only, and the next start tells the later one, once', async () => {
  cutShort()
  const people = peopleOf(mms)
  people.place([node], SAM)
  const first = people.unfinished([node])
  people.place([node], ME)
  people.finished(first)
  expect(marks()).toBe(1)
  await restart()
  const told: unknown[] = []
  peopleOf(mms).onChange((change) => told.push([change.after?.id, change.nodes]))
  mms.net.resumeHandovers()
  mms.net.resumeHandovers()
  expect(told).toEqual([[ME, [node]]])
}, 90_000)

it('takes the way to this computer’s SSH server from the device as well', async () => {
  const net = mms.net as unknown as { config: { editorSystemSshNodes?: NodeId[] }; saveConfig(): void; peopleListener?: () => void }
  const other = newId('node')
  net.config = { ...net.config, editorSystemSshNodes: [node, other] }
  net.saveConfig()
  // Stopped before the first listener.
  net.peopleListener?.()
  cutShort()
  peopleOf(mms).place([node], SAM)
  await restart()
  const list = () => (mms.net as unknown as typeof net).config.editorSystemSshNodes
  expect(list()).toEqual([node, other])
  mms.net.resumeHandovers()
  expect(list()).toEqual([other])
}, 90_000)
