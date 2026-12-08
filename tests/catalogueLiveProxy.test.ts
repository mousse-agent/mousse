/**
 * The live check's recording proxy (`scripts/catalogue-live-proxy.mjs`, docs/plans/local-tool-catalogue-live-check.md):
 * a client that goes away cancels its request upstream, and an answer the server cuts off ends the client's response.
 * Its log counts a prompt's tokens in all, not only those a warm cache left to process. In process, against a stand-in
 * server on 127.0.0.1.
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error a plain script, without types
import { promptTokenCounts, startProxy } from '../scripts/catalogue-live-proxy.mjs'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise<void>((done) => server.close(() => done())))
  return (server.address() as AddressInfo).port
}

/** A stand-in server that starts streaming an answer and then does what `then` says with it. */
async function upstream(then: (req: IncomingMessage, res: ServerResponse) => void) {
  const closed: string[] = []
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n')
    res.on('close', () => closed.push(res.writableFinished ? 'finished' : 'cut'))
    then(req, res)
  })
  const port = await listen(server)
  const dir = mkdtempSync(join(tmpdir(), 'mousse-catalogue-proxy-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const proxy: Server = await startProxy({ target: `http://127.0.0.1:${port}`, port: 0, log: join(dir, 'log.jsonl'), quiet: true })
  cleanups.push(() => new Promise<void>((done) => { proxy.closeAllConnections(); proxy.close(() => done()) }))
  return { closed, port: (proxy.address() as AddressInfo).port }
}

const chat = (port: number) => request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } })
const until = async (check: () => boolean) => {
  for (let tries = 0; tries < 200 && !check(); tries++) await new Promise((done) => setTimeout(done, 10))
}

describe('the catalogue live-check proxy', () => {
  it('a client that goes away mid-answer cancels the request upstream', async () => {
    // The server keeps generating until its client is gone.
    const timers: NodeJS.Timeout[] = []
    cleanups.push(() => timers.forEach(clearInterval))
    const { closed, port } = await upstream((_req, res) => void timers.push(setInterval(() => res.write('data: {}\n\n'), 20)))
    const client = chat(port)
    client.on('error', () => {})
    client.on('response', (answer) => answer.once('data', () => client.destroy()))
    client.end('{"messages":[]}')
    await until(() => closed.length > 0)
    expect(closed).toEqual(['cut'])
  })

  it('an answer the server cuts off ends the client\'s response instead of leaving it waiting', async () => {
    const { port } = await upstream((_req, res) => void setTimeout(() => res.socket?.destroy(), 30))
    const ended = await new Promise<string>((done) => {
      const client = chat(port)
      client.on('error', () => done('error'))
      client.on('response', (answer) => {
        answer.on('error', () => done('error'))
        answer.on('close', () => done(answer.complete ? 'complete' : 'cut'))
        answer.resume()
      })
      client.end('{"messages":[]}')
      // Long enough for the proxy to notice; a proxy that leaves the client waiting never ends it.
      setTimeout(() => done('waiting'), 2_000)
    })
    expect(['cut', 'error']).toContain(ended)
  })
})

describe("the proxy's prompt token counts", () => {
  it('logs the whole prompt, not only what a warm cache left to process', () => {
    // llama.cpp on a warm cache: 100 tokens processed, 9,900 reused.
    expect(promptTokenCounts({ prompt_n: 100, cache_n: 9_900, prompt_ms: 40 }, { prompt_tokens: 10_000 })).toEqual({ promptTokens: 10_000, processedTokens: 100, cachedTokens: 9_900 })
    expect(promptTokenCounts({ prompt_n: 100, cache_n: 9_900 }, undefined)).toEqual({ promptTokens: 10_000, processedTokens: 100, cachedTokens: 9_900 })
    // A server with no timings: the answer's usage alone.
    expect(promptTokenCounts(undefined, { prompt_tokens: 512 })).toEqual({ promptTokens: 512, processedTokens: null, cachedTokens: null })
    // Processed tokens without the cached count give no total.
    expect(promptTokenCounts({ prompt_n: 100 }, undefined)).toEqual({ promptTokens: null, processedTokens: 100, cachedTokens: null })
  })
})
