import { describe, expect, it, vi } from 'vitest'
import {
  createRemoteBrowserFrameAssembler,
  MAX_REMOTE_BROWSER_FRAME_BYTES,
  MAX_REMOTE_BROWSER_PART_CHARS,
  parseRemoteBrowserControlAction
} from '../src/shared/bots/personal/remoteBrowser'
import { BotRouter } from '../src/mms/bridge/routed/BotRouter'
import { RoutedClient } from '../src/mms/bridge/routed/RoutedClient'
import { keepsResponseForReplay } from '../src/mms/protocol/replayCache'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { newId, NetError } from '../src/shared/net'
import { qualifyId } from '../src/shared/threadRef'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'

// Minimal valid 1x1 JPEG bytes (magic FF D8 FF E0)
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
])
const TINY_JPEG_B64 = TINY_JPEG.toString('base64')
// Minimal valid PNG signature bytes
const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
const TINY_PNG_B64 = TINY_PNG.toString('base64')

function makeChunks(b64: string, size = 8): Array<{ part: number; data: string }> {
  const out: Array<{ part: number; data: string }> = []
  let part = 0
  for (let offset = 0; offset < b64.length; offset += size) {
    out.push({ part: part++, data: b64.slice(offset, offset + size) })
  }
  return out
}

describe('remote browser frame assembler', () => {
  it('reassembles ordered JPEG chunks and validates metadata and optional control', () => {
    const assembler = createRemoteBrowserFrameAssembler()
    const chunks = makeChunks(TINY_JPEG_B64, 8)
    for (const chunk of chunks) expect(assembler.push(chunk)).toBe(true)
    const result = assembler.finish({
      tabs: [{ id: 'tab-1', title: 'Example' }],
      frame: {
        tabId: 'tab-1',
        mimeType: 'image/jpeg',
        width: 100,
        height: 80,
        documentVersion: 3,
        parts: chunks.length,
        control: { epoch: 2, held: true }
      }
    }, 'tab-1')
    expect(result).toEqual({
      tabs: [{ id: 'tab-1', title: 'Example' }],
      frame: {
        tabId: 'tab-1',
        mimeType: 'image/jpeg',
        width: 100,
        height: 80,
        documentVersion: 3,
        data: TINY_JPEG_B64,
        control: { epoch: 2, held: true }
      }
    })
  })

  it('rejects out-of-order, oversized, mismatched, or leaked fields', () => {
    // Out-of-order part
    const a1 = createRemoteBrowserFrameAssembler()
    expect(a1.push({ part: 1, data: 'AAAA' })).toBe(false)

    // Extra field on chunk
    const a2 = createRemoteBrowserFrameAssembler()
    expect(a2.push({ part: 0, data: 'AAAA', extra: true })).toBe(false)

    // Oversized part
    const a3 = createRemoteBrowserFrameAssembler()
    expect(a3.push({ part: 0, data: 'A'.repeat(MAX_REMOTE_BROWSER_PART_CHARS + 1) })).toBe(false)

    // Exceeds frame byte limit across parts
    const a4 = createRemoteBrowserFrameAssembler()
    const maxB64 = Math.ceil(MAX_REMOTE_BROWSER_FRAME_BYTES / 3) * 4 + 4
    let pushedAll = true
    for (let i = 0, n = 0; i < maxB64; i += MAX_REMOTE_BROWSER_PART_CHARS, n += 1) {
      if (!a4.push({ part: n, data: 'A'.repeat(Math.min(MAX_REMOTE_BROWSER_PART_CHARS, maxB64 - i)) })) {
        pushedAll = false
        break
      }
    }
    expect(pushedAll).toBe(false)

    // Mismatched mime type (JPEG bytes claimed as PNG)
    const a5 = createRemoteBrowserFrameAssembler()
    expect(a5.push({ part: 0, data: TINY_JPEG_B64 })).toBe(true)
    expect(a5.finish({
      tabs: [{ id: 'tab-1', title: 'A' }],
      frame: { tabId: 'tab-1', mimeType: 'image/png', width: 10, height: 10, documentVersion: 1, parts: 1 }
    })).toBeNull()

    // Valid PNG succeeds
    const a6 = createRemoteBrowserFrameAssembler()
    expect(a6.push({ part: 0, data: TINY_PNG_B64 })).toBe(true)
    expect(a6.finish({
      tabs: [{ id: 'tab-1', title: 'A' }],
      frame: { tabId: 'tab-1', mimeType: 'image/png', width: 10, height: 10, documentVersion: 1, parts: 1 }
    })?.frame?.mimeType).toBe('image/png')

    // Wrong part count
    const a7 = createRemoteBrowserFrameAssembler()
    expect(a7.push({ part: 0, data: TINY_JPEG_B64 })).toBe(true)
    expect(a7.finish({
      tabs: [{ id: 'tab-1', title: 'A' }],
      frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 10, height: 10, documentVersion: 1, parts: 2 }
    })).toBeNull()

    // Tab mismatch with requestedTabId
    const a8 = createRemoteBrowserFrameAssembler()
    expect(a8.push({ part: 0, data: TINY_JPEG_B64 })).toBe(true)
    expect(a8.finish({
      tabs: [{ id: 'tab-1', title: 'A' }, { id: 'tab-2', title: 'B' }],
      frame: { tabId: 'tab-2', mimeType: 'image/jpeg', width: 10, height: 10, documentVersion: 1, parts: 1 }
    }, 'tab-1')).toBeNull()

    // Extra URL field in tab label
    const a9 = createRemoteBrowserFrameAssembler()
    expect(a9.finish({ tabs: [{ id: 'tab-1', title: 'A', url: 'https://secret.example' }] })).toBeNull()

    // Progress chunk when no frame metadata returned
    const a10 = createRemoteBrowserFrameAssembler()
    expect(a10.push({ part: 0, data: TINY_JPEG_B64 })).toBe(true)
    expect(a10.finish({ tabs: [{ id: 'tab-1', title: 'A' }] })).toBeNull()
  })

  it('rejects malformed control actions', () => {
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take', input: { kind: 'key', key: 'Enter' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 0, documentVersion: 1, op: 'take' })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 1.5, y: 0.5 } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'key', key: 'F12' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'text', text: '' } })).toBeNull()
    expect(parseRemoteBrowserControlAction({ tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 0.5, y: 0.5 } })).toEqual({
      tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'input', input: { kind: 'click', x: 0.5, y: 0.5 }
    })
  })
})

