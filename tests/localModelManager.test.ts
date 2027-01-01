import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalModelManager } from '../src/main/localModels/LocalModelManager'
import { SHUFFLE_BLOCK_BYTES } from '../src/main/localModels/packedFile'
import { localModelFileUrl } from '../src/shared/localModels'
import { localTtsFileUrl, type LocalTtsModel, type LocalTtsModelStatus } from '../src/shared/readAloud'

const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

const CONFIG = new TextEncoder().encode('{"hello":"world"}')
const WEIGHTS = new Uint8Array(5000).map((_, index) => index % 251)

function fakeModel(overrides: { weightsSha?: string } = {}): LocalTtsModel {
  return {
    id: 'kokoro-82m',
    label: 'Fake',
    description: 'test',
    parameters: '1M',
    license: 'MIT',
    homepage: 'https://example.test',
    repo: 'org/fake',
    revision: 'abc123',
    dtype: 'q8',
    defaultVoice: 'v',
    files: [
      { path: 'config.json', size: CONFIG.byteLength, sha256: sha(CONFIG) },
      { path: 'onnx/model.onnx', size: WEIGHTS.byteLength, sha256: overrides.weightsSha ?? sha(WEIGHTS) }
    ]
  }
}

function servedFetch(model: LocalTtsModel, bodies: Record<string, Uint8Array>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    for (const file of model.files) {
      if (url === localTtsFileUrl(model, file.path)) return new Response(bodies[file.path])
    }
    return new Response('missing', { status: 404 })
  }) as typeof fetch
}

const roots: string[] = []
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-read-aloud-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)]
  )
}

