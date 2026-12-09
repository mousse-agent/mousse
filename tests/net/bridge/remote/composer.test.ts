import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import {
  BRIDGE_REMOTE_METHODS,
  MmsRemoteBackend,
  RemoteApi,
  validateRemoteParams,
  type RemoteBackendPort
} from '../../../../src/mms/bridge/remote'
import { MmsThreadSource } from '../../../../src/mms/bridge/remote/MmsThreadSource'
import { COMPOSER_SKILLS_WAIT_MS } from '../../../../src/mms/bridge/remote/MmsBackend'
import {
  REMOTE_MESSAGE_IMAGES_MAX_CHARS,
  STAGED_UPLOAD_TTL_MS
} from '../../../../src/mms/bridge/remote/RemoteApi'
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { newId, type NodeId, type UserId } from '../../../../src/shared/net'
import type { SkillDescriptor } from '../../../../src/shared/integrations'

const clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms)
    return { cancel: () => clearTimeout(timer) }
  }
}
const phone = { node: newId('node') as NodeId, user: newId('user') as UserId }

function context(caller = phone): RpcContext {
  return {
    id: newId('rpc'),
    caller: caller as RpcContext['caller'],
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
    progress: () => undefined
  }
}

function call(api: RemoteApi, method: string, params: unknown, caller = phone): Promise<unknown> {
  const entry = api.methods().find((row) => row.method === method)
  if (!entry) throw new Error('unregistered ' + method)
  entry.validate(params)
  return Promise.resolve(entry.handle(params, context(caller)))
}

function stage(api: RemoteApi, upload: string, data: string, chunk = 4, caller = phone) {
  const parts: string[] = []
  for (let i = 0; i < data.length; i += chunk) parts.push(data.slice(i, i + chunk))
  return parts.map((part, index) =>
    call(
      api,
      'attachments.stage',
      {
        upload,
        index,
        total: parts.length,
        name: 'shot.png',
        mimeType: 'image/png',
        data: part
      },
      caller
    )
  )
}

/** A clock whose timers fire only when the test advances it. */
function manualClock() {
  let now = 1_000_000
  const timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = []
  return {
    now: () => now,
    monotonic: () => now,
    setTimeout: (callback: () => void, ms: number) => {
      const timer = { at: now + ms, callback, cancelled: false }
      timers.push(timer)
      return { cancel: () => void (timer.cancelled = true) }
    },
    advance(ms: number) {
      now += ms
      for (const timer of timers.splice(0))
        if (timer.cancelled) continue
        else if (timer.at <= now) timer.callback()
        else timers.push(timer)
    },
    pending: () => timers.filter((timer) => !timer.cancelled).length
  }
}

const idleBackend: RemoteBackendPort = {
  execute: async () => ({ ok: true }),
  snapshot: () => ({}),
  run: async () => ({ text: 'done', silent: false })
}

const resources: Array<() => unknown> = []
afterEach(async () => {
  for (const dispose of resources.splice(0).reverse()) await dispose()
})

