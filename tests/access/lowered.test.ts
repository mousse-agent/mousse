/**
 * A device whose mode is lowered (docs/plans/access-by-device.md, rule 7): what it had going ends, as the page said
 * beforehand, and nothing of it comes back when the mode does. Between real profile services paired over the fake network.
 *
 * Inputs: Full to Read-only, to Off and to removed, there and back, whether it is connected then; and what lowers
 * nothing: the same mode again, other projects of a reader, a new connection.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { endsOf } from '../../src/mms/access/revokeDevice'
import { routedNetMethod } from '../../src/shared/bridge/routed'
import { newId, type NodeId, type RpcId } from '../../src/shared/net'
import type { AccessChange, AccessEnds, Level } from '../../src/shared/access'
import { qualifyId } from '../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../src/shared/types'
import { Fabric, terminalOutput, type Computer } from '../netEngine/checks/harness'
import { give, modeHere } from './modes'
import { NOTHING, WORK, withWork } from './theirWork'

describe('a device that has Full no more', () => {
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
  const set = (desk: Computer, node: NodeId, level: Level, projects?: null[]) => desk.dispatch('deviceAccess.set', { device: node, level, projects }, true)
  const wouldEnd = (desk: Computer, change: AccessChange): Promise<AccessEnds> => desk.dispatch('deviceAccess.ends', change, true) as Promise<AccessEnds>
  const jobs = (desk: Computer) => desk.mms.scheduled.listJobs().map((job) => [job.enabled, job.pausedReason])
  /** An "Always for this thread" rule made on `node`, as the run engine keeps it. */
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

  it.each<[string, Level | 'removed']>([
    ['Read-only', 'read'],
    ['Off', 'off'],
    ['removed', 'removed']
  ])('%s: what was going ends, which is said first, and this computer’s own work goes on', async (_name, to) => {
    const { desk, node } = await paired()
    await set(desk, node, 'full')
    const work = await withWork(desk.mms, node)
    const [its, another] = [rule(desk, node), rule(desk, 'nod_another' as NodeId)]
    const own = desk.mms.threads.createThread('Own').id
    const kept = desk.mms.scheduled.createJob({ name: 'Own', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: own, starter: 'local' } as never)

    expect(await wouldEnd(desk, { device: node, ...(to === 'removed' ? { remove: true } : { level: to }) } as AccessChange)).toEqual(WORK)
    expect(endsOf(desk.mms, [node])).toEqual(WORK)
    if (to === 'removed') await desk.dispatch('deviceAccess.remove', { device: node }, true)
    else await set(desk, node, to)
    work.finish()
    await work.ended()
    expect(jobs(desk).sort()).toEqual([[false, 'The device it was made on no longer has Full here'], [true, undefined]])
    expect(desk.mms.scheduled.getJob(kept.id)?.enabled).toBe(true)
    expect([rulesOf(desk, its), rulesOf(desk, another)]).toEqual([0, 1])
  }, 90_000)

  it('ends its shells too, and what was written on it to a bot that has not been read', async () => {
    const { desk, laptop, node, host } = await paired()
    await set(desk, node, 'full')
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

    expect(await wouldEnd(desk, { device: node, level: 'read' })).toEqual({ ...WORK, messages: 2, terminals: 1 })
    await set(desk, node, 'read')
    expect(shells.map((shell) => shell.pty.killed)).toEqual([true])
    await vi.waitFor(() => expect(service.waitingFrom([node])).toBe(0), { timeout: 15_000 })
    work.finish()
    await work.ended()
  }, 90_000)

  it('keeps all of it, its open terminal too, when the server refuses its Remove, and is served nothing until then', async () => {
    const { desk, laptop, node, host } = await paired()
    await set(desk, node, 'full')
    const work = await withWork(desk.mms, node)
    const shells = fabric.shells(desk)
    const project = desk.mms.projects.openProject(fabric.folder())
    const threadId = qualifyId(host, desk.mms.threads.createThread('Folder', project.id, project.path).id)
    const { ptyId } = await laptop.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-1` })
    const shown = (text: string) => vi.waitFor(() => expect(terminalOutput(laptop.events, ptyId)).toBe(text), { timeout: 15_000 })
    shells[0]!.pty.say('one ')
    await shown('one ')

    const LEAVE = 'account.device.remove'
    desk.fake!.refuse(LEAVE, 'rate_limited')
    const answer = desk.fake!.hold(LEAVE)
    const pressed = expect(desk.dispatch('deviceAccess.remove', { device: node }, true)).rejects.toMatchObject({ message: expect.stringContaining('is still here') })
    await vi.waitFor(() => expect(desk.fake!.held(LEAVE)).toBe(1))
    shells[0]!.pty.say('two ')
    const plan = desk.mms.threads.createThread('Plan').id
    expect(await rename(laptop, host, plan, 'First', 'key-1')).toBe('rate_limited')
    const reads = laptop.mms.netEngine.client(host).rpc(routedNetMethod('threads.list'), {}, { id: newId('rpc') as RpcId, deadlineMs: 10_000 })
    await expect(reads).rejects.toMatchObject({ code: 'rate_limited' })
    expect(terminalOutput(laptop.events, ptyId)).toBe('one ')
    answer()
    await pressed

    // What the shell printed meanwhile comes too, and it takes keys again.
    shells[0]!.pty.say('three')
    await shown('one two three')
    await laptop.dispatch('pty.write', { threadId, ptyId, data: 'y' })
    expect(shells[0]!.pty.written.at(-1)).toBe('y')
    expect(laptop.events.filter(({ type }) => type === 'pty.exit')).toEqual([])
    expect(endsOf(desk.mms, [node])).toEqual({ ...WORK, terminals: 1 })

    // Once the server takes it off, all of it ends.
    desk.fake!.answer(LEAVE, () => ({ removed: true }))
    await desk.dispatch('deviceAccess.remove', { device: node }, true)
    expect(shells[0]!.pty.killed).toBe(true)
    work.finish()
    await work.ended()
  }, 90_000)

  it('loses its own way to this computer’s SSH server for good, and no other device does', async () => {
    const { desk, node } = await paired()
    await set(desk, node, 'full')
    const net = desk.mms.net as unknown as { config: { editorSystemSshNodes?: NodeId[] }; saveConfig(): void }
    const other = newId('node')
    net.config = { ...net.config, editorSystemSshNodes: [node, other] }
    const save = vi.spyOn(net, 'saveConfig')
    await set(desk, node, 'full')
    expect(net.config.editorSystemSshNodes).toEqual([node, other])
    await set(desk, node, 'read')
    await set(desk, node, 'full')
    expect(net.config.editorSystemSshNodes).toEqual([other])
    expect(save).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  }, 90_000)

  it('there and back again brings nothing back, also while the device is away', async () => {
    const { desk, laptop, node } = await paired()
    await set(desk, node, 'full')
    const work = await withWork(desk.mms, node)
    await fabric.away(laptop)
    await set(desk, node, 'off')
    await set(desk, node, 'full')
    work.finish()
    await work.ended()
    expect(modeHere(desk, node).level).toBe('full')
    expect(endsOf(desk.mms, [node])).toEqual(NOTHING)
    expect(jobs(desk).map(([enabled]) => enabled)).toEqual([false])
  }, 90_000)

  it('keeps what is going while it has Full: the same mode again, a new connection', async () => {
    const { desk, laptop, node, host } = await paired()
    await set(desk, node, 'full')
    const work = await withWork(desk.mms, node)
    const thread = desk.mms.threads.createThread('Plan').id
    expect(await rename(laptop, host, thread, 'First', 'key-1')).toBe('answered')

    expect(await wouldEnd(desk, { device: node, level: 'full' })).toEqual(NOTHING)
    await set(desk, node, 'full')
    await fabric.away(laptop)
    await fabric.back(laptop)
    await fabric.connect(laptop, host)

    expect(endsOf(desk.mms, [node])).toEqual(WORK)
    // It asks again after a lost answer, and has it.
    expect(await rename(laptop, host, thread, 'First', 'key-1')).toBe('answered')
    work.finish()
    // A reader has nothing going that another choice of projects would end.
    await set(desk, node, 'read')
    await work.ended()
    expect(await wouldEnd(desk, { device: node, level: 'read', projects: [null] })).toEqual(NOTHING)
  }, 90_000)

  it('a message whose files are still being copied never starts, to a thread or a bot', async () => {
    const { desk, laptop, node, host } = await paired()
    await set(desk, node, 'full')
    const work = await withWork(desk.mms, node)
    const ask = (method: string, params: Record<string, unknown>) => {
      const key = newId('rpc')
      return laptop.mms.netEngine.client(host).rpc(method, { ...params, clientRequestId: key }, { id: newId('rpc') as RpcId, idem: key, deadlineMs: 10_000 })
    }
    const lower = () => give(desk, node, 'read')

    const { threads, runEngine } = desk.mms
    const thread = threads.createThread('Files').id
    const dir = threads.getThreadDir(thread)
    // The copy begins by asking where it goes.
    vi.spyOn(threads, 'getThreadDir').mockImplementation((id) => { if (id === thread) lower(); return dir })
    const file = { name: 'a.txt', data: Buffer.from('hi').toString('base64') }
    const write = () => ask(routedNetMethod('orchestrator.send'), { threadId: thread, content: 'Read this.', mode: 'agent', files: [file] })
    await expect(write()).rejects.toMatchObject({ code: 'outcome_uncertain' })
    vi.restoreAllMocks()
    expect([runEngine.listRuns(thread).filter(({ startedAt }) => startedAt), desk.mms.orchestrator.listQueue(thread)]).toEqual([[], []])
    // One sent once it has Full again does start.
    give(desk, node, 'full')
    await expect(write()).resolves.toMatchObject({ ok: true })
    expect(runEngine.listRuns(thread).filter(({ status }) => status !== 'cancelled')).toHaveLength(1)
    work.finish()

    const { service } = desk.mms.personalBots!
    const { bot } = await service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Alpha', description: 'Helps.', clientRequestId: 'make-alpha' })
    const stage = async () => ((await ask('bots.stage', { botId: bot.id, offset: 0, dataB64: file.data, name: file.name, size: 2 })) as { stage: string }).stage
    const send = (staged: string) => ask('bots.chat.send', { botId: bot.id, text: 'Read this.', staged: [staged] })
    const { engine } = service as unknown as { engine: { filesFolder(botId: string): string } }
    const folder = engine.filesFolder(bot.id)
    const staged = await stage()
    let taken = false
    const accepted = service.chatAccept.bind(service)
    vi.spyOn(service, 'chatAccept').mockImplementation((input) => { taken = true; return accepted(input) })
    const copying = vi.spyOn(engine, 'filesFolder').mockImplementation(() => { if (taken) lower(); taken = false; return folder })
    await expect(send(staged)).rejects.toMatchObject({ code: 'outcome_uncertain' })
    copying.mockRestore()
    // It is in the chat, and no turn takes it.
    await vi.waitFor(() => expect(service.waitingFrom([node])).toBe(0), { timeout: 15_000 })
    expect(desk.mms.runEngine.store.listNonTerminalRuns().filter((run) => run.starter === node && run.threadId !== thread)).toEqual([])
    const began = vi.spyOn(service as unknown as { startAfterSend(): Promise<void> }, 'startAfterSend').mockResolvedValue()

    // A file sent ahead goes with the access it was sent with.
    give(desk, node, 'full')
    const left = await stage()
    lower()
    give(desk, node, 'full')
    await expect(send(left)).rejects.toMatchObject({ details: { reason: 'stage_not_found' } })
    await expect(send(await stage())).resolves.toMatchObject({ message: { text: 'Read this.' } })
    expect(began).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  }, 90_000)

  it('gives back the browser tabs it had taken over', async () => {
    const { desk, node } = await paired()
    await set(desk, node, 'full')
    const released = [desk.mms.bridge.botViews, desk.mms.bridge.threadViews].map((views) => vi.spyOn(views, 'releaseNode'))
    await set(desk, node, 'full')
    expect(released.map((each) => each.mock.calls)).toEqual([[], []])
    await set(desk, node, 'read')
    expect(released.map((each) => each.mock.calls)).toEqual([[[node]], [[node]]])
    vi.restoreAllMocks()
  }, 90_000)

  it('there and back again, a request sent once more is run no second time', async () => {
    const { desk, laptop, node, host } = await paired()
    await set(desk, node, 'full')
    const thread = desk.mms.threads.createThread('Plan').id
    const name = () => desk.mms.threads.getThread(thread)!.name
    expect(await rename(laptop, host, thread, 'Its own', 'key-1')).toBe('answered')
    await desk.dispatch('threads.rename', { threadId: thread, name: 'Since then' })

    await set(desk, node, 'off')
    await set(desk, node, 'full')
    expect(await rename(laptop, host, thread, 'Its own', 'key-1')).toBe('answered')
    expect(name()).toBe('Since then')
    expect(await rename(laptop, host, thread, 'Next', 'key-2')).toBe('answered')
    expect(name()).toBe('Next')
  }, 90_000)
})
