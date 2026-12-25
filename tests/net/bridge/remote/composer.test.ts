import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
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
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { newId, type NodeId, type UserId } from '../../../../src/shared/net'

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

  it('says the default mode a new chat starts in: its project\'s own, else the profile\'s', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-composer-default-')))
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    resources.push(() => rmSync(home, { recursive: true, force: true }), () => mms.stop())
    mms.settings.set({ permissions: { ...mms.settings.get().permissions, defaultMode: 'accept_edits' } })
    const [own, plain] = ['own', 'plain'].map((name) => {
      mkdirSync(join(home, name))
      return mms.projects.openProject(join(home, name)).id
    })
    mms.projects.setSettings(own!, { permissionMode: 'full' })
    const thread = mms.threads.createThread('In it', own)
    const backend = new MmsRemoteBackend(mms)
    const defaultMode = async (params: Record<string, unknown>) =>
      ((await backend.execute('composer.options', params)) as { permission: { defaultMode: string } }).permission.defaultMode
    expect(await defaultMode({ projectId: own })).toBe('full')
    expect(await defaultMode({ projectId: plain })).toBe('accept_edits')
    expect(await defaultMode({})).toBe('accept_edits')
    // A thread that is there already has its mode, or the profile's.
    expect(await defaultMode({ threadId: thread.id })).toBe('accept_edits')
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
      model: { instanceId: 'pi:anthropic', model: 'm', effort: 'high' }
    })
    bad('threads.setModel', { threadId: 't', model: { llmProvider: 'anthropic', model: 'm' } })
    ok('threads.setModel', { threadId: 't', model: { instanceId: 'acp:work', llmProvider: '', model: 'm' } })
    bad('threads.setModel', {
      threadId: 't',
      model: { instanceId: 'pi:x', llmProvider: 'x', model: 'm', global: true }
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
    const engine = { source: 'engine', node: newId('node') as NodeId, user: phone.user, grant: 'g', endpoint: 'e' }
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

  it('a remote Stop with no run of its own ends a turn someone else is running, as the window\'s Stop does', async () => {
    const stopped: Array<[string, unknown]> = []
    const backend: RemoteBackendPort = { ...idleBackend, stop: async (threadId, _starter, options) => { stopped.push([threadId, options]); return { ok: true } } }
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

  it('a device\'s Stop of the run it saw ends that run, and a run started since is left', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Seen run')
    expect((backend.snapshot(thread.id) as { activeTurn: { runId?: string } }).activeTurn.runId).toBeUndefined()
    const sent = await mms.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'seen-run', source: 'gui' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    mms.runEngine.markStarting(sent.runId)
    mms.runEngine.markRunning(sent.runId)
    // The snapshot names the run, for the device's Stop.
    expect((backend.snapshot(thread.id) as { activeTurn: { runId?: string } }).activeTurn.runId).toBe(sent.runId)
    // A Stop of a run the thread no longer runs (it ended, and this one started since) stops nothing, not even its goal.
    const goal = vi.spyOn(mms.orchestrator.goals, 'stopped')
    await expect(backend.stop(thread.id, 'local', { runId: 'run-gone', key: 'stop-gone' })).resolves.toEqual({ ok: false })
    expect(mms.runEngine.getRun(sent.runId)!.outcome?.stopRequested).toBeFalsy()
    expect(goal).not.toHaveBeenCalled()
    await expect(backend.stop(thread.id, 'local', { runId: sent.runId, key: 'stop-seen' })).resolves.toEqual({ ok: true })
    expect(mms.runEngine.getRun(sent.runId)!.outcome?.stopRequested).toBe(true)
    expect(goal).toHaveBeenCalledWith(thread.id)
  })

  it('says a Stop held a message in the list a phone reads after its change, as in the snapshot and the updates', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Held')
    const session = mms.orchestrator.getOrCreateSession(thread.id)
    session.turnAdmitted = true
    const item = mms.orchestrator.enqueueForThread(thread.id, { content: 'from me' }, { starter: 'local', source: 'remote' })
    const list = () => backend.execute('queue.list', { threadId: thread.id }, { caller: phone.node, signal: new AbortController().signal })
    expect(await list()).toEqual({ items: [expect.not.objectContaining({ heldAfterStop: true })] })
    ;(mms.orchestrator as unknown as { holdQueueAfterStop: (session: unknown) => void }).holdQueueAfterStop(session)
    const held = [{ id: item.id, heldAfterStop: true }]
    expect((backend.snapshot(thread.id) as { queue: unknown[] }).queue).toMatchObject(held)
    expect(await list()).toMatchObject({ items: held })
    session.turnAdmitted = false
  })

  it('hides internal system notice steers, late notices, and settle notices from snapshot, queue.list, and queue-updated events', async () => {
    const { mms } = await profile()
    const backend = new MmsRemoteBackend(mms)
    const thread = mms.threads.createThread('Hidden notices')
    const events: Array<{ threadId: string; items: Array<{ content: string; internal?: boolean }> }> = []
    mms.orchestrator.on('queue-updated', (event: { threadId: string; items: Array<{ content: string; internal?: boolean }> }) => {
      if (event.threadId === thread.id) events.push(event)
    })

    const session = mms.orchestrator.getOrCreateSession(thread.id)
    session.turnAdmitted = true
    const run = await mms.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: 'live-notice', source: 'gui' })
    if (run.status !== 'accepted') throw new Error('send rejected')
    mms.runEngine.markStarting(run.runId)
    mms.runEngine.markRunning(run.runId)

    const inboxRow = mms.runEngine.inbox.append({ starter: 'local', threadId: thread.id, kind: 'reconcile_notice', payload: { text: 'monitor finished' } })
    const effect = mms.runEngine.outbox.enqueue({ threadId: thread.id, runId: run.runId, kind: 'turn.steer', payload: { runId: run.runId, threadId: thread.id, text: '<mousse_notice>live</mousse_notice>', inboxIds: [inboxRow.inboxId] } })
    mms.runEngine.inbox.markDelivered([inboxRow.inboxId], effect.effectId)

    // 1. Live notice steer (carried + subagentNotice)
    session.activeTurn = { runId: run.runId, abort: new AbortController(), inputClosed: false } as unknown as typeof session.activeTurn
    expect(mms.orchestrator.steerThread(thread.id, '<mousse_notice>live steer</mousse_notice>', undefined, { inboxIds: [inboxRow.inboxId], effectId: effect.effectId }, undefined, undefined, { starter: 'local' })).toBe(true)
    session.activeTurn = null

    // 2. Late notice steer
    const lateRow = mms.runEngine.inbox.append({ starter: 'local', threadId: thread.id, kind: 'reconcile_notice', payload: { text: 'late finished' } })
    const lateEffect = mms.runEngine.outbox.enqueue({ threadId: thread.id, runId: run.runId, kind: 'turn.steer', payload: { runId: run.runId, threadId: thread.id, text: '<mousse_notice>late</mousse_notice>', inboxIds: [lateRow.inboxId] } })
    mms.runEngine.inbox.markDelivered([lateRow.inboxId], lateEffect.effectId)
    ;(mms.orchestrator as unknown as { enqueueLateSteer: (...args: unknown[]) => void }).enqueueLateSteer(
      thread.id,
      '<mousse_notice>late notice</mousse_notice>',
      { inboxIds: [lateRow.inboxId], effectId: lateEffect.effectId },
      undefined, undefined, undefined, undefined, { starter: 'local' }
    )

    // 3. Settle notice
    ;(mms.orchestrator as unknown as { queueSettleNotice: (...args: unknown[]) => void }).queueSettleNotice(
      thread.id,
      { item: { watchId: 'w1', threadId: 'other', runId: 'r1', event: 'ended', status: 'completed', title: 'Other', cut: false }, text: '<mousse_notice kind="thread_watch">done</mousse_notice>', hops: 1 },
      false
    )

    // All three exist durably on disk marked internal: true
    const stored = mms.runEngine.queue.list(thread.id)
    expect(stored).toHaveLength(3)
    expect(stored.every((item) => item.internal === true)).toBe(true)

    // None appear in snapshot.queue, queue.list, or queue-updated events
    expect((backend.snapshot(thread.id) as { queue: unknown[] }).queue).toEqual([])
    expect(await backend.execute('queue.list', { threadId: thread.id }, { caller: phone.node, signal: new AbortController().signal })).toEqual({ items: [] })
    expect(events.flatMap((event) => event.items)).toEqual([])

    // A person's queued messages DO appear, and reorderQueue returns only visible items (no internal notices)
    const first = mms.orchestrator.enqueueForThread(thread.id, { content: 'from me' }, { starter: 'local', source: 'remote' })
    const second = mms.orchestrator.enqueueForThread(thread.id, { content: 'second from me' }, { starter: 'local', source: 'remote' })
    expect((backend.snapshot(thread.id) as { queue: Array<{ content: string }> }).queue.map((item) => item.content)).toEqual(['from me', 'second from me'])
    expect(await backend.execute('queue.list', { threadId: thread.id }, { caller: phone.node, signal: new AbortController().signal })).toMatchObject({
      items: [{ content: 'from me' }, { content: 'second from me' }]
    })
    expect(events.at(-1)?.items.map((item) => item.content)).toEqual(['from me', 'second from me'])
    const reordered = mms.orchestrator.reorderQueue(thread.id, [second.id, first.id])
    expect(reordered.map((item) => item.content)).toEqual(['second from me', 'from me'])
    session.turnAdmitted = false
  })
})
