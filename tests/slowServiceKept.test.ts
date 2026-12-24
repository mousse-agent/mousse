/**
 * The app and a real service process that stops answering. A service that runs again before it is ended is kept with
 * all its work, also when the stop request was already written; one that is really stuck, or held for good, is replaced
 * by itself. SIGSTOP holds the whole process, as a computer too short of memory to run it does.
 *
 * Every service has a home of its own in the test's temporary folder, and is killed when the test ends however it ends
 * (SIGKILL ends a stopped process too).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { buildPiRuntime } from '../scripts/build-pi-runtime.mjs'
import { endDaemonProcess } from '../src/cli/daemonExitWatchdog'
import { readStopRequest, writeStopRequest } from '../src/cli/mmsRuntime'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { productBuild } from './support/build'
import { startDaemon, until, type Daemon } from './support/daemon'
import { ownedTemp, type OwnedTemp } from './support/tmp'

let entry = ''
beforeAll(async () => {
  const product = await productBuild()
  entry = product.entry
  const runtime = join(product.out, 'pi-runtime')
  if (!existsSync(join(runtime, 'runtime.json'))) await buildPiRuntime(undefined, { out: runtime })
}, 180_000)

const temps: OwnedTemp[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const temp of temps.splice(0)) await temp.close()
})

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** A service in a home of its own. SIGUSR2 holds its main thread in a loop until the file `release` is there. */
async function world(stopGraceMs: number) {
  const temp = ownedTemp('slow-service-')
  temps.push(temp)
  const home = temp.child('home')
  const release = temp.child('release')
  const preload = temp.child('stuck.mjs')
  writeFileSync(preload, `import { existsSync } from 'node:fs'
process.on('SIGUSR2', () => { while (!existsSync(${JSON.stringify(release)})) {} })`)
  const start = async (): Promise<Daemon> => {
    const daemon = await startDaemon({ entry, home, nodeArgs: ['--import', preload], onStart: (started) => temp.defer(() => started.kill()) })
    return daemon
  }
  const service = await start()

  const events: string[] = []
  const fields = new Map<string, Record<string, unknown>>()
  const ended: number[] = []
  const gui = new GuiMmsController({
    homeDir: home, reconnectBaseMs: 10, helloTimeoutMs: 1_000, systemdService: null, launchdService: null,
    unresponsiveService: {
      afterMs: 2_000, probeIdleMs: 300, probeTimeoutMs: 700, stopGraceMs,
      endProcess: (pid) => { ended.push(pid); return endDaemonProcess(pid) }
    }
  })
  temp.defer(() => gui.stop())
  gui.on('error', () => undefined)
  gui.setConnectionLog({ write: (event, more = {}) => { events.push(event); fields.set(event, more) } })
  let next: Daemon | undefined
  vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<unknown> }, 'spawnDaemon').mockImplementation(async () => (next = await start()).child)
  await gui.start()
  const said = (event: string, timeout = 30_000) => until(() => events.includes(event), Boolean, timeout, `no ${event} in ${events.join(', ')}`)
  const ready = () => until(() => gui.connectionState, (state) => state === 'ready', 60_000, 'not connected again')
  return { temp, home, release, service, gui, events, fields, ended, said, ready, next: () => next }
}

/** Kept: the same process still serves, was never ended, and no other was started. */
async function expectKept(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await w.said('service.answers-again')
  await w.ready()
  // Longer than the service's own watchdog waits (8 s): nothing ends it later either.
  await sleep(9_000)
  expect(w.service.done).toBe(false)
  expect(w.gui.connectionState).toBe('ready')
  expect(w.ended).toEqual([])
  expect(w.next()).toBeUndefined()
  expect(w.events).not.toContain('service.ending')
  expect(readStopRequest(w.home, w.service.owner!.token)).toBeNull()
}

