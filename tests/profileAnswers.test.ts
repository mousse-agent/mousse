import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { encodeFrame, FrameDecoder } from '../src/mms/protocol/framing'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { MMS_PROTOCOL_VERSION } from '../src/mms/protocol/types'
import { parseEnvelope } from '../src/mms/protocol/validators'

type Answer = { ok: boolean; result?: unknown; error?: { code?: string } }
let root: string, main: MousseMainService, server: MmsProtocolServer, socket: Socket
let first: string, second: string
let runs: string[]
let release: () => void
const waiting = new Map<string, (answer: Answer) => void>()

/** One raw connection, so that a request can be sent again with an id used before. */
const ask = (id: string, method: string, params: unknown = {}) =>
  new Promise<Answer>((resolve) => {
    waiting.set(id, resolve)
    socket.write(encodeFrame({ kind: 'req', id, method, params }))
  })
const bind = async (id: string, profile: string) => expect(await ask(id, 'profiles.bind', { profile })).toMatchObject({ ok: true })

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-profile-answers-')))
  main = await MousseMainService.create({ homeDir: join(root, 'home'), repoRoot: root, headless: true })
  runs = []
  const held = new Promise<void>((resolve) => (release = resolve))
  main.domains.register({
    refs: 'none', method: 'fixture.note', scope: 'profile', validate: (params) => params as { hold?: boolean },
    handle: async (ctx, params: { hold?: boolean }) => {
      const profile = ctx.connection!.binding!.profileId
      runs.push(profile)
      if (params.hold) await held
      return { note: `made up for ${profile}` }
    }
  })
  const host = main.getInstallationHost()!
  first = host.getDefaultProfileId()
  second = host.manager.create({ displayName: 'Second' }).id
  server = new MmsProtocolServer({ mms: main, ownerToken: 'fixture-owner' })
  const endpoint = await server.start()
  socket = createConnection(endpoint)
  const frames = new FrameDecoder()
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject)
    socket.on('connect', () => socket.write(encodeFrame({ kind: 'hello', protocolVersion: MMS_PROTOCOL_VERSION, ownerToken: 'fixture-owner', clientType: 'test', requestedCapabilities: ['profiles-v1'] })))
    socket.on('data', (chunk) => {
      frames.push(chunk)
      for (const frame of frames.shiftAll()) {
        const env = parseEnvelope(frame)
        if (env?.kind === 'hello_ok') resolve()
        if (env?.kind === 'res') waiting.get(env.id)?.(env as Answer)
      }
    })
  })
  await bind('bind-1', first)
}, 30_000)
afterEach(async () => {
  release()
  socket.destroy()
  await server.stop()
  await main.stop()
  rmSync(root, { recursive: true, force: true })
})

it('an answer kept for one profile is not given to the next one, and the change does not run again', async () => {
  const note = { ok: true, result: { note: `made up for ${first}` } }
  expect(await ask('a', 'fixture.note')).toMatchObject(note)
  // Still the same profile, also when it is chosen again: a repeated request gets its answer.
  await bind('bind-2', first)
  expect(await ask('a', 'fixture.note')).toMatchObject(note)
  await bind('bind-3', second)
  expect(await ask('a', 'fixture.note')).toMatchObject({ ok: false, error: { code: 'duplicate_request' } })
  expect(runs).toEqual([first])
  // The new profile's own requests are kept as before.
  expect(await ask('b', 'fixture.note')).toMatchObject({ ok: true, result: { note: `made up for ${second}` } })
  expect(await ask('b', 'fixture.note')).toMatchObject({ ok: true, result: { note: `made up for ${second}` } })
  expect(runs).toEqual([first, second])
  // Going back does not bring the first one's answer back either.
  await bind('bind-4', first)
  expect(await ask('a', 'fixture.note')).toMatchObject({ ok: false, error: { code: 'duplicate_request' } })
}, 30_000)

it('an answer that comes after the profile changed is not kept for the new one', async () => {
  const late = ask('late', 'fixture.note', { hold: true })
  await expect.poll(() => runs).toEqual([first])
  await bind('bind-2', second)
  release()
  expect(await late).toMatchObject({ ok: true })
  expect(await ask('late', 'fixture.note')).toMatchObject({ ok: false, error: { code: 'duplicate_request' } })
  expect(runs).toEqual([first])
}, 30_000)

it('an answer that comes once its own profile is back is kept for that one only', async () => {
  const late = ask('late', 'fixture.note', { hold: true })
  await expect.poll(() => runs).toEqual([first])
  await bind('bind-2', second)
  await bind('bind-3', first)
  release()
  const note = { ok: true, result: { note: `made up for ${first}` } }
  expect(await late).toMatchObject(note)
  expect(await ask('late', 'fixture.note')).toMatchObject(note)
  await bind('bind-4', second)
  expect(await ask('late', 'fixture.note')).toMatchObject({ ok: false, error: { code: 'duplicate_request' } })
  expect(runs).toEqual([first])
}, 30_000)