describe('remote composer methods', () => {
  it('exposes composer reads to read nodes and composer writes to chat nodes', () => {
    expect(BRIDGE_REMOTE_METHODS['composer.options'].capability).toBe('read')
    expect(BRIDGE_REMOTE_METHODS['queue.list'].capability).toBe('read')
    for (const method of [
      'threads.setModel',
      'attachments.stage',
      'queue.enqueue',
      'queue.remove',
      'queue.reorder',
      'queue.promoteToSteer'
    ] as const)
      expect(BRIDGE_REMOTE_METHODS[method]).toEqual({ capability: 'chat', mutating: true })
  })

  it('validates modes, attachments, model selections and image chunks', () => {
    const ok = (method: keyof typeof BRIDGE_REMOTE_METHODS, params: unknown) =>
      expect(() => validateRemoteParams(method, params)).not.toThrow()
    const bad = (method: keyof typeof BRIDGE_REMOTE_METHODS, params: unknown) =>
      expect(() => validateRemoteParams(method, params)).toThrow()
    ok('orchestrator.send', { threadId: 't', content: 'hi' })
    ok('orchestrator.send', {
      threadId: 't',
      content: 'hi',
      mode: 'build',
      attachments: ['upload-0001']
    })
    ok('queue.enqueue', {
      threadId: 't',
      content: 'hi',
      mode: { type: 'skill', skillId: 'review' }
    })
    bad('orchestrator.send', { threadId: 't', content: 'hi', mode: 'yolo' })
    // A Stop may name the run the device saw; an older device sends none.
    ok('orchestrator.abort', { threadId: 't', run: newId('rpc') })
    ok('orchestrator.abort', { threadId: 't', run: newId('rpc'), runId: 'run-1' })
    bad('orchestrator.abort', { threadId: 't', run: newId('rpc'), runId: 5 })
    bad('orchestrator.abort', { threadId: 't', run: newId('rpc'), runId: '' })
    bad('orchestrator.send', { threadId: 't', content: 'hi', mode: { type: 'skill', skillId: '' } })
    bad('orchestrator.send', { threadId: 't', content: 'hi', attachments: [] })
    bad('orchestrator.send', { threadId: 't', content: 'hi', attachments: ['../x'] })
    bad('orchestrator.send', { threadId: 't', content: 'hi', images: [] })
    ok('threads.setModel', {
      threadId: 't',
      model: { instanceId: 'pi:anthropic', model: 'm:high' }
    })
    bad('threads.setModel', { threadId: 't', model: { model: 'm' } })
    bad('threads.setModel', {
      threadId: 't',
      model: { llmProvider: 'x', model: 'm', global: true }
    })
    const chunk = {
      upload: 'upload-0001',
      index: 0,
      total: 1,
      name: 'a.png',
      mimeType: 'image/png',
      data: 'AAAA'
    }
    ok('attachments.stage', chunk)
    bad('attachments.stage', { ...chunk, mimeType: 'text/html' })
    // A type the service's validators refuse (no provider takes it inline) is refused before it is staged.
    bad('attachments.stage', { ...chunk, mimeType: 'image/bmp' })
    bad('attachments.stage', { ...chunk, index: 1 })
    bad('attachments.stage', { ...chunk, data: 'not base64!' })
    bad('attachments.stage', { ...chunk, data: 'A'.repeat(48 * 1024 + 4) })
  })

  it('passes a send on as the verified owner only for a v1 caller, never for an engine pairing', async () => {
    const verified: Array<boolean | undefined> = []
    const backend: RemoteBackendPort = {
      execute: async (method, params) => ({ method, params }),
      snapshot: () => ({}),
      run: async (_threadId, _content, control) => {
        control.onAccepted()
        verified.push(control.verifiedOwner)
        return { text: 'done', silent: false }
      }
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    // A v1 caller reaches the handler only after the dispatcher verified it as the owner in the signed roster.
    await call(api, 'orchestrator.send', { threadId: 't', content: 'from my phone' })
    // An engine pairing is not on this method's allowlist; if it ever reached it, it would not be the person.
    const engine = { source: 'engine', node: newId('node') as NodeId, user: phone.user, role: 'owner', grant: 'g', endpoint: 'e' }
    await call(api, 'orchestrator.send', { threadId: 't2', content: 'from a pairing' }, engine as unknown as typeof phone)
    expect(verified).toEqual([true, false])
  })

  it('assembles staged images for the caller that staged them and consumes them on send', async () => {
    const runs: Array<{ content: string; extras: unknown }> = []
    const backend: RemoteBackendPort = {
      execute: async (method, params) => ({ method, params }),
      snapshot: () => ({}),
      run: async (_threadId, content, control, extras) => {
        control.onAccepted()
        runs.push({ content, extras })
        return { text: 'done', silent: false }
      }
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    const data = Buffer.from('a small png stand-in').toString('base64')
    const staged = await Promise.all(stage(api, 'upload-0001', data))
    expect(staged.at(-1)).toMatchObject({ ok: true, received: staged.length })

    const other = { node: newId('node') as NodeId, user: phone.user }
    expect(
      await call(
        api,
        'orchestrator.send',
        { threadId: 't', content: 'look', attachments: ['upload-0001'] },
        other
      )
    ).toMatchObject({ error: expect.stringMatching(/did not finish uploading/) })

    await call(api, 'orchestrator.send', {
      threadId: 't',
      content: 'look',
      mode: 'build',
      attachments: ['upload-0001']
    })
    expect(runs).toEqual([
      {
        content: 'look',
        extras: { mode: 'build', images: [{ name: 'shot.png', mimeType: 'image/png', data }] }
      }
    ])
    expect(
      await call(api, 'orchestrator.send', {
        threadId: 't',
        content: 'again',
        attachments: ['upload-0001']
      })
    ).toMatchObject({ error: expect.stringMatching(/did not finish uploading/) })

    await Promise.all(stage(api, 'upload-0002', data))
    expect(
      await call(api, 'queue.enqueue', {
        threadId: 't',
        content: 'later',
        attachments: ['upload-0002']
      })
    ).toEqual({
      method: 'queue.enqueue',
      params: {
        threadId: 't',
        content: 'later',
        images: [{ name: 'shot.png', mimeType: 'image/png', data }]
      }
    })
  })

  it('keeps staged images when the backend refuses the send or the enqueue', async () => {
    let refuse = true
    const backend: RemoteBackendPort = {
      execute: async () => (refuse ? { ok: false, error: 'Queue is closed' } : { ok: true }),
      snapshot: () => ({}),
      run: async (_threadId, _content, control) => {
        if (refuse) return { text: '', silent: false, error: 'Thread already has a running turn' }
        control.onAccepted()
        return { text: 'ok', silent: false }
      }
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    await Promise.all(stage(api, 'upload-0001', 'AAAA'))
    await Promise.all(stage(api, 'upload-0002', 'AAAA'))
    const send = { threadId: 't', content: 'look', attachments: ['upload-0001'] }
    const enqueue = { threadId: 't', content: 'later', attachments: ['upload-0002'] }
    expect(await call(api, 'orchestrator.send', send)).toMatchObject({ error: expect.any(String) })
    expect(await call(api, 'queue.enqueue', enqueue)).toMatchObject({ ok: false })
    refuse = false
    expect(await call(api, 'orchestrator.send', send)).toMatchObject({ text: 'ok' })
    expect(await call(api, 'queue.enqueue', enqueue)).toMatchObject({ ok: true })
    expect(await call(api, 'orchestrator.send', send)).toMatchObject({
      error: expect.stringMatching(/did not finish uploading/)
    })
  })

  it('does not let two concurrent sends use the same staged image', async () => {
    let release: () => void = () => undefined
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) =>
        new Promise((resolve) => {
          release = () => {
            control.onAccepted()
            resolve({ text: 'ok', silent: false })
          }
        })
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    await Promise.all(stage(api, 'upload-0001', 'AAAA'))
    const first = call(api, 'orchestrator.send', {
      threadId: 't1',
      content: 'a',
      attachments: ['upload-0001']
    })
    expect(
      await call(api, 'orchestrator.send', {
        threadId: 't2',
        content: 'b',
        attachments: ['upload-0001']
      })
    ).toMatchObject({ error: expect.stringMatching(/did not finish uploading/) })
    release()
    expect(await first).toMatchObject({ text: 'ok' })
  })

  it('refuses images that together are too large for a remote display', async () => {
    const runs: unknown[] = []
    const api = new RemoteApi(
      {
        ...idleBackend,
        run: async (threadId, content, control, extras) => {
          control.onAccepted()
          runs.push([threadId, content, extras])
          return { text: 'ok', silent: false }
        }
      },
      clock
    )
    resources.push(() => api.close())
    const big = 'A'.repeat(3 * 1024 * 1024)
    const ids = ['upload-0001', 'upload-0002', 'upload-0003']
    for (const id of ids) await Promise.all(stage(api, id, big, 48 * 1024))
    expect(
      await call(api, 'orchestrator.send', { threadId: 't', content: 'x', attachments: ids })
    ).toMatchObject({ error: expect.stringMatching(/too large to send together/) })
    expect(runs).toEqual([])
    // Each image alone still goes through, and the refused batch kept its uploads.
    expect(
      await call(api, 'orchestrator.send', {
        threadId: 't',
        content: 'x',
        attachments: ids.slice(0, 2)
      })
    ).toMatchObject({ text: 'ok' })
    expect(runs).toHaveLength(1)
  })

  it('bounds staged image memory by bytes for each caller', async () => {
    const api = new RemoteApi(idleBackend, clock)
    resources.push(() => api.close())
    const big = 'A'.repeat(3 * 1024 * 1024)
    for (let i = 1; i <= 8; i++) await Promise.all(stage(api, 'upload-000' + i, big, 48 * 1024))
    const refused = await Promise.all(
      stage(api, 'upload-0009', big, 48 * 1024).map((p) => p.catch((e) => e))
    )
    expect(refused.some((r) => (r as { ok?: boolean }).ok === false)).toBe(true)
    const other = { node: newId('node') as NodeId, user: newId('user') as UserId }
    expect(await Promise.all(stage(api, 'upload-0001', 'AAAA', 4, other))).toEqual([
      expect.objectContaining({ ok: true })
    ])
  })

  it('drops abandoned uploads after the ttl without another request, and stops its timer on close', async () => {
    const time = manualClock()
    const api = new RemoteApi(idleBackend, time)
    await Promise.all(stage(api, 'upload-0001', 'AAAA'))
    expect(time.pending()).toBe(1)
    time.advance(STAGED_UPLOAD_TTL_MS - 1)
    expect(
      await call(api, 'queue.enqueue', {
        threadId: 't',
        content: 'x',
        attachments: ['upload-0001']
      })
    ).toEqual({ ok: true })
    await Promise.all(stage(api, 'upload-0002', 'AAAA'))
    expect((api as unknown as { uploads: Map<string, unknown> }).uploads.size).toBe(1)
    time.advance(STAGED_UPLOAD_TTL_MS + 2)
    expect((api as unknown as { uploads: Map<string, unknown> }).uploads.size).toBe(0)
    expect(time.pending()).toBe(0)
    await Promise.all(stage(api, 'upload-0003', 'AAAA'))
    expect(time.pending()).toBe(1)
    api.close()
    expect(time.pending()).toBe(0)
  })

  it('a remote Stop ends the remote turn and also Stops the thread, so the subagents it started end too', async () => {
    const stopped: string[] = []
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) =>
        new Promise((resolve) => {
          control.signal.addEventListener('abort', () => resolve({ text: '', silent: true, aborted: true }), { once: true })
        }),
      stop: async (threadId) => {
        stopped.push(threadId)
      }
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    const runContext = context()
    const entry = api.methods().find((row) => row.method === 'orchestrator.send')!
    const pending = Promise.resolve(entry.handle({ threadId: 'thread-2', content: 'work' }, runContext))
    // A run id names a run of one thread: paired with another thread it is no Stop.
    await expect(call(api, 'orchestrator.abort', { threadId: 'thread-3', run: runContext.id })).rejects.toMatchObject({ code: 'forbidden' })
    expect(stopped).toEqual([])
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-2', run: runContext.id })).toEqual({ ok: true })
    expect(stopped).toEqual(['thread-2'])
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    // With no remote run left to end it is still a Stop of the thread (its subagents may be working under an idle
    // parent); `ok` says whether it stopped anything.
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-2', run: runContext.id })).toEqual({ ok: false })
    expect(stopped).toEqual(['thread-2', 'thread-2'])
  })

  it('a remote Stop with no remote run stops the thread\'s subagents and reports whether anything stopped', async () => {
    const results: unknown[] = [{ ok: true }, { ok: false }]
    const stopped: string[] = []
    const backend: RemoteBackendPort = {
      ...idleBackend,
      stop: async (threadId) => {
        stopped.push(threadId)
        return results.shift()
      }
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    expect(await call(api, 'orchestrator.abort', { threadId: 'idle-parent', run: newId('rpc') })).toEqual({ ok: true })
    expect(await call(api, 'orchestrator.abort', { threadId: 'idle-parent', run: newId('rpc') })).toEqual({ ok: false })
    expect(stopped).toEqual(['idle-parent', 'idle-parent'])
    // Another caller's live remote run on the thread is not this caller's to end, whatever run id it names.
    const owned: string[] = []
    const guarded = new RemoteApi({
      ...idleBackend,
      run: (_threadId, _content, control) => new Promise((resolve) => control.signal.addEventListener('abort', () => resolve({ text: '', silent: true, aborted: true }), { once: true })),
      stop: async (threadId) => {
        owned.push(threadId)
        return { ok: true }
      }
    }, clock)
    resources.push(() => guarded.close())
    const runContext = context()
    const entry = guarded.methods().find((row) => row.method === 'orchestrator.send')!
    const running = Promise.resolve(entry.handle({ threadId: 'busy', content: 'work' }, runContext)).catch((error: unknown) => error)
    // Another device's Stop of that thread stops it as the window's Stop does, with its own run id or that run's.
    const other = { node: newId('node') as NodeId, user: phone.user }
    expect(await call(guarded, 'orchestrator.abort', { threadId: 'busy', run: newId('rpc') }, other)).toEqual({ ok: true })
    expect(await call(guarded, 'orchestrator.abort', { threadId: 'busy', run: runContext.id }, other)).toEqual({ ok: true })
    expect(await call(guarded, 'orchestrator.abort', { threadId: 'idle', run: newId('rpc') }, other)).toEqual({ ok: true })
    expect(owned).toEqual(['busy', 'busy', 'idle'])
    await call(guarded, 'orchestrator.abort', { threadId: 'busy', run: runContext.id })
    await running
    // A backend without the hook answers as before.
    const bare = new RemoteApi(idleBackend, clock)
    resources.push(() => bare.close())
    expect(await call(bare, 'orchestrator.abort', { threadId: 'idle-parent', run: newId('rpc') })).toEqual({ ok: false })
  })

  it('gives staged images back when a send is cancelled before the message is stored', async () => {
    let accept = false
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) =>
        new Promise((resolve) => {
          const finish = (): void => {
            if (accept) control.onAccepted()
            resolve({ text: '', silent: true, aborted: true })
          }
          control.signal.addEventListener('abort', finish, { once: true })
        })
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    const send = { threadId: 't', content: 'look', attachments: ['upload-0001'] }
    const cancelledSend = async (): Promise<unknown> => {
      const abort = new AbortController()
      const entry = api.methods().find((row) => row.method === 'orchestrator.send')!
      const pending = Promise.resolve(entry.handle(send, { ...context(), signal: abort.signal }))
      abort.abort()
      return pending.catch((error: unknown) => error)
    }
    await Promise.all(stage(api, 'upload-0001', 'AAAA'))
    expect(await cancelledSend()).toMatchObject({ code: 'cancelled' })
    // Nothing was stored, so the same upload can be sent again.
    const uploads = (api as unknown as { uploads: Map<string, { claimed: boolean }> }).uploads
    expect([...uploads.values()].map((upload) => upload.claimed)).toEqual([false])
    // Once the message is stored, a cancelled turn still uses the image up.
    accept = true
    expect(await cancelledSend()).toMatchObject({ code: 'cancelled' })
    expect(uploads.size).toBe(0)
  })

  it('does not keep re-arming the sweep timer for an upload held by a long send', async () => {
    const time = manualClock()
    let finish: (accepted: boolean) => void = () => undefined
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) =>
        new Promise((resolve) => {
          finish = (accepted) => {
            if (accepted) control.onAccepted()
            resolve({ text: 'ok', silent: false })
          }
        })
    }
    const api = new RemoteApi(backend, time)
    const timer = () => (api as unknown as { sweepTimer?: unknown }).sweepTimer
    await Promise.all(stage(api, 'upload-0001', 'AAAA'))
    const sending = call(api, 'orchestrator.send', {
      threadId: 't',
      content: 'look',
      attachments: ['upload-0001']
    })
    time.advance(STAGED_UPLOAD_TTL_MS + 5000)
    expect(timer()).toBeUndefined()
    // A refused send gives the image back and expiry is scheduled again.
    finish(false)
    await sending
    expect(timer()).toBeDefined()
    time.advance(STAGED_UPLOAD_TTL_MS + 2)
    expect((api as unknown as { uploads: Map<string, unknown> }).uploads.size).toBe(0)
    expect(timer()).toBeUndefined()
    api.close()
  })

  it('applies the sender deadline until the message is stored, never to the turn that follows', async () => {
    const time = manualClock()
    const runs: Array<{ signal: AbortSignal; onAccepted(): void; finish(): void }> = []
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) =>
        new Promise((resolve) => {
          const finish = (): void => resolve({ text: 'finished', silent: false })
          runs.push({ signal: control.signal, onAccepted: control.onAccepted, finish })
          control.signal.addEventListener('abort', finish, { once: true })
        })
    }
    const api = new RemoteApi(backend, time)
    resources.push(() => api.close())
    const send = (threadId: string, signal = new AbortController().signal, deadlineMs = 1000) =>
      Promise.resolve(
        api
          .methods()
          .find((row) => row.method === 'orchestrator.send')!
          .handle({ threadId, content: 'work' }, { ...context(), signal, deadlineAt: time.now() + deadlineMs })
      )
    // The message is stored, then the deadline passes: the turn keeps running until it is done,
    // also when the session ends the request's signal at its deadline.
    const session = new AbortController()
    const accepted = send('long-turn', session.signal)
    runs[0].onAccepted()
    time.advance(60 * 60_000)
    session.abort()
    expect(runs[0].signal.aborted).toBe(false)
    runs[0].finish()
    expect(await accepted).toMatchObject({ text: 'finished' })
    // The deadline passes before the message is stored: the send is abandoned.
    const abandoned = send('never-accepted')
    time.advance(2000)
    expect(runs[1].signal.aborted).toBe(true)
    await expect(abandoned).rejects.toMatchObject({ code: 'cancelled' })
    // A cancel from the sender, well before the deadline, still ends an accepted turn.
    const cancel = new AbortController()
    const cancelled = send('cancelled-turn', cancel.signal, 60_000)
    runs[2].onAccepted()
    cancel.abort()
    expect(runs[2].signal.aborted).toBe(true)
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('refuses a chunk that changes an upload already in progress', async () => {
    const api = new RemoteApi(
      { execute: async () => ({}), snapshot: () => ({}), run: async () => ({}) },
      clock
    )
    resources.push(() => api.close())
    const base = { upload: 'upload-0003', total: 2, name: 'a.png', mimeType: 'image/png' }
    expect(await call(api, 'attachments.stage', { ...base, index: 0, data: 'AAAA' })).toMatchObject(
      { ok: true }
    )
    expect(await call(api, 'attachments.stage', { ...base, index: 0, data: 'AAAA' })).toMatchObject(
      { ok: true, received: 1 }
    )
    expect(await call(api, 'attachments.stage', { ...base, index: 0, data: 'BBBB' })).toMatchObject(
      { ok: false }
    )
    expect(
      await call(api, 'attachments.stage', { ...base, total: 3, index: 1, data: 'BBBB' })
    ).toMatchObject({ ok: false })
  })
})

