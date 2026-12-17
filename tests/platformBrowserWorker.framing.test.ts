import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { CDP_MAX_MESSAGE_BYTES, CdpAsciiDecoder, CdpFrameDecodeError, CdpFrameTooLargeError, encodeCdpMessage } from '../src/browser-worker/cdp/framing'
import { CdpConnection, CdpDisconnectedError } from '../src/browser-worker/cdp/connection'
import { encodeWorkerFrame, WorkerFrameDecoder, WorkerFrameTooLargeError } from '../src/browser-worker/ipc/framing'
import { validateBrowserWorkerRequest } from '../src/shared/browser/envelope'
import { BrowserReferenceStore } from '../src/browser-worker/observation/ReferenceStore'

/** Every module a file loads (imports, re-exports, `import()` and `require()`), read as TypeScript does, so comments don't count. */
const modulesOf = (source: string): string[] => ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName)
/** Electron and the browser automation libraries the worker replaces. */
const FORBIDDEN_MODULE = /^electron(\/|$)|playwright|puppeteer|browser-use|stagehand/i

describe('browser worker isolation', () => {
  it('finds every way a file loads a module, and only those', () => {
    const loads = [
      "import { chromium } from 'playwright'",
      "import type { Page } from 'playwright-core'",
      "export * from '@browserbasehq/stagehand'",
      "const { chromium } = await import('playwright')",
      "const puppeteer = require('puppeteer')",
      "import { shell } from 'electron'",
      "import 'browser-use'"
    ]
    for (const line of loads) expect(modulesOf(line).filter((name) => FORBIDDEN_MODULE.test(name)), line).toHaveLength(1)
    // A credit or a note that names a library loads nothing.
    expect(modulesOf("// Copied from Playwright (https://github.com/microsoft/playwright).\nconst note = 'read as Playwright reads it'")).toEqual([])
  })

  it('does not import Electron, Playwright, Puppeteer, BrowserUse or Stagehand', () => {
    const root = join(process.cwd(), 'src/browser-worker')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (path.endsWith('.ts')) files.push(path)
      }
    }
    walk(root)
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      const source = readFileSync(file, 'utf-8')
      expect(modulesOf(source).filter((name) => FORBIDDEN_MODULE.test(name)), file).toEqual([])
    }
  })
})

describe('browser worker IPC framing', () => {
  it('round-trips fragmented and coalesced worker frames', () => {
    const a = encodeWorkerFrame({ version: 1, id: '1', ok: true })
    const b = encodeWorkerFrame({ version: 1, id: '2', ok: false, error: { code: 'timeout', message: 'x' } })
    const decoder = new WorkerFrameDecoder()
    decoder.push(a.subarray(0, 3))
    expect(decoder.shift()).toBeNull()
    decoder.push(Buffer.concat([a.subarray(3), b]))
    expect(decoder.shiftAll()).toEqual([
      { version: 1, id: '1', ok: true },
      { version: 1, id: '2', ok: false, error: { code: 'timeout', message: 'x' } }
    ])
  })

  it('rejects oversized worker frames', () => {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(20 * 1024 * 1024, 0)
    const decoder = new WorkerFrameDecoder()
    expect(() => decoder.push(header)).toThrow(WorkerFrameTooLargeError)
  })

  it('validates the shared worker DTO envelope and profile binding fields', () => {
    const request = validateBrowserWorkerRequest({
      version: 1, id: 'req1', profileId: 'profile_a', method: 'observe', params: { sessionId: 'sess_1' }
    })
    expect(request.method).toBe('observe')
    expect(() => validateBrowserWorkerRequest({ ...request, version: 2 })).toThrow()
    expect(() => validateBrowserWorkerRequest({ ...request, method: 'Runtime.evaluate' })).toThrow()
    expect(() => validateBrowserWorkerRequest({ ...request, profileId: '../etc' })).toThrow()
    expect(() => validateBrowserWorkerRequest({ ...request, extra: true })).toThrow()
  })
})

