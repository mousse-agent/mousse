import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { LanFront, type FrontHelper } from './front'
import { makeFrontMdns } from './frontMdns'
import type { FrontCommand, FrontUpdate } from './frontWorker'

if (!parentPort) throw new Error('LAN front must run in a worker')
const port = parentPort
const send = (update: FrontUpdate) => port.postMessage(update)
const log = (line: string) => send({ type: 'log', line })

type Fields = Record<string, unknown>
const pending = new Map<number, { resolve: (answer: Fields) => void; reject: (error: Error) => void }>()
let nextId = 0
let eventListener: ((event: Fields) => void) | undefined
const helper: FrontHelper = {
  request(op, fields) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      send({ type: 'request', id, op, fields })
    })
  },
  onEvent(listener) {
    eventListener = listener
    return () => { eventListener = undefined }
  }
}
const pid = workerData as number | undefined

/** The daemon may be blocked before it can reap its helper. A zombie still passes a POSIX signal-zero check. */
async function helperAlive(): Promise<boolean> {
  if (pid === undefined) return true // A helper implemented in-process by the service tests.
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const state = stat[stat.lastIndexOf(')') + 2]
      return state !== undefined && state !== 'Z' && state !== 'X'
    }
    if (process.platform === 'darwin') {
      return await new Promise<boolean>((resolve) => {
        execFile('/bin/ps', ['-p', String(pid), '-o', 'stat='], { timeout: 1_000 }, (error, output) => {
          const state = output.trim()
          resolve(!error && state !== '' && !state.startsWith('Z'))
        })
      })
    }
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

const front = new LanFront({
  log,
  makeMdns: (onSendStatus) => makeFrontMdns(log, undefined, undefined, onSendStatus),
  helperAlive,
  onLanHealth: (blockedLinks) => send({ type: 'lanHealth', blockedLinks }),
  onBound: (answer) => send({ type: 'bound', answer, port: front.listenPort() })
})

port.on('message', (command: FrontCommand) => {
  switch (command.type) {
    case 'attach':
      void front.attach(helper, command.info).then(() => send({ type: 'attached' }))
      break
    case 'event':
      eventListener?.(command.event)
      break
    case 'reply': {
      const request = pending.get(command.id)
      if (!request) break
      pending.delete(command.id)
      if ('error' in command) request.reject(new Error(command.error))
      else request.resolve(command.answer)
      break
    }
    case 'close':
      front.close()
      pending.clear()
      port.close()
      break
  }
})
