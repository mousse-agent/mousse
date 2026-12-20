import { appendFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MeetingStore } from '../../src/mms/meetings/MeetingStore'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { MeetingRecord, MeetingSegment } from '../../src/mms/meetings/types'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { keepsResponseForReplay } from '../../src/mms/protocol/replayCache'
import { PROTOCOL_METHODS } from '../../src/mms/protocol/types'
import { validateRequest } from '../../src/mms/protocol/validators'
import { classifyRoutedMethod, routedNetMethod } from '../../src/shared/bridge/routed'
import { METHOD_ACCESS } from '../../src/shared/net/accessClasses'
import { ENGINE_OWNER_METHODS } from '../../src/shared/netEngine/allowlist'

const first: MeetingSegment = { start: 150, end: 440, source: 'You', text: 'First line\nNew line' }
const second: MeetingSegment = { start: 0, end: 530, source: 'Others', text: '你好' }
const methods = PROTOCOL_METHODS.filter(method => method.startsWith('meetings.'))

let profileHome: string
let store: MeetingStore
let settings: SettingsStore
const activeChanged = vi.fn<(active: boolean) => void>()
beforeEach(() => {
  profileHome = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-meetings-'))
  activeChanged.mockClear()
  store = new MeetingStore(profileHome, activeChanged)
  settings = new SettingsStore(MousseConfigStore.loadProfile(profileHome))
})
afterEach(() => {
  if (!relative(realpathSync(tmpdir()), profileHome).startsWith('mousse-meetings-')) throw new Error('Unsafe fixture cleanup')
  rmSync(profileHome, { recursive: true, force: true })
})

const gui: HandlerContext['connection'] = { id: 'window', clientType: 'gui', capabilities: new Set() }
const localOwner = { connection: gui, ownerToken: 'owner-fence' }
function call(method: string, params: object, caller: Pick<HandlerContext, 'connection' | 'ownerToken'> = localOwner): Promise<unknown> {
  const mms = { meetings: store, settings, profileId: 'local-profile' } as HandlerContext['mms']
  const request = validateRequest({ kind: 'req', id: 'request', method, params })
  if (!request.ok) throw new Error(request.message)
  return dispatchMethod({ mms, ...caller, globalSequence: () => 0 }, request.req.method, request.req.params)
}

