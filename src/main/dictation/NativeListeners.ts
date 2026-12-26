import type { CohereAsrSttModel, NativeListenRequest, NativeListenResult, NativeListenerOpened } from '../../shared/dictation'
import type { NativeTtsOwner, VoiceEngineProcess } from '../readAloud/NativeTtsSlots'
import { VoiceEngineReader, cancelFrame, listenFrame, loadListenerFrame, type VoiceEngineEvent } from '../readAloud/voiceEngineProtocol'

/**
 * Speech to text in the native voice engine (`native/voice-engine`), when it was turned on. All windows share one
 * process per model, so the model is in memory once; it is not read aloud's process, so neither waits for the other.
 * A window holds a listener as long as its dictation worker lives, and the process ends with the last listener. The
 * process hears one piece at a time. The queue is kept here: a window that goes away takes only its own pieces along,
 * and a piece's deadline starts when the process gets it, not while it waits for another window's. A process that
 * crashes or hangs ends for every window, and each goes on with WebAssembly.
 */
export interface NativeListenersOptions {
  enabled: boolean
  /** Starts an engine; throws when there is none. */
  spawn: () => VoiceEngineProcess
  /** The model `modelId`; throws when the native engine cannot hear with it. */
  model: (modelId: unknown) => CohereAsrSttModel
  /** Path of one of the model's files; rejects when the model is not downloaded. */
  filePath: (modelId: string, path: string) => Promise<string>
  readFile: (modelId: string, path: string) => Promise<Uint8Array>
  threads: number
  /** Loading, and each piece, must be done within this long. */
  deadlineMs?: number
}

/** A window has one for dictation and one per meeting; one that was just closed may linger. */
export const MAX_LISTENERS_PER_OWNER = 4
/** Far more than a slow computer needs for the longest piece, 30 s. */
export const LISTEN_DEADLINE_MS = 60_000

interface Piece {
  id: number
  listener: Listener
  request: Uint8Array
  resolve: (result: NativeListenResult) => void
  reject: (error: Error) => void
}

interface Engine {
  modelId: string
  process: VoiceEngineProcess | null
  /** Settles once the model has loaded, or with why it did not. */
  loaded: Promise<void>
  /** The model's files a window needs. Read with the model, so nothing reads the disk once that has loaded. */
  files: Promise<Pick<NativeListenerOpened, 'frontend' | 'tokenizer'>>
  settleLoad: { resolve: () => void; reject: (error: Error) => void }
  queue: Piece[]
  /** What the process is hearing, until it answers, also when nobody waits for that any more. */
  running: Piece | null
  deadline: ReturnType<typeof setTimeout> | undefined
  /** The process has read the model's files and needs them no more. */
  doneReading: () => void
}

interface Listener {
  id: number
  owner: NativeTtsOwner
  engine: Engine
}

export class NativeListeners {
  private readonly engines = new Map<string, Engine>()
  private readonly listeners = new Map<number, Listener>()
  /** What still needs a model's files on the disk: an engine that loads it, and a window that is about to join one. A deletion waits for these. */
  private readonly reading = new Set<{ modelId: string; done: Promise<unknown> }>()
  /** Per model, the last deletion asked for; nothing opens the model until it is over. */
  private readonly deleting = new Map<string, Promise<unknown>>()
  private readonly watched = new Set<number>()
  private nextId = 1

  constructor(private readonly options: NativeListenersOptions) {}

  /** Opens a listener on the engine for `modelId`, starting it if needed; resolves once the model has loaded. */
  async open(owner: NativeTtsOwner, modelId: unknown): Promise<NativeListenerOpened> {
    if (!this.options.enabled) throw new Error('The native speech engine is off')
    const model = this.options.model(modelId)
    if (this.deleting.has(model.id)) throw new Error(`${model.label} is being deleted`)
    if (owner.isDestroyed()) throw new Error('The window is gone')
    if (this.of(owner).length >= MAX_LISTENERS_PER_OWNER) throw new Error('Too many speech engines are open')
    this.watch(owner)
    const running = this.engines.get(model.id)
    const listener: Listener = { id: this.nextId++, owner, engine: running ?? this.start(model) }
    this.listeners.set(listener.id, listener)
    try {
      // An engine may outlive its model's files, for the windows that already have it.
      if (running) await this.whileReading(model.id, this.options.filePath(model.id, model.encoder))
      await listener.engine.loaded
    } catch (error) {
      this.closeListener(listener, asError(error))
      throw error
    }
    // Closed meanwhile, or the page went away.
    if (!this.listeners.has(listener.id)) throw new Error('The speech engine was stopped')
    return { id: listener.id, ...(await listener.engine.files) }
  }

