import { parentPort } from 'node:worker_threads'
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
const front = new LanFront({
  log,
  makeMdns: () => makeFrontMdns(log),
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
