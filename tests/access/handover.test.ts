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
import type { PeopleView, PersonEnds, Whose } from '../../src/shared/people'
import { qualifyId } from '../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../src/shared/types'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { letGo, own, peopleOf, personHere } from './people'
import { NOTHING, WORK, withWork } from './theirWork'
import { KEY_B } from '../net/ssh/bed'
import type { EditorEndpointPort } from '../../src/mms/net/editor/endpoint/port'

vi.mock('../../src/mms/net/editor/sshConfig', async (importOriginal) => ({ ...(await importOriginal<object>()), systemSshVerifier: () => async () => ({ ok: true as const }) }))

const KIM: Whose = { name: 'Kim', level: 'full' }, SAM: Whose = { name: 'Sam', level: 'full' }

/** Editor programs are looked for among all of the computer's, which takes a while on a busy one. */
const soon = <T>(check: () => T | Promise<T>, { timeout } = { timeout: 15_000 }) => vi.waitFor(check, { timeout })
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
  const give = (desk: Computer, node: NodeId, whose: Whose) => desk.dispatch('people.place', { device: node, whose }, true)
  /** To its end: from then on the next person may do all of theirs. */
  const place = async (desk: Computer, node: NodeId, whose: Whose) => { await give(desk, node, whose); await letGo(desk, node) }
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
    await soon(() => expect(service.waitingFrom([node])).toBe(0), { timeout: 15_000 })
    work.finish()
    await work.ended()
  }, 90_000)

  it('takes its own way to this computer’s SSH server from it, for good, and nobody else’s', async () => {
    const { desk, node } = await paired()
    await place(desk, node, KIM)
    const net = desk.mms.net as unknown as { config: { editorSystemSshNodes?: NodeId[] }; saveConfig(): void }
    const other = newId('node')
    net.config = { ...net.config, editorSystemSshNodes: [node, other] }
    const save = vi.spyOn(net, 'saveConfig')
    await desk.dispatch('people.change', { person: personHere(desk, node).id, name: 'Kim L' }, true)
    expect(net.config.editorSystemSshNodes).toEqual([node, other])
    await place(desk, node, SAM)
    await place(desk, node, ME)
    expect(net.config.editorSystemSshNodes).toEqual([other])
    expect(save).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  }, 90_000)

  it('while the cleanup fails, the next person gets no answer of the one before, starts nothing, and the page says it waits', async () => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, KIM)
    const thread = desk.mms.threads.createThread('Plan').id
    expect(await rename(laptop, host, thread, 'Plan B', 'kims')).toBe('answered')
    const job = desk.mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: thread, starter: node } as never)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pause = vi.spyOn(desk.mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
    const waits = async () => ((await desk.dispatch('people.list', {}, true)) as PeopleView).people.flatMap(({ name, devices }) => devices.map((each) => [name, each.waits]))
    await give(desk, node, SAM)
    await soon(() => expect(pause).toHaveBeenCalled())
    expect(await waits()).toEqual([['Sam', true]])
    expect(['answered', 'refused']).not.toContain(await rename(laptop, host, thread, 'Plan B', 'kims'))
    expect(['answered', 'refused']).not.toContain(await rename(laptop, host, thread, 'Plan C', 'sams'))
    expect(desk.mms.threads.getThread(thread)?.name).toBe('Plan B')

    // Nothing is held back from somebody who may only read, or nothing: nothing is said of it.
    const sam = personHere(desk, node).id
    await desk.dispatch('people.change', { person: sam, level: 'off' }, true)
    expect(await waits()).toEqual([['Sam', undefined]])
    await desk.dispatch('people.change', { person: sam, level: 'full' }, true)
    expect(await waits()).toEqual([['Sam', true]])

    pause.mockRestore()
    const told = vi.spyOn(desk.mms.events, 'emit')
    // The try before may still be on its way to failing.
    await soon(() => { peopleOf(desk.mms).resumeHandovers(); expect(peopleOf(desk.mms).cutShort(node)).toBe(false) }, { timeout: 15_000 })
    await soon(async () => expect(await waits()).toEqual([['Sam', undefined]]))
    expect(JSON.stringify(told.mock.calls)).toContain('net-engine')
    expect(desk.mms.scheduled.getJob(job.id)?.enabled).toBe(false)
    expect(await rename(laptop, host, thread, 'Plan B', 'kims')).toBe('outcome_uncertain')
    expect(await rename(laptop, host, thread, 'Plan C', 'sams2')).toBe('answered')
    vi.restoreAllMocks()
  }, 90_000)

  it('given to somebody who is Off: a cleanup tried again, and its end, look at no other device’s editor programs', async () => {
    const { desk, node } = await paired()
    await place(desk, node, KIM)
    const { started } = desk.mms.netEngine as unknown as { started: { editor: { reconcile(): void } } }
    const older = (desk.mms.net as unknown as { tunnels: { reconcile(): number } }).tunnels
    desk.mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: desk.mms.threads.createThread('Plan').id, starter: node } as never)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pause = vi.spyOn(desk.mms.scheduled, 'pauseJob').mockImplementation(() => { throw new Error('disk full') })
    await give(desk, node, { name: 'Sam', level: 'off' })
    await soon(() => expect(pause).toHaveBeenCalled())
    const looked = [vi.spyOn(started.editor, 'reconcile'), vi.spyOn(older, 'reconcile')]
    pause.mockRestore()
    await soon(() => { peopleOf(desk.mms).resumeHandovers(); expect(peopleOf(desk.mms).cutShort(node)).toBe(false) }, { timeout: 15_000 })
    for (const each of looked) expect(each).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  }, 90_000)

  it('pairings of one device that different people had go to one: no end of programs but the handover’s own', async () => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, KIM)
    const other = newId('node')
    peopleOf(desk.mms).place([other], { name: 'Lee', level: 'full' })
    await letGo(desk, other)
    const forced: boolean[] = []
    const { editor } = (desk.mms.netEngine as unknown as { started: { editor: { tunnels: { options: { endpoint: EditorEndpointPort } } } } }).started
    vi.spyOn(editor.tunnels.options.endpoint, 'available').mockReturnValue(true)
    vi.spyOn(editor.tunnels.options.endpoint, 'hostKeys').mockReturnValue([KEY_B])
    vi.spyOn(editor.tunnels.options.endpoint, 'serve').mockImplementation((stream) => { stream.on('error', () => {}); return { end: (force) => { forced.push(force); stream.destroy() }, counts: () => ({ exec: 0, shell: 0, sftp: 0, forwards: 0 }) } })
    await laptop.dispatch('net.editor.ssh.prepare', {}, true)
    const theirs = await laptop.mms.net.openEditorTunnel(host)
    // The other pairing's group is told first: the check that follows it finds this one's tunnel.
    peopleOf(desk.mms).place([other, node], SAM)
    expect(await theirs.tunnel.closed).toBe('access_lost')
    expect(forced).toEqual([false])
    await Promise.all([letGo(desk, node), letGo(desk, other)])
    vi.restoreAllMocks()
  }, 90_000)

  it('taking Full away ends the next person’s editor by force, also while the note of the handover could not be deleted', async () => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, KIM)
    const forced: boolean[] = []
    const { editor } = (desk.mms.netEngine as unknown as { started: { editor: { tunnels: { options: { endpoint: EditorEndpointPort } } } } }).started
    vi.spyOn(editor.tunnels.options.endpoint, 'available').mockReturnValue(true)
    vi.spyOn(editor.tunnels.options.endpoint, 'hostKeys').mockReturnValue([KEY_B])
    vi.spyOn(editor.tunnels.options.endpoint, 'serve').mockImplementation((stream) => { stream.on('error', () => {}); return { end: (force) => { forced.push(force); stream.destroy() }, counts: () => ({ exec: 0, shell: 0, sftp: 0, forwards: 0 }) } })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const noted = vi.spyOn(peopleOf(desk.mms), 'finished').mockImplementation(() => { throw new Error('disk full') })
    await place(desk, node, SAM)
    await soon(() => expect(noted).toHaveBeenCalled())
    await laptop.dispatch('net.editor.ssh.prepare', {}, true)
    const sams = await laptop.mms.net.openEditorTunnel(host)
    await desk.dispatch('people.change', { person: personHere(desk, node).id, level: 'read' }, true)
    await sams.tunnel.closed
    expect(forced).toEqual([true])
    vi.restoreAllMocks()
  }, 90_000)

  it('editor programs tried again leave the next person’s browser tunnels alone', async () => {
    const { desk, node } = await paired()
    await place(desk, node, KIM)
    const { editor } = (desk.mms.netEngine as unknown as { started: { editor: { tunnels: { handOver(node: NodeId): void }; loopback: { handOver(node: NodeId): void } } } }).started
    const [programs, browser] = [vi.spyOn(editor.tunnels, 'handOver'), vi.spyOn(editor.loopback, 'handOver')]
    const failing = vi.spyOn(desk.mms.net, 'editorsHandedOver').mockResolvedValueOnce(false)
    await place(desk, node, SAM)
    await soon(() => expect(failing).toHaveBeenCalled())
    expect([programs, browser].map((each) => each.mock.calls.length)).toEqual([1, 1])
    await soon(() => { peopleOf(desk.mms).resumeHandovers(); expect(peopleOf(desk.mms).unfinished([node])).toEqual([]) })
    expect([programs, browser].map((each) => each.mock.calls.length)).toEqual([2, 1])
    vi.restoreAllMocks()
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
    await letGo(desk, node)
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

  it('a message whose files are still being copied never starts, to a thread or a bot, also when the device came back', async () => {
    const { desk, laptop, node, host } = await paired()
    await place(desk, node, KIM)
    const kim = personHere(desk, node).id
    const work = await withWork(desk.mms, node)
    const ask = (method: string, params: Record<string, unknown>) => {
      const key = newId('rpc')
      return laptop.mms.netEngine.client(host).rpc(method, { ...params, clientRequestId: key }, { id: newId('rpc') as RpcId, idem: key, deadlineMs: 10_000 })
    }
    const people = peopleOf(desk.mms)
    /** Kim's other device, so Kim stays known while this one is Sam's. */
    people.place([newId('node')], kim)
    const thereAndBack = () => { people.place([node], SAM); people.place([node], kim) }

    const { threads, runEngine } = desk.mms
    const thread = threads.createThread('Files').id
    const dir = threads.getThreadDir(thread)
    // The copy begins by asking where it goes.
    vi.spyOn(threads, 'getThreadDir').mockImplementation((id) => { if (id === thread) thereAndBack(); return dir })
    const file = { name: 'a.txt', data: Buffer.from('hi').toString('base64') }
    const write = () => ask(routedNetMethod('orchestrator.send'), { threadId: thread, content: 'Read this.', mode: 'agent', files: [file] })
    await expect(write()).rejects.toMatchObject({ code: 'outcome_uncertain' })
    vi.restoreAllMocks()
    expect([runEngine.listRuns(thread), desk.mms.orchestrator.listQueue(thread)]).toEqual([[], []])
    // One sent since does start.
    await letGo(desk, node)
    await expect(write()).resolves.toMatchObject({ ok: true })
    expect(runEngine.listRuns(thread)).toHaveLength(1)
    work.finish()

    const { service } = desk.mms.personalBots!
    const { bot } = await service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Alpha', description: 'Helps.', clientRequestId: 'make-alpha' })
    const stage = async () => ((await ask('bots.stage', { botId: bot.id, offset: 0, dataB64: file.data, name: file.name, size: 2 })) as { stage: string }).stage
    const send = (staged: string) => ask('bots.chat.send', { botId: bot.id, text: 'Read this.', staged: [staged] })
    const accept = vi.spyOn(service as unknown as { startAfterSend(): Promise<void> }, 'startAfterSend').mockResolvedValue()
    const { engine } = service as unknown as { engine: { filesFolder(botId: string): string } }
    const folder = engine.filesFolder(bot.id)
    const staged = await stage()
    let taken = false
    const accepted = service.chatAccept.bind(service)
    vi.spyOn(service, 'chatAccept').mockImplementation((input) => { taken = true; return accepted(input) })
    const copying = vi.spyOn(engine, 'filesFolder').mockImplementation(() => { if (taken) thereAndBack(); taken = false; return folder })
    await expect(send(staged)).rejects.toMatchObject({ code: 'outcome_uncertain' })
    copying.mockRestore()
    expect(accept).not.toHaveBeenCalled()

    await letGo(desk, node)
    // A file sent ahead goes with the person who sent it.
    const left = await stage()
    await place(desk, node, SAM)
    await expect(send(left)).rejects.toMatchObject({ details: { reason: 'stage_not_found' } })
    await expect(send(await stage())).resolves.toMatchObject({ message: { text: 'Read this.' } })
    vi.restoreAllMocks()
  }, 90_000)

  it('takes back the browser tabs they had taken over', async () => {
    const { desk, node } = await paired()
    await place(desk, node, KIM)
    const released = [desk.mms.bridge.botViews, desk.mms.bridge.threadViews].map((views) => vi.spyOn(views, 'releaseNode'))
    await desk.dispatch('people.change', { person: personHere(desk, node).id, name: 'Kim L' }, true)
    expect(released.map((each) => each.mock.calls)).toEqual([[], []])
    await place(desk, node, SAM)
    expect(released.map((each) => each.mock.calls)).toEqual([[[node]], [[node]]])
    vi.restoreAllMocks()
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