describe('LocalModelManager', () => {
  it('downloads, verifies, marks complete, and serves manifest files', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const events: LocalTtsModelStatus[] = []
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS }),
      onStatus: (status) => events.push(status),
      progressIntervalMs: 0
    })
    expect((await manager.list())[0]!.state).toEqual({ status: 'not-downloaded' })

    const first = manager.download('kokoro-82m')
    const second = manager.download('kokoro-82m')
    expect(second).toBe(first)
    expect((await first).state).toEqual({ status: 'downloaded' })

    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    expect(existsSync(join(dir, '.complete'))).toBe(true)
    expect(existsSync(join(dir, 'onnx', 'model.onnx'))).toBe(true)
    expect(listFiles(dir).some((path) => path.endsWith('.part'))).toBe(false)
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'downloaded' })

    expect(events[0]!.state).toEqual({ status: 'downloading', receivedBytes: 0, totalBytes: CONFIG.byteLength + WEIGHTS.byteLength })
    const progress = events.filter((event) => event.state.status === 'downloading')
    expect(progress.length).toBeGreaterThan(1)
    expect(events.at(-1)!.state).toEqual({ status: 'downloaded' })

    expect(Buffer.from(await manager.readFile('kokoro-82m', 'onnx/model.onnx')).equals(Buffer.from(WEIGHTS))).toBe(true)
  })

  it('downloads a file two models share once, and deleting one model leaves the other whole', async () => {
    const english = fakeModel()
    const hindi = { ...fakeModel(), id: 'kitten-tts-nano' as const }
    const serve = servedFetch(english, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    const fetched: string[] = []
    const manager = new LocalModelManager({
      rootDir: tempRoot(),
      models: [english, hindi],
      fetchImpl: async (url, init) => (fetched.push(String(url)), serve(url, init))
    })
    await manager.download(english.id)
    expect(fetched).toHaveLength(2)
    expect((await manager.download(hindi.id)).state).toEqual({ status: 'downloaded' })
    expect(fetched).toHaveLength(2)
    await manager.delete(english.id)
    expect(Buffer.from(await manager.readFile(hindi.id, 'onnx/model.onnx')).equals(Buffer.from(WEIGHTS))).toBe(true)
    // A damaged file is not passed on.
    await writeFile(join(manager.modelDir(hindi), 'config.json'), CONFIG.map(() => 0))
    expect((await manager.download(english.id)).state).toEqual({ status: 'downloaded' })
    expect(fetched).toHaveLength(3)
    expect(Buffer.from(await manager.readFile(english.id, 'config.json')).equals(Buffer.from(CONFIG))).toBe(true)
  })

  it('downloads a file two models share once when both are asked for together, and again when the first is cancelled', async () => {
    const english = fakeModel()
    const hindi = { ...fakeModel(), id: 'kitten-tts-nano' as const }
    const serve = servedFetch(english, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    const fetched: string[] = []
    let reached = (): void => undefined
    let held: Promise<void> | undefined
    const manager = new LocalModelManager({
      rootDir: tempRoot(),
      models: [english, hindi],
      fetchImpl: async (url, init) => {
        fetched.push(String(url))
        reached()
        if (held) await Promise.race([held, new Promise((_, stop) => init!.signal!.addEventListener('abort', () => stop(new Error('aborted'))))])
        return serve(url, init)
      }
    })
    expect((await Promise.all([manager.download(english.id), manager.download(hindi.id)])).map(({ state }) => state.status)).toEqual(['downloaded', 'downloaded'])
    expect(fetched).toHaveLength(2)

    await Promise.all([manager.delete(english.id), manager.delete(hindi.id)])
    let release = (): void => undefined
    held = new Promise((resolve) => (release = resolve))
    const asked = new Promise<void>((resolve) => (reached = resolve))
    const both = [manager.download(english.id), manager.download(hindi.id)]
    await asked
    manager.cancel(english.id)
    release()
    expect((await Promise.all(both)).map(({ state }) => state.status)).toEqual(['not-downloaded', 'downloaded'])
  })

  it('reports an error and keeps no final file when the checksum does not match', async () => {
    const model = fakeModel({ weightsSha: sha('something else') })
    const rootDir = tempRoot()
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    })
    const result = await manager.download('kokoro-82m')
    expect(result.state.status).toBe('error')
    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    expect(existsSync(join(dir, 'onnx', 'model.onnx'))).toBe(false)
    expect(existsSync(join(dir, '.complete'))).toBe(false)
    expect(listFiles(dir).some((path) => path.endsWith('.part'))).toBe(false)
    expect((await manager.status('kokoro-82m')).state.status).toBe('error')
    await expect(manager.readFile('kokoro-82m', 'config.json')).rejects.toThrow(/not downloaded/)
  })

  it('cancels an in-flight download and cleans up', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    let started!: () => void
    const reachedBody = new Promise<void>((resolve) => { started = resolve })
    const stallingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(CONFIG.slice(0, 4))
          started()
          signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
        }
      })
      return new Response(stream)
    }) as typeof fetch
    const manager = new LocalModelManager({ rootDir, models: [model], fetchImpl: stallingFetch })
    const pending = manager.download('kokoro-82m')
    await reachedBody
    manager.cancel('kokoro-82m')
    expect((await pending).state).toEqual({ status: 'not-downloaded' })
    expect(listFiles(join(rootDir, 'kokoro-82m', 'abc123'))).toEqual([])
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'not-downloaded' })
  })

  it('reuses verified files and replaces damaged ones on a later attempt', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await writeFile(join(dir, 'config.json'), CONFIG)
    await writeFile(join(dir, 'onnx', 'model.onnx'), new Uint8Array(WEIGHTS.byteLength))
    const requested: string[] = []
    const inner = servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: ((input, init) => { requested.push(String(input)); return inner(input, init) }) as typeof fetch
    })
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'not-downloaded' })
    expect((await manager.download('kokoro-82m')).state).toEqual({ status: 'downloaded' })
    expect(requested).toEqual([localTtsFileUrl(model, 'onnx/model.onnx')])
  })

  it('does not report a truncated install as downloaded', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    await mkdir(dirname(join(dir, 'onnx', 'model.onnx')), { recursive: true })
    await writeFile(join(dir, 'config.json'), CONFIG)
    await writeFile(join(dir, 'onnx', 'model.onnx'), WEIGHTS.slice(0, 10))
    await writeFile(join(dir, '.complete'), '{}')
    const manager = new LocalModelManager({ rootDir, models: [model] })
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'not-downloaded' })
  })

  it('only reads manifest files from a downloaded model', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    })
    await expect(manager.readFile('kokoro-82m', 'config.json')).rejects.toThrow(/not downloaded/)
    await manager.download('kokoro-82m')
    for (const bad of ['../abc123/config.json', '../../secret', '/etc/passwd', 'onnx/../config.json', '.complete', 'missing.bin', '']) {
      await expect(manager.readFile('kokoro-82m', bad)).rejects.toThrow(/no file named/)
    }
    await expect(manager.readFile('nope', 'config.json')).rejects.toThrow(/Unknown local model/)
    expect(Buffer.from(await manager.readFile('kokoro-82m', 'config.json')).equals(Buffer.from(CONFIG))).toBe(true)
  })

  it('gives the path of a file of a downloaded model, and refuses others and damaged files', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS })
    })
    await expect(manager.filePath('kokoro-82m', 'onnx/model.onnx')).rejects.toThrow(/not downloaded/)
    await manager.download('kokoro-82m')
    const path = await manager.filePath('kokoro-82m', 'onnx/model.onnx')
    expect(path).toBe(join(manager.modelDir(model), 'onnx', 'model.onnx'))
    for (const bad of ['../abc123/config.json', 'onnx/../config.json', '.complete', '']) {
      await expect(manager.filePath('kokoro-82m', bad)).rejects.toThrow(/no file named/)
    }
    await writeFile(path, WEIGHTS.subarray(1))
    await expect(manager.filePath('kokoro-82m', 'onnx/model.onnx')).rejects.toThrow(/not downloaded|damaged/)
  })

  it('deletes a downloaded model and its siblings only', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    const events: LocalTtsModelStatus[] = []
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: servedFetch(model, { 'config.json': CONFIG, 'onnx/model.onnx': WEIGHTS }),
      onStatus: (status) => events.push(status)
    })
    await manager.download('kokoro-82m')
    await mkdir(join(rootDir, 'kokoro-82m', 'older-revision'), { recursive: true })
    await writeFile(join(rootDir, 'other-model.txt'), 'keep')

    const result = await manager.delete('kokoro-82m')
    expect(result).toEqual({ modelId: 'kokoro-82m', state: { status: 'not-downloaded' } })
    expect(events.at(-1)).toEqual(result)
    expect(existsSync(join(rootDir, 'kokoro-82m'))).toBe(false)
    expect(existsSync(join(rootDir, 'other-model.txt'))).toBe(true)
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'not-downloaded' })
    await expect(manager.readFile('kokoro-82m', 'config.json')).rejects.toThrow(/not downloaded/)
    await expect(manager.delete('nope')).rejects.toThrow(/Unknown local model/)
  })

  it('cancels a running download when the model is deleted', async () => {
    const model = fakeModel()
    const rootDir = tempRoot()
    let started!: () => void
    const reachedBody = new Promise<void>((resolve) => { started = resolve })
    const stallingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(CONFIG.slice(0, 4))
          started()
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
        }
      })
      return new Response(stream)
    }) as typeof fetch
    const manager = new LocalModelManager({ rootDir, models: [model], fetchImpl: stallingFetch })
    const pending = manager.download('kokoro-82m')
    await reachedBody
    expect((await manager.delete('kokoro-82m')).state).toEqual({ status: 'not-downloaded' })
    expect((await pending).state).toEqual({ status: 'not-downloaded' })
    expect(existsSync(join(rootDir, 'kokoro-82m'))).toBe(false)
  })
})

