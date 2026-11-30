import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import type { MeetingRecord, MeetingSegment } from '../../src/mms/meetings/types'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { SPOKEN_REPLY_PREAMBLE } from '../../src/mms/run/spokenReply'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { attachedFilesIn } from '../../src/shared/attachedFilesMarker'
import { DEFAULT_BOT_DEVICE_ACCESS } from '../../src/shared/bots/personal/deviceAccess'
import { VendorAdapter } from '../run/appToolVendorFixture'
import { ownedTemp } from '../support/tmp'

const transcript: MeetingSegment[] = [
  { start: 0, end: 1200, source: 'You', text: 'We chose Wednesday.' },
  { start: 1300, end: 2100, source: 'Others', text: 'I will book the room.\nPlease send the agenda.' }
]
const notes = 'Decision: Wednesday. Action: book the room and send the agenda.'

describe('finishing a meeting with notes', () => {
  let temp: ReturnType<typeof ownedTemp>
  let mms: MousseMainService
  let vendor: VendorAdapter

  async function open() {
    const service = await MousseMainService.create({ homeDir: temp.path, headless: true, ownerKind: 'test' })
    mms = service
    temp.defer(() => service.stop())
    const harness = testHarness({ adapters: [vendor], profileHome: temp.path })
    mms.harness = harness
    mms.orchestrator.setHarness(harness)
    vi.spyOn(mms.botModels, 'resolve').mockResolvedValue({ selection: { instanceId: 'claude', model: 'sonnet' } })
    await mms.start()
  }

  beforeEach(async () => {
    temp = ownedTemp('mousse-meeting-notes-')
    vi.stubEnv('MOUSSE_HOME', temp.path)
    vendor = new VendorAdapter(() => notes)
    await open()
    mms.settings.set({ pill: { enabled: true } })
  })

  afterEach(async () => {
    await temp.close()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  const local: HandlerContext['connection'] = { id: 'window', clientType: 'gui', capabilities: new Set() }
  function call(method: string, params: object) {
    return dispatchMethod({ mms, globalSequence: () => 0, connection: local, ownerToken: 'owner-fence' }, method, params)
  }
  const finish = (id: string) => call('meetings.finish', { id }) as Promise<MeetingRecord>
  const notesThreads = () => mms.threads.listAllThreads().filter(thread => thread.answeredAs?.kind === 'meeting_notes')
  const waitForNotes = (id: string) => vi.waitFor(() => {
    expect(mms.orchestrator.getMessages(id)).toContainEqual(expect.objectContaining({ role: 'assistant', content: notes }))
  }, { timeout: 10_000 })

  async function recordMeeting() {
    const meeting = await call('meetings.start', { sources: ['microphone', 'computerAudio'] }) as MeetingRecord
    for (const segment of transcript) await call('meetings.append', { id: meeting.id, segment })
    return meeting.id
  }

  it('provisions the local bot at Finish and sends the notes request once across simultaneous and later retries', async () => {
    const engine = mms.personalBots!
    expect(engine.service.list().bots.map(bot => bot.builtIn)).toEqual(['mousse'])
    const naming = vi.spyOn(BotEngine.prototype, 'oneShotFor')
    const greeting = vi.spyOn(BotEngine.prototype, 'enqueueChat')
    const id = await recordMeeting()

    const [result, concurrent] = await Promise.all([finish(id), finish(id)])
    expect(result).toMatchObject({ state: 'done', notesThreadId: expect.any(String) })
    expect(concurrent).toEqual(result)
    expect(await finish(id)).toEqual(result)
    expect(await call('meetings.get', { id })).toMatchObject(result)
    const threadId = result.notesThreadId!
    const bot = engine.service.list().bots.find(bot => bot.builtIn === 'meeting_notes')!
    expect(bot).toMatchObject({ name: 'Meeting notes' })
    expect(mms.botDeviceAccess.saved(bot.id)).toBe(true)
    expect(mms.botDeviceAccess.get(bot.id).access).toEqual(DEFAULT_BOT_DEVICE_ACCESS)
    expect(engine.get(bot.id).summary.grant).toBeNull()
    expect(engine.service.chatList(bot.id).messages).toEqual([])
    await expect(engine.service.modelGet(bot.id)).resolves.toMatchObject({ slots: { talk: null, light: null, medium: null, hard: null } })
    await expect(engine.service.delete(bot.id)).rejects.toMatchObject({ code: 'bot_built_in' })
    expect(naming).not.toHaveBeenCalled()
    expect(greeting).not.toHaveBeenCalled()

    expect(notesThreads()).toHaveLength(1)
    const thread = mms.threads.getThread(threadId)
    expect(thread?.projectId).toBeUndefined()
    expect(thread).toMatchObject({
      name: expect.stringMatching(/^Meeting notes · .+/),
      answeredAs: { botId: bot.id, name: bot.name, kind: 'meeting_notes' },
      modelOverride: { instanceId: 'claude', model: 'sonnet' }
    })
    await waitForNotes(threadId)
    const messages = mms.orchestrator.getMessages(threadId).filter(message => message.role === 'user')
    expect(messages).toHaveLength(1)
    expect(messages[0].content).toContain('summary, decisions and action items')
    const files = attachedFilesIn(messages[0].content)
    expect(files).toEqual([{ name: 'Meeting transcript.jsonl', path: expect.any(String) }])
    const bytes = readFileSync(files[0].path!, 'utf8')
    expect(bytes).toBe(transcript.map(segment => JSON.stringify(segment) + '\n').join(''))
    expect(vendor.inputs).toHaveLength(1)
    expect(vendor.bridges[0].turnPreamble).toContain(engine.definitionOf(bot.id).role)
    expect(vendor.bridges[0].turnPreamble).not.toContain(SPOKEN_REPLY_PREAMBLE)
  }, 60_000)

  it('keeps the transcript finishable when the pill is off', async () => {
    const id = await recordMeeting()
    const recorded = await call('meetings.get', { id })
    mms.settings.set({ pill: { enabled: false } })

    await expect(finish(id)).rejects.toMatchObject({ code: 'pill_disabled', message: expect.stringContaining('Turn on the pill') })
    expect(await call('meetings.get', { id })).toEqual(recorded)
    expect(notesThreads()).toEqual([])
    expect(mms.personalBots!.service.list().bots.some(bot => bot.builtIn === 'meeting_notes')).toBe(false)
    expect(vendor.inputs).toEqual([])

    mms.settings.set({ pill: { enabled: true } })
    const result = await finish(id)
    expect(result).toMatchObject({ state: 'done', notesThreadId: expect.any(String) })
    await waitForNotes(result.notesThreadId!)
  }, 60_000)

  it('makes notes from an interrupted meeting through Finish', async () => {
    const id = await recordMeeting()
    await mms.stop()
    await open()

    expect(await call('meetings.get', { id })).toMatchObject({ state: 'interrupted', segments: transcript })
    const result = await finish(id)
    expect(result).toMatchObject({ state: 'done', notesThreadId: expect.any(String) })
    expect(notesThreads()).toMatchObject([{ id: result.notesThreadId }])
    await waitForNotes(result.notesThreadId!)
  }, 60_000)

  it.each(['before send admission', 'between send admission and scheduling', 'after the notes reply'])('reuses the same thread after a restart %s', async (phase) => {
    const id = await recordMeeting()
    appendFileSync(join(temp.path, 'profiles', mms.profileId, 'meetings', id + '.jsonl'), '{"start":')
    const send = mms.orchestrator.send.bind(mms.orchestrator)
    const dispatch = mms.runEngine.dispatch.bind(mms.runEngine)
    let admittedRunId: string | undefined
    const cutScheduling = vi.spyOn(mms.runEngine, 'dispatch').mockImplementation(async (...args) => {
      const result = await dispatch(...args)
      if (phase === 'between send admission and scheduling' && args[0].kind === 'send' && result.status === 'accepted') {
        admittedRunId = result.runId
        throw new Error('interrupted between send admission and scheduling')
      }
      return result
    })
    const cut = vi.spyOn(mms.orchestrator, 'send').mockImplementationOnce(async (...args) => {
      if (phase !== 'before send admission') await send(...args)
      throw new Error('interrupted before saving the notes link')
    })
    await expect(finish(id)).rejects.toThrow('interrupted')
    cutScheduling.mockRestore()
    const [thread] = notesThreads()
    expect(thread).toBeDefined()
    expect((await call('meetings.get', { id }) as MeetingRecord).notesThreadId).toBeUndefined()
    if (phase === 'after the notes reply') await waitForNotes(thread.id)
    if (phase === 'between send admission and scheduling') {
      expect(admittedRunId).toBeDefined()
      expect(mms.runEngine.getRun(admittedRunId!)).toMatchObject({ status: 'queued' })
      expect(mms.runEngine.outbox.listForRun(admittedRunId!)).toEqual([])
      expect(mms.orchestrator.getMessages(thread.id)).toEqual([])
    }
    cut.mockRestore()
    await mms.stop()
    await open()

    expect(await finish(id)).toMatchObject({ notesThreadId: thread.id })
    expect(await finish(id)).toMatchObject({ notesThreadId: thread.id })
    expect(notesThreads().map(thread => thread.id)).toEqual([thread.id])
    await waitForNotes(thread.id)
    const messages = mms.orchestrator.getMessages(thread.id).filter(message => message.role === 'user')
    expect(messages).toHaveLength(1)
    const [file] = attachedFilesIn(messages[0].content)
    expect(readFileSync(file.path!, 'utf8')).toBe(transcript.map(segment => JSON.stringify(segment) + '\n').join(''))
    expect(vendor.inputs).toHaveLength(1)
    if (admittedRunId) expect(mms.runEngine.getRun(admittedRunId)?.status).toBe('cancelled')
  }, 60_000)
})
