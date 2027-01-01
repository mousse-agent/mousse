import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { THREAD_DB_FORMAT } from '../src/mms/data/threadDb/threadDbEngine'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

/** The worker as the build ships it, built into a temporary folder from the real build options. */
describe('thread database workers', () => {
  let out: string
  let dir: string
  let client: ThreadDbClient

  beforeAll(async () => {
    out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-worker-')))
    const options = getThreadDbWorkerBuildOptions(resolve(__dirname, '..'), 'out/cli')
    await build({ ...options, outfile: join(out, 'threadDbWorker.js'), logLevel: 'silent' })
    dir = join(out, 'thread')
    client = new ThreadDbClient({ script: join(out, 'threadDbWorker.js') })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir)
  }, 60_000)

  afterAll(async () => {
    await client.close()
    rmSync(out, { recursive: true, force: true })
  })

  it('creates a valid incremental-vacuum database and preserves it on a second create', async () => {
    const { mkdirSync } = await import('node:fs')
    const folder = join(out, 'create')
    mkdirSync(folder)
    const created = client.callSync('create', folder)
    const db = new DatabaseSync(join(folder, 'thread.db'), { readOnly: true })
    try {
      expect(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum).toBe(2) // INCREMENTAL
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(THREAD_DB_FORMAT)
      expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
    } finally {
      db.close()
    }

    const store = new ThreadDbStore(client)
    expect(store.load(folder).messages).toEqual([])
    const message: ChatMessage = { id: 'saved', role: 'user', content: 'keep this', timestamp: 't' }
    expect(store.save(folder, { messages: [message] }).inserted).toBe(1)
    const saved = await client.call('load', folder)
    expect(saved.info.dbId).toBe(created.dbId)
    expect(client.callSync('create', folder)).toEqual(saved.info)
    expect(await client.call('load', folder)).toEqual(saved)
  })

  it('runs saves synchronously and reads off the event loop', async () => {
    expect(client.mode).toBe('worker')
    client.callSync('create', dir)
    const store = new ThreadDbStore(client)
    const messages = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, role: 'user', content: `text ${i}`, timestamp: 't' }) as ChatMessage)
    expect(store.save(dir, { messages }).inserted).toBe(200)
    const pending = client.call('load', dir)
    // A save while a read is in flight is not held up by it: they run in different workers.
    const loaded = store.load(dir).messages
    loaded.push({ id: 'late', role: 'user', content: 'late', timestamp: 't' } as ChatMessage)
    expect(store.save(dir, { messages: loaded }).inserted).toBe(1)
    const read = await pending
    expect(read.rows.length).toBeGreaterThanOrEqual(200)
    const warmed = new ThreadDbStore(client)
    await warmed.warm(dir)
    expect(warmed.isWarm(dir)).toBe(true)
    expect(warmed.load(dir).messages).toHaveLength(201)
    expect(warmed.coldLoads).toBe(0)
  })

  it('writes a save in the background, and a later save takes its answer first', async () => {
    const { mkdirSync } = await import('node:fs')
    const folder = join(out, 'background')
    mkdirSync(folder)
    client.callSync('create', folder)
    const store = new ThreadDbStore(client)
    const message = (id: string) => ({ id, role: 'user', content: id, timestamp: 't' }) as ChatMessage
    store.save(folder, { messages: [message('a')] })
    const live = store.load(folder).messages
    live.push(message('b'))
    const saving = store.saveInBackground(folder, { messages: live })
    expect(store.hasBackgroundSave(folder)).toBe(true)
    live.push(message('c'))
    // Made while the first is on its way: it runs after it, and writes only its own row.
    expect(store.save(folder, { messages: live }).inserted).toBe(1)
    expect(store.hasBackgroundSave(folder)).toBe(false)
    expect((await saving).inserted).toBe(1)
    expect(new ThreadDbStore(client).load(folder).messages.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  it('a background save with nothing to write still collects unused blobs, on the write worker', async () => {
    const { mkdirSync, readdirSync, utimesSync, existsSync } = await import('node:fs')
    const folder = join(out, 'collect')
    mkdirSync(folder)
    client.callSync('create', folder)
    const writer = new ThreadDbStore(client)
    const kept = { id: 'kept', role: 'user', content: 'kept', timestamp: 't' } as ChatMessage
    // Text over 64 KiB is kept in a blob; removing its message leaves the blob unused, and too new to collect.
    writer.save(folder, { messages: [kept, { id: 'big', role: 'user', content: 'x'.repeat(70_000), timestamp: 't' } as ChatMessage] })
    writer.save(folder, { messages: [kept] })
    const blobs = (): string[] => existsSync(join(folder, 'blobs')) ? readdirSync(join(folder, 'blobs'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name) : []
    expect(blobs()).toHaveLength(1)
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    for (const name of blobs()) utimesSync(join(folder, 'blobs', name.slice(0, 2), name), old, old)
    // A store that never collected it (another process, or this one after an hour): the collection is due.
    const store = new ThreadDbStore(client)
    const loaded = store.load(folder).messages
    const callSync = vi.spyOn(client, 'callSync')
    try {
      await store.checkInBackground(folder)
      expect(await store.saveInBackground(folder, { messages: loaded })).toMatchObject({ inserted: 0, updated: 0, deleted: 0 })
      expect(callSync).not.toHaveBeenCalled()
    } finally {
      callSync.mockRestore()
    }
    expect(blobs()).toEqual([])
  })

  it('stores, row for row, what the save that waits stores', async () => {
    const { mkdirSync } = await import('node:fs')
    const waited = join(out, 'same-waited')
    const background = join(out, 'same-background')
    for (const folder of [waited, background]) { mkdirSync(folder); client.callSync('create', folder) }
    type Live = { messages: ChatMessage[]; agents: unknown[] }
    // The changes a streaming thread sees, applied the same way to two copies; each step is saved, waited for in one
    // and in the background in the other (some awaited, some taken by the next save).
    const steps: Array<(live: Live) => void> = [
      (live) => { live.messages.push(...Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: 'user', content: `text ${i}`, timestamp: 't' }) as ChatMessage)) },
      (live) => { live.messages.push({ id: 'reply', role: 'assistant', content: '', timestamp: 't', streaming: true } as unknown as ChatMessage) },
      (live) => { live.messages.at(-1)!.content += 'Partly written' },
      (live) => { live.messages.at(-1)!.content += ' and finished.'; delete (live.messages.at(-1) as { streaming?: boolean }).streaming },
      (live) => { live.messages.splice(5, 2) },
      (live) => { const [moved] = live.messages.splice(0, 1); live.messages.push(moved!) },
      (live) => { (live.messages[3] as unknown as { toolCall: unknown }).toolCall = { id: 't1', name: 'Read', status: 'done', output: 'x'.repeat(70_000) } },
      (live) => { live.agents = [{ id: 'agent-1', status: 'ready' }] },
      (live) => { live.messages.length = 10 }
    ]
    const copies = { waited: { messages: [], agents: [] } as Live, background: { messages: [], agents: [] } as Live }
    const waitedStore = new ThreadDbStore(client)
    const backgroundStore = new ThreadDbStore(client)
    for (const [index, step] of steps.entries()) {
      step(copies.waited)
      step(copies.background)
      waitedStore.save(waited, { messages: copies.waited.messages, agents: copies.waited.agents as never })
      const saving = backgroundStore.saveInBackground(background, { messages: copies.background.messages, agents: copies.background.agents as never })
      if (index % 2 === 0) await saving
    }
    backgroundStore.settleBackgroundSave(background)
    const rows = (folder: string) => {
      const load = client.callSync('load', folder)
      return { rows: load.rows.map((row) => [row.coll, row.ord, row.payload, row.hasBlobs ?? false]), state: load.state.map((row) => [row.key, row.payload]) }
    }
    expect(rows(background)).toEqual(rows(waited))
    expect(new ThreadDbStore(client).load(background).messages).toEqual(new ThreadDbStore(client).load(waited).messages)
  })
})

