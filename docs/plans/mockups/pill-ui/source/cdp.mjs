// A tiny CDP client over Node's global WebSocket: launch a headless Chrome for Testing, evaluate, screenshot.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const CHROME = process.env.CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`

export async function launch({ port = 9531, flags = [], onEvent = null } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'pill-ui-chrome-'))
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--allow-file-access-from-files', '--force-color-profile=srgb', ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  let list
  for (let i = 0; i < 80; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (list.find((t) => t.type === 'page')) break } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  const page = list.find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  let id = 0; const pend = new Map()
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } else if (m.method && onEvent) onEvent(m) }
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; pend.set(n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const ev = async (expression, awaitPromise = true) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r.error) throw new Error(r.error.message)
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)
    return r.result.result?.value
  }
  const close = async () => { try { ws.close() } catch {} ; proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 300)); try { rmSync(profile, { recursive: true, force: true }) } catch {} }
  return { send, ev, close, pid: proc.pid }
}