describe('replay cache exclusion', () => {
  it('never caches or replays bots.remote.browserView or bots.remote.browserControl', () => {
    expect(keepsResponseForReplay('bots.remote.browserView')).toBe(false)
    expect(keepsResponseForReplay('bots.remote.browserControl')).toBe(false)
  })
})

describe('BotRouter remote browser routing', () => {
  const peer = newId('node')
  const self = newId('node')
  const botId = 'bot-123456789abc'
  const q = qualifyId(peer, botId)

  function makeRouter(opts?: {
    enabled?: boolean
    hasRow?: boolean
    versions?: Record<string, number> | Error
    callBot?: (...args: unknown[]) => Promise<unknown>
  }) {
    const callBot = vi.fn(opts?.callBot ?? (async () => ({ epoch: 2, held: true })))
    const botVersions = vi.fn(async () => {
      if (opts?.versions instanceof Error) throw opts.versions
      return opts?.versions ?? { 'bots.browser.view': 1, 'bots.browser.control': 1 }
    })
    const router = new BotRouter({
      client: {
        callBot,
        botVersions,
        takesBotSends: async () => false,
        sendToBot: async () => ({})
      },
      registry: {
        row: (node, id) => (opts?.hasRow === false ? undefined : node === peer && id === botId ? ({ botId: id, node, id: q } as never) : undefined),
        rows: () => [],
        onChange: () => () => {},
        chats: { open: () => ({} as never), messages: () => [] }
      },
      online: () => true,
      name: () => 'Mac mini',
      self: () => self,
      enabled: () => opts?.enabled ?? true,
      emit: () => {}
    })
    return { router, callBot, botVersions }
  }

  const guiCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'gui', capabilities: new Set() } as HandlerContext['connection']
  })
  const cliCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'cli', capabilities: new Set() } as HandlerContext['connection']
  })
  const bridgeCtx = (): HandlerContext => ({
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { clientType: 'gui', bridgeCaller: {} as never, capabilities: new Set() } as HandlerContext['connection']
  })

  it('permits only qualified remote bot IDs through an authenticated local window', async () => {
    const { router, callBot } = makeRouter()
    await expect(router.browserView(cliCtx(), q)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserView(bridgeCtx(), q)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserView(guiCtx(), botId)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.browserView(guiCtx(), qualifyId(self, botId))).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.browserControl(cliCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserControl(bridgeCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.browserControl(guiCtx(), { botId, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(callBot).not.toHaveBeenCalled()

    // Direct dispatch of bots.browser.* is refused so callers cannot hit durable/retry paths.
    await expect(router.dispatch(guiCtx(), 'bots.browser.view', { botId: q })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(router.dispatch(guiCtx(), 'bots.browser.control', { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(callBot).not.toHaveBeenCalled()
  })

  it('routes view with ordered progress reassembly and control with write:false, noRetry:true, and no idem key', async () => {
    const { router, callBot } = makeRouter({
      callBot: async (_node, method, _params, options) => {
        if (method === 'bots.browser.view') {
          const opts = options as { onProgress?: (data: unknown) => void; write: boolean; noRetry?: boolean; idem?: string }
          expect(opts.write).toBe(false)
          expect(opts.noRetry).toBe(true)
          expect(opts.idem).toBeUndefined()
          opts.onProgress?.({ part: 0, data: TINY_JPEG_B64.slice(0, 12) })
          opts.onProgress?.({ part: 1, data: TINY_JPEG_B64.slice(12) })
          return {
            tabs: [{ id: 'tab-1', title: 'Remote' }],
            frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 20, height: 10, documentVersion: 4, parts: 2, control: { epoch: 1, held: false } }
          }
        }
        const opts = options as { write: boolean; noRetry?: boolean; idem?: string }
        expect(opts.write).toBe(false)
        expect(opts.noRetry).toBe(true)
        expect(opts.idem).toBeUndefined()
        return { epoch: 2, held: true }
      }
    })

    const view = await router.browserView(guiCtx(), q, 'tab-1')
    expect(view.frame?.data).toBe(TINY_JPEG_B64)
    expect(view.frame?.control).toEqual({ epoch: 1, held: false })

    const ctrl = await router.browserControl(guiCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 4, op: 'take' })
    expect(ctrl).toEqual({ epoch: 2, held: true })
    expect(callBot).toHaveBeenCalledTimes(2)
  })

  it('aborts on bad progress chunk, surfaces loss of access, and refuses outdated peers', async () => {
    let aborted = false
    const bad = makeRouter({
      callBot: async (_node, _method, _params, options) => {
        const opts = options as { onProgress?: (data: unknown) => void; signal?: AbortSignal }
        opts.signal?.addEventListener('abort', () => { aborted = true })
        opts.onProgress?.({ part: 5, data: 'AAAA' })
        throw new DomainRpcError('cancelled', 'aborted')
      }
    })
    await expect(bad.router.browserView(guiCtx(), q)).rejects.toMatchObject({ code: 'bad_reply' })
    expect(aborted).toBe(true)

    const denied = makeRouter({
      callBot: async () => { throw new DomainRpcError('computer_forbidden', 'Denied') }
    })
    await expect(denied.router.browserView(guiCtx(), q)).rejects.toMatchObject({ code: 'computer_forbidden' })

    const outdated = makeRouter({ versions: {} })
    await expect(outdated.router.browserView(guiCtx(), q)).rejects.toMatchObject({ code: 'computer_outdated' })
    await expect(outdated.router.browserControl(guiCtx(), { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'computer_outdated' })
    expect(outdated.callBot).not.toHaveBeenCalled()
  })

  it('gates bots.remote.browserView and bots.remote.browserControl handlers to local GUI only', async () => {
    const { router } = makeRouter({
      callBot: async (_node, method, _params, options) => {
        if (method === 'bots.browser.view') {
          (options as { onProgress?: (data: unknown) => void }).onProgress?.({ part: 0, data: TINY_JPEG_B64 })
          return { tabs: [{ id: 'tab-1', title: 'Page' }], frame: { tabId: 'tab-1', mimeType: 'image/jpeg', width: 10, height: 10, documentVersion: 1, parts: 1 } }
        }
        return { epoch: 2, held: true }
      }
    })
    const mms = { botRouter: router } as unknown as HandlerContext['mms']
    const run = (connection: HandlerContext['connection'], method: string, params: unknown) =>
      dispatchMethod({ mms, globalSequence: () => 0, connection }, method, params)

    await expect(run({ clientType: 'cli', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(run({ clientType: 'gui', bridgeCaller: {} as never, capabilities: new Set() } as never, 'bots.remote.browserControl', { botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'take' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q, extra: 1 })).rejects.toMatchObject({ code: 'invalid_params' })

    const view = await run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserView', { botId: q }) as { tabs: unknown[] }
    expect(view.tabs).toEqual([{ id: 'tab-1', title: 'Page' }])

    // Both remote browserControl handlers accept { op: 'resume', requestId } through rejectUnknownKeys.
    await expect(run({ clientType: 'gui', capabilities: new Set() } as never, 'bots.remote.browserControl', {
      botId: q, tabId: 'tab-1', epoch: 1, documentVersion: 1, op: 'resume', requestId: 'ask_1'
    })).resolves.toEqual({ epoch: 2, held: true })
    const threadControl = vi.fn(async () => ({ epoch: 3, held: false }))
    const threadMms = { threadRouter: { dispatch: async () => undefined, browserControl: threadControl } } as unknown as HandlerContext['mms']
    await expect(dispatchMethod({ mms: threadMms, globalSequence: () => 0, connection: { clientType: 'gui', capabilities: new Set() } as never }, 'threads.remote.browserControl', {
      threadId: qualifyId(peer, 'thr-1'), tabId: 'tab-1', epoch: 2, documentVersion: 1, op: 'resume', requestId: 'ask_2'
    })).resolves.toEqual({ epoch: 3, held: false })
    expect(threadControl).toHaveBeenCalledWith(expect.anything(), {
      threadId: qualifyId(peer, 'thr-1'), tabId: 'tab-1', epoch: 2, documentVersion: 1, op: 'resume', requestId: 'ask_2'
    })
  })
})

describe('RoutedClient noRetry', () => {
  it('never retries ephemeral calls on rate_limited or link loss and sends no idem key', async () => {
    const peer = newId('node')
    let errorToThrow: NetError = new NetError('rate_limited')
    const rpc = vi.fn(async (_method: string, _params: unknown, options: { idem?: string }) => {
      expect(options.idem).toBeUndefined()
      throw errorToThrow
    })
    const session = {
      state: () => 'open' as const,
      rpc,
      rpcResult: vi.fn()
    }
    const client = new RoutedClient({
      session: () => session as never,
      computer: (node) => ({ node, name: 'Remote PC' }),
      signal: new AbortController().signal,
      onStatusChange: () => () => {}
    })

    await expect(client.callBot(peer, 'bots.browser.control', { botId: 'b', tabId: 't', epoch: 1, documentVersion: 1, op: 'take' }, { write: true, noRetry: true }))
      .rejects.toMatchObject({ code: 'rate_limited' })
    expect(rpc).toHaveBeenCalledTimes(1)

    rpc.mockClear()
    errorToThrow = new NetError('peer_offline')
    await expect(client.callBot(peer, 'bots.browser.control', { botId: 'b', tabId: 't', epoch: 1, documentVersion: 1, op: 'take' }, { write: true, noRetry: true }))
      .rejects.toMatchObject({ code: 'computer_offline' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(session.rpcResult).not.toHaveBeenCalled()
  })
})
