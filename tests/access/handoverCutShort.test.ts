/**
 * A handover whose computer stopped between saving the new person and ending the work of the one before: the next start
 * ends it. On a real profile, stopped and started again on the same files; the stop is a cleanup that never runs.
 *
 * Inputs: who has the device then (another guest, the same one again, nobody); a schedule already due at that start,
 * networking off; a step that fails, an editor program that ends late and a new name meanwhile, which leave the mark; and
 * what must not be ended: work made after a handover that did finish, and what a new name or a first answer leaves going.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { ME } from '../../src/shared/accessByPerson'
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
  node = newId('node')
  await start()
  peopleOf(mms).place([node], KIM)
})
afterEach(async () => {
  await mms.stop()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
})

const job = (starter: string) =>
  mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: mms.threads.createThread('Work').id, starter } as never).id
const enabled = (id: string) => mms.scheduled.getJob(id)?.enabled
const marks = () => peopleOf(mms).unfinished([node]).length
/** The computer stops before anything the change ends has ended. */
const cutShort = () => vi.spyOn(mms.net.runtime().access, 'revokePerson').mockResolvedValue()
/** Stops, starts on the same files, and turns Bridge on, which is when the cleanup goes on. */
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

  mms.bridge.activateBridge()
  expect([enabled(theirs), enabled(mine)]).toEqual([false, true])
  await vi.waitFor(() => expect(marks()).toBe(0))
  // What is made from now on is the next person's, at another start too.
  const next = job(node)
  await restart()
  mms.bridge.activateBridge()
  expect(enabled(next)).toBe(true)
}, 90_000)

it('ends it before anything of theirs that is due can start, with networking off', async () => {
  const due = (id: string) => {
    const { store } = mms.scheduled as unknown as { store: { updateJob(id: string, change: object): unknown } }
    store.updateJob(id, { nextRunAt: '2000-01-01T00:00:00.000Z', state: 'scheduled' })
  }
  const [theirs, mine] = [job(node), job('local')]
  cutShort()
  peopleOf(mms).place([node], SAM)
  await mms.stop()
  vi.restoreAllMocks()
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  for (const id of [theirs, mine]) due(id)
  const ran: string[] = []
  const { runner } = mms.scheduled as unknown as { runner: { runIsolated(prompt: string, options: { job?: { id: string }; jobId?: string }): Promise<unknown> } }
  vi.spyOn(runner, 'runIsolated').mockImplementation(async (_prompt, options) => { ran.push(JSON.stringify(options)); return { ok: true, text: '' } })
  // Asked in between, by the bots' own start for one.
  mms.net.holdHandovers()
  expect([mms.net.access.mayStart(node), mms.net.access.mayStart('local')]).toEqual([false, true])
  await mms.start()
  await vi.waitFor(() => expect(ran.length).toBeGreaterThan(0), { timeout: 15_000 })
  expect(ran.filter((options) => options.includes(theirs))).toEqual([])
  expect(ran.filter((options) => options.includes(mine))).toHaveLength(1)
  expect(mms.scheduled.getJob(theirs)).toMatchObject({ enabled: false, pausedReason: 'The device it was made on is somebody else’s now' })
  expect(mms.net.access.mayStart(node)).toBe(true)
  await vi.waitFor(() => expect(marks()).toBe(0))
}, 90_000)

it('stays to be done while a step failed, an editor program still ends or only a name changed', async () => {
  const theirs = job(node)
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100))
  vi.spyOn(mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  peopleOf(mms).place([node], SAM)
  await settled()
  peopleOf(mms).change(peopleOf(mms).personOf(node).id, { name: 'Samantha' })
  await settled()
  expect([enabled(theirs), marks()]).toEqual([true, 1])

  await restart()
  let ended = (): void => {}
  vi.spyOn(mms.net, 'editorsHandedOver').mockReturnValue(new Promise<void>((resolve) => (ended = resolve)))
  mms.bridge.activateBridge()
  await settled()
  expect([enabled(theirs), marks()]).toEqual([false, 1])
  ended()
  await vi.waitFor(() => expect(marks()).toBe(0))
}, 90_000)

it('leaves nothing to do after a handover that finished, a new name or a first answer', async () => {
  peopleOf(mms).place([node], SAM)
  await vi.waitFor(() => expect(marks()).toBe(0))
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
  mms.bridge.activateBridge()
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
  mms.bridge.activateBridge()
  expect(list()).toEqual([other])
}, 90_000)
