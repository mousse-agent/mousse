import { expect, it } from 'vitest'
import { pageIcon } from '../src/main/browser/pageIcon'

const PAGE = 'https://site.example'
const addresses: Record<string, string[]> = {
  'cdn.example': ['93.184.216.34'],
  'router.example': ['192.168.1.1'],
  'mixed.example': ['93.184.216.34', '10.0.0.5'],
  '127.0.0.1': ['127.0.0.1']
}

async function read(url: string, page = PAGE) {
  const asked: Array<{ url: string; redirect?: string; credentials?: string }> = []
  const icon = await pageIcon({
    resolveHost: async (host: string) => ({ endpoints: (addresses[host] ?? []).map((address) => ({ address, family: 'ipv4' as const })) }),
    fetch: async (input: unknown, init?: RequestInit) => {
      asked.push({ url: String(input), redirect: init?.redirect, credentials: init?.credentials })
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
    }
  } as Parameters<typeof pageIcon>[0], [url], page)
  return { icon, asked }
}

it.each([
  ["the page's own site", 'https://site.example/a.png', PAGE],
  ['a public site', 'https://cdn.example/a.png', PAGE],
  ['a local page, its own', 'http://127.0.0.1:5173/a.png', 'http://127.0.0.1:5173']
])('reads an icon of %s, following no redirect', async (_what, url, page) => {
  expect(await read(url, page)).toEqual({ icon: 'data:image/png;base64,AQID', asked: [{ url, redirect: 'error', credentials: 'omit' }] })
})

it.each([
  ['this computer', 'http://127.0.0.1:41877/a.png'],
  ['this computer over HTTPS', 'https://127.0.0.1/a.png'],
  ['a private address behind a name', 'https://router.example/a.png'],
  ['a name with a private address among others', 'https://mixed.example/a.png'],
  ['a name that leads nowhere', 'https://unknown.example/a.png'],
  // Without HTTPS the name could lead elsewhere once it was checked.
  ['another site without HTTPS', 'http://cdn.example/a.png'],
  ['a file', 'file:///etc/hosts']
])('never asks %s for an icon', async (_what, url) => {
  expect(await read(url)).toEqual({ icon: undefined, asked: [] })
})
