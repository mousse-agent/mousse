/**
 * A handover whose computer stopped between saving the new person and ending the work of the one before: the next start
 * ends it. On a real profile, stopped and started again on the same files; the stop is a cleanup that never runs.
 *
 * Inputs: who has the device then (another guest, the same one again, nobody), and what must not be ended: work made
 * after a handover that did finish, and what a new name or a first answer leaves going.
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

it('a cleanup that ends late clears its own handover only, and one of a device that goes on is told once more', async () => {
  cutShort()
  const people = peopleOf(mms)
  people.place([node], SAM)
  const first = people.unfinished([node])
  people.place([node], ME)
  people.finished(first)
  expect(marks()).toBe(1)
  const told: unknown[] = []
  people.onChange((change) => told.push([change.after?.id, change.nodes]))
  people.resumeHandovers()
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