/** A made-up model on this computer: it starts a background command, then holds its reply until it is let go. */
async function madeUpModel(temp: OwnedTemp, command: string) {
  let letGo!: () => void
  const held = new Promise<void>((done) => { letGo = done })
  const asked: string[] = []
  const state = { replying: false }
  const json = (response: ServerResponse, body: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(body)) }
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => { text += chunk })
    request.on('end', async () => {
      const path = request.url!.split('?')[0]
      if (path === '/api/version') return json(response, { version: '0.9.0' })
      if (path === '/api/tags') return json(response, { models: [{ name: 'demo:latest', model: 'demo:latest', size: 1, details: { family: 'demo' } }] })
      if (path === '/api/ps') return json(response, { models: [{ name: 'demo:latest', model: 'demo:latest', context_length: 200_000 }] })
      if (path === '/api/show') return json(response, { capabilities: ['completion', 'tools'], details: { family: 'demo' }, model_info: { 'demo.context_length': 131072 } })
      if (path === '/v1/models') return json(response, { object: 'list', data: [{ id: 'demo:latest', object: 'model' }] })
      if (path !== '/v1/chat/completions') { response.statusCode = 404; return response.end() }
      const body = JSON.parse(text) as { stream?: boolean; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> }
      const last = body.messages.at(-1)!
      const words = JSON.stringify(last.content)
      const check = body.tools?.find((offered) => offered.function.name === 'mousse_tool_check')
      if (body.tools?.length && !check) asked.push(words)
      const tool = body.tools?.find((offered) => offered.function.name === 'use_tool')?.function.name
      const calls = tool && last.role === 'user' && words.includes('Start the build')
      const holds = Boolean(body.tools?.length) && !check && last.role === 'tool'
      const delta = check && last.role === 'user'
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: check.function.name, arguments: JSON.stringify({ word: /ok\d+/.exec(words)?.[0] }) } }] }
        : calls ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: tool, arguments: JSON.stringify({ tool: 'background_run', arguments: { description: 'the build', command } }) } }] }
        : { role: 'assistant', content: holds ? 'The reply went on to its end.' : check ? /ok\d+/.exec(JSON.stringify(body.messages))?.[0] : 'Noted.' }
      const finish = 'tool_calls' in delta ? 'tool_calls' : 'stop'
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      if (!body.stream) return json(response, { id: 'x', object: 'chat.completion', model: 'demo:latest', choices: [{ index: 0, message: delta, finish_reason: finish }], usage })
      const chunk = (choice: object, more = {}) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'demo:latest', choices: [{ index: 0, ...choice }], ...more })}\n\n`
      response.setHeader('content-type', 'text/event-stream')
      if (holds) {
        response.write(chunk({ delta: { role: 'assistant', content: 'Still writing. ' }, finish_reason: null }))
        state.replying = true
        await held
      }
      response.write(chunk({ delta, finish_reason: null }))
      response.end(`${chunk({ delta: {}, finish_reason: finish }, { usage })}data: [DONE]\n\n`)
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  temp.defer(() => { letGo(); server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())) })
  return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, letGo, asked, state }
}

const linux = it.runIf(process.platform === 'linux')

linux('held as a whole and then running again: kept, and its running turn and background command both finish', async () => {
  const w = await world(300_000)
  const built = w.temp.child('built.txt')
  const go = w.temp.child('go')
  // It ends with the test's folder too, so a failed run leaves no command behind.
  const model = await madeUpModel(w.temp, `while [ -d '${w.home}' ] && [ ! -e '${go}' ]; do sleep 0.2; done; echo ok > '${built}'; echo the build is finished`)
  const { token, endpoint } = w.service.owner!
  const rpc = new LocalMmsClient({ homeDir: w.home, endpoint, ownerToken: token, clientType: 'gui', requestedCapabilities: ['profiles-v1'] })
  w.temp.defer(() => rpc.close())
  await rpc.connect()
  const { defaultProfileId } = await rpc.request<{ defaultProfileId: string }>('profiles.list', {})
  await rpc.request('profiles.bind', { profile: defaultProfileId })
  const { providerId } = await rpc.request<{ providerId: string }>('providers.local.connect', { address: model.address, allowCleartext: true })
  await rpc.request('providers.instances.add', { driver: 'pi', config: { provider: providerId } })
  await rpc.request('providers.local.checkTools', { providerId, modelId: 'demo:latest' })
  const { thread } = await rpc.request<{ thread: { id: string } }>('threads.create', { name: 'Build', permissionMode: 'full' })
  await rpc.request('threads.setPermissionMode', { threadId: thread.id, mode: 'full' })
  await rpc.request('threads.setModel', { threadId: thread.id, model: { instanceId: `pi:${providerId}`, llmProvider: providerId, model: 'demo:latest' } })
  await rpc.request('orchestrator.send', { threadId: thread.id, content: 'Start the build', await: 'ack', clientRequestId: 'build-1' })
  await until(() => model.state.replying, Boolean, 60_000, `the turn never got to its reply: ${model.asked.join('\n')}`)

  w.service.child.kill('SIGSTOP')
  await w.said('service.unresponsive')
  expect(w.gui.connectionState).toBe('slow')
  // The request is written while the service cannot read it, and waits there for longer than its watchdog would.
  expect(readStopRequest(w.home, token)).not.toBeNull()
  await sleep(9_000)
  w.service.child.kill('SIGCONT')
  await expectKept(w)

  model.letGo()
  writeFileSync(go, '')
  await until(() => existsSync(built), Boolean, 20_000, 'the background command did not go on')
  // The agent is told of the command's end, and the turn's whole reply is in the thread.
  await until(() => model.asked.some((words) => words.includes('the build is finished')), Boolean, 30_000, 'the agent never heard of the command’s end')
  const snapshot = await w.gui.request<{ messages: unknown[] }>('thread.snapshot', { threadId: thread.id, newest: 50 }).catch(() => rpc.request<{ messages: unknown[] }>('thread.snapshot', { threadId: thread.id, newest: 50 }))
  expect(JSON.stringify(snapshot.messages)).toContain('The reply went on to its end.')
}, 180_000)

linux('its main thread held, then the whole process: the time held does not count, and it is kept', async () => {
  const w = await world(300_000)
  w.service.child.kill('SIGUSR2')
  await w.said('service.unresponsive')
  // Its watchdog counts for 4 of its 8 seconds, then nothing of the process runs for longer than the rest.
  await sleep(4_000)
  w.service.child.kill('SIGSTOP')
  await sleep(6_000)
  w.service.child.kill('SIGCONT')
  await sleep(1_500)
  writeFileSync(w.release, '')
  await expectKept(w)
}, 120_000)

linux('asked to stop by someone else meanwhile: that stop stands, and it stops once it runs again', async () => {
  const w = await world(300_000)
  w.service.child.kill('SIGSTOP')
  writeStopRequest(w.home, w.service.owner!.token, 'service-stop')
  await w.said('service.unresponsive')
  await sleep(500)
  expect(readStopRequest(w.home, w.service.owner!.token)?.reason).toBe('service-stop')
  w.service.child.kill('SIGCONT')
  await w.service.exited
  await w.said('service.replaced')
  expect(w.events).not.toContain('service.answers-again')
}, 120_000)

linux('really stuck: its own watchdog ends it, and a new service serves the app', async () => {
  const w = await world(300_000)
  w.service.child.kill('SIGUSR2')
  await w.said('service.replaced')
  await w.service.exited
  await w.ready()
  expect(w.ended).toEqual([])
  expect(w.fields.get('service.replaced')).toMatchObject({ ended: false })
  expect(w.next()?.done).toBe(false)
}, 120_000)

linux('held for good: the app ends it, and a new service serves the app', async () => {
  const w = await world(3_000)
  w.service.child.kill('SIGSTOP')
  await w.said('service.replaced')
  await w.ready()
  expect(w.ended).toEqual([w.service.pid])
  expect(w.fields.get('service.replaced')).toMatchObject({ ended: true })
  expect(w.next()?.done).toBe(false)
  expect(readFileSync(join(w.home, 'mms.owner.json'), 'utf8')).toContain(String(w.next()!.pid))
}, 120_000)