describe('LocalModelManager optional files', () => {
  const VOICE = new Uint8Array(700).map((_, index) => (index * 7) % 256)

  function modelWithVoice(voiceSha = sha(VOICE)): LocalTtsModel {
    const base = fakeModel()
    return { ...base, files: [...base.files, { path: 'voices/extra.bin', size: VOICE.byteLength, sha256: voiceSha, optional: true }] }
  }

  async function installWithoutVoice(rootDir: string, model: LocalTtsModel): Promise<void> {
    const dir = join(rootDir, model.id, model.revision)
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await writeFile(join(dir, 'config.json'), CONFIG)
    await writeFile(join(dir, 'onnx/model.onnx'), WEIGHTS)
    await writeFile(join(dir, '.complete'), '{}')
  }

  it('counts a download without its optional files as downloaded and fetches them on first read', async () => {
    const model = modelWithVoice()
    const rootDir = tempRoot()
    await installWithoutVoice(rootDir, model)
    const requested: string[] = []
    const served = servedFetch(model, { 'voices/extra.bin': VOICE })
    const manager = new LocalModelManager({
      rootDir,
      models: [model],
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requested.push(String(input))
        return served(input, init)
      }) as typeof fetch
    })
    expect((await manager.status('kokoro-82m')).state).toEqual({ status: 'downloaded' })

    const [first, second] = await Promise.all([
      manager.readFile('kokoro-82m', 'voices/extra.bin'),
      manager.readFile('kokoro-82m', 'voices/extra.bin')
    ])
    expect(Buffer.from(first)).toEqual(Buffer.from(VOICE))
    expect(Buffer.from(second)).toEqual(Buffer.from(VOICE))
    await manager.readFile('kokoro-82m', 'voices/extra.bin')
    expect(requested).toEqual([localTtsFileUrl(model, 'voices/extra.bin')])
  })

  it('rejects an optional file that fails verification and keeps nothing of it', async () => {
    const model = modelWithVoice('0'.repeat(64))
    const rootDir = tempRoot()
    await installWithoutVoice(rootDir, model)
    const manager = new LocalModelManager({ rootDir, models: [model], fetchImpl: servedFetch(model, { 'voices/extra.bin': VOICE }) })
    await expect(manager.readFile('kokoro-82m', 'voices/extra.bin')).rejects.toThrow(/failed verification.*voices\/extra\.bin/)
    expect(listFiles(join(rootDir, model.id)).some((path) => path.includes('extra.bin'))).toBe(false)
  })
})

