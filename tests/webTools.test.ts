import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'
import { isPublicAddress, publicLookup } from '../src/mms/orchestrator/publicAddress'
import { WebTools, htmlToText } from '../src/mms/orchestrator/WebTools'

/** A public name that leads to this computer, as the system's own lookup would answer it. */
vi.mock('node:dns', async (original) => {
  const dns = await original<typeof import('node:dns')>()
  const lookup = (name: string, options: object, done: (error: Error | null, found: object[]) => void) =>
    name === 'innocent.example' ? done(null, [{ address: '127.0.0.1', family: 4 }]) : dns.lookup(name, options as { all: true }, done)
  return { ...dns, lookup }
})

function credentials(values: Record<string, unknown> = {}) {
  return { read: async (id: string) => values[id] } as never
}

const mcpResponse = (text = 'Result') => new Response(JSON.stringify({ result: { content: [{ type: 'text', text }] } }), {
  headers: { 'content-type': 'application/json' }
})

describe('WebTools', () => {
  it('uses the Exa MCP endpoint and never includes its key in output', async () => {
    const fetcher = vi.fn(async () => mcpResponse())
    const tools = new WebTools(credentials({ 'web-tool:exa': { type: 'api_key', key: 'secret-exa' } }), fetcher as never)
    const result = await tools.execute('web_search', { query: 'mousse', provider: 'exa', numResults: 3 })
    expect(fetcher.mock.calls[0]![0]).toBe('https://mcp.exa.ai/mcp')
    expect(fetcher.mock.calls[0]![1]?.headers).toMatchObject({ 'x-api-key': 'secret-exa' })
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toMatchObject({ params: { name: 'web_search_exa', arguments: { query: 'mousse', numResults: 3 } } })
    expect(result.text).toBe('Result')
    expect(result.text).not.toContain('secret-exa')
  })

  it('rejects unsafe URLs and supports markdown and text conversion', async () => {
    const fetcher = vi.fn(async () => new Response('<h1>Hello &amp; hi</h1><script>bad()</script><p>World</p>', { headers: { 'content-type': 'text/html' } }))
    const tools = new WebTools(credentials(), fetcher as never)
    expect(await tools.execute('web_fetch', { url: 'file:///etc/passwd' })).toMatchObject({ isError: true })
    expect(await tools.execute('web_fetch', { url: 'http://127.0.0.1/private' })).toMatchObject({ isError: true })
    expect((await tools.execute('web_fetch', { url: 'https://example.com', format: 'text' })).text).toBe('Hello & hi\nWorld')
    expect((await tools.execute('web_fetch', { url: 'https://example.com' })).text).toBe('# Hello & hi\n\nWorld')
    expect(htmlToText('<b>A&nbsp;B</b>')).toBe('A B')
  })

  it('preserves MCP tool errors returned over SSE', async () => {
    const fetcher = vi.fn(async () => new Response(
      'event: message\ndata:{"result":{"content":[{"type":"text","text":"rate limited"}],"isError":true},"jsonrpc":"2.0","id":1}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    await expect(new WebTools(credentials(), fetcher as never).execute('web_search', { query: 'mousse' }))
      .resolves.toEqual({ text: 'rate limited', isError: true })
  })
})

describe('web pages are opened only at public addresses', () => {
  it.each([
    ['8.8.8.8', true], ['2606:4700::1111', true], ['64:ff9b::808:808', true],
    ['127.0.0.1', false], ['10.1.2.3', false], ['172.31.0.1', false], ['192.168.1.1', false], ['169.254.169.254', false], ['100.100.1.1', false], ['0.0.0.0', false], ['224.0.0.1', false],
    ['::1', false], ['::', false], ['fe80::1', false], ['fd00::1', false], ['::ffff:127.0.0.1', false], ['2002:7f00:1::', false], ['64:ff9b::a00:1', false], ['64:ff9b::7f00:1', false], ['64:ff9b::1', false],
    ['example.com', false]
  ])('%s: %s', (address, expected) => expect(isPublicAddress(address)).toBe(expected))

  // Whatever proxy this computer is set to use is not part of these tests.
  beforeEach(() => {
    for (const name of ['NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) vi.stubEnv(name, '')
  })
  afterEach(() => vi.unstubAllEnvs())

  /** A real local server, and names that lead where the test says. */
  async function page(answers: Record<string, string[]>, url: string) {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(req.url!)
      res.end('private page')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const lookup = ((name: string, _options: unknown, done: (error: null, found: { address: string; family: number }[]) => void) =>
      done(null, answers[name]!.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })))) as never
    const agent = new Agent({ connect: { lookup: publicLookup(lookup) } })
    const fetchPage = ((to: URL, init: object) => undiciFetch(to, { ...init, dispatcher: agent })) as never
    try {
      return { seen, result: await new WebTools(credentials(), fetch, fetchPage).execute('web_fetch', { url: url.replace('PORT', String(port)), timeout: 5 }) }
    } finally {
      await agent.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }

  it.each([[['127.0.0.1']], [['93.184.216.34', '127.0.0.1']], [['::1']], [['64:ff9b::7f00:1']]])('a public name that leads to %j reaches nothing', async (addresses) => {
    const { seen, result } = await page({ 'innocent.example': addresses }, 'http://innocent.example:PORT/secret')
    expect(result).toEqual({ text: 'This name leads to a non-public address.', isError: true })
    expect(seen).toEqual([])
  })

  it('is what the app itself uses to open a page', async () => {
    let reached = false
    const server = createServer((_req, res) => {
      reached = true
      res.end('private page')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://innocent.example:${(server.address() as AddressInfo).port}/`
      expect(await new WebTools(credentials()).execute('web_fetch', { url, timeout: 5 })).toEqual({ text: 'This name leads to a non-public address.', isError: true })
      expect(reached).toBe(false)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('leaves the connection to a proxy only when Node is set to use one', async () => {
    const viaNode = vi.fn(async () => new Response('through the proxy'))
    vi.stubGlobal('fetch', viaNode)
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128')
    try {
      const open = () => new WebTools(credentials()).execute('web_fetch', { url: 'http://innocent.example/', timeout: 5 })
      expect(await open()).toMatchObject({ isError: true })
      expect(viaNode).not.toHaveBeenCalled()
      vi.stubEnv('NODE_USE_ENV_PROXY', '1')
      expect(await open()).toEqual({ text: 'through the proxy' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('goes where a proxy that carries public names under its own range says', () => {
    const found = vi.fn()
    publicLookup(((_name: string, _options: unknown, done: (error: null, all: object[]) => void) => done(null, [{ address: '198.18.0.7', family: 4 }])) as never)('site.example', {}, found)
    expect(found).toHaveBeenCalledWith(null, '198.18.0.7', 4)
  })

  it('opens a site whose name only starts like a private address', async () => {
    const fetcher = vi.fn(async () => new Response('ok'))
    expect(await new WebTools(credentials(), fetcher as never).execute('web_fetch', { url: 'https://fda.gov' })).toEqual({ text: 'ok' })
  })
})
