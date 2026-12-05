import { parentPort, workerData } from 'node:worker_threads'
import type { FrontHelper, FrontInfo } from '../../src/mms/netEngine/helper/front'
import { WorkerLanFront } from '../../src/mms/netEngine/helper/frontWorker'

const port = parentPort!
const { info, script, gate, pid } = workerData as { info: FrontInfo; script: string; gate: SharedArrayBuffer; pid: number }
const blocked = new Int32Array(gate)
const helper: FrontHelper = { onEvent: () => () => undefined, request: async () => ({}) }
const front = new WorkerLanFront({
  script,
  pid,
  log: () => undefined,
  onBound: () => undefined,
  onFailure: () => { throw new Error('LAN front failed') }
})

front.watch(helper)
await front.attach(helper, info)
port.on('message', (command) => {
  if (command === 'block') {
    port.postMessage('blocked')
    // Acts like a synchronous disk call: the event loop cannot service anything until another thread releases it.
    Atomics.wait(blocked, 0, 0, 15_000)
  } else if (command === 'close') {
    void front.close().then(() => port.close())
  }
})
port.postMessage('ready')