/** Packs `data` as the repository does: each 1 MiB block split into its four byte planes, then gzip. */
function bytePlanePack(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length)
  for (let start = 0; start < data.length; start += SHUFFLE_BLOCK_BYTES) {
    const block = data.subarray(start, start + SHUFFLE_BLOCK_BYTES)
    const plane = Math.floor(block.length / 4)
    for (let index = 0; index < plane; index += 1) {
      for (let byte = 0; byte < 4; byte += 1) out[start + byte * plane + index] = block[4 * index + byte]
    }
    out.set(block.subarray(4 * plane), start + 4 * plane)
  }
  return gzipSync(out)
}

describe('LocalModelManager packed files', () => {
  // Two full blocks and a tail that is not a whole number of four-byte words.
  const RESTORED = Uint8Array.from({ length: 2 * SHUFFLE_BLOCK_BYTES + 7 }, (_, index) => (index * 7 + (index >> 12)) % 256)
  const PACKED = bytePlanePack(RESTORED)

  function packedModel(overrides: { restoredSha?: string; restoredSize?: number; packedSha?: string } = {}): LocalTtsModel {
    return {
      ...fakeModel(),
      files: [
        { path: 'config.json', size: CONFIG.byteLength, sha256: sha(CONFIG) },
        {
          path: 'onnx/model.onnx.data',
          size: overrides.restoredSize ?? RESTORED.byteLength,
          sha256: overrides.restoredSha ?? sha(RESTORED),
          packed: { path: 'onnx/model.onnx.data.bsgz', size: PACKED.byteLength, sha256: overrides.packedSha ?? sha(PACKED), encoding: 'byte-shuffle-gzip' }
        }
      ]
    }
  }

  /** Serves the packed file at its own path; nothing is served at the restored path. */
  function packedFetch(model: LocalTtsModel, packed: Uint8Array, requested: string[] = []): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input)
      requested.push(url)
      if (url === localModelFileUrl(model, 'config.json')) return new Response(CONFIG)
      if (url === localModelFileUrl(model, 'onnx/model.onnx.data.bsgz')) return new Response(packed)
      return new Response('missing', { status: 404 })
    }) as typeof fetch
  }

  it('downloads the packed file, stores the restored bytes and counts the packed size', async () => {
    const model = packedModel()
    const rootDir = tempRoot()
    const events: LocalTtsModelStatus[] = []
    const requested: string[] = []
    const manager = new LocalModelManager({ rootDir, models: [model], fetchImpl: packedFetch(model, PACKED, requested), onStatus: (status) => events.push(status), progressIntervalMs: 0 })
    expect((await manager.download('kokoro-82m')).state).toEqual({ status: 'downloaded' })
    expect(requested).toEqual([localModelFileUrl(model, 'config.json'), localModelFileUrl(model, 'onnx/model.onnx.data.bsgz')])
    expect(Buffer.from(await manager.readFile('kokoro-82m', 'onnx/model.onnx.data')).equals(Buffer.from(RESTORED))).toBe(true)
    expect(events[0]!.state).toEqual({ status: 'downloading', receivedBytes: 0, totalBytes: CONFIG.byteLength + PACKED.byteLength })
    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    expect(listFiles(dir).map((path) => path.slice(dir.length + 1).replaceAll('\\', '/')).sort()).toEqual(['.complete', 'config.json', 'onnx/model.onnx.data'])

    // A later download keeps the restored file without fetching it again.
    requested.length = 0
    expect((await manager.download('kokoro-82m')).state).toEqual({ status: 'downloaded' })
    expect(requested).toEqual([])
  })

  it.each([
    ['restores the bytes exactly', RESTORED.byteLength, { status: 'downloaded' }],
    // A gzip bomb stops while unpacking, before the extra bytes reach the disk.
    ['stops a file that unpacks to more bytes than expected', SHUFFLE_BLOCK_BYTES, { status: 'error', message: expect.stringMatching(/could not be unpacked \(the restored file is larger than expected\)/) }]
  ])('plain gzip: %s', async (_case, restoredSize, state) => {
    const gzipped = gzipSync(RESTORED)
    const base = packedModel()
    const model: LocalTtsModel = {
      ...base,
      files: [base.files[0]!, { path: 'onnx/model.onnx.data', size: restoredSize, sha256: sha(RESTORED), packed: { path: 'onnx/model.onnx.data.bsgz', size: gzipped.byteLength, sha256: sha(gzipped), encoding: 'gzip' } }]
    }
    const manager = new LocalModelManager({ rootDir: tempRoot(), models: [model], fetchImpl: packedFetch(model, gzipped) })
    expect((await manager.download('kokoro-82m')).state).toEqual(state)
    if (state.status === 'downloaded') expect(Buffer.from(await manager.readFile('kokoro-82m', 'onnx/model.onnx.data')).equals(Buffer.from(RESTORED))).toBe(true)
  })

  it('blames the disk, not the connection, when the disk is full', async () => {
    const full = async () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) }
    const manager = new LocalModelManager({ rootDir: tempRoot(), models: [packedModel()], fetchImpl: full as never })
    expect((await manager.download('kokoro-82m')).state).toEqual({ status: 'error', message: 'Download failed: the disk is full. Free some space and try again.' })
  })

  it.each([
    ['the packed bytes fail their checksum', packedModel({ packedSha: sha('other') }), PACKED, /onnx\/model\.onnx\.data\.bsgz failed verification/],
    ['the restored bytes fail their checksum', packedModel({ restoredSha: sha('other') }), PACKED, /failed verification after unpacking/],
    // Stopped while unpacking, before the extra bytes reach the disk.
    ['the file restores to more bytes than expected', packedModel({ restoredSize: SHUFFLE_BLOCK_BYTES }), PACKED, /could not be unpacked \(the restored file is larger than expected\)/],
    ['the file is not gzip data', packedModel({ packedSha: sha(RESTORED.subarray(0, PACKED.byteLength)) }), RESTORED.subarray(0, PACKED.byteLength), /could not be unpacked/]
  ])('reports an error and keeps nothing of the file when %s', async (_case, model, served, message) => {
    const rootDir = tempRoot()
    const manager = new LocalModelManager({ rootDir, models: [model], fetchImpl: packedFetch(model, served) })
    const result = await manager.download('kokoro-82m')
    expect(result.state).toEqual({ status: 'error', message: expect.stringMatching(message) })
    expect(result.state).toEqual({ status: 'error', message: expect.stringMatching(/^Download failed: .* Try again\.$/) })
    const dir = join(rootDir, 'kokoro-82m', 'abc123')
    expect(listFiles(dir).map((path) => path.slice(dir.length + 1))).toEqual(['config.json'])
  })
})
