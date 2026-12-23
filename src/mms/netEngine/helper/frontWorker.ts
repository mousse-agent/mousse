import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { EARLY_MAX, type FrontHelper, type FrontInfo } from './front'

type Fields = Record<string, unknown>

export type FrontCommand =
  | { type: 'attach'; info: FrontInfo }
  | { type: 'event'; event: Fields }
  | { type: 'reply'; id: number; answer: Fields }
  | { type: 'reply'; id: number; error: string }
  | { type: 'close' }

export type FrontUpdate =
  | { type: 'request'; id: number; op: string; fields?: Fields }
  | { type: 'bound'; answer: Fields; port: number | undefined }
  | { type: 'lanHealth'; blockedLinks: Array<{ link: string; code: string }> }
  | { type: 'log'; line: string }
  | { type: 'attached' }

function workerScript(): string {
  const here = dirname(typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url))
  for (const dir of [here, join(here, '..')]) {
    const path = join(dir, 'lanFrontWorker.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    if (existsSync(path)) return path
  }
  throw new Error('LAN front worker is missing from this build')
}

/**
 * The daemon still exchanges plans and bound reports with the helper. The worker owns the listening sockets,
 * byte forwarding and mDNS, so the helper can answer its peers while the daemon is blocked on disk.
 */
export class WorkerLanFront {
  private worker?: Worker
  private exited?: Promise<void>
  private unsubscribe?: () => void
  private early: Fields[] = []
  private attached?: { resolve: () => void; reject: (error: Error) => void }
  private closed = false

  constructor(
    private readonly options: {
      log: (line: string) => void
      onBound: (answer: Fields, port: number | undefined) => void
      onLanHealth?: (blockedLinks: Array<{ link: string; code: string }>) => void
      onFailure: () => void
      script?: string
      pid?: number
    }
  ) {}

  watch(helper: FrontHelper): void {
    if (this.closed || this.unsubscribe) return
    this.unsubscribe = helper.onEvent((event) => {
      if (event.ev !== 'front.plan' && event.ev !== 'front.mdns' && event.ev !== 'front.browse') return
      if (this.worker) this.post({ type: 'event', event })
      else if (this.early.length < EARLY_MAX) this.early.push(event)
    })
  }

  async attach(helper: FrontHelper, info: FrontInfo): Promise<void> {
    if (this.closed) return
    const worker = new Worker(this.options.script ?? workerScript(), {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      workerData: this.options.pid
    })
    this.worker = worker
    this.exited = new Promise((resolve) => worker.once('exit', () => resolve()))
    const attached = new Promise<void>((resolve, reject) => {
      this.attached = { resolve, reject }
    })
    worker.on('message', (message: FrontUpdate) => this.receive(helper, message))
    worker.on('error', (error) => this.fail(error))
    worker.on('exit', (code) => this.fail(new Error(`worker exited (${code})`)))
    this.post({ type: 'attach', info })
    for (const event of this.early) this.post({ type: 'event', event })
    this.early = []
    await attached
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.post({ type: 'close' })
      this.closed = true
      this.unsubscribe?.()
      this.early = []
      this.attached?.reject(new Error('LAN front closed before it attached'))
      this.attached = undefined
      this.worker?.unref()
      this.worker = undefined
    }
    await this.exited
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.options.log(`LAN front: ${error.message}`)
    this.attached?.reject(error)
    this.attached = undefined
    this.options.onFailure()
  }

  private post(command: FrontCommand): void {
    if (!this.closed) this.worker?.postMessage(command)
  }

  private receive(helper: FrontHelper, message: FrontUpdate): void {
    if (this.closed) return
    switch (message.type) {
      case 'attached':
        this.attached?.resolve()
        this.attached = undefined
        break
      case 'bound':
        this.options.onBound(message.answer, message.port)
        break
      case 'lanHealth':
        this.options.onLanHealth?.(message.blockedLinks)
        break
      case 'log':
        this.options.log(message.line)
        break
      case 'request':
        void helper.request(message.op, message.fields).then(
          (answer) => this.post({ type: 'reply', id: message.id, answer }),
          (error: unknown) => this.post({ type: 'reply', id: message.id, error: String(error) })
        )
        break
    }
  }
}
