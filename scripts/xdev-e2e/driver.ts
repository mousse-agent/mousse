/**
 * The driver `scripts/xdev-e2e.mjs` runs in each computer's container (`xdev`): it talks to that computer's Mousse
 * service over the local connection a window uses, so every call takes the same path a window's does.
 *
 *   xdev session            JSON lines on stdin, one answer per line on stdout (below)
 *   xdev call <method> [<json params>]   one call, its answer as one JSON line
 *
 * A session line is `{"id":1,"method":"bridge.nodes","params":{...},"timeoutMs":30000}`; its answer is
 * `{"id":1,"ok":true,"ms":12,"result":...}` or `{"id":1,"ok":false,"ms":12,"code":"computer_offline","message":"...",
 * "data":...}`. `ms` is measured here, around the call alone. `{"id":2,"op":"subscribe"}` sends every service event
 * after it as `{"event":...}`. The connection is a window's (`clientType: "gui"`) unless a line says `"cli":true`:
 * only a window's connection lists other computers' projects and threads and gets their live events.
 */
import { LocalMmsClient } from '../../src/mms/protocol/client'
import { readOwnerRecord } from '../../src/mms/ownership/MmsOwnerLease'
import { resolveLocalEndpoint } from '../../src/mms/protocol/endpoint'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import { PROFILES_V1_CAPABILITY } from '../../src/shared/profiles/types'
import { computerFailureKind } from '../../src/shared/bridge/computerErrors'
import { createInterface } from 'node:readline'

const home = process.env.MOUSSE_HOME || '/data/home'
const write = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`)

async function open(gui: boolean): Promise<LocalMmsClient> {
  const owner = readOwnerRecord(home)
  if (!owner?.token) throw Object.assign(new Error(`no running service in ${home}`), { code: 'no_service' })
  const client = new LocalMmsClient({
    homeDir: home,
    ownerToken: owner.token,
    endpoint: owner.endpoint ?? resolveLocalEndpoint(home).path,
    clientType: gui ? 'gui' : 'cli',
    clientBuild: 'xdev-e2e',
    requestedCapabilities: [NET_LOCAL_CAPABILITY, PROFILES_V1_CAPABILITY],
    requestTimeoutMs: 600_000
  })
  await client.connect()
  return client
}

interface Line {
  id?: unknown
  op?: string
  method?: string
  params?: unknown
  timeoutMs?: number
  cli?: boolean
}

async function answer(clients: { gui?: LocalMmsClient; cli?: LocalMmsClient }, line: Line): Promise<unknown> {
  const gui = !line.cli
  const started = performance.now()
  try {
    const key = gui ? 'gui' : 'cli'
    const client = (clients[key] ??= await open(gui))
    const call = client.request(line.method!, line.params)
    const result = line.timeoutMs
      ? await Promise.race([
          call,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(Object.assign(new Error(`no answer in ${line.timeoutMs} ms`), { code: 'xdev_timeout' })),
              line.timeoutMs
            )
          )
        ])
      : await call
    return { id: line.id, ok: true, ms: Math.round(performance.now() - started), result: result ?? null }
  } catch (error) {
    const e = error as { code?: string; message?: string; details?: unknown; data?: unknown; errorInfo?: unknown }
    const data = e.details ?? e.data
    return {
      id: line.id,
      ok: false,
      ms: Math.round(performance.now() - started),
      // The kind a window reads from this failure (#2287 stage 1), from its code and the computer it names.
      kind: computerFailureKind({ code: e.code, details: data }),
      code: e.code,
      message: e.message,
      data,
      errorInfo: e.errorInfo
    }
  }
}

async function session(): Promise<void> {
  const clients: { gui?: LocalMmsClient; cli?: LocalMmsClient } = {}
  const lines = createInterface({ input: process.stdin })
  write({ ready: true })
  for await (const text of lines) {
    if (!text.trim()) continue
    let line: Line
    try {
      line = JSON.parse(text)
    } catch {
      write({ ok: false, code: 'bad_line', message: text.slice(0, 200) })
      continue
    }
    if (line.op === 'subscribe') {
      try {
        const client = (clients.gui ??= await open(true))
        client.onEvent((event) => write({ event }))
        client.onConnectionClosed((error) => write({ closed: String(error?.message ?? error) }))
        await client.subscribe(0)
        write({ id: line.id, ok: true })
      } catch (error) {
        write({ id: line.id, ok: false, code: (error as { code?: string }).code, message: String(error) })
      }
      continue
    }
    // Calls run side by side; each answer names its id.
    void answer(clients, line).then(write)
  }
  for (const client of Object.values(clients)) await client?.close().catch(() => undefined)
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'session') await session()
else if (command === 'call' && rest[0]) {
  const clients: { gui?: LocalMmsClient; cli?: LocalMmsClient } = {}
  write(await answer(clients, { method: rest[0], params: rest[1] ? JSON.parse(rest[1]) : undefined, cli: rest.includes('--cli') }))
  for (const client of Object.values(clients)) await client?.close().catch(() => undefined)
  process.exit(0)
} else {
  console.error('usage: xdev session | xdev call <method> [<json params>] [--cli]')
  process.exit(2)
}