describe('private CDP pipe framing and fencing', () => {
  it('decodes NUL-terminated CDP JSON with split chunks', () => {
    const first = encodeCdpMessage({ id: 1, method: 'Browser.getVersion' })
    const second = encodeCdpMessage({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 't' } } })
    const decoder = new CdpAsciiDecoder()
    decoder.push(first.subarray(0, 8))
    expect(decoder.shift()).toBeNull()
    decoder.push(Buffer.concat([first.subarray(8), second]))
    expect(decoder.shiftAll()).toEqual([
      { id: 1, method: 'Browser.getVersion' },
      { method: 'Target.targetCreated', params: { targetInfo: { targetId: 't' } } }
    ])
  })

  it('rejects oversized CDP messages', () => {
    const decoder = new CdpAsciiDecoder()
    expect(() => decoder.push(Buffer.alloc(16 * 1024 * 1024 + 2, 65))).toThrow(CdpFrameTooLargeError)
  })

  // The limit: at most CDP_MAX_MESSAGE_BYTES + 1 bytes may wait, complete messages not yet read included. Each row
  // says what happens, and that the decoder is empty after a failure and reads the next message.
  const MAX = CDP_MAX_MESSAGE_BYTES
  const json = (size: number, terminated = true) => {
    const body = Buffer.alloc(size, 0x20)
    body[0] = 0x7b
    body[size - 1] = 0x7d
    return terminated ? Buffer.concat([body, Buffer.from([0])]) : body
  }
  it.each([
    { name: 'a message of exactly the limit is read', pushes: () => [json(MAX)], throwsOn: null, read: 1 },
    { name: 'a terminated message over the limit is refused as it arrives', pushes: () => [json(MAX + 1)], throwsOn: 'push', read: 0 },
    { name: 'complete messages not yet read count toward what may wait', pushes: () => [json(MAX / 2), json(MAX / 2 - 1), Buffer.from('{}\0')], throwsOn: 'push', read: 0 },
    { name: 'an unterminated message of the limit waits for its NUL', pushes: () => [json(MAX, false)], throwsOn: null, read: 0 },
    { name: 'an unterminated message over the limit is refused when read', pushes: () => [json(MAX + 1, false)], throwsOn: 'shift', read: 0 },
    { name: 'the same, arriving in pieces', pushes: () => { const all = json(MAX + 1, false); return [all.subarray(0, 1000), all.subarray(1000, MAX), all.subarray(MAX)] }, throwsOn: 'shift', read: 0 }
  ])('at the limit: $name', ({ pushes, throwsOn, read }) => {
    const decoder = new CdpAsciiDecoder()
    let thrown: string | null = null
    let decoded = 0
    for (const chunk of pushes()) {
      try { decoder.push(chunk) } catch (error) { expect(error).toBeInstanceOf(CdpFrameTooLargeError); thrown = 'push'; break }
    }
    if (!thrown) {
      try { decoded = decoder.shiftAll().length } catch (error) { expect(error).toBeInstanceOf(CdpFrameTooLargeError); thrown = 'shift' }
    }
    expect(thrown).toBe(throwsOn)
    expect(decoded).toBe(read)
    if (thrown) expect(decoder.pendingBytes).toBe(0)
    else decoder.reset()
    decoder.push(encodeCdpMessage({ id: 7 }))
    expect(decoder.shiftAll()).toEqual([{ id: 7 }])
  })

  it('counts waiting bytes, forgets them on reset, and reads on after malformed JSON', () => {
    const decoder = new CdpAsciiDecoder()
    decoder.push(Buffer.from('{"id":1'))
    expect(decoder.pendingBytes).toBe(7)
    decoder.reset()
    expect(decoder.pendingBytes).toBe(0)
    expect(decoder.shift()).toBeNull()
    decoder.push(Buffer.from('{"id":2}\0not json\0{"id":3}\0{"id"'))
    expect(decoder.shift()).toEqual({ id: 2 })
    expect(() => decoder.shift()).toThrow(CdpFrameDecodeError)
    expect(decoder.shift()).toEqual({ id: 3 })
    expect(decoder.shift()).toBeNull()
    expect(decoder.pendingBytes).toBe(5)
    decoder.push(Buffer.from(':4}\0'))
    expect(decoder.shiftAll()).toEqual([{ id: 4 }])
    expect(decoder.pendingBytes).toBe(0)
  })

  it('reads text whose UTF-8 characters are split between chunks', () => {
    const message = { id: 1, result: { value: 'é漢字🙂 – ✓'.repeat(50) } }
    const bytes = encodeCdpMessage(message)
    for (let cut = 1; cut < 40; cut += 1) {
      const decoder = new CdpAsciiDecoder()
      decoder.push(bytes.subarray(0, cut))
      expect(decoder.shift()).toBeNull()
      decoder.push(bytes.subarray(cut))
      expect(decoder.shiftAll()).toEqual([message])
    }
  })

  it('gives the same messages however the bytes are split (randomized, fixed seed)', () => {
    let seed = 3182
    const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31 }
    for (let round = 0; round < 200; round += 1) {
      const messages = Array.from({ length: 1 + Math.floor(random() * 8) }, (_, id) => ({ id, text: 'aé漢\u0000'.slice(0, 3).repeat(Math.floor(random() * (round % 20 === 0 ? 100_000 : 200))) }))
      const bytes = Buffer.concat(messages.map((message) => encodeCdpMessage(message)))
      const decoder = new CdpAsciiDecoder()
      const out: unknown[] = []
      for (let at = 0; at < bytes.length;) {
        const size = 1 + Math.floor(random() * (random() < 0.5 ? 5 : 70_000))
        decoder.push(bytes.subarray(at, at + size))
        at += size
        out.push(...decoder.shiftAll())
      }
      expect(out).toEqual(messages)
      expect(decoder.pendingBytes).toBe(0)
    }
  })

  it('reads a multi-megabyte reply in pipe-sized chunks between small messages, in order', () => {
    const nodes = Array.from({ length: 18_000 }, (_, index) => ({ nodeId: String(index), ignored: index % 3 === 0, role: { type: 'role', value: 'StaticText' }, name: { type: 'computedString', value: `Item ${index} lorem ipsum` }, childIds: [String(index + 1)], backendDOMNodeId: index }))
    const messages = [{ method: 'Page.screencastFrame', params: { data: 'x'.repeat(100_000) } }, { id: 1, result: { nodes } }, { id: 2, result: {} }]
    const bytes = Buffer.concat(messages.map((message) => encodeCdpMessage(message)))
    expect(bytes.length).toBeGreaterThan(3 * 1024 * 1024)
    const decoder = new CdpAsciiDecoder()
    const out: unknown[] = []
    for (let at = 0; at < bytes.length; at += 65_536) {
      decoder.push(bytes.subarray(at, at + 65_536))
      out.push(...decoder.shiftAll())
    }
    expect(out).toEqual(messages)
    expect(decoder.pendingBytes).toBe(0)
  })

  it('times out, cancels, and fails closed on disconnect without replaying commands', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const cdp = new CdpConnection(output, input)
    const seen: Buffer[] = []
    input.on('data', (chunk) => seen.push(Buffer.from(chunk)))
    const slow = cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, { timeoutMs: 30 })
    await expect(slow).rejects.toThrow(/timeout/)
    const controller = new AbortController()
    const cancellable = cdp.send('Page.navigate', { url: 'https://example.com' }, { signal: controller.signal, timeoutMs: 5_000 })
    controller.abort('cancelled')
    await expect(cancellable).rejects.toThrow(/cancelled/)
    const pending = cdp.send('Runtime.evaluate', { expression: '1' }, { timeoutMs: 5_000 })
    output.end()
    await expect(pending).rejects.toBeInstanceOf(CdpDisconnectedError)
    const commands = Buffer.concat(seen).toString('utf-8').split('\0').filter(Boolean).map((line) => JSON.parse(line) as { method: string })
    expect(commands.map((entry) => entry.method)).toContain('Input.dispatchMouseEvent')
    expect(commands.map((entry) => entry.method)).toContain('Page.navigate')
    expect(commands.filter((entry) => entry.method === 'Input.dispatchMouseEvent')).toHaveLength(1)
  })

  it('does not dispatch a CDP command that was cancelled before admission', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const cdp = new CdpConnection(output, input)
    const seen: Buffer[] = []
    input.on('data', (chunk) => seen.push(Buffer.from(chunk)))
    const controller = new AbortController()
    controller.abort('cancelled')
    await expect(cdp.send('Runtime.evaluate', { expression: '1' }, { signal: controller.signal, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const commands = Buffer.concat(seen).toString('utf-8').split('\0').filter(Boolean)
    expect(commands).toEqual([])
    await cdp.close()
  })

  it('keeps generation fencing independent of CDP target ids', () => {
    const store = new BrowserReferenceStore({ profileId: 'p', sessionId: 's', generation: 1 })
    const identity = { profileId: 'p', sessionId: 's', generation: 1, tabId: 'tab', documentId: 'doc', observationId: 'obs' }
    const [ref] = store.observe(identity, [{ backendNodeId: 9, frameRef: 'frame_1', fingerprint: 'button:Go', frameId: 'f1' }])
    expect(() => store.resolve({ ...identity, generation: 2 }, ref)).toThrow('stale_generation')
    store.invalidateFrame('frame_1')
    expect(() => store.resolve(identity, ref)).toThrow('stale_ref')
  })
})
