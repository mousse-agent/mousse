import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'

/**
 * Serves the bench pages on two sites (`127.0.0.1` and `localhost`, so a frame of the second is cross-site) and keeps
 * what each page last reported of itself (`/__truth`, posted by `pages/truth.js`). That record is the page's own state,
 * for the scorer only: no address reads it back, so an agent driving the page never sees it.
 */
export interface BenchServer {
  origin: string
  secondOrigin: string
  url: (page: string) => string
  /** The page's last report, or undefined when it reported nothing. In-process only. */
  truth: (page: string) => unknown
  /** Forgets every report (before a task starts). */
  reset: () => void
  close: () => Promise<void>
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
}

export async function startBenchServer(options: { pagesDir: string; host?: string }): Promise<BenchServer> {
  const pagesDir = resolve(options.pagesDir)
  const host = options.host ?? '127.0.0.1'
  const reports = new Map<string, unknown>()
  let secondOrigin = ''

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://bench.invalid')
    if (url.pathname === '/__truth') {
      if (req.method !== 'POST') { res.statusCode = 404; res.end('not found'); return }
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { if (body.length < 256 * 1024) body += chunk })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { page?: unknown; state?: unknown }
          if (typeof parsed.page === 'string' && parsed.page) reports.set(parsed.page, parsed.state)
          res.statusCode = 204
        } catch { res.statusCode = 400 }
        res.end()
      })
      return
    }
    const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '')
    const file = resolve(pagesDir, relative)
    if (!(file === pagesDir || file.startsWith(pagesDir + sep)) || !existsSync(file) || !statSync(file).isFile()) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream')
    res.setHeader('cache-control', 'no-store')
    if (extname(file) === '.html') res.end(readFileSync(file, 'utf8').replaceAll('__SECOND_ORIGIN__', secondOrigin))
    else res.end(readFileSync(file))
  }

  const listen = async (server: Server, address: string): Promise<number> => {
    await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, address, () => done()) })
    return (server.address() as AddressInfo).port
  }
  const first = createServer(handle)
  const second = createServer(handle)
  const firstPort = await listen(first, host)
  // `localhost` is another site than `127.0.0.1`: its frame runs out of process, as a payment or CAPTCHA frame does.
  const secondPort = await listen(second, host)
  secondOrigin = `http://localhost:${secondPort}`
  const origin = `http://${host}:${firstPort}`
  return {
    origin,
    secondOrigin,
    url: (page) => `${origin}/${page}.html`,
    truth: (page) => reports.get(page),
    reset: () => reports.clear(),
    close: async () => {
      for (const server of [first, second]) {
        server.closeAllConnections()
        await new Promise<void>((done) => server.close(() => done()))
      }
    }
  }
}