  /** Hears one piece of speech; a listener has one at a time, so what waits here stays small. Resolves with `{ error }` when the engine could not; rejects when the listener or the engine ended. */
  listen(owner: NativeTtsOwner, id: unknown, request: NativeListenRequest): Promise<NativeListenResult> {
    const listener = this.owned(owner, id)
    const { engine } = listener
    if ([engine.running, ...engine.queue].some((piece) => piece?.listener === listener)) throw new Error('The speech engine is still hearing the last piece')
    const pieceId = this.nextId++
    // Before the piece is queued: a request of the wrong shape throws here.
    const frame = listenFrame(pieceId, request)
    return new Promise((resolve, reject) => {
      engine.queue.push({ id: pieceId, listener, request: frame, resolve, reject })
      void engine.loaded.then(() => this.next(engine), () => undefined)
    })
  }

  /** Stops the listener's pieces, also the one being heard; they resolve as cancelled. The model stays loaded. */
  cancel(owner: NativeTtsOwner, id: unknown): void {
    const listener = this.owned(owner, id)
    for (const piece of this.takeQueued(listener)) piece.resolve({ cancelled: true })
    this.stopRunning(listener)
  }

  close(owner: NativeTtsOwner, id: unknown): void {
    this.closeListener(this.owned(owner, id), new Error('The speech engine was stopped'))
  }

  /**
   * Runs `remove`, which deletes the model's files, once no process still reads them. A loaded engine needs them no more
   * and stays for the windows that have it, so a dictation goes on to its end, as with a model WebAssembly has loaded.
   * One deletion of a model runs at a time.
   */
  whileUnread<T>(modelId: string, remove: () => Promise<T>): Promise<T> {
    const before = this.deleting.get(modelId)
    const deletion = (async () => {
      await before?.catch(() => undefined)
      await Promise.all([...this.reading].filter((read) => read.modelId === modelId).map((read) => read.done))
      return remove()
    })()
    this.deleting.set(modelId, deletion)
    const over = (): void => { if (this.deleting.get(modelId) === deletion) this.deleting.delete(modelId) }
    deletion.then(over, over)
    return deletion
  }

  dispose(): void {
    for (const engine of [...this.engines.values()]) this.endEngine(engine, new Error('The app is quitting'))
  }

  private start(model: CohereAsrSttModel): Engine {
    let settleLoad!: Engine['settleLoad']
    const loaded = new Promise<void>((resolve, reject) => { settleLoad = { resolve, reject } })
    // Every open awaits it; this keeps a failure from being reported as unhandled meanwhile.
    loaded.catch(() => undefined)
    const files = Promise.all([model.frontend, model.tokenizer].map((path) => this.options.readFile(model.id, path))).then(([frontend, tokenizer]) => ({ frontend, tokenizer }))
    const engine: Engine = { modelId: model.id, process: null, loaded, files, settleLoad, queue: [], running: null, deadline: undefined, doneReading: () => undefined }
    this.engines.set(model.id, engine)
    const read = new Promise<void>((resolve) => { engine.doneReading = resolve })
    void this.whileReading(model.id, Promise.all([read, files.catch(() => undefined)]))
    files.catch((error: unknown) => this.endEngine(engine, asError(error)))
    this.load(engine, model).catch((error: unknown) => {
      // No process was started.
      engine.doneReading()
      this.endEngine(engine, asError(error))
    })
    return engine
  }

  /** Counts `work` as needing the model's files until it settles. */
  private whileReading<T>(modelId: string, work: Promise<T>): Promise<T> {
    const read = { modelId, done: work.catch(() => undefined) }
    this.reading.add(read)
    void read.done.then(() => this.reading.delete(read))
    return work
  }