describe('the local meeting record', () => {
  it('keeps the pill on until the last recording stops, including while paused', async () => {
    const active = () => call('meetings.active', {})
    const setPill = (enabled: boolean, toastSeconds: number) =>
      call('settings.set', { partial: { pill: { enabled, toastSeconds } } })
    const start = async () => (await call('meetings.start', { sources: ['microphone'] }) as MeetingRecord).id

    await expect(active()).resolves.toEqual({ active: false })
    await setPill(true, 8)
    const first = await start()
    const second = await start()
    await expect(active()).resolves.toEqual({ active: true })
    const refused = { code: 'meeting_recording', message: 'Stop the meeting recording first' }
    await expect(setPill(false, 15)).rejects.toMatchObject(refused)
    store.finish(second)
    await call('meetings.pause', { id: first })
    await expect(active()).resolves.toEqual({ active: true })
    await expect(setPill(false, 15)).rejects.toMatchObject(refused)
    expect(settings.get().pill).toMatchObject({ enabled: true, toastSeconds: 8 })
    await expect(call('settings.set', { partial: { pill: { toastSeconds: 12 } } }))
      .resolves.toMatchObject({ settings: { pill: { enabled: true, toastSeconds: 12 } } })
    store.finish(first)
    await expect(active()).resolves.toEqual({ active: false })
    await expect(setPill(false, 15)).resolves.toMatchObject({ settings: { pill: { enabled: false, toastSeconds: 15 } } })
    expect(activeChanged.mock.calls).toEqual([[true], [false]])
  })

  it('keeps the pill on while transcription drains and clears active state on Finish or disconnect', async () => {
    const lifetime = new AbortController()
    const caller = { ...localOwner, connection: { ...gui, lifetime: lifetime.signal } }
    const start = () => call('meetings.start', { sources: ['microphone'], recorder: true }, caller) as Promise<MeetingRecord>
    await expect(start()).rejects.toThrow('Show the pill before starting a meeting recording.')
    await call('settings.set', { partial: { pill: { enabled: true } } })

    const stopped = await start()
    await call('meetings.transcribe', { id: stopped.id }, caller)
    await expect(call('meetings.active', {})).resolves.toEqual({ active: true })
    await expect(call('settings.set', { partial: { pill: { enabled: false } } }))
      .rejects.toMatchObject({ code: 'meeting_recording' })
    expect(settings.get().pill?.enabled).toBe(true)
    expect(store.finish(stopped.id).state).toBe('done')
    await expect(call('meetings.active', {})).resolves.toEqual({ active: false })

    const interrupted = await start()
    await call('meetings.pause', { id: interrupted.id }, caller)
    lifetime.abort()
    await expect(call('meetings.get', { id: interrupted.id })).resolves.toMatchObject({ state: 'interrupted' })
    await expect(call('meetings.active', {})).resolves.toEqual({ active: false })
    expect(activeChanged.mock.calls).toEqual([[true], [false], [true], [false]])
  })

  it('appends in arrival order, drains while paused, lists metadata, and seals a meeting once', async () => {
    expect(await call('meetings.list', {})).toEqual([])
    const meeting = await call('meetings.start', { sources: ['microphone', 'computerAudio'] }) as MeetingRecord
    const { id } = meeting
    expect(meeting).toMatchObject({ sources: ['microphone', 'computerAudio'], state: 'recording', startedAt: expect.any(String) })
    expect(readdirSync(join(profileHome, 'meetings'))).toEqual([id + '.json'])
    expect(await call('meetings.get', { id })).toMatchObject({ segments: [] })
    await expect(call('meetings.append', { id, segment: first })).resolves.toEqual({ ok: true })
    // Read the durable bytes before any later RPC, Stop or restart.
    const transcript = join(profileHome, 'meetings', id + '.jsonl')
    const firstBytes = readFileSync(transcript, 'utf8')
    expect(JSON.parse(firstBytes)).toEqual(first)
    await expect(call('meetings.pause', { id })).resolves.toMatchObject({ state: 'paused' })
    await call('meetings.append', { id, segment: second })
    expect(readFileSync(transcript, 'utf8').startsWith(firstBytes)).toBe(true)
    expect(await call('meetings.get', { id })).toMatchObject({ state: 'paused', segments: [first, second] })
    const finished = store.finish(id)
    expect(finished).toMatchObject({ state: 'done', finishedAt: expect.any(String) })
    expect(store.finish(id)).toEqual(finished)
    await expect(call('meetings.append', { id, segment: first })).rejects.toMatchObject({ code: 'invalid_state' })
    expect(await call('meetings.list', {})).toEqual([finished])
    expect(readdirSync(join(profileHome, 'meetings')).sort()).toEqual([id + '.json', id + '.jsonl'])
  })

  it('resumes a paused recording and accepts the last transcript segment while stopping', async () => {
    const { id } = store.start(['microphone'])
    await call('meetings.pause', { id })
    await expect(call('meetings.resume', { id })).resolves.toMatchObject({ state: 'recording' })
    await expect(call('meetings.transcribe', { id })).resolves.toMatchObject({ state: 'transcribing' })
    await expect(call('meetings.resume', { id })).rejects.toMatchObject({ code: 'invalid_state' })
    await call('meetings.append', { id, segment: first })
    await expect(call('meetings.interrupt', { id })).resolves.toMatchObject({ state: 'interrupted' })
    await expect(call('meetings.get', { id })).resolves.toMatchObject({ segments: [first] })
  })

  it('recovers recording and paused meetings and preserves acknowledged text when the last append was torn', async () => {
    const recording = store.start(['microphone'])
    const paused = store.start(['microphone'])
    store.pause(paused.id)
    const done = store.finish(store.start(['microphone']).id)
    store.append(recording.id, first)
    appendFileSync(join(profileHome, 'meetings', recording.id + '.jsonl'), '{"start":440,"end":')

    store = new MeetingStore(profileHome)
    store.recover()
    expect(await call('meetings.list', {})).toEqual(expect.arrayContaining([
      { ...recording, state: 'interrupted' }, { ...paused, state: 'interrupted' }, done
    ]))
    await expect(call('meetings.append', { id: recording.id, segment: first })).rejects.toMatchObject({ code: 'invalid_state' })
    const finished = store.finish(recording.id)
    expect(finished).toMatchObject({ state: 'done' })
    expect(store.finish(recording.id)).toEqual(finished)
    expect(await call('meetings.get', { id: recording.id })).toEqual({ ...finished, segments: [first] })
  })

  it('rejects invalid input before it can change the saved transcript', async () => {
    for (const sources of [[], ['microphone', 'microphone'], ['unknown']])
      await expect(call('meetings.start', { sources })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('meetings.get', { id: '..\\meeting.json' })).rejects.toMatchObject({ code: 'invalid_params' })

    const { id } = store.start(['microphone'])
    const refused = [
      { ...first, start: -1 }, { ...first, end: 1 }, { ...first, end: Infinity },
      { ...first, source: 'microphone' }, second, { ...first, text: ' ' },
      { ...first, text: 'a'.repeat(16_385) }, { ...first, audio: 'bytes' }
    ]
    for (const segment of refused)
      await expect(call('meetings.append', { id, segment })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('meetings.append', { id, segment: first, expectedProfileId: 'other-profile' }))
      .rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(await call('meetings.get', { id })).toMatchObject({ segments: [] })
  })

  it('logs corrupt metadata and still recovers the other meetings', () => {
    const healthy = store.start(['microphone'])
    const brokenJson = store.start(['microphone'])
    const brokenShape = store.start(['microphone'])
    const records = join(profileHome, 'meetings')
    writeFileSync(join(records, brokenJson.id + '.json'), '{')
    writeFileSync(join(records, brokenShape.id + '.json'), '{}')

    const restarted = new MeetingStore(profileHome)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      restarted.recover()
      expect(log).toHaveBeenCalledWith(expect.stringContaining(brokenJson.id))
      expect(log).toHaveBeenCalledWith(expect.stringContaining(brokenShape.id))
      expect(restarted.list()).toEqual([{ ...healthy, state: 'interrupted' }])
      expect(readFileSync(join(records, brokenJson.id + '.json'), 'utf8')).toBe('{')
      expect(readFileSync(join(records, brokenShape.id + '.json'), 'utf8')).toBe('{}')
    } finally {
      log.mockRestore()
    }
  })

  it('keeps every meeting method off the remote tables and admits only the local owner', async () => {
    const remote = { node: 'other-computer', user: 'remote-user', maxPermissionMode: 'accept_edits' } as const
    const refused = [
      {},
      { connection: gui },
      { connection: { ...gui, clientType: 'bridge', bridgeCaller: remote } },
      { ...localOwner, connection: { ...gui, bridgeCaller: remote } }
    ] satisfies Pick<HandlerContext, 'connection' | 'ownerToken'>[]
    expect(methods).toHaveLength(13)
    for (const method of methods) {
      expect(classifyRoutedMethod(method)).toMatchObject({ kind: 'local' })
      for (const name of [method, routedNetMethod(method)]) {
        expect(Object.hasOwn(METHOD_ACCESS, name)).toBe(false)
        expect(ENGINE_OWNER_METHODS.has(name)).toBe(false)
      }
      for (const caller of refused)
        await expect(call(method, {}, caller)).rejects.toMatchObject({ code: 'forbidden' })
    }
    await expect(call('meetings.list', {}, { ...localOwner, connection: { ...gui, clientType: 'cli' } })).resolves.toEqual([])
  })

  it('does not retain raw audio in the daemon response replay cache', () => {
    expect(keepsResponseForReplay('meetings.audio.read')).toBe(false)
    expect(keepsResponseForReplay('meetings.append')).toBe(true)
  })
})
