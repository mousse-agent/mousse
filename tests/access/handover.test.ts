/**
 * A device given to somebody else who has Full too (docs/plans/access-by-person.md, rule 8): what the previous person had
 * going from it ends, as the page said beforehand, and no answer they got is given again. Between real profile services
 * paired over the fake network.
 *
 * Inputs: who had it and who gets it (owner, guest), there and back, whether it is connected then, an answer saved by a
 * build before this one; and what is no handover: a new name, a first answer to "Whose is it?", a new connection.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { endsOf } from '../../src/mms/access/revokePerson'
import { ME } from '../../src/shared/accessByPerson'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import type { PersonEnds, Whose } from '../../src/shared/people'
import { qualifyId } from '../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../src/shared/types'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { own, peopleOf, personHere } from './people'
import { NOTHING, WORK, withWork } from './theirWork'

const KIM: Whose = { name: 'Kim', level: 'full' }, SAM: Whose = { name: 'Sam', level: 'full' }

describe('a device given to somebody else with Full', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)
  let made = 0

  async function paired() {
    const n = ++made
    const [desk, laptop] = await Promise.all([fabric.computer(`desk-${n}`), fabric.computer(`laptop-${n}`)])
    const { callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(desk!, laptop!)
    await fabric.connect(laptop!, host)
    return { desk: desk!, laptop: laptop!, node, host }
  }
  const place = (desk: Computer, node: NodeId, whose: Whose) => desk.dispatch('people.place', { device: node, whose }, true)
  const wouldEnd = (desk: Computer, node: NodeId, whose: Whose): Promise<PersonEnds> =>
    desk.dispatch('people.ends', { change: { device: node, whose } }, true) as Promise<PersonEnds>
  const jobs = (desk: Computer) => desk.mms.scheduled.listJobs().map((job) => [job.enabled, job.pausedReason])
  /** An "Always for this thread" rule a person made on `node`, as the run engine keeps it. */
  function rule(desk: Computer, node: NodeId): string {
    const { id } = desk.mms.threads.createThread('Rules')
    const { db } = desk.mms.runEngine.store
    db.statement(
      `INSERT INTO approval_requests(request_id, thread_id, instance_id, provider, action, permission_key, fingerprint, questions, answer_path, status, answered_by, created_at)
       VALUES(?, ?, 'i', 'p', 'command', 'bash', 'fp', '[]', 'live', 'answered', ?, '2026-01-01T00:00:00Z')`
    ).run(`request-${id}`, id, JSON.stringify({ node }))
    db.statement(
      `INSERT INTO approval_rules(thread_id, fingerprint, permission_key, action, summary, granted_under, source_request_id, created_at)
       VALUES(?, 'fp', 'bash', 'command', 'run', 'accept_edits', ?, '2026-01-01T00:00:00Z')`
    ).run(id, `request-${id}`)
    return id
  }
  const rulesOf = (desk: Computer, threadId: string) => desk.mms.runEngine.approvals.listRules(threadId).length
  /** The laptop asks for a new name for a thread of the desk's, under `key`: a retry when it is the same. */
  const rename = async (laptop: Computer, host: NodeId, threadId: string, name: string, key: string): Promise<string> =>
    laptop.mms.netEngine.client(host)
      .rpc(routedNetMethod('threads.rename'), { threadId, name }, { id: newId('rpc') as RpcId, idem: key, deadlineMs: 10_000 })
      .then((reply) => ((reply as { ok: boolean }).ok ? 'answered' : 'refused'), (error: { code: string }) => error.code)

  it.each<[string, Whose, Whose]>([
    ['the owner to a guest', ME, KIM],
    ['one guest to another', KIM, SAM],
    ['a guest to the owner', KIM, ME]
  ])('from %s ends what was going, which is said first, and the owner’s own work goes on', async (_who, from, to) => {
    const { desk, node } = await paired()
    await place(desk, node, from)
    const work = await withWork(desk.mms, node)
    const [theirs, mine] = [rule(desk, node), rule(desk, 'nod_somebody-else' as NodeId)]
    const own = desk.mms.threads.createThread('My own').id
    const kept = desk.mms.scheduled.createJob({ name: 'Mine', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: own, starter: 'local' } as never)

    expect(await wouldEnd(desk, node, to)).toEqual(WORK)
    expect(endsOf(desk.mms, [node])).toEqual(WORK)
    await place(desk, node, to)
    work.finish()
    await work.ended()
    expect(jobs(desk).sort()).toEqual([[false, 'The device it was made on is somebody else’s now'], [true, undefined]])
    expect(desk.mms.scheduled.getJob(kept.id)?.enabled).toBe(true)
    expect([rulesOf(desk, theirs), rulesOf(desk, mine)]).toEqual([0, 1])
  }, 90_000)

  it('ends their shells too, and what they wrote to a bot that has not been read', async () => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, KIM)
    const work = await withWork(desk.mms, node)
    const shells = fabric.shells(desk)
    const project = desk.mms.projects.openProject(fabric.folder())
    const folder = desk.mms.threads.createThread('Folder', project.id, project.path).id
    await laptop.dispatch('pty.create', { threadId: qualifyId(host, folder), agentId: `${PROJECT_SHELL_AGENT_ID}:tab-1` })
    const { service } = desk.mms.personalBots!
    const { bot } = await service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Alpha', description: 'Helps.', clientRequestId: 'make-alpha' })
    // The bot is busy: no turn of its chat starts.
    vi.spyOn(service as unknown as { startAfterSend(): Promise<void> }, 'startAfterSend').mockResolvedValue()
    await service.chatSend({ botId: bot.id, text: 'Look at this.', clientRequestId: 'one', from: { node } })
    expect(service.waitingFrom([node])).toBe(1)

    expect(await wouldEnd(desk, node, SAM)).toEqual({ ...WORK, messages: 2, terminals: 1 })
    await place(desk, node, SAM)
    expect(shells.map((shell) => shell.pty.killed)).toEqual([true])
    await vi.waitFor(() => expect(service.waitingFrom([node])).toBe(0), { timeout: 15_000 })
    work.finish()
    await work.ended()
  }, 90_000)

  it('there and back again brings nothing back, also while the device is away', async () => {
    const { desk, laptop, node } = await paired()
    own(desk, node)
    const work = await withWork(desk.mms, node)
    await fabric.away(laptop)
    await place(desk, node, KIM)
    await place(desk, node, ME)
    work.finish()
    await work.ended()
    expect(personHere(desk, node).id).toBe(ME)
    expect(endsOf(desk.mms, [node])).toEqual(NOTHING)
    expect(jobs(desk).map(([enabled]) => enabled)).toEqual([false])
  }, 90_000)

  it('keeps what is going when nobody else gets it: a new name, a first answer, a new connection', async () => {
    const { desk, laptop, node, host } = await paired()
    // As a device paired before there were people: it may do all it could, and nobody was asked whose it is.
    const { db } = peopleOf(desk.mms) as unknown as { db: { database: { exec(sql: string): void } } }
    peopleOf(desk.mms).forget([node])
    db.database.exec(`INSERT INTO net_person(id,name,level) VALUES('${node}','','full'); INSERT INTO net_node_person(node,person) VALUES('${node}','${node}')`)
    peopleOf(desk.mms).reread()
    const work = await withWork(desk.mms, node)
    const thread = desk.mms.threads.createThread('Plan').id
    expect(await rename(laptop, host, thread, 'First', 'key-1')).toBe('answered')

    expect(await wouldEnd(desk, node, KIM)).toEqual(NOTHING)
    await place(desk, node, KIM)
    const { id } = personHere(desk, node)
    await desk.dispatch('people.change', { person: id, name: 'Kim L' }, true)
    await place(desk, node, id)
    await fabric.away(laptop)
    await fabric.back(laptop)
    await fabric.connect(laptop, host)

    expect(endsOf(desk.mms, [node])).toEqual(WORK)
    // The same person asks again after a lost answer, and has it.
    expect(await rename(laptop, host, thread, 'First', 'key-1')).toBe('answered')
    work.finish()
  }, 90_000)

  it.each<[string, Whose, Whose]>([
    ['owner to guest', ME, KIM],
    ['guest to guest', KIM, SAM]
  ])('%s: a request sent again is neither answered nor run, and a new one is', async (_who, from, to) => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, from)
    const thread = desk.mms.threads.createThread('Plan').id
    const name = () => desk.mms.threads.getThread(thread)!.name
    expect(await rename(laptop, host, thread, 'Theirs', 'key-1')).toBe('answered')
    await desk.dispatch('threads.rename', { threadId: thread, name: 'Since then' })

    await place(desk, node, to)
    expect(await rename(laptop, host, thread, 'Theirs', 'key-1')).toBe('outcome_uncertain')
    expect(name()).toBe('Since then')
    expect(await rename(laptop, host, thread, 'Next', 'key-2')).toBe('answered')
    expect(name()).toBe('Next')
  }, 90_000)
})
