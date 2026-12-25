/**
 * Each profile keeps its own keys, and gets them once from the one copy every profile used before. The real service
 * runs on a made-up home with two profiles or more; every key is made up and every request is answered here.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Credential } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as AtomicFs from '../src/mms/data/AtomicFs'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { MousseMainService } from '../src/mms/MousseMainService'
import { createInstallationPaths, createProfilePaths } from '../src/mms/profiles/paths'
import { ProfileManager } from '../src/mms/profiles/ProfileManager'
import { moveKeysToProfiles } from '../src/mms/profiles/profileKeys'
import type { ProfileId } from '../src/shared/profiles/ids'

vi.mock('../src/mms/data/AtomicFs', async (importOriginal) => {
  const real = await importOriginal<typeof AtomicFs>()
  return { ...real, atomicWriteFileSync: vi.fn(real.atomicWriteFileSync), atomicWriteJsonSync: vi.fn(real.atomicWriteJsonSync) }
})

interface Sent {
  url: string
  key: string
}

let home: string
let sent: Sent[]
const services = new Set<MousseMainService>()
const previousHome = process.env.MOUSSE_HOME

/** Every request of the service is recorded and answered here. */
const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init)
  sent.push({ url: request.url, key: (request.headers.get('authorization') ?? request.headers.get('x-api-key') ?? '').replace('Bearer ', '') })
  if (request.url.endsWith('/audio/transcriptions')) return Response.json({ text: 'heard' })
  if (request.url.endsWith('/credits')) return Response.json({ data: { total_credits: 10, total_usage: 1 } })
  if (request.url.includes('mcp')) return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'found' }] } })
  if (request.url.endsWith('/chat/completions')) {
    const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    return new Response(`${chunk({ role: 'assistant', content: 'A title' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }
  return new Response('{}', { status: 503 })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-profile-keys-'))
  sent = []
  vi.stubGlobal('fetch', vi.fn(answer))
  vi.stubEnv('OPENROUTER_API_KEY', '')
  vi.stubEnv('OPENAI_API_KEY', '')
})

afterEach(async () => {
  for (const service of services) await service.stop()
  services.clear()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const start = async (): Promise<MousseMainService> => {
  const service = await MousseMainService.create({ homeDir: home, repoRoot: home, headless: true })
  services.add(service)
  return service
}
const stop = async (service: MousseMainService): Promise<void> => {
  await service.stop()
  services.delete(service)
}

const pathsOf = (id: ProfileId) => createProfilePaths(createInstallationPaths(home), id)
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
const write = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}
const key = (value: string): Credential => ({ type: 'api_key', key: value })
const signIn = (value: string): Credential => ({ type: 'oauth', access: `${value}-access`, refresh: `${value}-refresh`, expires: 4_000_000_000_000 })
const server = (id: string) => ({ id, kind: 'ollama', label: id, root: 'http://127.0.0.1:9', keyed: false, models: [] })
const listed = { driver: 'pi', enabled: true }

/** The keys a profile has now. */
const keysOf = (id: ProfileId): Record<string, string> =>
  existsSync(pathsOf(id).authJson) ? Object.fromEntries(Object.entries(json(pathsOf(id).authJson)).map(([provider, value]) => [provider, value.key ?? value.refresh])) : {}
const entriesOf = (id: ProfileId): string[] => Object.keys(json(pathsOf(id).mousseConf).providers.instances ?? {}).filter((entry) => entry.startsWith('pi:')).sort()

/** A run in the profile's history, as the run engine writes it. */
function ran(id: ProfileId, instanceId: string, at: string): void {
  const database = new DatabaseSync(join(pathsOf(id).root, 'run', 'run.db'))
  database.exec('PRAGMA foreign_keys=OFF')
  database
    .prepare("INSERT INTO run_attempts(attempt_id, run_id, ordinal, reason, status, provider_ref, started_at, execution_binding) VALUES (?, ?, 1, 'initial', 'completed', ?, ?, ?)")
    .run(`${instanceId}:${at}`, `${instanceId}:${at}`, JSON.stringify({ provider: instanceId.replace('pi:', ''), model: 'm' }), at, JSON.stringify({ instanceId }))
  database.close()
}

interface Old {
  keys: Record<string, Credential>
  servers?: string[]
  retired?: string[]
}

/** A home as the older version left it: the profiles, one copy of the keys, and an entry per key in every profile. */
async function oldHome(slugs: string[], old: Old): Promise<ProfileId[]> {
  const service = await start()
  const host = service.getInstallationHost()!
  const ids = [host.getDefaultProfileId(), ...slugs.map((slug) => host.manager.create({ displayName: slug, slug }).id)]
  for (const id of ids) await service.getProfileServices(id)
  await stop(service)
  write(join(home, 'auth.json'), old.keys)
  if (old.servers) write(join(home, 'local-connections.json'), { version: 1, connections: old.servers.map(server), ...(old.retired ? { retired: old.retired } : {}) })
  for (const id of ids) {
    const conf = json(pathsOf(id).mousseConf)
    conf.providers.instances = Object.fromEntries(Object.keys(old.keys).filter((provider) => !provider.startsWith('web-tool:')).map((provider) => [`pi:${provider}`, listed]))
    write(pathsOf(id).mousseConf, conf)
  }
  return ids
}

const change = (id: ProfileId, edit: (conf: Record<string, any>) => void): void => {
  const conf = json(pathsOf(id).mousseConf)
  edit(conf)
  write(pathsOf(id).mousseConf, conf)
}

const audio = { modelId: 'openai/whisper-1', audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm' }
const hear = (profile: MmsProfileServices) => profile.providerAccess.transcribeAudio({ providerId: 'openrouter', ...audio })
const nameThread = (profile: MmsProfileServices) =>
  profile.harness!.oneShot({ selection: { instanceId: 'pi:openrouter', model: 'openai/gpt-4o-mini' }, purpose: 'title', system: 's', prompt: 'p', maxChars: 50 })
/** What was sent with a key since the last call. */
const keysSent = (): string[] => [...new Set(sent.splice(0).map((request) => request.key).filter(Boolean))]

describe('two profiles in one service', () => {
  it('each uses, keeps and loses only its own key, also after a restart', async () => {
    const [first, second] = (await oldHome(['second'], { keys: {} })) as [ProfileId, ProfileId]
    let main = await start()
    let other = await main.getProfileServices(second)
    for (const [profile, value] of [[main, 'fixture-first'], [other, 'fixture-second']] as const) {
      await profile.harness!.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
      await profile.harness!.instances.setSecret('pi:openrouter', value)
    }
    sent.length = 0
    await hear(main)
    expect(keysSent()).toEqual(['fixture-first'])
    await hear(other)
    expect(await nameThread(other)).toEqual({ text: 'A title' })
    expect(keysSent()).toEqual(['fixture-second'])

    await main.harness!.instances.remove('pi:openrouter')
    expect([keysOf(first), keysOf(second)]).toEqual([{}, { openrouter: 'fixture-second' }])
    await stop(main)
    main = await start()
    other = await main.getProfileServices(second)
    sent.length = 0
    await hear(other)
    expect(await nameThread(other)).toEqual({ text: 'A title' })
    expect(keysSent()).toEqual(['fixture-second'])
    await expect(hear(main)).rejects.toThrow()
    expect(keysSent()).toEqual([])
  })

  it('a profile without a key is refused and sends nothing with the key of another, or of the environment', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-environment')
    const [, second] = (await oldHome(['second'], { keys: {} })) as [ProfileId, ProfileId]
    const main = await start()
    const other = await main.getProfileServices(second)
    await main.providerAuth.setApiKey('web-tool:exa', 'fixture-exa')
    sent.length = 0

    await expect(hear(other)).rejects.toThrow(/not signed in/)
    await expect(nameThread(other)).rejects.toMatchObject({ code: 'signed_out' })
    await expect(other.harness!.bind(other.harness!.resolveStored({ instanceId: 'pi:openrouter', model: 'openai/gpt-4o-mini' }, { purpose: 'turn' }), { mode: 'default' })).rejects.toMatchObject({ code: 'signed_out' })
    expect((await other.providerAccess.usage()).providers).toEqual([])
    expect(await other.providerAuth.verifyAmbientProvider('openrouter')).toMatchObject({ success: false })
    expect(sent).toEqual([])

    await hear(main)
    expect(keysSent()).toEqual(['fixture-environment'])
  })
})

describe('the one-time update', () => {
  it('one profile: every key, server and entry is there, and nothing is written twice', async () => {
    const [only] = (await oldHome([], { keys: { openrouter: key('k1'), xai: signIn('k2'), 'web-tool:exa': key('k3'), 'local-ollama': key('k4') }, servers: ['local-ollama', 'local-lms'], retired: ['local-old'] })) as [ProfileId]
    change(only, (conf) => {
      conf.providers.instances['pi:openrouter'] = { ...listed, enabled: false }
      conf.providers.instances['pi:xai'] = undefined
    })
    const before = readFileSync(join(home, 'auth.json'), 'utf8')
    let main = await start()
    expect(keysOf(only)).toEqual({ openrouter: 'k1', xai: 'k2-refresh', 'web-tool:exa': 'k3', 'local-ollama': 'k4' })
    expect(entriesOf(only)).toEqual(['pi:local-ollama', 'pi:openrouter', 'pi:xai'])
    expect(json(pathsOf(only).mousseConf).providers.instances['pi:openrouter']).toEqual({ ...listed, enabled: false })
    expect(main.providerAuth.local.ids()).toEqual(['local-ollama', 'local-lms'])
    expect(json(join(pathsOf(only).root, 'local-connections.json')).retired).toEqual(['local-old'])
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe(before)

    // A key changed later is not put back by the next start.
    await main.harness!.instances.setSecret('pi:openrouter', 'k1-new')
    await stop(main)
    main = await start()
    expect(keysOf(only)).toMatchObject({ openrouter: 'k1-new' })
  })

  it('several profiles: a key goes to those that used it, and to the default profile when none did', async () => {
    const [first, second, third] = (await oldHome(['second', 'third'], {
      keys: { openrouter: key('both'), openai: key('second-only'), mistral: key('nobody'), groq: key('removed'), 'web-tool:exa': key('exa'), 'local-ollama': key('server'), 'github-copilot': signIn('copilot') },
      servers: ['local-ollama'],
      retired: ['local-old']
    })) as [ProfileId, ProfileId, ProfileId]
    ran(first, 'pi:openrouter', '2026-12-01T00:00:00.000Z')
    ran(second, 'pi:openrouter', '2026-12-02T00:00:00.000Z')
    // Chosen, never run: the title model of the second profile, and a schedule of it.
    change(second, (conf) => {
      conf.settings.title = { instanceId: 'pi:openai', llmProvider: 'openai', model: 'm' }
      conf.scheduled = { enabled: false, jobs: [{ id: 'job', name: 'job', prompt: 'p', schedule: { kind: 'manual' }, enabled: false, selection: { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'm' } }] }
      // What the composer holds is filled in by Mousse, so it shows nothing.
      conf.providers.instanceId = 'pi:mistral'
    })
    for (const id of [first, second]) ran(id, 'pi:github-copilot', '2026-12-01T00:00:00.000Z')
    // Used, then removed there: it stays removed.
    ran(second, 'pi:groq', '2026-12-01T00:00:00.000Z')
    change(second, (conf) => {
      conf.providers.removedInstances = ['pi:groq']
      delete conf.providers.instances['pi:groq']
    })
    const main = await start()
    expect(keysOf(first)).toEqual({ openrouter: 'both', mistral: 'nobody', groq: 'removed', 'web-tool:exa': 'exa', 'github-copilot': 'copilot-refresh' })
    expect(entriesOf(first)).toEqual(['pi:github-copilot', 'pi:groq', 'pi:mistral', 'pi:openrouter'])
    expect(keysOf(second)).toEqual({ openrouter: 'both', openai: 'second-only', 'local-ollama': 'server', 'github-copilot': 'copilot-refresh' })
    expect(entriesOf(second)).toEqual(['pi:github-copilot', 'pi:local-ollama', 'pi:openai', 'pi:openrouter'])
    expect([keysOf(third), entriesOf(third)]).toEqual([{}, []])
    expect([main.providerAuth.local.ids(), (await main.getProfileServices(second)).providerAuth.local.ids()]).toEqual([[], ['local-ollama']])
    // A removed server's id is given out again nowhere.
    for (const id of [first, second, third]) expect(json(join(pathsOf(id).root, 'local-connections.json')).retired).toEqual(['local-old'])
  })

  it('a sign-in that cannot be in two places stays with one of its users, and the other still lists it', async () => {
    const [first, second, third] = (await oldHome(['second', 'third'], { keys: { xai: signIn('x'), 'kimi-coding': signIn('kimi') } })) as [ProfileId, ProfileId, ProfileId]
    for (const id of [first, second]) ran(id, 'pi:xai', '2026-12-01T00:00:00.000Z')
    ran(second, 'pi:kimi-coding', '2026-12-01T00:00:00.000Z')
    ran(third, 'pi:kimi-coding', '2026-12-05T00:00:00.000Z')
    const main = await start()
    expect([first, second, third].map(keysOf)).toEqual([{ xai: 'x-refresh' }, {}, { 'kimi-coding': 'kimi-refresh' }])
    expect([first, second, third].map(entriesOf)).toEqual([['pi:xai'], ['pi:kimi-coding', 'pi:xai'], ['pi:kimi-coding']])
    const snapshots = await (await main.getProfileServices(second)).harness!.instances.snapshots({ kind: 'device' })
    expect(snapshots.find((snapshot) => snapshot.instanceId === 'pi:xai')?.auth.state).toBe('signed_out')
  })

  it('starting a profile, or listing its providers, is no sign that it used them', async () => {
    const [first, second] = (await oldHome(['second'], { keys: { openrouter: key('k') } })) as [ProfileId, ProfileId]
    // As the older version ran it: the second profile open, its entries read and checked.
    write(pathsOf(second).authJson, { openrouter: key('k') })
    const main = await start()
    const other = await main.getProfileServices(second)
    await other.start()
    await other.harness!.instances.snapshots({ kind: 'device' })
    await other.harness!.instances.recheck('pi:openrouter')
    await stop(main)
    for (const path of [pathsOf(second).authJson, pathsOf(first).authJson, join(home, 'profile-keys.json')]) rmSync(path)
    change(second, (conf) => { conf.providers.instances['pi:openrouter'] = listed })
    await start()
    expect([keysOf(first), keysOf(second), entriesOf(second)]).toEqual([{ openrouter: 'k' }, {}, []])
  })

  it('reading the history leaves the databases as they were stopped, so the start after it checks no more than before', async () => {
    const ids = await oldHome(['second'], { keys: { openrouter: key('k') } })
    ran(ids[1]!, 'pi:openrouter', '2026-12-01T00:00:00.000Z')
    const runFiles = () => ids.map((id) => {
      const folder = join(pathsOf(id).root, 'run')
      return Object.fromEntries(readdirSync(folder).sort().map((name) => [name, readFileSync(join(folder, name)).toString('base64')]))
    })
    const before = runFiles()
    expect(before.map((files) => 'run.clean-shutdown' in files)).toEqual([true, true])
    moveKeysToProfiles(createInstallationPaths(home), ids, ids[0]!)
    expect(keysOf(ids[1]!)).toEqual({ openrouter: 'k' })
    expect(runFiles()).toEqual(before)
  })

  it('an archived profile gets its keys too', async () => {
    const [, second] = (await oldHome(['second'], { keys: { openrouter: key('k') } })) as [ProfileId, ProfileId]
    ran(second, 'pi:openrouter', '2026-12-01T00:00:00.000Z')
    const manager = ProfileManager.open(createInstallationPaths(home))
    manager.archive(second, manager.get(second).revision)
    const main = await start()
    expect(keysOf(second)).toEqual({ openrouter: 'k' })
    expect(keysOf(main.getInstallationHost()!.getDefaultProfileId())).toEqual({})
  })

  it('cut off after any write, the next start ends with the same files', async () => {
    const ids = await oldHome(['second'], { keys: { openrouter: key('k'), xai: signIn('x'), openai: key('o') }, servers: ['local-ollama'], retired: ['local-old'] })
    for (const id of ids) for (const instance of ['pi:openrouter', 'pi:xai', 'pi:local-ollama']) ran(id, instance, '2026-12-01T00:00:00.000Z')
    const installation = createInstallationPaths(home)
    write(join(home, 'models-cache.json'), { version: 1, providers: { openrouter: { models: [] }, mistral: { models: [] } } })
    const files = [join(home, 'profile-keys.json'), ...ids.flatMap((id) => ['auth.json', 'local-connections.json', 'models-cache.json', 'mousse.conf'].map((name) => join(pathsOf(id).root, name)))]
    const read = () => files.map((path) => (existsSync(path) ? json(path) : undefined))
    const confs = ids.map((id) => [pathsOf(id).mousseConf, readFileSync(pathsOf(id).mousseConf, 'utf8')] as const)
    const reset = () => {
      for (const path of files) rmSync(path, { force: true })
      for (const [path, text] of confs) writeFileSync(path, text)
    }
    const { atomicWriteFileSync, atomicWriteJsonSync } = await vi.importActual<typeof AtomicFs>('../src/mms/data/AtomicFs')
    /** Runs the update as a service that dies after `limit` writes. Returns how many writes it made. */
    const run = (limit = Infinity): number => {
      let writes = 0
      const until = <A extends unknown[]>(real: (...args: A) => void) => (...args: A) => {
        if (writes >= limit) throw new Error('fixture: the service is gone')
        writes += 1
        real(...args)
      }
      vi.mocked(AtomicFs.atomicWriteFileSync).mockImplementation(until(atomicWriteFileSync))
      vi.mocked(AtomicFs.atomicWriteJsonSync).mockImplementation(until(atomicWriteJsonSync))
      try {
        moveKeysToProfiles(installation, ids, ids[0]!)
      } catch {
        // It died.
      }
      return writes
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const all = run()
    const done = read()
    expect(all).toBeGreaterThan(6)
    expect(done.every(Boolean)).toBe(true)
    for (let limit = 0; limit < all; limit += 1) {
      reset()
      run(limit)
      expect(existsSync(files[0]!), `after ${limit} writes`).toBe(false)
      run()
      expect(read(), `after ${limit} writes`).toEqual(done)
    }
    // Done once: a second pass writes nothing.
    expect(run()).toBe(0)
  })

  it('an unreadable old key file stops the start and is left as it is', async () => {
    const [only] = (await oldHome([], { keys: {} })) as [ProfileId]
    writeFileSync(join(home, 'auth.json'), '{"openrouter":')
    await expect(start()).rejects.toThrow(/credentials/)
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe('{"openrouter":')
    expect([existsSync(join(home, 'profile-keys.json')), existsSync(pathsOf(only).authJson)]).toEqual([false, false])
    // Restored, it starts and has the keys.
    write(join(home, 'auth.json'), { openrouter: key('k') })
    await start()
    expect(keysOf(only)).toEqual({ openrouter: 'k' })
  })

  it('an unreadable history leaves the key with the default profile, and the start goes on', async () => {
    const [first, second] = (await oldHome(['second'], { keys: { openrouter: key('k') } })) as [ProfileId, ProfileId]
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeFileSync(join(pathsOf(second).root, 'run', 'run.db'), 'not a database')
    await start()
    expect([keysOf(first), keysOf(second)]).toEqual([{ openrouter: 'k' }, {}])
  })

  it('going back: the older version finds its keys, but not one that was removed since; forward again, nothing returns', async () => {
    const [first, second] = (await oldHome(['second'], { keys: { openrouter: key('k'), openai: key('o') } })) as [ProfileId, ProfileId]
    for (const id of [first, second]) ran(id, 'pi:openrouter', '2026-12-01T00:00:00.000Z')
    const main = await start()
    await main.harness!.instances.remove('pi:openrouter')
    expect(Object.keys(json(join(home, 'auth.json')))).toEqual(['openai'])
    expect(keysOf(second)).toEqual({ openrouter: 'k' })
    await stop(main)
    // The older version saves a key in its one file, and lists it in the profile it runs.
    write(join(home, 'auth.json'), { openai: key('o'), openrouter: key('older') })
    await start()
    expect([keysOf(first), keysOf(second)]).toEqual([{ openai: 'o' }, { openrouter: 'k' }])
  })
})