describe('workers that are slow or die', () => {
  /**
   * Speaks the workers' protocols: "slow" answers after 600 ms, "die" ends the worker thread, anything else answers at
   * once with its own name and the worker's start count, so a test can tell a new worker from the old one.
   */
  async function fakeClient(idleWorkerStopMs: number): Promise<{ client: ThreadDbClient; out: string }> {
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-fake-')))
    const script = join(out, 'fake.mjs')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(script, `
      import { parentPort, workerData, threadId } from 'node:worker_threads'
      const { role, flag, port } = workerData
      if (role === 'write') parentPort.on('message', (request) => {
        port.postMessage({ id: request.id, ok: true, value: request.op })
        Atomics.add(flag, 0, 1)
        Atomics.notify(flag, 0)
      })
      else parentPort.on('message', (request) => {
        if (request.op === 'die') process.exit(3)
        if (request.op === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
        parentPort.postMessage({ id: request.id, ok: true, value: request.op + ':' + threadId })
      })
    `)
    return { client: new ThreadDbClient({ script, idleWorkerStopMs }), out }
  }
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

  it('keeps a busy reader, then replaces it after idle without recording a crash', async () => {
    const { client, out } = await fakeClient(200)
    try {
      const read = (op: string) => client.call(op as never) as unknown as Promise<string>
      const first = await read('info')
      expect(await read('slow')).toBe(`slow:${first.split(':')[1]}`)
      await vi.waitFor(() => expect(client.workerRoles()).toEqual(['write']), { timeout: 3000 })
      await client.closeIndex() // Also waits for workers already retiring.
      expect(client.workerCrashRuns().read).toBeUndefined()
      expect(await read('info')).not.toBe(first)
    } finally {
      await client.close()
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('closing the index answers what was already sent, then ends the index worker until the next request', async () => {
    const { client, out } = await fakeClient(60_000)
    try {
      const first = await client.callIndex('info' as never) as unknown as string
      const sent = client.callIndex('slow' as never)
      await client.closeIndex()
      // Answered, not cut off: a worker ended under a request rejects it with "stopped".
      expect(await sent).toMatch(/^slow:/)
      expect(client.workerRoles()).toEqual(['write', 'read'])
      const next = await client.callIndex('info' as never) as unknown as string
      expect(next).toMatch(/^info:/)
      expect(next).not.toBe(first)
    } finally {
      await client.close()
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('a worker that died is replaced by the next request, and closing does not wait on it', async () => {
    const { client, out } = await fakeClient(200)
    try {
      for (const call of [(op: string) => client.callIndex(op as never), (op: string) => client.call(op as never)]) {
        const before = await call('info') as unknown as string
        await expect(call('die')).rejects.toThrow(/stopped \(3\)/)
        const after = await call('info') as unknown as string
        expect(after).toMatch(/^info:/)
        expect(after).not.toBe(before)
      }
      // An index worker that died while idle is not retired again: its idle time passes and closing still finishes.
      await expect(client.callIndex('die' as never)).rejects.toThrow()
      expect(client.workerRoles()).not.toContain('index')
      await wait(600)
      expect(client.workerRoles()).toEqual(['write'])
    } finally {
      await client.close()
      rmSync(out, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('a write worker that answers before it rings', () => {
  it('takes every answer, whatever the doorbell says, without calling itself', async () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-doorbell-')))
    const script = join(out, 'late-bell.mjs')
    // Speaks the write worker's protocol, but after answering "late" it waits 600 ms before ringing the doorbell: the
    // daemon can take that answer off the port while the doorbell still counts one answer fewer.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(script, `
      import { parentPort, workerData } from 'node:worker_threads'
      const { role, flag, port } = workerData
      if (role === 'write') parentPort.on('message', (request) => {
        port.postMessage({ id: request.id, ok: true, value: request.op })
        if (request.op === 'late') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
        Atomics.add(flag, 0, 1)
        Atomics.notify(flag, 0)
      })
    `)
    const client = new ThreadDbClient({ script })
    const failures: unknown[] = []
    const onFailure = (error: unknown) => { failures.push(error) }
    process.on('unhandledRejection', onFailure)
    try {
      const first = client.writeInBackground('first' as never)
      const late = client.writeInBackground('late' as never)
      const third = client.writeInBackground('third' as never)
      // The loop is busy while the worker answers "first" and "late" (not yet rung): both answers wait on the port.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
      const answers = await Promise.race([
        Promise.all([first.done, late.done, third.done]),
        new Promise((resolve) => setTimeout(() => resolve('stalled'), 5_000))
      ])
      expect(answers).toEqual(['first', 'late', 'third'])
      // A synchronous request in the same state takes its own answer too.
      const again = client.writeInBackground('late' as never)
      expect(client.callSync('info' as never)).toBe('info')
      expect(again.settled()).toEqual({ ok: true, value: 'late' })
      expect(failures).toEqual([])
    } finally {
      process.off('unhandledRejection', onFailure)
      await client.close()
      rmSync(out, { recursive: true, force: true })
    }
  })
})

describe('a write worker that does not answer in time', () => {
  it('is replaced, and its late reply never answers the next request', async () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-slow-')))
    const script = join(out, 'slow.mjs')
    // Speaks the write worker's protocol: "slow" answers after 2 s, anything else at once with its own name.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(script, `
      import { parentPort, workerData } from 'node:worker_threads'
      const { role, flag, port } = workerData
      if (role === 'write') parentPort.on('message', (request) => {
        if (request.op === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000)
        port.postMessage({ id: request.id, ok: true, value: request.op })
        Atomics.store(flag, 0, 1)
        Atomics.notify(flag, 0)
      })
    `)
    // The last request below has this long for a new worker to start as well, which takes a busy computer over 100 ms.
    const slow = new ThreadDbClient({ script, syncTimeoutMs: 1_000 })
    try {
      expect(() => slow.callSync('slow' as never)).toThrow(/did not finish/)
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(slow.callSync('info' as never)).toBe('info')

      // A background write it had fails the same way when the next request finds the worker stuck; that request runs
      // on the new worker.
      const stuck = slow.writeInBackground('slow' as never)
      expect(slow.callSync('info' as never)).toBe('info')
      await expect(stuck.done).rejects.toThrow(/did not finish/)
    } finally {
      await slow.close()
      rmSync(out, { recursive: true, force: true })
    }
  })
})
