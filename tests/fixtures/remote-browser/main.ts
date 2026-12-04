import { app, BrowserWindow, session, webContents } from 'electron'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent } from '../fullShellWindow.mjs'
import { answerProxyLogin, RemoteBrowserSessions, type BrowserProxyAccess } from '../../../src/main/browser/remoteBrowserSessions'
import { LoopbackBrowserProxy } from '../../../src/mms/netEngine/browserProxy'
import { remoteBrowserPartition } from '../../../src/shared/browser/remoteTabs'
import type { TunnelFailure } from '../../../src/shared/net/tunnel'

/**
 * A tab of a thread on another computer, in real Chromium: its session's proxy rules, the guard before they are set,
 * the proxy sign-in, a page and its WebSocket. Two HTTP servers stand for the two computers: "viewer" on the port the
 * page names (this computer's own server, which must never be reached), "owner" on another port, which every tunnel
 * reaches. The daemon's proxy runs here as it does in the daemon, with a tunnel that is a TCP connection to "owner".
 */
const directory = process.env.MOUSSE_REMOTE_BROWSER_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 50000).unref()
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

function server(name: string, hits: string[]): Promise<{ server: Server; port: number }> {
  const http = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    res.setHeader('Content-Type', 'text/html')
    res.end(
      `<title>${name}</title><body>${name}<script>
        const ws = new WebSocket('ws://' + location.host + '/hmr');
        ws.onopen = () => ws.send('ping');
        ws.onmessage = (e) => { document.title = '${name} ws:' + e.data };
      </script></body>`
    )
  })
  http.on('upgrade', (req, socket: Socket) => {
    hits.push(`UPGRADE ${req.url}`)
    // Not a full WebSocket server: the handshake, then one text frame back.
    const key = String(req.headers['sec-websocket-key'])
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('data', () => {
      const text = Buffer.from(`${name}-pong`)
      socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]))
    })
    socket.on('error', () => {})
  })
  http.on('connection', () => hits.push('CONNECTION'))
  return new Promise((resolve) => http.listen(0, '127.0.0.1', () => resolve({ server: http, port: (http.address() as { port: number }).port })))
}

async function waitFor<T>(read: () => T | undefined, ms = 10_000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > until) throw new Error('timed out')
    await delay(50)
  }
}

app.whenReady().then(async () => {
  const evidence: Record<string, unknown> = {}
  const viewerHits: string[] = []
  const ownerHits: string[] = []
  const viewer = await server('viewer', viewerHits)
  const owner = await server('owner', ownerHits)
  let refuse: TunnelFailure | undefined
  const proxy = await LoopbackBrowserProxy.start({
    computerName: () => 'Mac mini',
    open: async () => {
      // A refusal as the loopback tunnels reject with it (a `TunnelError` and its reason).
      if (refuse) throw Object.assign(new Error(refuse), { reason: refuse })
      const socket = connect({ host: '127.0.0.1', port: owner.port })
      await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
      return { stream: socket, closed: new Promise(() => {}), close: () => socket.destroy() }
    }
  })
  const remote = new RemoteBrowserSessions({
    sessionFor: (partition) => session.fromPartition(partition),
    contentsById: (id) => webContents.fromId(id) ?? undefined
  })
  const logins: string[] = []
  // The app's own handler, with what it did recorded.
  app.on('login', (event, contents, _details, authInfo, callback) => {
    answerProxyLogin(remote, event, contents, authInfo, (username, password) => {
      logins.push(`${authInfo.isProxy} ${authInfo.host}:${authInfo.port} ${username ? 'answered' : 'cancelled'}`)
      callback(username, password)
    })
  })

  const partition = remoteBrowserPartition('default', 'nod_0123456789abcdefghjkmnpqrs')
  // The daemon answers late, so the page's first load meets the guard.
  let release!: (access: BrowserProxyAccess) => void
  // The first ask waits (the guard holds the page meanwhile); later ones, as each sign-in asks again, answer at once.
  let given: BrowserProxyAccess | undefined
  remote.attach(partition, () =>
    given ? Promise.resolve(given) : new Promise((resolve) => (release = (access) => resolve((given = access))))
  )
  const window = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true } })
  const url = `http://localhost:${viewer.port}/app`
  const failed: number[] = []
  window.webContents.on('did-fail-load', (_event, code, _description, failedUrl, isMainFrame) => {
    if (isMainFrame) failed.push(code)
    remote.loadFailed(partition, window.webContents.id, code, failedUrl, isMainFrame)
  })
  await window.loadURL(url).catch(() => undefined)
  evidence.beforeProxy = { failed: [...failed], viewerHits: [...viewerHits] }
  release(proxy.access())
  // The held page loads again on its own once the proxy is set, and its WebSocket answers.
  evidence.title = await waitFor(() => (window.webContents.getTitle().includes('ws:') ? window.webContents.getTitle() : undefined))
  const s = session.fromPartition(partition)
  evidence.resolved = {
    localhost: await s.resolveProxy(url),
    ipv6: await s.resolveProxy(`http://[::1]:${viewer.port}/`),
    site: await s.resolveProxy('https://example.com/'),
    lan: await s.resolveProxy('http://192.168.1.5/')
  }
  // `0.0.0.0` (what a dev server often prints) goes to loopback, and so through the proxy.
  await window.loadURL(`http://0.0.0.0:${viewer.port}/zero`).catch(() => undefined)
  evidence.zeroUrl = window.webContents.getURL()
  evidence.zeroTitle = window.webContents.getTitle()

  // The other computer refuses: the page says why, from the proxy; this computer's server is never asked.
  refuse = 'no_server'
  // A new tunnel meets the refusal (one already kept for `localhost` would still reach "owner"): another address.
  await window.loadURL(`http://127.0.0.1:${viewer.port}/refused`).catch(() => undefined)
  evidence.refusedText = await window.webContents.executeJavaScript('document.body.innerText')

  // The proxy is gone (the daemon restarted): the request fails, never goes direct.
  proxy.close()
  refuse = undefined
  await s.closeAllConnections()
  failed.length = 0
  await window.loadURL(`http://localhost:${viewer.port}/gone`).catch(() => undefined)
  evidence.afterProxyGone = { failed: [...failed], url: window.webContents.getURL() }

  evidence.ownerHits = ownerHits
  evidence.viewerHits = viewerHits
  evidence.logins = logins
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 1))
  window.destroy()
  viewer.server.close()
  owner.server.close()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