describe('remote composer methods on a real profile', () => {
  async function profile() {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-remote-composer-')))
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    const api = new RemoteApi(new MmsRemoteBackend(mms), clock)
    resources.push(
      () => rmSync(home, { recursive: true, force: true }),
      () => mms.stop(),
      () => api.close()
    )
    return { mms, api }
  }

  it('lists composer options without paths', async () => {
    const { mms, api } = await profile()
    const thread = mms.threads.createThread('Options')
    mms.settings.set({ context: { compactionEnabled: true, compactionTokens: 300_000, idleCompaction: 'suggest' } } as Parameters<typeof mms.settings.set>[0])
    const options = (await call(api, 'composer.options', { threadId: thread.id })) as Record<
      string,
      unknown
    >
    expect(Array.isArray(options.providers)).toBe(true)
    expect(options.modes).toEqual(['agent', 'build'])
    expect(Array.isArray(options.skills)).toBe(true)
    // Where its threads compact, for the context popover of a window on another computer.
    expect(options.context).toEqual({ compactionEnabled: true, compactionTokens: 300_000, idleCompaction: 'suggest' })
    const commands = options.commands as Array<{ name: string }>
    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining(['new', 'stop', 'steer', 'skills'])
    )
    expect(JSON.stringify(options)).not.toMatch(/skillPath|rootPath/)
  })

  it("offers a new chat drafted in a project that project's skills, refuses a project it does not have, and leaves out skills it cannot list", async () => {
    const { mms, api } = await profile()
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-remote-composer-project-')))
    resources.push(() => rmSync(folder, { recursive: true, force: true }))
    const project = mms.projects.openProject(folder)
    const skill = (id: string, scope: 'global' | 'project'): SkillDescriptor => ({
      id, installationId: id, name: id.split(':')[1], description: 'About ' + id, rootPath: '/tmp/' + id,
      skillPath: '/tmp/' + id + '/SKILL.md', scope, source: scope === 'project' ? 'mousse-project' : 'mousse-profile', enabled: true, isActive: true
    })
    // The project's own skill is found only when its folder is looked in.
    const discover = vi.spyOn(mms.skillsRegistry, 'discover').mockImplementation(async (options) => ({
      sources: [], diagnostics: [],
      skills: [skill('mousse-profile:personal', 'global'), ...(options?.projectPath === folder ? [skill('mousse-project:deploy', 'project')] : [])]
    }))
    mms.settings.set({
      integrations: { skills: { enabled: true, enableForMainAgent: true, enabledSkills: ['mousse-profile:personal', 'mousse-project:deploy'] } }
    } as Parameters<typeof mms.settings.set>[0])
    const names = async (params: Record<string, unknown>) =>
      ((await call(api, 'composer.options', params)) as { skills?: Array<{ name: string }> }).skills?.map((entry) => entry.name)
    expect(await names({ projectId: project.id })).toEqual(['personal', 'deploy'])
    expect(await names({})).toEqual(['personal'])
    await expect(call(api, 'composer.options', { projectId: 'prj-not-here' })).rejects.toMatchObject({ code: 'bad_request' })
    // Skills that cannot be listed are not "none": the answer leaves them out, and its models still come.
    discover.mockRejectedValue(new Error('unreadable'))
    const options = (await call(api, 'composer.options', { projectId: project.id })) as Record<string, unknown>
    expect(options).not.toHaveProperty('skills')
    expect(Array.isArray(options.providers)).toBe(true)
  })

  it('answers with its permission rules and models when finding the skills stalls, leaving the skills out', async () => {
    const { mms, api } = await profile()
    mms.settings.set({ permissions: { defaultMode: 'full' } } as Parameters<typeof mms.settings.set>[0])
    vi.spyOn(mms.harness!, 'llmProviders').mockResolvedValue([])
    // Read once so the profile's sign-ins are loaded before the clock is held.
    await call(api, 'composer.options', {})
    vi.spyOn(mms.skillsRegistry, 'discover').mockReturnValue(new Promise(() => undefined))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let answer: Record<string, unknown> | undefined
      void call(api, 'composer.options', {}).then((value) => { answer = value as Record<string, unknown> })
      await vi.advanceTimersByTimeAsync(COMPOSER_SKILLS_WAIT_MS - 1)
      expect(answer).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(answer).toBeDefined()
      expect(answer).not.toHaveProperty('skills')
      expect(answer?.permission).toEqual({ defaultMode: 'full' })
      expect(answer?.providers).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers only the skills a turn would load, and refuses other skill modes', async () => {
    const { mms, api } = await profile()
    const thread = mms.threads.createThread('Skills')
    const skill = (id: string): SkillDescriptor => ({
      id,
      installationId: id,
      name: id.split(':')[1],
      description: 'About ' + id,
      rootPath: '/tmp/' + id,
      skillPath: '/tmp/' + id + '/SKILL.md',
      scope: 'global',
      source: 'mousse-profile',
      enabled: true,
      isActive: true
    })
    vi.spyOn(mms.skillsRegistry, 'discover').mockResolvedValue({
      sources: [],
      diagnostics: [],
      skills: [skill('mousse-profile:one'), skill('mousse-profile:two')]
    })
    const skillsOf = async () =>
      ((await call(api, 'composer.options', { threadId: thread.id })) as { skills: unknown[] })
        .skills
    const enable = (enabledSkills: string[]) =>
      mms.settings.set({
        integrations: {
          skills: { enabled: true, enableForMainAgent: true, enabledSkills }
        }
      } as Parameters<typeof mms.settings.set>[0])
    enable([])
    expect(await skillsOf()).toEqual([])
    enable(['mousse-profile:one'])
    // With where it comes from, for the picker's icon.
    expect(await skillsOf()).toEqual([
      { id: 'mousse-profile:one', name: 'one', description: 'About mousse-profile:one', scope: 'global', source: 'mousse-profile' }
    ])

    const enqueue = (skillId: string) =>
      call(api, 'queue.enqueue', {
        threadId: thread.id,
        content: 'use it',
        mode: { type: 'skill', skillId }
      })
    expect(await enqueue('mousse-profile:two')).toMatchObject({ ok: false })
    expect(mms.orchestrator.listQueue(thread.id)).toEqual([])
    // An accepted enqueue would start a turn on an idle thread, so only the hand-off is observed.
    const accept = vi.spyOn(mms.orchestrator, 'enqueueAndDrain').mockImplementation(
      (_threadId, input) =>
        ({
          id: 'q1',
          content: input.content,
          images: [],
          enqueuedAt: 0,
          order: 0,
          intent: 'queue',
          state: 'queued'
        }) as unknown as ReturnType<typeof mms.orchestrator.enqueueAndDrain>
    )
    expect(await enqueue('mousse-profile:one')).toMatchObject({ ok: true })
    expect(accept).toHaveBeenCalledTimes(1)
    expect(
      await call(api, 'orchestrator.send', {
        threadId: thread.id,
        content: 'use it',
        mode: { type: 'skill', skillId: 'mousse-profile:two' }
      })
    ).toMatchObject({ error: expect.stringMatching(/not available/) })
    expect(mms.orchestrator.getMessages(thread.id)).toEqual([])
  })

  it('keeps the remote thread snapshot and events small however many images the thread holds', async () => {
    const { mms, api } = await profile()
    const thread = mms.threads.createThread('Images')
    const data = 'A'.repeat(6 * 1024 * 1024)
    const image = { name: 'big.png', mimeType: 'image/png', data }
    const messages = Array.from({ length: 5 }, (_, index) => ({
      id: 'm' + index,
      role: 'user' as const,
      content: 'look ' + index,
      timestamp: new Date(index).toISOString(),
      images: [image, image]
    }))
    vi.spyOn(mms.orchestrator, 'getMessages').mockReturnValue(messages)
    for (let index = 0; index < 4; index++)
      mms.orchestrator.enqueueForThread(thread.id, { content: 'later ' + index, images: [image] })

    const budget = REMOTE_MESSAGE_IMAGES_MAX_CHARS + 64 * 1024
    const nameOnly = { name: 'big.png', mimeType: 'image/png' }
    const backend = new MmsRemoteBackend(mms)
    const snapshot = backend.snapshot(thread.id) as {
      messages: Array<{ images: unknown[] }>
      queue: Array<{ images: unknown[] }>
    }
    const text = JSON.stringify(snapshot)
    expect(text.length).toBeLessThan(budget)
    expect(snapshot.messages).toHaveLength(5)
    // Newest first: only the last image of the newest message fits in the budget.
    expect(snapshot.messages[4].images).toEqual([nameOnly, image])
    for (const message of snapshot.messages.slice(0, 4))
      expect(message.images).toEqual([nameOnly, nameOnly])
    expect(snapshot.queue).toHaveLength(4)
    expect(snapshot.queue[0].images).toEqual([nameOnly])
    expect(
      JSON.stringify(await call(api, 'thread.snapshot', { threadId: thread.id })).length
    ).toBeLessThan(budget)

    const source = new MmsThreadSource(mms)
    const events: Array<{ type: string; data: any }> = []
    const stop = source.onThread(thread.id, (event) =>
      events.push({ type: event.type, data: event.data })
    )
    resources.push(stop)
    mms.orchestrator.emit('thread-message', { threadId: thread.id, message: messages[4] })
    mms.orchestrator.emit('thread-messages', { threadId: thread.id, messages })
    mms.orchestrator.emit('queue-updated', {
      threadId: thread.id,
      items: mms.orchestrator.listQueue(thread.id)
    })
    expect(events.map((event) => event.type)).toEqual([
      'thread.message',
      'thread.messages',
      'queue.updated'
    ])
    for (const event of events) expect(JSON.stringify(event.data).length).toBeLessThan(budget)
    // A single message with images keeps the newest within the budget; the queue stays name-only.
    expect(events[0].data.message.images).toEqual([nameOnly, image])
    expect(events[1].data.messages[4].images).toEqual([nameOnly, image])
    expect(events[1].data.messages[3].images).toEqual([nameOnly, nameOnly])
    expect(JSON.stringify(events[2].data).length).toBeLessThan(64 * 1024)
  })

  it('keeps the data of recent images and drops it from older ones once the budget is used', async () => {
    const { mms } = await profile()
    const thread = mms.threads.createThread('Recent images')
    const small = { name: 'photo.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    const big = {
      name: 'old.png',
      mimeType: 'image/png',
      data: 'B'.repeat(REMOTE_MESSAGE_IMAGES_MAX_CHARS)
    }
    const messages = [
      {
        id: 'a',
        role: 'user' as const,
        content: 'old',
        timestamp: '2026-01-01T00:00:00Z',
        images: [big]
      },
      {
        id: 'b',
        role: 'user' as const,
        content: 'new',
        timestamp: '2026-01-02T00:00:00Z',
        images: [small]
      },
      {
        id: 'c',
        role: 'user' as const,
        content: 'new too',
        timestamp: '2026-01-03T00:00:00Z',
        images: [small, small]
      }
    ]
    vi.spyOn(mms.orchestrator, 'getMessages').mockReturnValue(messages)

    const snapshot = new MmsRemoteBackend(mms).snapshot(thread.id) as {
      messages: Array<{ images: unknown[] }>
    }
    expect(snapshot.messages[2].images).toEqual([small, small])
    expect(snapshot.messages[1].images).toEqual([small])
    expect(snapshot.messages[0].images).toEqual([{ name: 'old.png', mimeType: 'image/png' }])
    // The stored messages themselves are untouched.
    expect(messages[0].images[0].data).toHaveLength(REMOTE_MESSAGE_IMAGES_MAX_CHARS)
  })

  it('a remote Stop with no run of its own ends a turn someone else is running, as the window\'s Stop does', async () => {
    const stopped: Array<[string, unknown]> = []
    const backend: RemoteBackendPort = { ...idleBackend, stop: async (threadId, options) => { stopped.push([threadId, options]); return { ok: true } } }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    // The desktop user's (or a CLI's, channel's, schedule's) turn is live: the device's Stop stops the thread all the same.
    expect(await call(api, 'orchestrator.abort', { threadId: 'busy', run: newId('rpc') })).toEqual({ ok: true })
    // A device that names the run it saw stops that run alone.
    const seen = context()
    const entry = api.methods().find((row) => row.method === 'orchestrator.abort')!
    expect(await entry.handle({ threadId: 'busy', run: newId('rpc'), runId: 'run-seen' }, seen)).toEqual({ ok: true })
    expect(stopped).toEqual([['busy', undefined], ['busy', { runId: 'run-seen', key: seen.id }]])
  })

  it('a late Stop of a remote run that has ended leaves a turn started since, and still stops an idle thread\'s work', async () => {
    const stopped: string[] = []
    let active = false
    const backend: RemoteBackendPort = {
      ...idleBackend,
      run: (_threadId, _content, control) => new Promise((resolve) => control.signal.addEventListener('abort', () => resolve({ text: '', silent: true, aborted: true }), { once: true })),
      stop: async (threadId) => { stopped.push(threadId); return { ok: true } },
      isActive: () => active
    }
    const api = new RemoteApi(backend, clock)
    resources.push(() => api.close())
    const runContext = context()
    const entry = api.methods().find((row) => row.method === 'orchestrator.send')!
    const pending = Promise.resolve(entry.handle({ threadId: 'thread-4', content: 'work' }, runContext)).catch((error: unknown) => error)
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-4', run: runContext.id })).toEqual({ ok: true })
    await pending
    // A turn started since (the desktop user's): the same Stop again ends nothing.
    active = true
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-4', run: runContext.id })).toEqual({ ok: false })
    expect(stopped).toEqual(['thread-4'])
    // A Stop with a run id of its own is a Stop of the thread, whoever runs it.
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-4', run: newId('rpc') })).toEqual({ ok: true })
    // With nothing running, the late Stop still stops what the thread left going.
    active = false
    expect(await call(api, 'orchestrator.abort', { threadId: 'thread-4', run: runContext.id })).toEqual({ ok: true })
    expect(stopped).toEqual(['thread-4', 'thread-4', 'thread-4'])
  })

  it('a profile backend says a thread is active while any turn of it is live', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Active')
    expect(backend.isActive(thread.id)).toBe(false)
    const turn = vi.spyOn(mms.orchestrator, 'isTurnActive').mockReturnValue(true)
    expect(backend.isActive(thread.id)).toBe(true)
    turn.mockRestore()
    // A run paused by a usage limit is still the thread's turn: it goes on by itself.
    const paused = vi.spyOn(mms.runEngine.store, 'getPausedRun').mockReturnValue({ runId: 'paused-run' } as never)
    expect(backend.isActive(thread.id)).toBe(true)
    paused.mockRestore()
  })

  it('a thread whose turn is admitted or claimed but not running yet is active too', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const admitted = mms.threads.createThread('Admitted')
    expect(backend.isActive(admitted.id)).toBe(false)
    // Admission, queue promotion and workspace setup happen before the run is marked starting.
    mms.orchestrator.getOrCreateSession(admitted.id).turnAdmitted = true
    expect(backend.isActive(admitted.id)).toBe(true)
    mms.orchestrator.getOrCreateSession(admitted.id).turnAdmitted = false

    const claimed = mms.threads.createThread('Claimed')
    const sent = await mms.runEngine.dispatch({ kind: 'send', threadId: claimed.id, clientRequestId: 'send-claimed', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    mms.runEngine.outbox.enqueue({ threadId: claimed.id, runId: sent.runId, kind: 'turn.start', payload: { threadId: claimed.id, runId: sent.runId } })
    expect(backend.isActive(claimed.id)).toBe(false)
    expect(mms.runEngine.outbox.claimNext(mms.runEngine.leaseOwner, new Date().toISOString(), { lanes: ['turn'] })).not.toBeNull()
    expect(mms.runEngine.getRun(sent.runId)!.status).toBe('queued')
    expect(backend.isActive(claimed.id)).toBe(true)
  })

  it('a remote Stop reaches only the threads of this profile', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    await expect(backend.stop('no-such-thread')).rejects.toMatchObject({ code: 'stream_unknown' })
    const thread = mms.threads.createThread('Stoppable')
    // A device's Stop is a person's, as the window's is.
    const stop = vi.spyOn(mms.orchestrator, 'stopThread')
    await expect(backend.stop(thread.id)).resolves.toMatchObject({ status: 'stopped' })
    expect(stop).toHaveBeenCalledWith(thread.id, 'user')
  })

  it('a device\'s Stop of the run it saw ends that run, and a run started since is left', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Seen run')
    expect((backend.snapshot(thread.id) as { activeTurn: { runId?: string } }).activeTurn.runId).toBeUndefined()
    const sent = await mms.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'seen-run', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    mms.runEngine.markStarting(sent.runId)
    mms.runEngine.markRunning(sent.runId)
    // The snapshot names the run, for the device's Stop.
    expect((backend.snapshot(thread.id) as { activeTurn: { runId?: string } }).activeTurn.runId).toBe(sent.runId)
    // A Stop of a run the thread no longer runs (it ended, and this one started since) stops nothing, not even its goal.
    const goal = vi.spyOn(mms.orchestrator.goals, 'stopped')
    await expect(backend.stop(thread.id, { runId: 'run-gone', key: 'stop-gone' })).resolves.toEqual({ ok: false })
    expect(mms.runEngine.getRun(sent.runId)!.outcome?.stopRequested).toBeFalsy()
    expect(goal).not.toHaveBeenCalled()
    await expect(backend.stop(thread.id, { runId: sent.runId, key: 'stop-seen' })).resolves.toEqual({ ok: true })
    expect(mms.runEngine.getRun(sent.runId)!.outcome?.stopRequested).toBe(true)
    expect(goal).toHaveBeenCalledWith(thread.id)
  })

  it('a device\'s Stop of the run it saw being set up stops it; one that only waits in the queue is no such run', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Being set up')
    const sent = await mms.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: 'setting-up', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    // Only waiting: no start asked for yet.
    await expect(backend.stop(thread.id, { runId: sent.runId, key: 'stop-waiting' })).resolves.toEqual({ ok: false })
    // Admitted to start, its folder still being set up.
    mms.runEngine.outbox.enqueue({ threadId: thread.id, runId: sent.runId, kind: 'turn.start', payload: { threadId: thread.id, runId: sent.runId } })
    expect(mms.runEngine.getRun(sent.runId)!.status).toBe('queued')
    await expect(backend.stop(thread.id, { runId: sent.runId, key: 'stop-setting-up' })).resolves.toEqual({ ok: true })
  })

  it('sets one thread model without changing the computer default', async () => {
    const { mms, api } = await profile()
    const thread = mms.threads.createThread('Model')
    const before = mms.settings.get().provider
    const result = await call(api, 'threads.setModel', {
      threadId: thread.id,
      model: { instanceId: 'pi:anthropic', model: 'claude-opus-4-8', effort: 'high' }
    })
    expect(result).toMatchObject({
      ok: true,
      modelOverride: { instanceId: 'pi:anthropic', model: 'claude-opus-4-8', effort: 'high' }
    })
    expect(mms.threads.getThread(thread.id)?.modelOverride).toMatchObject({
      model: 'claude-opus-4-8',
      effort: 'high'
    })
    // An older device packs the level into the model; it is stored apart all the same.
    await call(api, 'threads.setModel', {
      threadId: thread.id,
      model: { instanceId: 'pi:anthropic', model: 'claude-opus-4-8:low' }
    })
    expect(mms.threads.getThread(thread.id)?.modelOverride).toMatchObject({
      model: 'claude-opus-4-8',
      effort: 'low'
    })
    expect(mms.settings.get().provider).toEqual(before)
    expect(
      await call(api, 'threads.setModel', {
        threadId: thread.id,
        model: { instanceId: 'nope:missing', model: 'x' }
      })
    ).toMatchObject({ ok: false, error: expect.any(String) })
  })

  it('lists queued messages without image data, removes them, and sends a steer with no turn at once', async () => {
    const { mms, api } = await profile()
    const thread = mms.threads.createThread('Queue')
    const item = mms.orchestrator.enqueueForThread(thread.id, {
      content: 'next',
      mode: 'build',
      images: [{ name: 'a.png', mimeType: 'image/png', data: 'AAAA' }]
    })
    const listed = (await call(api, 'queue.list', { threadId: thread.id })) as { items: unknown[] }
    expect(listed.items).toEqual([
      expect.objectContaining({
        id: item.id,
        content: 'next',
        mode: 'build',
        images: [{ name: 'a.png', mimeType: 'image/png' }]
      })
    ])
    expect(JSON.stringify(listed)).not.toContain('AAAA')
    const second = mms.orchestrator.enqueueForThread(thread.id, { content: 'after' })
    const reordered = (await call(api, 'queue.reorder', {
      threadId: thread.id,
      orderedIds: [second.id, item.id]
    })) as { ok: boolean; items: Array<{ id: string }> }
    expect(reordered.ok).toBe(true)
    expect(reordered.items.map((row) => row.id)).toEqual([second.id, item.id])
    await call(api, 'queue.remove', { threadId: thread.id, itemId: second.id })
    expect(await call(api, 'queue.remove', { threadId: thread.id, itemId: item.id })).toEqual({
      ok: true,
      items: []
    })
    expect(await call(api, 'queue.remove', { threadId: thread.id, itemId: item.id })).toMatchObject(
      { ok: false }
    )
    // Steer with no turn running sends the message now: it leaves the queue to start its turn at once.
    const now = mms.orchestrator.enqueueForThread(thread.id, { content: 'now' })
    expect(await call(api, 'queue.promoteToSteer', { threadId: thread.id, itemId: now.id })).toMatchObject({ ok: true, items: [] })
  })
})
