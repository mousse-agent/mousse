/**
 * Setting a bot of another computer up from a window (#2030, slice 10), over two real daemons paired through the
 * engine. The viewer's window names the owner's bot by its qualified id; the owner's gate decides.
 *
 * - Below Full access there (Use), every setup row is the owner's refusal, and nothing changes there; New bot's
 *   Lives on lists no computer.
 * - At Full, each one runs there: About, Rename, a sentence, Pause and Resume, its model rows, which devices reach it
 *   (the viewer always among them), a new bot made there and deleted.
 * - Lowered to Work on threads, it can no longer set the bot up; with Full control it may turn on Allow everything.
 * - Rows kept to the bot's own computer are refused at once, and nothing is sent.
 * - At Full, clearing the chat, `/forget`, `/reset`, a custom model slot and a new schedule (#2030, slice 10b) run there;
 *   at Use each is refused and nothing runs. A custom slot or a schedule the bot's computer can't keep is a plain bad
 *   request in its words, never "it may have run".
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { qualifyId } from '../../../src/shared/threadRef'
import { accessPreset } from '../../../src/shared/net/accessPresets'
import { BOT_FULL_TRUST_PERMISSION } from '../../../src/shared/bots/personal/manifest'
import type { RoutedClient } from '../../../src/mms/bridge/routed/RoutedClient'
import type { ProviderUsage } from '../../../src/shared/providerAuth'
import { keepUsage, usageStore } from '../../../src/mms/usage/UsageStore'
import { Fabric, codeOf, type Computer } from './harness'

describe('setting up a bot of another computer from a window', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let viewerOnOwner: NodeId
  let ownerOnViewer: NodeId
  let keeper: string
  let q: string
  const refused = async (call: Promise<unknown>): Promise<{ code?: string; message?: string; details?: any }> => {
    try {
      await call
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return { code: typeof code === 'string' ? code : codeOf(error), message: (error as Error).message, details: (error as { details?: unknown }).details }
    }
    throw new Error('The call was not refused.')
  }
  const sent = (from: number): string[] =>
    fabric.crossed
      .slice(from)
      .filter((row) => row.from === viewer.endpoint && row.label === 'mousse.botrpc' && row.header.t === 'call' && String(row.header.method).startsWith('bots.'))
      .map((row) => String(row.header.method))
  const service = () => owner.mms.personalBots!.service
  const LOOK = { colour: 'teal', accessory: 'cap' }
  /** Every setup row, as the window sends it, for the owner's bot `botId` (qualified). */
  const setupCalls = (botId: string): Array<[string, Record<string, unknown>]> => [
    ['bots.update', { botId, name: 'Renamed' }],
    ['bots.update', { botId, description: 'Keeps the servers up.' }],
    ['bots.personal.pause', { botId }],
    ['bots.personal.resume', { botId }],
    ['bots.model.get', { botId }],
    ['bots.model.choices', { node: ownerOnViewer }],
    ['bots.model.setImage', { botId, pick: null }],
    ['bots.model.setSlots', { botId, slots: { work: null } }],
    ['bots.devices.get', { botId }],
    ['bots.devices.set', { botId, access: { mode: 'this_computer' } }],
    ['bots.create', { node: ownerOnViewer, look: LOOK, description: 'Made from the viewer', clientRequestId: 'setup-use-create' }],
    ['bots.delete', { botId }],
    ['bots.chat.clear', { botId }],
    ['bots.memory.wipe', { botId, keep: 'saved' }],
    ['bots.reset', { botId }],
    ['bots.model.setCustom', { botId, name: 'research', pick: null }],
    ['bots.schedules.add', { botId, when: { kind: 'interval', minutes: 60 }, prompt: 'Check the servers.' }],
    ...fullRows(botId)
  ]
  /** Full rows that change what the bot keeps or may do, for ids the bot does not have: at Full, its computer answers each. */
  const fullRows = (botId: string): Array<[string, Record<string, unknown>]> => [
    ['bots.memory.edit', { botId, id: 'm999999', text: 'Changed' }],
    ['bots.memory.forget', { botId, id: 'm999999' }],
    ['bots.schedules.remove', { botId, scheduleId: 'no-such-schedule' }],
    ['bots.schedules.setPaused', { botId, scheduleId: 'no-such-schedule', paused: true }],
    ['bots.reminders.cancel', { botId, reminderId: 'rem_00000000-0000-4000-8000-000000000000' }],
    ['bots.permissions.revoke', { botId, permissionId: 'no-such-permission' }],
    ['bots.asks.answer', { botId, askId: 'esc_00000000-0000-4000-8000-000000000000', answer: 'not_now' }],
    ['bots.memory.export', { botId, dir: join(tmpdir(), `mousse-no-such-folder-${process.pid}`) }]
  ]
  /** The viewer's access here, from which its bot level follows (`botLevelOf`). */
  const level = async (fields: Record<string, unknown>) => {
    await owner.dispatch('bridge.policy', { node: viewerOnOwner, ...fields }, true)
  }
  const reconnect = () => vi.waitFor(async () => {
    await fabric.connect(viewer, ownerOnViewer)
    await viewer.dispatch('bots.get', { botId: q })
  }, { timeout: 60_000 })
  /** Full control there, once the viewer has learned it (Lives on offers the owner). */
  const atFull = async () => {
    await level({ ...accessPreset('full').fields })
    await reconnect()
    await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).computers).toHaveLength(1), { timeout: 30_000 })
  }

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    viewerOnOwner = paired.callerOnOwner
    ownerOnViewer = paired.ownerOnCaller
    await fabric.settle()
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    vi.spyOn(viewer.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    keeper = (await service().create({ look: LOOK, name: 'Server keeper', description: 'keeper', clientRequestId: 'setup-bot-1' })).bot.id
    owner.mms.botDeviceAccess.set(keeper, { mode: 'chosen', nodes: [viewerOnOwner] })
    q = qualifyId(ownerOnViewer, keeper)
    // Everything of Full control but Full access itself: at Use.
    await level({ ...accessPreset('full').fields, maxPermissionMode: 'auto' })
    await reconnect()
    await vi.waitFor(() => expect(viewer.mms.bridge.remoteBots.row(ownerOnViewer, keeper)?.offline).toBeUndefined(), { timeout: 30_000 })
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('at Use, every setup row is the owner’s refusal and nothing changes there; Lives on lists no computer', async () => {
    const before = { summary: service().get(keeper).summary, access: owner.mms.botDeviceAccess.get(keeper).access, bots: service().list().bots.length, runs: service().get(keeper).runs.length }
    const ran = [vi.spyOn(service(), 'chatClear'), vi.spyOn(service(), 'memoryWipe'), vi.spyOn(service(), 'reset'), vi.spyOn(service(), 'modelCustomSet')]
    for (const [method, params] of setupCalls(q)) {
      const no = await refused(viewer.dispatch(method, params))
      expect(no, method).toMatchObject({ code: 'computer_forbidden', details: { reason: 'bots_full_needed', node: ownerOnViewer } })
    }
    expect(service().get(keeper).summary).toMatchObject({ name: before.summary.name, description: before.summary.description })
    expect(service().get(keeper).summary.paused).toBeFalsy()
    expect(owner.mms.botDeviceAccess.get(keeper).access).toEqual(before.access)
    expect(service().list().bots).toHaveLength(before.bots)
    expect(service().get(keeper).runs).toHaveLength(before.runs)
    for (const spy of ran) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore() }
    // Allow everything is a setup row too.
    expect(await refused(viewer.dispatch('bots.permissions.set', { botId: q, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true })))
      .toMatchObject({ details: { reason: 'bots_full_needed' } })
    const listed = await viewer.dispatch('bots.remote.list', {})
    expect(listed.computers).toEqual([])
    expect(listed.bots.find((bot: { id: string }) => bot.id === q)?.lives.level).toBeUndefined()
  }, 120_000)

  it('at Full, each setup row runs on the bot’s computer, the viewer always reaches it, and a bot made there is deleted from here', async () => {
    const asked = vi.spyOn((viewer.mms.bridge.remoteBots as unknown as { options: { client: Pick<RoutedClient, 'callBot'> } }).options.client, 'callBot')
    await level({ maxPermissionMode: 'full' })
    // The viewer learns its level there from its bots feed, and Lives on offers that computer.
    await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).computers).toEqual([{ node: ownerOnViewer, name: expect.any(String), models: expect.any(String) }]), { timeout: 30_000 })
    const listed = await viewer.dispatch('bots.remote.list', {})
    expect(listed.bots.find((bot: { id: string }) => bot.id === q)?.lives).toMatchObject({ level: 'full' })
    // The bots did not ask for it: the feed carried it.
    expect(asked.mock.calls.filter(([, method]) => method === 'bridge.access.mine')).toEqual([])
    asked.mockRestore()

    expect((await viewer.dispatch('bots.update', { botId: q, name: 'Renamed' })).bot).toMatchObject({ id: q, name: 'Renamed' })
    expect(service().get(keeper).summary.name).toBe('Renamed')
    await viewer.dispatch('bots.update', { botId: q, description: 'Keeps the servers up.' })
    expect(service().get(keeper).summary.description).toBe('Keeps the servers up.')
    await viewer.dispatch('bots.update', { botId: q, look: { colour: 'purple', accessory: 'crown' } })
    expect(service().get(keeper).summary.look).toMatchObject({ colour: 'purple', accessory: 'crown' })
    await viewer.dispatch('bots.personal.pause', { botId: q })
    expect(service().get(keeper).summary.state).toBe('paused')
    await viewer.dispatch('bots.personal.resume', { botId: q })
    expect(service().get(keeper).summary.state).not.toBe('paused')

    // Its model rows, with the choices of its own computer only.
    expect(await viewer.dispatch('bots.model.get', { botId: q })).toBeDefined()
    const choices = await viewer.dispatch('bots.model.choices', { node: ownerOnViewer })
    expect(choices.computers.map((computer: { id: string }) => computer.id)).toEqual(['this_computer'])
    expect(await viewer.dispatch('bots.model.setImage', { botId: q, pick: null })).toMatchObject({ bot: { id: q } })

    // Which devices reach it: the viewer is marked as the device in hand, and is never left out.
    // The owner opened no connection to the viewer here: the viewer, which is calling, is listed all the same.
    const devices = await viewer.dispatch('bots.devices.get', { botId: q })
    expect(devices.access).toEqual({ mode: 'chosen', nodes: [viewerOnOwner] })
    expect(devices.devices.find((device: { node: string }) => device.node === viewerOnOwner)).toMatchObject({ caller: true })
    const set = await viewer.dispatch('bots.devices.set', { botId: q, access: { mode: 'this_computer' } })
    expect(set.access).toEqual({ mode: 'chosen', nodes: [viewerOnOwner] })
    expect(owner.mms.botDeviceAccess.get(keeper).access).toEqual({ mode: 'chosen', nodes: [viewerOnOwner] })

    // A new bot made there from here: it lives there, the viewer reaches it, and it is deleted from here.
    const made = await viewer.dispatch('bots.create', { node: ownerOnViewer, look: LOOK, description: 'Made from the viewer', clientRequestId: 'setup-full-create' })
    const madeId = String(made.bot.id)
    expect(madeId.startsWith(`${ownerOnViewer}:`)).toBe(true)
    const local = madeId.slice(ownerOnViewer.length + 1)
    expect(service().get(local).summary.description).toBe('Made from the viewer')
    expect(owner.mms.botDeviceAccess.get(local).access).toEqual({ mode: 'chosen', nodes: [viewerOnOwner] })
    expect(viewer.mms.personalBots!.service.list().bots.some((bot) => bot.description === 'Made from the viewer')).toBe(false)
    await viewer.dispatch('bots.delete', { botId: madeId })
    expect(() => service().get(local)).toThrow()
  }, 180_000)

  it('at Full with "Work on threads" off there, a change of that computer’s models reaches the window on its bots feed, and nothing of it at Use', async () => {
    await atFull()
    await owner.dispatch('netEngine.workOnThreads', { enabled: false }, true)
    const revision = async (): Promise<string | undefined> =>
      (await viewer.dispatch('bots.remote.list', {})).computers.find((computer: { node: string }) => computer.node === ownerOnViewer)?.models
    const listedThere = vi.spyOn(owner.mms.harness!, 'listedLlmProviders')
    try {
      await vi.waitFor(async () => expect(await revision()).toEqual(expect.any(String)), { timeout: 30_000 })
      const before = await revision()
      const events = viewer.events.length
      // An entry there gains a model with its levels (no projects list comes from there: threads are not shared).
      listedThere.mockReturnValue([{ id: 'openrouter', instanceId: 'entry-new', label: 'New entry', models: [{ id: 'model-new', label: 'New', efforts: ['low', 'high'] }] }] as never)
      owner.mms.settings.set({})
      await vi.waitFor(async () => expect(await revision()).not.toBe(before), { timeout: 30_000 })
      // The windows were told to read the list again, which carries it.
      expect(viewer.events.slice(events).some((event) => event.type === 'bots.changed' && (event.data as { remote?: boolean }).remote === true)).toBe(true)
      // At Use the feed says nothing of that computer's models.
      await level({ maxPermissionMode: 'auto' })
      await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).computers).toEqual([]), { timeout: 30_000 })
      expect(viewer.mms.bridge.remoteBots.computers().find((computer) => computer.node === ownerOnViewer)?.models).toBeUndefined()
    } finally {
      listedThere.mockRestore()
      owner.mms.settings.set({})
      await owner.dispatch('netEngine.workOnThreads', { enabled: true }, true)
    }
  }, 180_000)

  it('at Full, the bot’s header follows a Talk saved there, to another entry or another model of it, and a first reading kept after the chat opened; at Use, the usage without the rows', async () => {
    await atFull()
    const bots = owner.mms.personalBots!
    const was = bots.ownerSlots(keeper)
    // The owner's entries and their readings, set by hand: no provider is read on either computer.
    const listing = vi.spyOn(owner.mms.harness!, 'llmProviders').mockResolvedValue([
      { id: 'openrouter', instanceId: 'entry-a', label: 'Router A', models: [{ id: 'model-a', label: 'Model A' }] },
      { id: 'zai', instanceId: 'entry-b', label: 'Router B', models: [{ id: 'model-b', label: 'Model B' }, { id: 'model-b2', label: 'Model B2' }] }
    ] as never)
    const listed = vi.spyOn(owner.mms.providerAccess, 'usageSlots').mockReturnValue([{ id: 'entry-a', label: 'Router A', instanceId: 'entry-a' }, { id: 'entry-b', label: 'Router B', instanceId: 'entry-b' }])
    const leased = vi.spyOn(usageStore(owner.mms), 'watch').mockReturnValue(true)
    const reading = (id: string, left: number): ProviderUsage => ({ id, label: id, status: 'available', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: left }] })
    bots.setOwnerSlots(keeper, { talk: { instanceId: 'entry-a', model: 'model-a' } })
    const before = viewer.events.length
    const told = () => viewer.events.slice(before).filter((event) => event.type === 'bots.usage' && (event.data as { botId?: string }).botId === q)
      .map((event) => event.data as { usage: any; rows?: string })
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    try {
      // Nothing read there yet: the window hears which provider, that it is being read, and the rows' revision.
      await vi.waitFor(() => expect(told().at(-1)?.usage).toEqual({ state: 'reading', provider: 'openrouter' }), { timeout: 30_000 })
      const first = told().at(-1)!.rows
      expect(first).toEqual(expect.any(String))
      // The first reading there, kept once the chat is open, reaches it.
      keepUsage(owner.mms, reading('entry-a', 64))
      await vi.waitFor(() => expect(told().at(-1)?.usage).toMatchObject({ state: 'shown', provider: 'openrouter', limits: [{ label: '5-hour', left: 64 }] }), { timeout: 30_000 })
      // Talk saved on another entry there, as About saves it: its provider and the rows' revision move together.
      keepUsage(owner.mms, reading('entry-b', 80))
      bots.setOwnerSlots(keeper, { talk: { instanceId: 'entry-b', model: 'model-b' } })
      await vi.waitFor(() => expect(told().at(-1)?.usage).toMatchObject({ provider: 'zai', limits: [{ label: '5-hour', left: 80 }] }), { timeout: 30_000 })
      const second = told().at(-1)!.rows
      expect(second).toEqual(expect.any(String))
      expect(second).not.toBe(first)
      // Another model of the same entry: the same usage, and the rows' revision moves, so the window reads the rows again.
      bots.setOwnerSlots(keeper, { talk: { instanceId: 'entry-b', model: 'model-b2' } })
      await vi.waitFor(() => expect(told().at(-1)?.rows).not.toBe(second), { timeout: 30_000 })
      expect(told().at(-1)).toMatchObject({ rows: expect.any(String), usage: { provider: 'zai', limits: [{ label: '5-hour', left: 80 }] } })
      const atFullRows = new Set(told().map((event) => event.rows))
      // At Use the window still hears the usage, and its row no longer carries the rows' revision; a rows change there
      // tells it nothing new of them.
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
      await level({ maxPermissionMode: 'auto' })
      await reconnect()
      const atUse = viewer.events.length
      await viewer.dispatch('bots.focus', { botId: q, focused: true })
      const heard = () => viewer.events.slice(atUse).filter((event) => event.type === 'bots.usage' && (event.data as { botId?: string }).botId === q).map((event) => event.data as { usage: any; rows?: string })
      await vi.waitFor(() => {
        expect(heard().at(-1)?.usage).toMatchObject({ state: 'shown', provider: 'zai' })
        expect(heard().at(-1)?.rows).toBeUndefined()
      }, { timeout: 30_000 })
      bots.setOwnerSlots(keeper, { talk: { instanceId: 'entry-b', model: 'model-b' } })
      bots.setImagePick(keeper, null)
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(heard().at(-1)?.rows).toBeUndefined()
      expect(heard().every((event) => atFullRows.has(event.rows) || event.rows === undefined)).toBe(true)
    } finally {
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
      bots.setOwnerSlots(keeper, was)
      listing.mockRestore()
      listed.mockRestore()
      leased.mockRestore()
    }
  }, 180_000)

  it('lowered to Work on threads it can no longer set the bot up; with Full control it may turn on Allow everything', async () => {
    await level({ ...accessPreset('work').fields })
    await reconnect()
    const no = await refused(viewer.dispatch('bots.permissions.set', { botId: q, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true }))
    // In the owner's own words, naming the computer and what it takes, not a generic refusal.
    expect(no).toMatchObject({ code: 'computer_forbidden', details: { reason: 'bots_full_needed' } })
    expect(no.message).toMatch(/lets this device use its bots, not set them up\. That needs Full control there\.$/)
    expect(service().get(keeper).fullTrust).not.toBe(true)
    await level({ ...accessPreset('full').fields })
    await reconnect()
    await viewer.dispatch('bots.permissions.set', { botId: q, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: true })
    expect(service().get(keeper).fullTrust).toBe(true)
    await viewer.dispatch('bots.permissions.set', { botId: q, permissionId: BOT_FULL_TRUST_PERMISSION, enabled: false })
  }, 120_000)

  it('at Full, a row kept to the bot’s own computer is still refused at once, and nothing is sent', async () => {
    const from = fabric.crossed.length
    for (const [method, params] of [
      ['bots.facePicture.save', { botId: q, key: 'k', png: 'aGk=' }],
      ['bots.browser.files', { botId: q, viewId: 'v', holdId: 'h', paths: [] }]
    ] as const) {
      const no = await refused(viewer.dispatch(method, params))
      expect(no.code, method).toBe('not_available_remotely')
    }
    expect(sent(from)).toEqual([])
  }, 60_000)

  it('at Full, memory, schedule, reminder, permission and ask rows reach the bot’s computer, which answers them', async () => {
    await atFull()
    for (const [method, params] of fullRows(q)) {
      const from = fabric.crossed.length
      const no = await refused(viewer.dispatch(method, params))
      // The bot there has no such entry: its own answer, never the bot level's.
      expect(no.details?.reason ?? '', method).not.toMatch(/^bots_/)
      expect(no.code, method).not.toBe('not_available_remotely')
      expect(sent(from), method).toEqual([method])
      // A memory export's folder that is not there: said in the words of the bot's computer.
      if (method === 'bots.memory.export') expect(no).toMatchObject({ code: 'invalid_params', message: 'That folder is not there. Pick another one.' })
    }
  }, 60_000)

  it('at Full, clearing the chat, forgetting, a fresh start, a custom model slot and a new schedule run on the bot’s computer', async () => {
    await atFull()
    const ran = { clear: vi.spyOn(service(), 'chatClear'), wipe: vi.spyOn(service(), 'memoryWipe'), reset: vi.spyOn(service(), 'reset') }
    try {
      expect(await viewer.dispatch('bots.chat.clear', { botId: q })).toEqual({})
      expect(ran.clear).toHaveBeenCalledWith(keeper, viewerOnOwner)
      expect(await viewer.dispatch('bots.memory.wipe', { botId: q, keep: 'saved' })).toMatchObject({ forgotten: expect.any(Number) })
      expect(ran.wipe).toHaveBeenCalledWith(keeper, 'saved', viewerOnOwner)
      expect((await viewer.dispatch('bots.reset', { botId: q })).bot).toMatchObject({ id: q })
      expect(ran.reset).toHaveBeenCalledWith(keeper, viewerOnOwner)
    } finally {
      for (const spy of Object.values(ran)) spy.mockRestore()
    }
    // A custom slot is the bot's computer's to check: a base slot's name, or removing a slot the bot doesn't have, is its
    // own refusal, sent and answered there before the call is taken: a plain bad request in its words, never "it may
    // have run".
    const from = fabric.crossed.length
    for (const [name, says] of [['talk', 'talk is a base slot.'], ['research', 'No slot named research.']] as const) {
      const slot = await refused(viewer.dispatch('bots.model.setCustom', { botId: q, name, pick: null }))
      expect(slot, name).toMatchObject({ code: 'invalid_params', message: says })
    }
    expect(sent(from)).toEqual(['bots.model.setCustom', 'bots.model.setCustom'])
    // So is a schedule it can't keep: an interval past a year, or a model it no longer offers. Nothing is added.
    const kept = service().get(keeper).runs.length
    for (const [what, params, says] of [
      ['interval', { when: { kind: 'interval', minutes: 400 * 24 * 60 }, prompt: 'Check the servers.' }, 'An interval is a whole number of minutes, at least 1.'],
      ['model', { when: { kind: 'interval', minutes: 90 }, prompt: 'Check the servers.', model: 'no-such-model' }, 'The model you picked is not available now. Pick another one.']
    ] as const) {
      const no = await refused(viewer.dispatch('bots.schedules.add', { botId: q, ...params }))
      expect(no, what).toMatchObject({ code: 'invalid_params', message: says })
    }
    expect(service().get(keeper).runs).toHaveLength(kept)
    // A schedule added from here is the owner's, listed there and in the detail the window gets back.
    const before = service().get(keeper).runs.length
    const detail = await viewer.dispatch('bots.schedules.add', { botId: q, when: { kind: 'interval', minutes: 90 }, prompt: 'Check the servers.' })
    expect(service().get(keeper).runs).toHaveLength(before + 1)
    expect(detail.runs).toHaveLength(before + 1)
    expect(detail.summary.id).toBe(q)
    const known = new Set(detail.runs.map((run: { id: string }) => run.id))
    const added = service().get(keeper).runs.find((run) => known.has(run.id) && run.does?.includes('Check the servers'))
    expect(added).toBeDefined()
    // Pause and Resume on its row: Automations' own pause never answers another computer for a bot's automation.
    expect(await refused(viewer.dispatch('scheduled.pause', { id: qualifyId(ownerOnViewer, added!.jobId!) }))).toMatchObject({ code: 'job_not_found' })
    const pausedRun = async (paused: boolean) => (await viewer.dispatch('bots.schedules.setPaused', { botId: q, scheduleId: added!.id, paused })).runs.find((run: { id: string }) => run.id === added!.id)
    expect(await pausedRun(true)).toMatchObject({ paused: true })
    expect(owner.mms.scheduled.getJob(added!.jobId!)?.state).toBe('paused')
    expect((await pausedRun(false)).paused).toBeUndefined()
    expect(owner.mms.scheduled.getJob(added!.jobId!)?.state).not.toBe('paused')
    await viewer.dispatch('bots.schedules.remove', { botId: q, scheduleId: added!.id })
    expect(service().get(keeper).runs).toHaveLength(before)
  }, 120_000)

  it('a device that is not the owner’s, or one more than a bot takes, is refused before anything runs there', async () => {
    await atFull()
    const stranger = newId('node')
    const many = Array.from({ length: 64 }, () => newId('node'))
    const before = { bots: service().list().bots.length, access: owner.mms.botDeviceAccess.get(keeper).access }
    const create = (nodes: string[], key: string) => viewer.dispatch('bots.create', { node: ownerOnViewer, look: LOOK, description: 'Reaches a stranger', clientRequestId: key, access: { mode: 'chosen', nodes } })
    const set = (nodes: string[]) => viewer.dispatch('bots.devices.set', { botId: q, access: { mode: 'chosen', nodes } })
    for (const [what, call, says] of [
      ['create, not on the account', () => create([stranger], 'setup-stranger'), 'no longer on your account'],
      ['create, 64 and the viewer', () => create(many, 'setup-many'), 'up to 64'],
      ['devices.set, not on the account', () => set([stranger]), 'no longer on your account'],
      ['devices.set, 64 and the viewer', () => set(many), 'up to 64']
    ] as const) {
      const no = await refused(call())
      // A plain refusal of the request: never "it may have run".
      expect(no.code, what).toBe('invalid_params')
      expect(no.message, what).toContain(says)
    }
    // A kind of choice that computer does not know, as an older Mousse refuses "All my devices": a sentence, no code.
    const access = { mode: 'later_kind' }
    for (const call of [
      () => viewer.dispatch('bots.create', { node: ownerOnViewer, look: LOOK, description: 'Not made', clientRequestId: 'setup-later', access }),
      () => viewer.dispatch('bots.devices.set', { botId: q, access })
    ]) expect((await refused(call())).message).toMatch(/^.+ doesn't know this choice of devices\. Update Mousse there, or pick the devices one by one\.$/)
    expect(service().list().bots).toHaveLength(before.bots)
    expect(owner.mms.botDeviceAccess.get(keeper).access).toEqual(before.access)
  }, 60_000)

  it.each([
    ['Use', { maxPermissionMode: 'auto' }, { maxPermissionMode: 'full' }],
    ['off', { blocked: true }, { blocked: false }]
  ])('lowered from Full to %s, the computer leaves Lives on and the window hears of it, with no bot of it listed', async (_name, fields, undo) => {
    await atFull()
    // No bot there reaches the viewer: only Lives on changes.
    const access = owner.mms.botDeviceAccess.get(keeper).access
    owner.mms.botDeviceAccess.set(keeper, { mode: 'this_computer' })
    try {
      await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).bots.some((bot: { id: string }) => bot.id === q)).toBe(false), { timeout: 30_000 })
      expect((await viewer.dispatch('bots.remote.list', {})).computers).toHaveLength(1)
      const heardFrom = viewer.events.length
      await level(fields)
      await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).computers).toEqual([]), { timeout: 30_000 })
      await vi.waitFor(() => expect(viewer.events.slice(heardFrom).some((event) => event.type === 'bots.changed' && (event.data as { remote?: unknown }).remote === true)).toBe(true), { timeout: 10_000 })
    } finally {
      await level(undo)
      owner.mms.botDeviceAccess.set(keeper, access)
    }
  }, 120_000)
})