  private async load(engine: Engine, model: CohereAsrSttModel): Promise<void> {
    const [encoder, cacheInit, decoder] = await Promise.all(
      [model.encoder, model.cacheInit, model.decoder].map(async (path) => {
        await this.options.filePath(model.id, `${path}.data`)
        return this.options.filePath(model.id, path)
      })
    )
    if (this.engines.get(engine.modelId) !== engine) return engine.doneReading()
    const child = this.options.spawn()
    engine.process = child
    child.onExit(() => {
      engine.doneReading()
      this.endEngine(engine, new Error('The speech engine stopped unexpectedly'))
    })
    const reader = new VoiceEngineReader()
    child.onData((chunk) => {
      if (this.engines.get(engine.modelId) !== engine) return
      try {
        for (const event of reader.push(chunk)) this.onEvent(engine, event)
      } catch (error) {
        this.endEngine(engine, asError(error))
      }
    })
    this.startDeadline(engine)
    child.write(loadListenerFrame({ encoder, cacheInit, decoder, threads: this.options.threads, heads: model.decoderHeads, headSize: model.headSize }))
  }

  private onEvent(engine: Engine, event: VoiceEngineEvent): void {
    if (event.type === 'load-error') return this.endEngine(engine, new Error(event.message || 'The speech model could not be loaded'))
    if (event.type === 'ready') {
      clearTimeout(engine.deadline)
      engine.doneReading()
      void engine.files.then(() => engine.settleLoad.resolve(), () => undefined)
      return
    }
    const piece = engine.running
    if (piece?.id !== event.id) return
    clearTimeout(engine.deadline)
    engine.running = null
    // Of no use when its listener was closed: its promise is settled then.
    if (event.type === 'heard') piece.resolve({ tokens: event.tokens })
    else if (event.type === 'cancelled') piece.resolve({ cancelled: true })
    else piece.resolve({ error: event.type === 'error' && event.message ? event.message : 'The speech engine could not hear this' })
    this.next(engine)
  }

  private next(engine: Engine): void {
    if (engine.running) return
    engine.running = engine.queue.shift() ?? null
    if (!engine.running) return
    this.startDeadline(engine)
    engine.process?.write(engine.running.request)
  }

  private startDeadline(engine: Engine): void {
    engine.deadline = setTimeout(() => this.endEngine(engine, new Error('The speech engine did not answer in time')), this.options.deadlineMs ?? LISTEN_DEADLINE_MS)
  }

  private of(owner: NativeTtsOwner): Listener[] {
    return [...this.listeners.values()].filter((listener) => listener.owner.id === owner.id)
  }

  private owned(owner: NativeTtsOwner, id: unknown): Listener {
    const listener = typeof id === 'number' ? this.listeners.get(id) : undefined
    if (!listener || listener.owner.id !== owner.id) throw new Error('This speech engine is not open')
    return listener
  }

  /** Drops the listener's pieces, also the one being heard; other listeners' go on. The last one ends the engine. */
  private closeListener(listener: Listener, error: Error): void {
    if (!this.listeners.delete(listener.id)) return
    const { engine } = listener
    if (![...this.listeners.values()].some((other) => other.engine === engine)) return this.endEngine(engine, error)
    for (const piece of this.takeQueued(listener)) piece.reject(error)
    if (engine.running?.listener === listener) engine.running.reject(error)
    this.stopRunning(listener)
  }

  private takeQueued(listener: Listener): Piece[] {
    const { engine } = listener
    const taken = engine.queue.filter((piece) => piece.listener === listener)
    engine.queue = engine.queue.filter((piece) => piece.listener !== listener)
    return taken
  }

  /** Stops what the engine hears for this listener. The engine takes the next piece once it says so. */
  private stopRunning({ engine, ...listener }: Listener): void {
    if (engine.running?.listener.id === listener.id) engine.process?.write(cancelFrame(engine.running.id))
  }

  private endEngine(engine: Engine, error: Error): void {
    if (this.engines.get(engine.modelId) !== engine) return
    this.engines.delete(engine.modelId)
    clearTimeout(engine.deadline)
    for (const listener of [...this.listeners.values()]) if (listener.engine === engine) this.listeners.delete(listener.id)
    engine.settleLoad.reject(error)
    for (const piece of [...(engine.running ? [engine.running] : []), ...engine.queue.splice(0)]) piece.reject(error)
    engine.process?.kill()
  }

  /** A page that reloads, crashes or closes leaves no listener behind. */
  private watch(owner: NativeTtsOwner): void {
    if (this.watched.has(owner.id)) return
    this.watched.add(owner.id)
    const closeAll = (): void => {
      for (const listener of this.of(owner)) this.closeListener(listener, new Error('The window closed'))
    }
    owner.on('destroyed', () => {
      this.watched.delete(owner.id)
      closeAll()
    })
    owner.on('render-process-gone', closeAll)
    owner.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) closeAll()
    })
  }
}

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))
